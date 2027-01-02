import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeEventFrame, framesToChunkedResponse } from "./eventstream-fixture";
import { model, throttled, useKiro } from "./omp-fixture";

const { clock } = useKiro();
const message = "Too many requests, please wait before trying again.";
const partial = "x".repeat(64 * 1024 + 1);

for (const [kind, reason] of [
  ["http", "UNLISTED_SERVER_BACKPRESSURE"],
  ["no-reason", undefined],
  ["late-stream", "UNLISTED_STREAM_THROTTLE"],
] as const) {
  test(`${kind} 429 preserves the server's error details without replay`, async () => {
    let sends = 0;
    let waits = 0;
    clock.providerRetryWait = async () => { waits++; };
    const fetch = Object.assign(async () => {
      sends++;
      if (kind === "late-stream") return framesToChunkedResponse([
        encodeEventFrame("assistantResponseEvent", { content: partial }),
        encodeEventFrame("throttlingException", { reason, message }, "exception"),
      ]);
      const headers = { "retry-after": "120" };
      return reason ? throttled(headers, reason) : Response.json({ __type: "ThrottlingException", message }, { status: 429, headers });
    }, { preconnect: globalThis.fetch.preconnect });
    const result = await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {
      apiKey: `ksk_reason-${kind}`, maxRetryDelayMs: 60_000, fetch,
    }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorStatus).toBe(429);
    expect(result.errorMessage).toContain(message);
    if (reason) expect(result.errorMessage).toContain(reason);
    else expect(result.errorMessage).toBe(`Kiro HTTP 429 ThrottlingException: ${message} retry-after-ms=120000`);
    if (kind === "late-stream") expect(result.content).toEqual([{ type: "text", text: partial }]);
    else expect(result.errorMessage).toContain("retry-after-ms=120000");
    expect(sends).toBe(1);
    expect(waits).toBe(0);
  });
}
