import { clearTimeout, setTimeout } from "node:timers";
import { type RetryWaitHook, waitForRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";

const MAX_CONCURRENT = 2;
const MIN_INTERVAL_MS = 250;
const RECOVERY_INTERVAL_MS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;
type Account = number | string;
type Scope = "account" | "model";

export interface Admission {
  throttle(scope: Scope, retryAfterMs: number | undefined): number;
  succeed(): void;
  release(): void;
}

interface Cooldown {
  readonly until: number;
  readonly failures: number;
  phase: "pending" | "waiting" | "ready" | "probing";
}

interface Lane {
  readonly key: Account;
  readonly scope: Scope;
  active: number;
  queued: number;
  interval: number;
  nextSend: number;
  timer?: NodeJS.Timeout;
  cooldown?: Cooldown;
}

interface Waiter {
  readonly account: Lane;
  readonly model: Lane;
  readonly retryWait?: RetryWaitHook;
  readonly resolve: (slot: Admission) => void;
  readonly reject: (error: unknown) => void;
}

const lanes = { account: new Map<Account, Lane>(), model: new Map<Account, Lane>() };
const queue = new Set<Waiter>();

function enqueue(scope: Scope, key: Account): Lane {
  let lane = lanes[scope].get(key);
  if (!lane) {
    const interval = scope === "account" ? MIN_INTERVAL_MS : 0;
    lane = { key, scope, interval, active: 0, queued: 0, nextSend: 0 };
    lanes[scope].set(key, lane);
  }
  if (!lane.queued && lane.timer) {
    clearTimeout(lane.timer);
    lane.timer = undefined;
  }
  lane.queued++;
  return lane;
}

function idle(lane: Lane): void {
  if (lane.active || lane.queued || lane.cooldown?.phase === "waiting") return;
  clearTimeout(lane.timer);
  const expires = lane.cooldown ? lane.cooldown.until + 60_000 : lane.nextSend;
  const remaining = expires - Date.now();
  if (remaining <= 0) lanes[lane.scope].delete(lane.key);
  else lane.timer = setTimeout(idle, Math.min(remaining, MAX_TIMER_MS), lane).unref();
}

function rejectWaiter(waiter: Waiter, error: unknown): void {
  if (!queue.delete(waiter)) return;
  waiter.account.queued--;
  waiter.model.queued--;
  idle(waiter.account);
  idle(waiter.model);
  waiter.reject(error);
}

// No slot is reserved while waiting for either scope. A wait belongs to the
// lane, not the first caller, whose cancellation must not release its siblings.
function ready(lane: Lane, waiter: Waiter, now: number): boolean {
  if (lane.scope === "account" && lane.active >= MAX_CONCURRENT) return false;
  const cooldown = lane.cooldown;
  if (cooldown && (lane.active || cooldown.phase === "waiting")) return false;
  const delay = cooldown?.phase === "pending" ? cooldown.until - now : 0;
  if (cooldown && delay > 0 && delay <= MAX_TIMER_MS && waiter.retryWait) {
    cooldown.phase = "waiting";
    void waitForRetry(waiter.retryWait, delay).then(() => {
      cooldown.phase = "ready";
      idle(lane);
      dispatch();
    }, error => {
      cooldown.phase = "pending";
      for (const queued of queue) if (queued[lane.scope] === lane) rejectWaiter(queued, error);
      idle(lane);
      dispatch();
    });
    return false;
  }
  const remaining = Math.max(delay, lane.nextSend - now);
  if (remaining <= 0) return true;
  lane.timer ??= setTimeout(() => {
    lane.timer = undefined;
    dispatch();
  }, Math.min(remaining, MAX_TIMER_MS));
  return false;
}

function reserve(lane: Lane, now: number): Cooldown | undefined {
  lane.queued--;
  lane.active++;
  lane.nextSend = now + lane.interval;
  if (lane.cooldown) lane.cooldown.phase = "probing";
  return lane.cooldown;
}

function recover(lane: Lane, probe: Cooldown | undefined): void {
  if (lane.cooldown !== probe) return;
  if (probe) {
    lane.cooldown = undefined;
    lane.interval = RECOVERY_INTERVAL_MS;
    lane.nextSend = Date.now() + lane.interval;
  } else if (lane.interval > (lane.scope === "account" ? MIN_INTERVAL_MS : 0)) {
    const lastSend = lane.nextSend - lane.interval;
    lane.interval = lane.interval > MIN_INTERVAL_MS ? lane.interval / 2 : 0;
    lane.nextSend = lastSend + lane.interval;
  }
}

function release(lane: Lane): void {
  if (lane.cooldown?.phase === "probing") lane.cooldown.phase = "ready";
  lane.active--;
  idle(lane);
}

function dispatch(): void {
  for (const waiter of queue) {
    const { account, model } = waiter;
    const now = Date.now();
    if (!ready(model, waiter, now) || !ready(account, waiter, now)) continue;
    queue.delete(waiter);
    const accountProbe = reserve(account, now);
    const modelProbe = reserve(model, now);
    waiter.resolve({
      throttle(scope, retryAfterMs) {
        const lane = waiter[scope];
        const current = lane.cooldown;
        const probe = scope === "account" ? accountProbe : modelProbe;
        // Overlapping rejects share one step and can only extend the deadline.
        const failures = probe ? probe.failures + 1 : current?.failures ?? 1;
        const ceiling = 2_000 * 2 ** Math.min(failures - 1, 4);
        const delay = retryAfterMs ?? Math.round(ceiling * (0.5 + Math.random() / 2));
        const at = Date.now();
        const until = Math.max(probe ? 0 : current?.until ?? 0, at + delay);
        lane.cooldown = { until, failures, phase: "pending" };
        return until - at;
      },
      succeed() {
        recover(account, accountProbe);
        recover(model, modelProbe);
      },
      release() {
        release(account);
        release(model);
        dispatch();
      },
    });
  }
}

export function isCoolingDown(credentialId: number): boolean {
  const cooldown = lanes.account.get(credentialId)?.cooldown;
  return cooldown !== undefined && (cooldown.phase === "probing" || cooldown.until > Date.now());
}

export async function acquire(account: Account, modelId: string, options: {
  readonly signal?: AbortSignal;
  readonly retryWait?: RetryWaitHook;
}): Promise<Admission> {
  const { signal, retryWait } = options;
  signal?.throwIfAborted();
  const waiter = { ...Promise.withResolvers<Admission>(), account: enqueue("account", account), model: enqueue("model", modelId), retryWait };
  const abort = () => rejectWaiter(waiter, signal?.reason);
  queue.add(waiter);
  signal?.addEventListener("abort", abort, { once: true });
  dispatch();
  try {
    return await waiter.promise;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
