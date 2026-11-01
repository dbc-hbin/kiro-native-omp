import { expect, test } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { usageReportSchema } from "@oh-my-pi/pi-ai/usage";
import { kiroUsageProvider } from "./usage";

const envelope = JSON.stringify({ version: 1, token: "access", apiRegion: "eu-central-1", profileArn: "arn:aws:codewhisperer:eu-central-1:1:profile/P" });

function fetchReturning(status: number, body: unknown, seen: Array<{ url: string; init?: RequestInit }> = []) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: url.toString(), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const params = { provider: "kiro-native", credential: { type: "oauth" as const, accessToken: envelope } };

test("maps GetUsageLimits credits and enabled overage into a schema-valid report", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const report = await kiroUsageProvider.fetchUsage(params, { fetch: fetchReturning(200, {
    nextDateReset: 1796083200,
    overageConfiguration: { overageStatus: "ENABLED" },
    subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
    userInfo: { userId: "user-1", email: "a@example.com" },
    usageBreakdownList: [
      { resourceType: "OTHER", currentUsage: 1, usageLimit: 1 },
      { resourceType: "CREDIT", currentUsage: 1000, currentUsageWithPrecision: 1000.5, usageLimit: 1000,
        usageLimitWithPrecision: 1000, currentOveragesWithPrecision: 25, overageCapWithPrecision: 100 },
    ],
  }, seen) });

  expect(seen[0]!.url).toStartWith("https://q.eu-central-1.amazonaws.com/?");
  expect(new Headers(seen[0]!.init?.headers).get("authorization")).toBe("Bearer access");
  expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ profileArn: "arn:aws:codewhisperer:eu-central-1:1:profile/P" });
  expect(report).not.toBeNull();
  expect(usageReportSchema(report)).toEqual(report!);
  expect(report!.metadata).toEqual({ accountId: "user-1", email: "a@example.com", planType: "KIRO PRO" });
  const [plan, overage] = report!.limits;
  expect(plan!.amount).toMatchObject({ used: 1000.5, limit: 1000, remaining: 0, unit: "credits" });
  // Overage keeps the account usable past its plan, so the plan line is not exhausted.
  expect(plan!.status).toBe("ok");
  expect(plan!.window?.resetsAt).toBe(1796083200_000);
  expect(overage!.amount).toMatchObject({ used: 25, limit: 100, usedFraction: 0.25 });
});

test("reports an exhausted plan without overage and rejects revoked tokens", async () => {
  const report = await kiroUsageProvider.fetchUsage(params, { fetch: fetchReturning(200, {
    overageConfiguration: { overageStatus: "DISABLED" },
    usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 50, usageLimit: 50 }],
  }) });
  expect(report!.limits).toHaveLength(1);
  expect(report!.limits[0]!.status).toBe("exhausted");

  const denied = kiroUsageProvider.fetchUsage(params, { fetch: fetchReturning(403, { message: "invalid" }) });
  await expect(denied).rejects.toBeInstanceOf(ProviderHttpError);
  expect(await kiroUsageProvider.fetchUsage(params, { fetch: fetchReturning(500, {}) })).toBeNull();
});
