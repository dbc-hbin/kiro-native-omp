import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { model, throttled, useKiro } from "./omp-fixture";

const { clock } = useKiro();

function scriptedFetch(responses: Array<() => Response>) {
  const attempts: string[] = [];
  const invocationIds: Array<string | null> = [];
  const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    attempts.push(headers.get("amz-sdk-request") ?? "");
    invocationIds.push(headers.get("amz-sdk-invocation-id"));
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra Kiro request");
    return next();
  }, { preconnect: globalThis.fetch.preconnect });
  return { attempts, invocationIds, fetch: fetchImpl };
}

test("a transient Kiro rate limit is retried inside the provider and the turn completes", async () => {
  const throttleTimes: number[] = [];
  const endpoint = scriptedFetch([
    () => {
      throttleTimes.push(Date.now());
      return throttled({ "retry-after": "3" });
    },
    () => {
      throttleTimes.push(Date.now());
      return throttled();
    },
    () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]),
    () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "Next" })]),
  ]);
  const waits: Array<{ delayMs: number; startedAt: number }> = [];
  clock.providerRetryWait = async delayMs => { waits.push({ delayMs, startedAt: Date.now() }); };
  const result = await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
    apiKey: "ksk_backoff-retry-account", fetch: endpoint.fetch,
  }).result();
  expect(result.stopReason).toBe("stop");
  expect(result.content).toEqual([{ type: "text", text: "OK" }]);
  // Lazy waits start on demand after ~1ms; the deadline (start + delay) still honors Retry-After and the 2s jitter floor.
  expect(waits).toHaveLength(2);
  expect(waits[0].delayMs).toBeLessThanOrEqual(3_000);
  expect(waits[0].startedAt + waits[0].delayMs).toBeGreaterThanOrEqual(throttleTimes[0] + 3_000);
  expect(waits[1].delayMs).toBeLessThanOrEqual(4_000);
  expect(waits[1].startedAt + waits[1].delayMs).toBeGreaterThanOrEqual(throttleTimes[1] + 2_000);
  expect(endpoint.attempts).toEqual(["attempt=1; max=5", "attempt=2; max=5", "attempt=3; max=5"]);
  const invocationId = endpoint.invocationIds[0];
  expect(invocationId).toEqual(expect.any(String));
  expect(endpoint.invocationIds).toEqual([invocationId, invocationId, invocationId]);

  const next = await streamSimple(model, { messages: [{ role: "user", content: "next", timestamp: 2 }] }, {
    apiKey: "ksk_backoff-retry-account", fetch: endpoint.fetch,
  }).result();
  expect(next.content).toEqual([{ type: "text", text: "Next" }]);
  expect(endpoint.invocationIds[3]).not.toBe(invocationId);
  // Normal/recovery send spacing uses its own timer, never providerRetryWait.
  expect(waits).toHaveLength(2);
});

test("concurrent requests on one account are capped and queued until a slot frees", async () => {
  clock.providerRetryWait = async () => { throw new Error("Normal send spacing must not use providerRetryWait"); };
  let inFlight = 0;
  let peak = 0;
  const gates: Array<() => void> = [];
  let entryWaiter: { count: number; resolve: () => void } | undefined;
  const entries = (count: number) => {
    if (gates.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    entryWaiter = { count, resolve };
    return promise;
  };
  const fetchImpl = Object.assign(async () => {
    peak = Math.max(peak, ++inFlight);
    const { promise, resolve } = Promise.withResolvers<void>();
    gates.push(resolve);
    if (entryWaiter && gates.length >= entryWaiter.count) entryWaiter.resolve();
    await promise;
    inFlight--;
    return framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
  }, { preconnect: globalThis.fetch.preconnect });
  const runs = Array.from({ length: 6 }, (_, i) => streamSimple(model, { messages: [{ role: "user", content: `hi ${i}`, timestamp: 1 }] }, {
    apiKey: "ksk_shared-account", fetch: fetchImpl,
  }).result());
  const other = streamSimple(model, { messages: [{ role: "user", content: "other", timestamp: 1 }] }, {
    apiKey: "ksk_other-account", fetch: fetchImpl,
  }).result();
  // Hold every admitted request until the shared account's 2 slots and the other account's slot are all taken.
  await entries(3);
  // Each release lets one queued request start; drain until every request has been answered.
  for (let released = 0; released < 7; released++) {
    await entries(1);
    const release = gates.shift();
    if (!release) throw new Error("No admitted request");
    release();
  }
  const results = await Promise.all([...runs, other]);
  expect(results.every(result => result.stopReason === "stop")).toBe(true);
  // 2 slots for the shared account plus 1 for the independent account.
  expect(peak).toBe(3);
});

test("an HTTP-date Retry-After is honored as the wait before resending", async () => {
  const endpoint = scriptedFetch([
    () => throttled({ "retry-after": new Date(Date.now() + 5_000).toUTCString() }),
    () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]),
  ]);
  const waits: number[] = [];
  clock.providerRetryWait = async delayMs => { waits.push(delayMs); };
  const result = await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
    apiKey: "ksk_http-date-retry-account", fetch: endpoint.fetch,
  }).result();
  expect(result.stopReason).toBe("stop");
  // toUTCString has second precision, so the wait lands within the second before the date.
  expect(waits[0]).toBeGreaterThan(3_000);
  expect(waits[0]).toBeLessThanOrEqual(5_000);
});

test("a request aborted while queued for an account slot never reaches Kiro and frees the queue", async () => {
  const gates: Array<() => void> = [];
  let sent = 0;
  let entryWaiter: { count: number; resolve: () => void } | undefined;
  const fetchImpl = Object.assign(async () => {
    sent++;
    const { promise, resolve } = Promise.withResolvers<void>();
    gates.push(resolve);
    if (entryWaiter && gates.length >= entryWaiter.count) entryWaiter.resolve();
    await promise;
    return framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
  }, { preconnect: globalThis.fetch.preconnect });
  const run = (signal?: AbortSignal) => streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
    apiKey: "ksk_queued-account", fetch: fetchImpl, signal,
  }).result();
  const admitted = Array.from({ length: 2 }, () => run());
  const { promise: allIn, resolve } = Promise.withResolvers<void>();
  entryWaiter = { count: 2, resolve };
  await allIn;
  const controller = new AbortController();
  const queued = run(controller.signal);
  const behind = run();
  controller.abort();
  expect((await queued).stopReason).toBe("aborted");
  // Releasing one slot must admit the request behind the aborted one.
  const { promise: nextIn, resolve: nextResolve } = Promise.withResolvers<void>();
  entryWaiter = { count: 2, resolve: nextResolve };
  const release = gates.shift();
  if (!release) throw new Error("No admitted request");
  release();
  await nextIn;
  for (const release of gates.splice(0)) release();
  const results = await Promise.all([...admitted, behind]);
  expect(results.every(result => result.stopReason === "stop")).toBe(true);
  expect(sent).toBe(3);
});

test("an exhausted monthly quota and a wait beyond OMP's cap are not retried", async () => {
  for (const [apiKey, response, options] of [
    ["ksk_monthly-quota-account", () => throttled({}, "MONTHLY_REQUEST_COUNT"), {}],
    ["ksk_overcap-120s-account", () => throttled({ "retry-after": "120" }), { maxRetryDelayMs: 60_000 }],
  ] as const) {
    const endpoint = scriptedFetch([response]);
    let waited = false;
    clock.providerRetryWait = async () => { waited = true; };
    const result = await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
      apiKey, fetch: endpoint.fetch, ...options,
    }).result();
    expect(result.errorStatus).toBe(429);
    expect(waited).toBe(false);
    expect(endpoint.attempts).toHaveLength(1);
  }
});
