import { createHash } from "node:crypto";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { Flag, is, isUsageLimitOutcome, parseRateLimitReason, ProviderHttpError, ProviderResponseError } from "@oh-my-pi/pi-ai/error";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamKiro, type KiroOptions } from "@oh-my-pi/pi-ai/providers/kiro/stream";
import { stripRetryAfterHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { notifyProviderRetry, waitForRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import type { StartTrace } from "./diagnostics";
import { type Admission, acquire } from "./gate";
import { observeKiroStream, reasonOf, type StreamException } from "./stream-error";

const MAX_SENDS = 5;
const MAX_ERROR_BYTES = 64 * 1024;
const MONTHLY = "MONTHLY_REQUEST_COUNT";
const THROTTLE = "USER_REQUEST_RATE_EXCEEDED";
const CAPACITY = "INSUFFICIENT_MODEL_CAPACITY";

type CanFailover = (sessionId: string, modelId: string, credentialId: number) => boolean | Promise<boolean>;

function accountRateLimit(reason: string | undefined, message: string): boolean {
  if (reason === THROTTLE) return true;
  if (reason && !/^throttling(?:error|exception)$/i.test(reason)) return false;
  const kind = parseRateLimitReason(message);
  return kind === "RATE_LIMIT_EXCEEDED" || kind === "CONCURRENT_LIMIT";
}

// Zero and past dates add no delay beyond the account's normal pacing.
function parseRetryAfter(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    const ms = seconds * 1_000;
    return seconds >= 0 && Number.isFinite(ms) ? ms : undefined;
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function withReason(message: string, reason: string | undefined): string {
  return reason && !message.includes(reason) ? `${reason}: ${message}` : message;
}

export const createKiroStream = (canFailover: CanFailover, startTrace: StartTrace): NonNullable<ProviderHooks["stream"]> => (model, context, options) => {
  const client = options.fetch ?? globalThis.fetch;
  const output = createAssistantMessageEventStream();
  const cap = options.maxRetryDelayMs ?? 60_000;
  const trace = startTrace(options.onProviderRetry ?? context.messages, model.id, options);
  let admission: Admission | undefined;
  let failure: (StreamException & { readonly http?: true }) | undefined;
  let responseHeaders: Headers | undefined;
  let invocation: string | null = null;
  let attempt = 0;
  let started = false;
  let payload: unknown;
  let nativeRetry: string | undefined;

  const release = () => {
    admission?.release();
    admission = undefined;
  };

  const transport: KiroOptions = {
    ...options,
    // Keep one logical invocation and run stateful payload hooks only once.
    async onPayload(original, target, signal) {
      payload ??= await options.onPayload?.(original, target, signal) ?? original;
      return payload;
    },
    async fetch(url, init) {
      release();
      failure = undefined;
      responseHeaders = undefined;
      nativeRetry = undefined;
      const signal = init?.signal ?? options.signal;
      const headers = new Headers(init?.headers);
      const account = options.credentialId ?? createHash("sha256").update(headers.get("authorization") ?? "").digest("hex");
      admission = await acquire(account, model.id, { signal, retryWait: options.providerRetryWait });
      signal?.throwIfAborted();
      attempt++;
      if (attempt === 1) trace.sent();
      invocation ??= headers.get("amz-sdk-invocation-id");
      if (invocation) headers.set("amz-sdk-invocation-id", invocation);
      headers.set("amz-sdk-request", `attempt=${attempt}; max=${MAX_SENDS}`);
      headers.set("x-amzn-kiro-attempt", `${attempt};max=${MAX_SENDS}`);
      const response = await client(url, { ...init, headers });
      responseHeaders = response.headers;
      if (response.ok && response.body) {
        const body = observeKiroStream(response.body, frame => { failure = frame; });
        return new Response(body, response);
      }
      if (response.status !== 429) return response;
      const body = await readBoundedBody(response, MAX_ERROR_BYTES, { signal });
      const bytes = body?.bytes ?? new Uint8Array();
      const text = new TextDecoder().decode(bytes);
      failure = { http: true, reason: reasonOf(text), quota: /quota/i.test(text), metered: false };
      return new Response(bytes.slice(), response);
    },
    // streamKiro schedules its own 500 ms replay for capacity errors. End that
    // attempt at its wait boundary so the same 429 budget covers HTTP and frames.
    onProviderRetry(retry, target) {
      if (failure?.reason === CAPACITY || attempt >= MAX_SENDS) nativeRetry = retry.reason;
      else options.onProviderRetry?.(retry, target);
    },
    async providerRetryWait(ms, signal) {
      if (failure?.reason === CAPACITY) {
        throw new ProviderHttpError(nativeRetry ?? CAPACITY, 429, { headers: responseHeaders });
      }
      if (attempt >= MAX_SENDS) throw new ProviderResponseError(nativeRetry ?? "Kiro retry budget exhausted", { provider: "kiro" });
      await waitForRetry(options.providerRetryWait, ms, signal);
    },
  };

  void (async () => {
    try {
      for (;;) {
        let resend = false;
        for await (const event of streamKiro(model, context, transport)) {
          if (event.type === "done") admission?.succeed();
          if (event.type === "error" && event.reason !== "aborted") {
            const error = event.error;
            const reason = failure?.reason;
            const replayable = !started && !failure?.metered && !options.signal?.aborted;
            if (reason && (error.errorStatus === 429 || reason === MONTHLY || reason === THROTTLE)) {
              error.errorMessage = withReason(error.errorMessage ?? "Kiro HTTP 429", reason);
            }
            const message = stripRetryAfterHint(error.errorClassificationMessage ?? error.errorMessage ?? "");
            const retryAfterMs = parseRetryAfter(responseHeaders?.get("retry-after") ?? null);
            if (reason === MONTHLY && replayable) {
              error.errorId = Flag.UsageLimit;
              error.errorClassificationMessage = "Kiro monthly quota exhausted";
              trace.throttle({ event: options.credentialId === undefined ? "stop" : "handoff", scope: "account", reason, attempt, retryAfterMs });
            } else if (admission && !failure?.quota && reason !== MONTHLY &&
                (error.errorStatus === 429 || reason === THROTTLE) && !is(error.errorId, Flag.UsageLimit) &&
                !isUsageLimitOutcome(error.errorStatus, message) && !/quota/i.test(message)) {
              const capacity = reason === CAPACITY || (reason !== THROTTLE && parseRateLimitReason(message) === "MODEL_CAPACITY_EXHAUSTED");
              const scope = capacity ? "model" : "account";
              const delayMs = admission.throttle(scope, retryAfterMs);
              release();
              const rotate = replayable && failure && !capacity && options.credentialId !== undefined && options.sessionId &&
                accountRateLimit(reason, message) && await canFailover(options.sessionId, model.id, options.credentialId);
              resend = !rotate && replayable && !!failure && (capacity || !!failure.http) && attempt < MAX_SENDS &&
                !(cap > 0 && delayMs > cap) && !is(error.errorId, Flag.RetriesExhausted);
              trace.throttle({ event: rotate ? "handoff" : resend ? "retry" : "stop", scope, reason, attempt, delayMs, retryAfterMs });
              if (rotate) {
                error.errorId = (error.errorId ?? Flag.Transient) | Flag.UsageLimit;
              } else if (resend) {
                notifyProviderRetry(options, model, { attempt, maxAttempts: MAX_SENDS, status: 429, delayMs,
                  reason: withReason("Kiro HTTP 429", reason) });
                break;
              }
            } else if (error.errorStatus === 429) {
              trace.throttle({ event: "stop", scope: "account", reason, attempt, retryAfterMs });
            }
          }
          if (event.type === "done" || event.type === "error") {
            release();
            trace.finish(attempt, event.type === "done" ? "success" : event.reason);
          } else if (event.type !== "start") started = true;
          output.push(event);
        }
        if (!resend) break;
      }
      output.end();
    } finally {
      release();
    }
  })().catch(error => output.fail(error));
  return output;
};
