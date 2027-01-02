import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { model, throttled, useKiro } from "./omp-fixture";

const { clock } = useKiro();
const text = (content: string) => encodeEventFrame("assistantResponseEvent", { content });
const streamThrottle = () => encodeEventFrame("throttlingException", {
  reason: "USER_REQUEST_RATE_EXCEEDED", message: "Too many requests, please wait before trying again.",
}, "exception");

for (const { name, fail, sends, minimum, maximum, partial } of [
  { name: "last-attempt", fail: () => throttled(), sends: 5, minimum: 16_000, maximum: 32_000, partial: false },
  { name: "over-cap", fail: () => throttled({ "retry-after": "120" }), sends: 1, minimum: 120_000, maximum: 120_000, partial: false },
  { name: "pre-output", fail: () => framesToChunkedResponse([streamThrottle()]), sends: 1, minimum: 1_000, maximum: 2_000, partial: false },
  { name: "mid-stream", fail: () => framesToChunkedResponse([text("Partial"), streamThrottle()]), sends: 1, minimum: 1_000, maximum: 2_000, partial: true },
]) {
  test(`${name} throttle returns the original error and blocks the next send until cooldown`, async () => {
    const attempts: string[] = [];
    const ids: Array<string | null> = [];
    let rejectedAt = 0;
    const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      attempts.push(headers.get("amz-sdk-request") ?? "");
      ids.push(headers.get("amz-sdk-invocation-id"));
      if (attempts.length > sends) return framesToChunkedResponse([text("Recovered")]);
      rejectedAt = Date.now();
      return fail();
    }, { preconnect: globalThis.fetch.preconnect });
    const run = (timestamp: number) => streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp }] }, {
      apiKey: `ksk_${name}`, maxRetryDelayMs: 60_000, fetch: fetchImpl,
    });
    let waits = 0;
    clock.providerRetryWait = async () => { waits++; };
    const first = run(1);
    const deltas: string[] = [];
    for await (const event of first) {
      if (event.type === "text_delta") deltas.push(event.delta);
    }
    const failed = await first.result();
    expect(failed.stopReason).toBe("error");
    expect(failed.errorStatus).toBe(429);
    expect(deltas).toEqual(partial ? ["Partial"] : []);
    expect(failed.content).toEqual(partial ? [{ type: "text", text: "Partial" }] : []);
    expect(attempts).toEqual(Array.from({ length: sends }, (_, i) => `attempt=${i + 1}; max=5`));
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids).toEqual(Array(sends).fill(ids[0]));
    expect(waits).toBe(sends - 1);

    const waiting = Promise.withResolvers<number>();
    const resume = Promise.withResolvers<void>();
    clock.providerRetryWait = delay => {
      waits++;
      waiting.resolve(delay);
      return resume.promise;
    };
    const next = run(2).result();
    // A bypass must fail here rather than hang waiting for a callback that never runs.
    const delay = await Promise.race([waiting.promise, next.then(() => -1)]);
    try {
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(maximum);
      expect(Date.now() + delay).toBeGreaterThanOrEqual(rejectedAt + minimum);
      expect(attempts).toHaveLength(sends);
    } finally {
      resume.resolve();
    }
    const result = await next;
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "Recovered" }]);
    expect(attempts.slice(sends)).toEqual(["attempt=1; max=5"]);
    expect(ids[sends]).toEqual(expect.any(String));
    expect(ids[sends]).not.toBe(ids[0]);
    expect(waits).toBe(sends);
  });
}
