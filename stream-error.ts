import { EventStreamFrameError } from "@oh-my-pi/pi-ai/error";
import { crc32, decodeMessage, MAX_MESSAGE_LEN } from "@oh-my-pi/pi-ai/providers/aws-eventstream";
import { isRecord } from "@oh-my-pi/pi-utils";

export interface StreamException {
  readonly reason: string | undefined;
  readonly quota: boolean;
  readonly metered: boolean;
}

const PRELUDE_BYTES = 12;
const MIN_FRAME_BYTES = 16;
const MONTHLY = "MONTHLY_REQUEST_COUNT";
const RAW_DECODER = new TextDecoder();

export function reasonOf(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return undefined;
    return typeof value.reason === "string" && value.reason.trim().length > 0 ? value.reason : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

// Validate the prelude before allocating storage for a split frame.
function frameSize(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, PRELUDE_BYTES);
  const total = view.getUint32(0);
  if (total < MIN_FRAME_BYTES || total > MAX_MESSAGE_LEN ||
      crc32(bytes.subarray(0, 8)) !== view.getUint32(8)) throw new EventStreamFrameError("invalid prelude");
  return total;
}

export function observeKiroStream(
  body: ReadableStream<Uint8Array>,
  onException: (exception: StreamException) => void,
): ReadableStream<Uint8Array> {
  const prelude = new Uint8Array(PRELUDE_BYTES);
  let pending = prelude;
  let filled = 0;
  let metered = false;
  let stopped = false;

  const observeFrame = (frame: Uint8Array): void => {
    const message = decodeMessage(frame);
    const headers = message.headers;
    const messageType = headers[":message-type"];
    if (messageType === "exception" || messageType === "error") {
      const text = RAW_DECODER.decode(message.payload);
      const code = headers[":exception-type"] ?? headers[":error-code"];
      const reason = code === MONTHLY ? MONTHLY : reasonOf(text) ?? code;
      const headerText = `${headers[":exception-type"] ?? ""} ${headers[":error-code"] ?? ""} ${headers[":error-message"] ?? ""}`;
      const quota = reason === MONTHLY || /quota/i.test(text) || /quota/i.test(headerText);
      stopped = true;
      onException({ reason, quota, metered });
      return;
    }
    if (messageType === "event" && headers[":event-type"] === "meteringEvent") {
      metered = true;
    }
  };

  // Only an incomplete frame is copied. Frames wholly inside a chunk are decoded
  // in place, and every chunk is forwarded unchanged after observation.
  const scan = (chunk: Uint8Array): void => {
    let offset = 0;
    while (!stopped && offset < chunk.length) {
      if (!filled && chunk.length - offset >= PRELUDE_BYTES) {
        const rest = chunk.subarray(offset);
        const total = frameSize(rest);
        if (rest.length >= total) {
          observeFrame(rest.subarray(0, total));
          offset += total;
          continue;
        }
        pending = new Uint8Array(total);
      }
      const count = Math.min(pending.length - filled, chunk.length - offset);
      pending.set(chunk.subarray(offset, offset + count), filled);
      filled += count;
      offset += count;
      if (filled < pending.length) return;
      if (pending === prelude) {
        pending = new Uint8Array(frameSize(prelude));
        pending.set(prelude);
      } else {
        observeFrame(pending);
        pending = prelude;
        filled = 0;
      }
    }
  };

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!stopped) {
        try {
          scan(chunk);
        } catch (error) {
          if (!(error instanceof EventStreamFrameError)) throw error;
          // The SDK decoder remains authoritative for framing and CRC errors.
          stopped = true;
        }
      }
      controller.enqueue(chunk);
    },
  }));
}