import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { model, throttled, useKiro } from "./omp-fixture";

const { clock } = useKiro();
const ok = () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);

for (const scope of ["model", "account"] as const) {
  test(`${scope} cooldown blocks only its own scope, including after a queued abort`, async () => {
    const sent: string[] = [];
    const run = (key: string, respond: () => Response | Promise<Response>, signal?: AbortSignal) => {
      const [account, id] = key.split(":");
      const fetch = Object.assign(async () => {
        sent.push(key);
        return respond();
      }, { preconnect: globalThis.fetch.preconnect });
      return streamSimple({ ...model, id: `scope-${scope}-${id}` }, {
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      }, { apiKey: `ksk_scope-${scope}-${account}`, maxRetryDelayMs: 60_000, fetch, signal }).result();
    };
    const capacity = scope === "model";
    const held = capacity ? "B:M" : "A:N";
    const free = capacity ? "A:N" : "B:M";
    const reason = capacity ? "INSUFFICIENT_MODEL_CAPACITY" : "USER_REQUEST_RATE_EXCEEDED";
    const rejected = await run("A:M", () => throttled({ "retry-after": "120" }, reason));
    expect(rejected.errorStatus).toBe(429);
    const waiting = Promise.withResolvers<number>();
    const resume = Promise.withResolvers<void>();
    const probe = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    clock.providerRetryWait = delay => {
      waiting.resolve(delay);
      return resume.promise;
    };
    const controller = new AbortController();
    const cancelled = run(held, ok, controller.signal);
    const delay = await Promise.race([waiting.promise, cancelled.then(() => -1)]);
    expect(delay).toBeGreaterThan(60_000);
    const first = run(held, async () => {
      probe.resolve();
      await finish.promise;
      return ok();
    });
    const sibling = capacity ? "C:M" : "A:P";
    const second = run(sibling, ok);
    controller.abort();
    expect((await cancelled).stopReason).toBe("aborted");
    expect((await run(free, ok)).stopReason).toBe("stop");
    expect(sent).toEqual(["A:M", free]);
    resume.resolve();
    await probe.promise;
    // Resolve a different scope through the transport while the probe is still open.
    expect((await run("D:Q", ok)).stopReason).toBe("stop");
    expect(sent).toEqual(["A:M", free, held, "D:Q"]);
    finish.resolve();
    expect((await first).stopReason).toBe("stop");
    expect((await second).stopReason).toBe("stop");
    expect(sent).toEqual(["A:M", free, held, "D:Q", sibling]);
  });
}
