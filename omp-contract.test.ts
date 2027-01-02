import { expect, test } from "bun:test";
import { type Context, streamSimple } from "@oh-my-pi/pi-ai";
import { classifyMessage, Flag, is } from "@oh-my-pi/pi-ai/error";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { authStorage, credential, model, throttled, useKiro } from "./omp-fixture";

const { accountFixture, clock } = useKiro();

test("new Kiro sessions rotate accounts while turns, switches and resumes retain their bearer", async () => {
  const fixture = await accountFixture(["A", "B", "C"]);
  try {
    const observed: Array<string | null> = [];
    for (const session of ["one", "two", "one", "three", "two", "four"]) {
      await fixture.emit("session_start", session);
      await fixture.emit("input", session);
      const apiKey = await fixture.key(session);
      const fetchImpl = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
        observed.push(new Headers(init?.headers).get("authorization"));
        return framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
      }, { preconnect: globalThis.fetch.preconnect });
      const result = await streamSimple(model, {
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      }, { apiKey, fetch: fetchImpl }).result();
      expect(result.stopReason).toBe("stop");
    }
    expect(observed).toEqual(["Bearer token-A", "Bearer token-B", "Bearer token-A",
      "Bearer token-C", "Bearer token-B", "Bearer token-A"]);

    const resumed = authStorage(fixture.store);
    await resumed.credentials.reload();
    await fixture.emit("session_switch", "two", { storage: resumed });
    expect(await fixture.token("two", resumed)).toBe("token-B");
    const accountC = resumed.oauth.accounts(model.provider).find(account => account.accountId === "C");
    if (!accountC) throw new Error("Missing account C");
    resumed.sessions.pin(model.provider, "manual", accountC.credentialId);
    await fixture.emit("session_start", "manual", { storage: resumed });
    expect(await fixture.token("manual", resumed)).toBe("token-C");
    resumed.sessions.inherit("two", "branch");
    await fixture.emit("session_branch", "branch", { storage: resumed });
    expect(await fixture.token("branch", resumed)).toBe("token-B");
  } finally {
    fixture.store.close();
  }
});

test("overlapping lifecycle events allocate a session only once", async () => {
  const fixture = await accountFixture(["A", "B", "C"]);
  try {
    await Promise.all([
      fixture.emit("session_start", "one"),
      fixture.emit("input", "one"),
      fixture.emit("session_start", "two"),
    ]);
    expect(await fixture.token("one")).toBe("token-A");
    expect(await fixture.token("two")).toBe("token-B");
    await fixture.emit("session_branch", "three");
    expect(await fixture.token("three")).toBe("token-C");
  } finally {
    fixture.store.close();
  }
});

test("model cycling authenticates the preassigned account before changing the selected provider", async () => {
  const fixture = await accountFixture(["A", "B", "C"]);
  try {
    const selectedModel = { ...model, provider: "other" };
    const observed: string[] = [];
    for (const session of ["one", "two", "three", "four"]) {
      await fixture.emit("session_start", session, { selectedModel });
      // OMP cycle_model resolves the candidate key before updating ctx.model.
      const token = await fixture.token(session);
      observed.push(token);
      await fixture.emit("input", session);
      expect(await fixture.token(session)).toBe(token);
    }
    expect(observed).toEqual(["token-A", "token-B", "token-C", "token-A"]);
  } finally {
    fixture.store.close();
  }
});

test("late login and model switching bind on input without consuming accounts for other providers", async () => {
  const fixture = await accountFixture([]);
  try {
    await fixture.emit("session_start", "late");
    await fixture.auth.credentials.upsert(model.provider, credential("A"));
    await fixture.auth.credentials.upsert(model.provider, credential("B"));
    await fixture.emit("input", "other", { selectedModel: { ...model, provider: "other" } });
    await fixture.emit("input", "late");
    expect(await fixture.token("late")).toBe("token-A");
    await fixture.emit("input", "other");
    expect(await fixture.token("other")).toBe("token-B");

    fixture.auth.keys.setRuntime(model.provider, "ksk_explicit-key");
    await fixture.emit("input", "override");
    expect(await fixture.auth.keys.get(model.provider, "override")).toBe("ksk_explicit-key");
    expect(fixture.auth.oauth.accounts(model.provider, "override").some(account => account.active)).toBe(false);
  } finally {
    fixture.store.close();
  }
});

test("monthly quota exhaustion rotates the bearer and retains the replacement account", async () => {
  clock.providerRetryWait = async () => { throw new Error("Monthly quota must rotate without throttle waits"); };
  for (const exhausted of [
    () => throttled({}, "MONTHLY_REQUEST_COUNT"),
    () => framesToChunkedResponse([encodeEventFrame("throttlingException", {
      reason: "MONTHLY_REQUEST_COUNT", message: "Too many requests, please wait before trying again.",
    }, "exception")]),
  ]) {
    const fixture = await accountFixture(["A", "B"]);
    try {
      await fixture.emit("session_start", "quota");
      const sent: Array<string | null> = [];
      const bodies: Array<{ conversationState: { currentMessage: unknown } }> = [];
      const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const bearer = new Headers(init?.headers).get("authorization");
        sent.push(bearer);
        bodies.push(JSON.parse(String(init?.body)));
        return bearer === "Bearer token-A" ? exhausted()
          : framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
      }, { preconnect: globalThis.fetch.preconnect });
      const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
      const options = {
        apiKey: fixture.auth.keys.resolver(model.provider, { sessionId: "quota", modelId: model.id }),
        fetch: fetchImpl,
      };
      const result = await streamSimple(model, context, options).result();
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([{ type: "text", text: "OK" }]);
      expect(sent).toEqual(["Bearer token-A", "Bearer token-B"]);
      const [first, second] = bodies;
      expect(second.conversationState.currentMessage).toEqual(first.conversationState.currentMessage);
      expect(await fixture.token("quota")).toBe("token-B");
      await fixture.emit("input", "quota");
      expect((await streamSimple(model, context, options).result()).stopReason).toBe("stop");
      expect(sent).toEqual(["Bearer token-A", "Bearer token-B", "Bearer token-B"]);
      expect(fixture.auth.oauth.accounts(model.provider).map(account => account.accountId)).toEqual(["A", "B"]);
    } finally {
      fixture.store.close();
    }
  }
});

test("exhausting every OAuth account stops after trying each without disabling credentials", async () => {
  const fixture = await accountFixture(["A", "B"]);
  try {
    await fixture.emit("session_start", "all-spent");
    const sent: Array<string | null> = [];
    const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return throttled({}, "MONTHLY_REQUEST_COUNT");
    }, { preconnect: globalThis.fetch.preconnect });
    clock.providerRetryWait = async () => { throw new Error("Monthly quota must not wait"); };
    const result = await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
      apiKey: fixture.auth.keys.resolver(model.provider, { sessionId: "all-spent", modelId: model.id }),
      fetch: fetchImpl,
    }).result();
    expect(result.stopReason).toBe("error");
    expect(is(classifyMessage(result), Flag.UsageLimit)).toBe(true);
    expect(result.errorMessage).toContain("MONTHLY_REQUEST_COUNT");
    expect(sent).toEqual(["Bearer token-A", "Bearer token-B"]);
    expect(fixture.auth.oauth.accounts(model.provider).map(account => account.accountId)).toEqual(["A", "B"]);
  } finally {
    fixture.store.close();
  }
});

test("transient throttling keeps a lone OAuth account and its backoff across turns until recovery", async () => {
  const fixture = await accountFixture(["A"]);
  try {
    const sessionId = "throttle";
    await fixture.emit("session_start", sessionId);
    const sent: Array<string | null> = [];
    const deadlines: number[] = [];
    let lastReject = 0;
    const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      if (sent.length === 7) return framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
      lastReject = Date.now();
      return throttled();
    }, { preconnect: globalThis.fetch.preconnect });
    clock.providerRetryWait = async ms => { deadlines.push(Date.now() + ms - lastReject); };
    const run = () => streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
      sessionId,
      apiKey: fixture.auth.keys.resolver(model.provider, { sessionId, modelId: model.id }),
      fetch: fetchImpl,
    }).result();
    const result = await run();
    expect(result.stopReason).toBe("error");
    expect(result.errorStatus).toBe(429);
    expect(result.errorMessage).toContain("USER_REQUEST_RATE_EXCEEDED");
    expect(is(classifyMessage(result), Flag.UsageLimit)).toBe(false);
    expect(sent).toEqual(Array(5).fill("Bearer token-A"));
    expect(await fixture.token(sessionId)).toBe("token-A");
    const recovered = await run();
    expect(recovered.stopReason).toBe("stop");
    expect(sent.slice(5)).toEqual(["Bearer token-A", "Bearer token-A"]);
    // Both the terminal rejection and the next failed probe are at the
    // 32-second backoff ceiling with 50–100% jitter, not the first 1–2s step.
    expect(deadlines).toHaveLength(6);
    expect(deadlines[4]).toBeGreaterThanOrEqual(16_000);
    expect(deadlines[5]).toBeGreaterThanOrEqual(16_000);
  } finally {
    fixture.store.close();
  }
});
