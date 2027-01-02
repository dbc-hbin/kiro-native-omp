import { createHash } from "node:crypto";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { EventStreamFrameError, Flag, is, isUsageLimitOutcome, parseRateLimitReason } from "@oh-my-pi/pi-ai/error";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { decodeEventStream } from "@oh-my-pi/pi-ai/providers/aws-eventstream";
import { streamKiro } from "@oh-my-pi/pi-ai/providers/kiro/stream";
import { notifyProviderRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { type Admission, acquire } from "./gate";

const MAX_SENDS = 5;
const MAX_ERROR_BYTES = 64 * 1024;
const MONTHLY = "MONTHLY_REQUEST_COUNT";
const THROTTLE = "USER_REQUEST_RATE_EXCEEDED";

// Zero and past dates add no delay beyond the account's normal pacing.
function retryAfterMs(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    const ms = seconds * 1_000;
    return seconds >= 0 && Number.isFinite(ms) ? ms : undefined;
  }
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

interface StreamException {
  readonly reason: string | undefined;
  readonly quota: boolean;
}

// OMP drops the structured reason when Kiro also sends a generic message.
// Only inspect an unsuccessful, pre-output stream, using OMP's own frame decoder.
async function streamException(prefix: Uint8Array<ArrayBuffer>): Promise<StreamException | undefined> {
  try {
    for await (const { headers, payload } of decodeEventStream(new Blob([prefix]).stream())) {
      const kind = headers[":message-type"];
      if (kind === "exception" || kind === "error") {
        const code = headers[":error-code"] ?? headers[":exception-type"];
        return {
          reason: code === MONTHLY ? MONTHLY : reasonOf(payload) ?? code,
          quota: /quota/i.test(new TextDecoder().decode(payload)),
        };
      }
    }
  } catch (error) {
    // The bounded prefix can end mid-frame. Keep the original native error.
    if (!(error instanceof EventStreamFrameError)) throw error;
  }
  return undefined;
}

export const streamWithThrottle: NonNullable<ProviderHooks["stream"]> = (model, context, options) => {
  const client = options.fetch ?? globalThis.fetch;
  const output = createAssistantMessageEventStream();
  let admission: Admission | undefined;
  let reason: string | undefined;
  let prefix: Uint8Array<ArrayBuffer> | undefined;
  let size = 0;
  let started = false;

  const releaseAdmission = () => {
    admission?.release();
    admission = undefined;
  };

  const native = streamKiro(model, context, {
    ...options,
    async fetch(url, init) {
      // Native retries (e.g. an incomplete frame) start a new HTTP attempt.
      releaseAdmission();
      size = 0;
      const signal = init?.signal ?? options.signal;
      const headers = new Headers(init?.headers);
      const account = options.credentialId ?? createHash("sha256").update(headers.get("authorization") ?? "").digest("hex");
      const cap = options.maxRetryDelayMs ?? 60_000;
      for (let attempt = 1; ; attempt++) {
        const current = await acquire(account, signal, options.providerRetryWait);
        admission = current;
        signal?.throwIfAborted();
        reason = undefined;
        headers.set("amz-sdk-request", `attempt=${attempt}; max=${MAX_SENDS}`);
        headers.set("x-amzn-kiro-attempt", `${attempt};max=${MAX_SENDS}`);
        const response = await client(url, { ...init, headers });
        if (response.ok && response.body) {
          // Hold the admission until native done; HTTP 200 alone does not clear a cooldown.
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
        if (reason === MONTHLY || reason === "INSUFFICIENT_MODEL_CAPACITY" || /quota/i.test(new TextDecoder().decode(bytes))) {
          releaseAdmission();
          return new Response(bytes.slice(), response);
        }
        // Start the shared account cooldown before releasing this slot, including on hand-back.
        // The next send's acquire() performs any cooldown wait lazily on demand.
        const delayMs = current.throttle(retryAfterMs(response.headers.get("retry-after")));
        releaseAdmission();
        if (attempt === MAX_SENDS || (cap > 0 && delayMs > cap)) {
          return new Response(bytes.slice(), response);
        }
        notifyProviderRetry(options, model, { attempt, maxAttempts: MAX_SENDS, delayMs, reason: "Kiro HTTP 429" });
      }
    },
  });

  void (async () => {
    try {
      for await (const event of native) {
        if (event.type === "done") admission?.succeed();
        if (event.type === "error" && event.reason !== "aborted") {
          const error = event.error;
          const exception = prefix && size ? await streamException(prefix.subarray(0, size)) : undefined;
          reason = exception?.reason ?? reason;
          if (!started && (reason === MONTHLY || reason === THROTTLE)) {
            if (!error.errorMessage?.includes(reason)) error.errorMessage = `${reason}: ${error.errorMessage}`;
            if (reason === MONTHLY) {
              error.errorId = Flag.UsageLimit;
              error.errorClassificationMessage = "Kiro monthly quota exhausted";
            }
          }
          // HTTP 429s already released their slot. A stream can still throttle after partial output.
          const message = error.errorClassificationMessage ?? error.errorMessage ?? "";
          if (admission && (error.errorStatus === 429 || reason === THROTTLE || message.includes(THROTTLE)) &&
              reason !== MONTHLY && reason !== "INSUFFICIENT_MODEL_CAPACITY" && !exception?.quota &&
              !is(error.errorId, Flag.UsageLimit) && !isUsageLimitOutcome(error.errorStatus, message) &&
              parseRateLimitReason(message) !== "MODEL_CAPACITY_EXHAUSTED" && !/quota/i.test(message)) {
            admission.throttle(undefined);
          }
        }
        if (event.type === "done" || event.type === "error") releaseAdmission();
        else if (event.type !== "start") {
          started = true;
          prefix = undefined;
        }
        output.push(event);
      }
      output.end();
    } finally {
      releaseAdmission();
    }
  })().catch(error => output.fail(error));
  return output;
};
