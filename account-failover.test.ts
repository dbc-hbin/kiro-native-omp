import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { classifyMessage, Flag, is } from "@oh-my-pi/pi-ai/error";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { credential, model, throttled, useKiro } from "./omp-fixture";

const { accountFixture, clock } = useKiro();
const success = () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
const streamThrottle = () => encodeEventFrame("throttlingException", {
  reason: "USER_REQUEST_RATE_EXCEEDED", message: "Too many requests",
}, "exception");

// Gates use numeric row IDs across stores. Reserve the contract suite's IDs, then a fresh pair per test.
let reserved = 3;
async function withPair(sessionId: string, check: (pair: ReturnType<typeof requests>) => Promise<void>) {
  const fixture = await accountFixture([]);
  try {
    const padding = Array.from({ length: reserved }, (_, i) => credential(`padding-${i}`));
    reserved += 2;
    await fixture.store.replaceAuthCredentials("other", padding);
    await fixture.store.replaceAuthCredentials(model.provider, [credential("A"), credential("B")]);
    await fixture.auth.credentials.reload();
    await fixture.emit("session_start", sessionId);
    await check(requests(fixture, sessionId));
  } finally {
    fixture.store.close();
  }
}

function requests(fixture: Awaited<ReturnType<typeof accountFixture>>, sessionId: string) {
  const { auth, store } = fixture;
  const [a, b] = auth.oauth.accounts(model.provider, sessionId);
  const sent: Array<string | null> = [];
  const waits: number[] = [];
  clock.providerRetryWait = async ms => { waits.push(ms); };
  const run = (...responses: Array<() => Response>) => {
    const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      const next = responses.shift();
      if (!next) throw new Error("Unexpected extra Kiro request");
      return next();
    }, { preconnect: globalThis.fetch.preconnect });
    return streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
      sessionId, apiKey: auth.keys.resolver(model.provider, { sessionId, modelId: model.id }), fetch: fetchImpl,
    }).result();
  };
  const activeIds = () => store.listAuthCredentials(model.provider).map(row => row.id);
  return { fixture, a: a.credentialId, b: b.credentialId, sent, waits, run, activeIds };
}

for (const [name, reject, retryAfterMs] of [
  ["HTTP rate limit", () => throttled({ "retry-after": "17" }), 17_000],
  ["HTTP throttle without a reason", () => Response.json({
    __type: "com.amazon.kiro.runtimeservice#ThrottlingException", message: "Too many requests",
  }, { status: 429 }), undefined],
  ["pre-output exception", () => framesToChunkedResponse([streamThrottle()]), undefined],
] as const) {
  const sessionId = `failover-${name}`;
  test(`${name} switches immediately and keeps the replacement OAuth account`, () =>
    withPair(sessionId, async ({ fixture, a, b, sent, waits, run, activeIds }) => {
      const before = Date.now();
      const result = await run(reject, success);
      const after = Date.now();
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([{ type: "text", text: "OK" }]);
      expect(result.credentialId).toBe(b);
      expect(sent).toEqual(["Bearer token-A", "Bearer token-B"]);
      expect(waits).toEqual([]);
      expect(activeIds()).toEqual([a, b]);
      if (retryAfterMs !== undefined) {
        const blocks = fixture.auth.limits.credentialBlocks(model.provider, sessionId, model.id);
        const block = blocks.find(row => row.credentialId === a);
        expect(block?.providerTimed).toBe(true);
        expect(block?.blockedUntilMs).toBeGreaterThanOrEqual(before + retryAfterMs);
        expect(block?.blockedUntilMs).toBeLessThanOrEqual(after + retryAfterMs);
      }
      await fixture.emit("input", sessionId);
      expect(fixture.auth.sessions.sticky?.(model.provider, sessionId)?.credentialId).toBe(b);
      expect((await run(success)).credentialId).toBe(b);
      expect(sent).toEqual(["Bearer token-A", "Bearer token-B", "Bearer token-B"]);
    }));
}

for (const sessionId of ["manual-pin", "blocked-sibling"]) {
  test(`${sessionId} backs off on the original account instead of switching`, () =>
    withPair(sessionId, async ({ fixture, a, b, sent, waits, run }) => {
      const { auth } = fixture;
      if (sessionId === "manual-pin") {
        auth.sessions.pin(model.provider, sessionId, a);
      } else {
        await auth.limits.markReached(model.provider, sessionId, { credentialId: b, modelId: model.id });
      }
      const result = await run(() => throttled(), success);
      expect(result.stopReason).toBe("stop");
      expect(result.credentialId).toBe(a);
      expect(sent).toEqual(["Bearer token-A", "Bearer token-A"]);
      expect(waits).toHaveLength(1);
    }));
}

for (const [name, frame] of [
  ["partial", encodeEventFrame("assistantResponseEvent", { content: "Partial" })],
  ["metered", encodeEventFrame("meteringEvent", { unit: "credit", usage: 0.25 })],
] as const) {
  test(`a throttle after a ${name} response never replays on another account`, () =>
    withPair(`stream-${name}`, async ({ a, sent, run }) => {
      const result = await run(() => framesToChunkedResponse([frame, streamThrottle()]));
      expect(result.stopReason).toBe("error");
      expect(result.errorStatus).toBe(429);
      expect(is(classifyMessage(result), Flag.UsageLimit)).toBe(false);
      expect(result.credentialId).toBe(a);
      expect(sent).toEqual(["Bearer token-A"]);
      if (name === "partial") expect(result.content).toEqual([{ type: "text", text: "Partial" }]);
      else expect(result.usage.credits?.cost).toBe(0.25);
    }));
}

test("two throttled accounts exhaust the last account's retries without cycling or disabling either login", () =>
  withPair("all-throttled", async ({ a, b, sent, waits, run, activeIds }) => {
    const result = await run(() => throttled({ "retry-after": "17" }), ...Array(5).fill(throttled));
    expect(result.stopReason).toBe("error");
    expect(result.errorStatus).toBe(429);
    expect(result.errorMessage).toContain("USER_REQUEST_RATE_EXCEEDED");
    expect(is(classifyMessage(result), Flag.UsageLimit)).toBe(false);
    expect(result.credentialId).toBe(b);
    expect(sent).toEqual(["Bearer token-A", ...Array(5).fill("Bearer token-B")]);
    expect(waits).toHaveLength(4);
    expect(activeIds()).toEqual([a, b]);
  }));
