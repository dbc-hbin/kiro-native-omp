import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { UsageAmount, UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { parsePositiveTimestamp, usageStatus } from "@oh-my-pi/pi-ai/usage/shared";
import { credential, record } from "./stream";

const PROVIDER = "kiro-native";
const TARGET = "AmazonCodeWhispererService.GetUsageLimits";

function finite(...values: unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === "number" && Number.isFinite(value));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

// Absent counters are omitted: the usage wire schema rejects explicit undefined keys.
function creditAmount(used: number | undefined, limit: number | undefined): UsageAmount {
  if (used === undefined) return { unit: "credits" };
  if (limit === undefined || limit <= 0) return { used, unit: "credits" };
  const usedFraction = used / limit;
  return { used, limit, remaining: Math.max(0, limit - used), usedFraction,
    remainingFraction: Math.max(0, 1 - usedFraction), unit: "credits" };
}

// The same CodeWhisperer call Kiro CLI makes for its own /usage report.
async function fetchKiroUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
  const raw = params.credential.type === "oauth" ? params.credential.accessToken : params.credential.apiKey;
  if (!raw) return null;
  const auth = credential(raw);
  const url = new URL(`https://q.${auth.region}.amazonaws.com/`);
  url.searchParams.set("origin", "KIRO_CLI");
  url.searchParams.set("resourceType", "AGENTIC_REQUEST");
  url.searchParams.set("isEmailRequired", "true");
  const response = await ctx.fetch(url, {
    method: "POST",
    redirect: "error",
    signal: params.signal,
    headers: {
      authorization: `Bearer ${auth.token}`,
      "content-type": "application/x-amz-json-1.0",
      accept: "application/json",
      "x-amz-target": TARGET,
    },
    body: JSON.stringify(auth.profileArn ? { profileArn: auth.profileArn } : {}),
  });
  if (response.status === 401 || response.status === 403) {
    throw new ProviderHttpError(`Kiro usage endpoint returned HTTP ${response.status}`, response.status);
  }
  if (!response.ok) {
    ctx.logger?.warn("Kiro usage fetch failed", { status: response.status });
    return null;
  }
  const body = record(await response.json());
  const breakdowns = Array.isArray(body?.usageBreakdownList) ? body.usageBreakdownList.map(record) : [];
  const credit = breakdowns.find(entry => entry?.resourceType === "CREDIT");
  if (!body || !credit) return null;

  const user = record(body.userInfo);
  const accountId = text(user?.userId);
  const email = text(user?.email);
  const resetsAt = parsePositiveTimestamp(credit.nextDateReset ?? body.nextDateReset);
  const overageEnabled = record(body.overageConfiguration)?.overageStatus === "ENABLED";
  const window = { id: "monthly", label: "Monthly", ...(resetsAt !== undefined ? { resetsAt } : {}) };
  const scope = { provider: PROVIDER, ...(accountId ? { accountId } : {}), windowId: "monthly" };

  const used = finite(credit.currentUsageWithPrecision, credit.currentUsage);
  const limit = finite(credit.usageLimitWithPrecision, credit.usageLimit);
  const planAmount = creditAmount(used, limit);
  const limits: UsageLimit[] = [{
    id: `${PROVIDER}:credits`,
    label: "Credits",
    scope,
    window,
    amount: planAmount,
    // Spending past the plan is allowed while overage is enabled.
    status: overageEnabled && planAmount.usedFraction !== undefined && planAmount.usedFraction >= 1
      ? "ok" : usageStatus(planAmount.usedFraction),
  }];

  if (overageEnabled) {
    const overageAmount = creditAmount(
      finite(credit.currentOveragesWithPrecision, credit.currentOverages),
      finite(credit.overageCapWithPrecision, credit.overageCap),
    );
    limits.push({
      id: `${PROVIDER}:overage`,
      label: "Overage credits",
      scope: { ...scope, windowId: "monthly-overage" },
      window,
      amount: overageAmount,
      status: usageStatus(overageAmount.usedFraction),
    });
  }

  const subscription = record(body.subscriptionInfo);
  return {
    provider: PROVIDER,
    fetchedAt: Date.now(),
    limits,
    metadata: {
      ...(accountId ? { accountId } : {}),
      ...(email ? { email } : {}),
      ...(text(subscription?.subscriptionTitle) ? { planType: subscription!.subscriptionTitle } : {}),
    },
    raw: body,
  };
}

export const kiroUsageProvider: UsageProvider = {
  id: PROVIDER,
  fetchUsage: fetchKiroUsage,
  validatesCredentials: true,
};
