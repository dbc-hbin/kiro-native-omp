import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { credential, model, throttled, useKiro } from "./omp-fixture";

const kiro = useKiro();
const { accountFixture, clock } = kiro;
const PROMPT = "private diagnostic prompt";
const CAPACITY = "INSUFFICIENT_MODEL_CAPACITY";
const LOG_FIELDS: Record<string, true> = {
  trace: true, model: true, account: true, event: true, scope: true, attempt: true,
  reason: true, delayMs: true, retryAfterMs: true, from: true, outcome: true,
};
let reserved = 24;

function expectClean(modelId: string, rawIds: readonly string[]) {
  const text = JSON.stringify(kiro.logs);
  for (const secret of [PROMPT, "Too many requests", "https://", "arn:aws", "Bearer ", "token-", "refresh-", ...rawIds]) {
    expect(text).not.toContain(secret);
  }
  for (const { message, fields } of kiro.logs) {
    expect(message).toBe("Kiro throttle");
    expect(fields.model).toBe(modelId);
    expect(Object.keys(fields).every(key => LOG_FIELDS[key] === true)).toBe(true);
  }
}

async function exercise(sessionId: string, responses: readonly (() => Response)[]) {
  const fixture = await accountFixture([]);
  const padding = Array.from({ length: reserved }, (_, i) => credential(`other-${i}`));
  reserved += 2;
  await fixture.store.replaceAuthCredentials("other", padding);
  const ids = ["a", "b"].map(suffix => `diag-${sessionId}-${suffix}`);
  await fixture.store.replaceAuthCredentials(model.provider, ids.map(credential));
  await fixture.auth.credentials.reload();
  const testModel = { ...model, id: `diag-${sessionId}-model` };
  await fixture.emit("session_start", sessionId, { selectedModel: testModel });
  const [a, b] = fixture.auth.oauth.accounts(model.provider, sessionId);
  const sent: string[] = [];
  const waits: number[] = [];
  const sendTimes: number[] = [];
  const queue = [...responses];
  clock.providerRetryWait = async ms => { waits.push(Date.now() + ms); };
  const fetchImpl = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    sendTimes.push(Date.now());
    sent.push(new Headers(init?.headers).get("authorization") ?? "");
    const next = queue.shift();
    if (!next) throw new Error("Unexpected extra Kiro request");
    return next();
  }, { preconnect: globalThis.fetch.preconnect });
  const result = await streamSimple(testModel, { messages: [{ role: "user", content: PROMPT, timestamp: 1 }] }, {
    sessionId, apiKey: fixture.auth.keys.resolver(testModel.provider, { sessionId, modelId: testModel.id }), fetch: fetchImpl,
  }).result();
  return { fixture, a: a.credentialId, b: b.credentialId, ids, sent, sendTimes, waits, result, testModel };
}

const events = () => kiro.logs.map(entry => entry.fields);
const ok = () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);

test("USER_REQUEST_RATE_EXCEEDED with Retry-After=9 hands off to a distinct OAuth account", async () => {
  const { fixture, b, ids, sent, waits, result, testModel } = await exercise("handoff", [
    () => throttled({ "retry-after": "9" }), ok,
  ]);
  try {
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "OK" }]);
    expect(result.credentialId).toBe(b);
    expect(sent).toEqual([`Bearer token-${ids[0]}`, `Bearer token-${ids[1]}`]);
    expect(waits).toEqual([]);
    expect(events().map(fields => fields.event)).toEqual(["handoff", "switched", "result"]);
    const [handoff, switched, finished] = events();
    expect(handoff).toMatchObject({
      event: "handoff", scope: "account", reason: "USER_REQUEST_RATE_EXCEEDED", delayMs: 9_000, retryAfterMs: 9_000,
    });
    expect(handoff.account).toMatch(/^oauth-\d+$/);
    expect(switched).toMatchObject({ event: "switched", from: handoff.account, trace: handoff.trace });
    expect(switched.account).toMatch(/^oauth-\d+$/);
    expect(switched.account).not.toBe(handoff.account);
    expect(finished).toMatchObject({ event: "result", outcome: "success", account: switched.account });
    expectClean(testModel.id, ids);
  } finally { fixture.store.close(); }
});

test("capacity retries the same model with its reason and wait, then recovers without handoff", async () => {
  const { fixture, a, ids, sent, sendTimes, waits, result, testModel } = await exercise("capacity", [
    () => throttled({ "retry-after": "3" }, CAPACITY), ok,
  ]);
  try {
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "OK" }]);
    expect(result.credentialId).toBe(a);
    expect(sent).toEqual([`Bearer token-${ids[0]}`, `Bearer token-${ids[0]}`]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(sendTimes[0] + 3_000);
    expect(events().map(fields => fields.event)).toEqual(["retry", "result"]);
    const [retry, finished] = events();
    expect(retry).toMatchObject({
      event: "retry", scope: "model", reason: CAPACITY, delayMs: 3_000, retryAfterMs: 3_000,
    });
    expect(retry.account).toMatch(/^oauth-\d+$/);
    expect(finished).toMatchObject({ event: "result", outcome: "success", account: retry.account });
    expectClean(testModel.id, ids);
  } finally { fixture.store.close(); }
});