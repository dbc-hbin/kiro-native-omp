import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { model, throttled, useKiro } from "./omp-fixture";

const { clock } = useKiro();
const CAPACITY = "INSUFFICIENT_MODEL_CAPACITY";
const message = "Model capacity exhausted";
const OK = () => framesToChunkedResponse([encodeEventFrame("assistantResponseEvent", { content: "OK" })]);
const streamCapacity = (...prefix: readonly Uint8Array[]) => framesToChunkedResponse([
  ...prefix, encodeEventFrame("throttlingException", { reason: CAPACITY, message }, "exception"),
]);
const httpCapacity = (headers: Record<string, string> = {}) => throttled(headers, CAPACITY);
const bands = [[1_000, 2_000], [2_000, 4_000], [4_000, 8_000], [8_000, 16_000]] as const;

let fixtureId = 0;
function runWith(respond: (attempt: number) => Response, maxRetryDelayMs = 60_000) {
  const id = ++fixtureId;
  const sentAt: number[] = [];
  const waits: Array<{ delayMs: number; startedAt: number }> = [];
  clock.providerRetryWait = async delayMs => { waits.push({ delayMs, startedAt: Date.now() }); };
  const fetchImpl = Object.assign(async () => {
    sentAt.push(Date.now());
    return respond(sentAt.length);
  }, { preconnect: globalThis.fetch.preconnect });
  const result = streamSimple({ ...model, id: `capacity-model-${id}` }, {
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
  }, {
    apiKey: `ksk_capacity-account-${id}`, maxRetryDelayMs, fetch: fetchImpl,
  }).result();
  return { result, sentAt, waits };
}

function expectBands(
  waits: ReadonlyArray<{ delayMs: number; startedAt: number }>,
  sentAt: readonly number[],
  count: number,
) {
  expect(waits).toHaveLength(count);
  waits.forEach(({ delayMs, startedAt }, index) => {
    const [minimum, maximum] = bands[index];
    expect(delayMs).toBeLessThanOrEqual(maximum);
    expect(startedAt + delayMs).toBeGreaterThanOrEqual(sentAt[index] + minimum);
  });
}

for (const kind of ["http", "stream", "mixed"] as const) {
  test(`repeated ${kind} capacity errors use one retry owner and at most five sends`, async () => {
    const { result, sentAt, waits } = runWith(attempt =>
      kind === "http" || (kind === "mixed" && attempt % 2 === 1) ? httpCapacity() : streamCapacity());
    const answer = await result;
    expect(answer.stopReason).toBe("error");
    expect(answer.errorStatus).toBe(429);
    expect(answer.errorMessage).toContain(CAPACITY);
    expect(sentAt).toHaveLength(5);
    expectBands(waits, sentAt, 4);
  });
}

test("capacity recovers after two failures with jittered waits", async () => {
  const { result, sentAt, waits } = runWith(attempt =>
    attempt === 1 ? httpCapacity() : attempt === 2 ? streamCapacity() : OK());
  const answer = await result;
  expect(answer.stopReason).toBe("stop");
  expect(answer.content).toEqual([{ type: "text", text: "OK" }]);
  expect(sentAt).toHaveLength(3);
  expectBands(waits, sentAt, 2);
});

test("a capacity Retry-After replaces the jittered wait", async () => {
  const { result, sentAt, waits } = runWith(attempt =>
    attempt === 1 ? httpCapacity({ "retry-after": "17" }) : OK());
  const answer = await result;
  expect(answer.stopReason).toBe("stop");
  expect(sentAt).toHaveLength(2);
  expect(waits).toHaveLength(1);
  const [{ delayMs, startedAt }] = waits;
  expect(delayMs).toBeLessThanOrEqual(17_000);
  expect(startedAt + delayMs).toBeGreaterThanOrEqual(sentAt[0] + 17_000);
});

test("an over-cap Retry-After reports the original capacity reason and status without replay", async () => {
  const { result, sentAt, waits } = runWith(() => httpCapacity({ "retry-after": "120" }));
  const answer = await result;
  expect(answer.stopReason).toBe("error");
  expect(answer.errorStatus).toBe(429);
  expect(answer.errorMessage).toContain(CAPACITY);
  expect(sentAt).toHaveLength(1);
  expect(waits).toHaveLength(0);
});

for (const [kind, frame] of [
  ["visible", encodeEventFrame("assistantResponseEvent", { content: "Partial" })],
  ["metered", encodeEventFrame("meteringEvent", { unit: "credit", usage: 0.25 })],
] as const) {
  test(`capacity after ${kind} output is never replayed`, async () => {
    const { result, sentAt, waits } = runWith(attempt =>
      attempt === 1 ? streamCapacity(frame) : OK());
    const answer = await result;
    expect(answer.stopReason).toBe("error");
    expect(answer.errorStatus).toBe(429);
    expect(answer.errorMessage).toContain(CAPACITY);
    expect(sentAt).toHaveLength(1);
    expect(waits).toHaveLength(0);
    if (kind === "visible") expect(answer.content).toEqual([{ type: "text", text: "Partial" }]);
    else expect(answer.usage.credits?.cost).toBe(0.25);
  });
}