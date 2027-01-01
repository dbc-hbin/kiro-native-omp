import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { EventStreamFrameError, Flag } from "@oh-my-pi/pi-ai/error";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { decodeEventStream } from "@oh-my-pi/pi-ai/providers/aws-eventstream";
import { streamKiro } from "@oh-my-pi/pi-ai/providers/kiro/stream";
import { notifyProviderRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { acquire, beginCooldown } from "./gate";

const MAX_SENDS = 5;
const MAX_ERROR_BYTES = 64 * 1024;
const MONTHLY = "MONTHLY_REQUEST_COUNT";
const THROTTLE = "USER_REQUEST_RATE_EXCEEDED";

// OMP's general retry hint parser discards zero and past dates. Both allow immediate replay.
function retryAfterMs(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1_000 : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function reasonOf(bytes: Uint8Array): string | undefined {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (body && typeof body === "object" && "reason" in body && typeof body.reason === "string") return body.reason;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

// OMP drops the structured reason when Kiro also sends a generic message.
// Only inspect an unsuccessful, pre-output stream, using OMP's own frame decoder.
async function monthlyException(prefix: Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    for await (const { headers, payload } of decodeEventStream(new Blob([prefix]).stream())) {
      const kind = headers[":message-type"];
      if (kind === "exception" || kind === "error") {
        return headers[":error-code"] === MONTHLY || headers[":exception-type"] === MONTHLY || reasonOf(payload) === MONTHLY;
      }
    }
  } catch (error) {
    // The bounded prefix can end mid-frame. Keep the original native error.
    if (!(error instanceof EventStreamFrameError)) throw error;
  }
  return false;
}

export const streamWithThrottle: NonNullable<ProviderHooks["stream"]> = (model, context, options) => {
  const client = options.fetch ?? globalThis.fetch;
  const output = createAssistantMessageEventStream();
  let release: (() => void) | undefined;
  let reason: string | undefined;
  let prefix: Uint8Array<ArrayBuffer> | undefined;
  let size = 0;
  let started = false;

  const native = streamKiro(model, context, {
    ...options,
    async fetch(url, init) {
      // Native retries (e.g. an incomplete frame) start a new HTTP attempt.
      release?.();
      release = undefined;
      size = 0;
      const signal = init?.signal ?? options.signal;
      const account = options.credentialId ?? new Headers(init?.headers).get("authorization") ?? "";
      const cap = options.maxRetryDelayMs ?? 60_000;
      for (let attempt = 1; ; attempt++) {
        const admission = await acquire(account, signal);
        release = admission.release;
        signal?.throwIfAborted();
        reason = undefined;
        const headers = new Headers(init?.headers);
        headers.set("amz-sdk-request", `attempt=${attempt}; max=${MAX_SENDS}`);
        headers.set("x-amzn-kiro-attempt", `${attempt};max=${MAX_SENDS}`);
        const response = await client(url, { ...init, headers });
        if (response.ok && response.body) {
          // A successful probe ends the account-wide transient cooldown. The
          // slot stays held until the response stream is consumed.
          admission.succeed();
          const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              if (!started && size < MAX_ERROR_BYTES) {
                prefix ??= new Uint8Array(MAX_ERROR_BYTES);
                const part = chunk.subarray(0, MAX_ERROR_BYTES - size);
                prefix.set(part, size);
                size += part.length;
              }
              controller.enqueue(chunk);
            },
          }));
          return new Response(body, response);
        }
        if (response.status !== 429) return response;
        const body = await readBoundedBody(response, MAX_ERROR_BYTES, { signal });
        const bytes = body?.bytes ?? new Uint8Array();
        reason = reasonOf(bytes);
        const delayMs = retryAfterMs(response.headers.get("retry-after"))
          ?? Math.round(2_000 * 2 ** (attempt - 1) * (0.5 + Math.random() / 2));
        if (attempt === MAX_SENDS || reason === MONTHLY || reason === "INSUFFICIENT_MODEL_CAPACITY" ||
            /quota/i.test(new TextDecoder().decode(bytes)) || (cap > 0 && delayMs > cap)) {
          release();
          release = undefined;
          return new Response(bytes.slice(), response);
        }
        // Start the account-wide wait before releasing this slot. All queued
        // and new requests for this account then wait for one recovery probe.
        beginCooldown(account, delayMs, options.providerRetryWait);
        release();
        release = undefined;
        notifyProviderRetry(options, model, { attempt, maxAttempts: MAX_SENDS, delayMs, reason: "Kiro HTTP 429" });
      }
    },
  });

  void (async () => {
    try {
      for await (const event of native) {
        if (event.type === "error" && event.reason !== "aborted" && !started) {
          if (prefix && size && await monthlyException(prefix.subarray(0, size))) reason = MONTHLY;
          if (reason === MONTHLY || reason === THROTTLE) {
            const error = event.error;
            if (!error.errorMessage?.includes(reason)) error.errorMessage = `${reason}: ${error.errorMessage}`;
            if (reason === MONTHLY) {
              error.errorId = Flag.UsageLimit;
              error.errorClassificationMessage = "Kiro monthly quota exhausted";
            }
          }
        } else if (event.type !== "start") {
          started = true;
          prefix = undefined;
        }
        output.push(event);
      }
      output.end();
    } finally {
      release?.();
    }
  })().catch(error => output.fail(error));
  return output;
};
