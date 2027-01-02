import { clearTimeout, setTimeout } from "node:timers";
import { type RetryWaitHook, waitForRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";

const MAX_CONCURRENT = 2;
const MIN_INTERVAL_MS = 250;
const RECOVERY_INTERVAL_MS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;
type Account = number | string;

export interface Admission {
  throttle(retryAfterMs: number | undefined): number;
  succeed(): void;
  release(): void;
}

interface Waiter {
  readonly retryWait?: RetryWaitHook;
  readonly resolve: (slot: Admission) => void;
  readonly reject: (error: unknown) => void;
}

interface Cooldown {
  readonly until: number;
  readonly failures: number;
  phase: "pending" | "waiting" | "ready" | "probing";
}

interface Gate {
  readonly account: Account;
  readonly queue: Set<Waiter>;
  active: number;
  interval: number;
  nextSend: number;
  timer?: NodeJS.Timeout;
  cooldown?: Cooldown;
}

const gates = new Map<Account, Gate>();

function admit(gate: Gate, probe: Cooldown | undefined): Admission {
  gate.active++;
  if (probe) probe.phase = "probing";
  gate.nextSend = Date.now() + gate.interval;
  return {
    throttle(retryAfterMs) {
      const current = gate.cooldown;
      // Overlapping rejects from the same wave share one backoff step.
      const failures = probe ? probe.failures + 1 : current?.failures ?? 1;
      const ceiling = 2_000 * 2 ** Math.min(failures - 1, 4);
      const delay = retryAfterMs ?? Math.round(ceiling * (0.5 + Math.random() / 2));
      const now = Date.now();
      const until = Math.max(probe ? 0 : current?.until ?? 0, now + delay);
      gate.cooldown = { until, failures, phase: "pending" };
      return until - now;
    },
    succeed() {
      if (gate.cooldown !== probe) return;
      gate.cooldown = undefined;
      if (probe) {
        gate.interval = RECOVERY_INTERVAL_MS;
        gate.nextSend = Date.now() + gate.interval;
      } else if (gate.interval > MIN_INTERVAL_MS) {
        const lastSend = gate.nextSend - gate.interval;
        gate.interval = Math.max(MIN_INTERVAL_MS, gate.interval / 2);
        gate.nextSend = lastSend + gate.interval;
      }
    },
    release() {
      if (probe && gate.cooldown === probe) probe.phase = "ready";
      gate.active--;
      dispatch(gate);
    },
  };
}

// A terminal 429 leaves a deadline, not a sleeping request. Only a new
// caller waits, and cancelling one waiter cannot cancel its siblings.
function waitForCooldown(gate: Gate, cooldown: Cooldown, waiter: Waiter): void {
  const delay = cooldown.until - Date.now();
  // With no custom clock, use the same cancellable timer as normal pacing.
  if (!waiter.retryWait || delay > MAX_TIMER_MS) {
    gate.timer = setTimeout(dispatch, Math.min(delay, MAX_TIMER_MS), gate);
    return;
  }
  cooldown.phase = "waiting";
  void waitForRetry(waiter.retryWait, Math.max(0, delay)).then(() => {
    cooldown.phase = "ready";
    dispatch(gate);
  }, error => {
    cooldown.phase = "pending";
    for (const waiter of gate.queue) waiter.reject(error);
    gate.queue.clear();
    dispatch(gate);
  });
}

function dispatch(gate: Gate): void {
  if (gate.timer) {
    clearTimeout(gate.timer);
    gate.timer = undefined;
  }
  const cooldown = gate.cooldown;
  const waiter = gate.queue.values().next().value;
  const now = Date.now();
  if (!waiter) {
    if (gate.active || cooldown?.phase === "waiting") return;
    // Retain a missed recovery probe briefly, but never retain idle accounts indefinitely.
    const expires = cooldown ? cooldown.until + 60_000 : gate.nextSend;
    if (expires <= now) gates.delete(gate.account);
    else gate.timer = setTimeout(dispatch, Math.min(expires - now, MAX_TIMER_MS), gate).unref();
    return;
  }
  if (gate.active >= MAX_CONCURRENT) return;
  if (cooldown) {
    // Drain old in-flight sends first: no late 429 can race the probe.
    if (gate.active || cooldown.phase === "waiting") return;
    if (cooldown.phase === "pending" && cooldown.until > now) {
      waitForCooldown(gate, cooldown, waiter);
      return;
    }
  }
  if (gate.nextSend > now) {
    gate.timer = setTimeout(dispatch, gate.nextSend - now, gate);
    return;
  }
  gate.queue.delete(waiter);
  waiter.resolve(admit(gate, cooldown));
  if (gate.queue.size && !cooldown) dispatch(gate);
}

export function isCoolingDown(credentialId: number): boolean {
  const cooldown = gates.get(credentialId)?.cooldown;
  return cooldown !== undefined && (cooldown.phase === "probing" || cooldown.until > Date.now());
}

export async function acquire(account: Account, signal?: AbortSignal, retryWait?: RetryWaitHook): Promise<Admission> {
  signal?.throwIfAborted();
  const gate = gates.get(account) ?? { account, active: 0, interval: MIN_INTERVAL_MS, nextSend: 0, queue: new Set<Waiter>() };
  gates.set(account, gate);
  const waiter = { ...Promise.withResolvers<Admission>(), retryWait };
  const abort = () => {
    if (gate.queue.delete(waiter)) {
      waiter.reject(signal?.reason);
      dispatch(gate);
    }
  };
  gate.queue.add(waiter);
  signal?.addEventListener("abort", abort, { once: true });
  dispatch(gate);
  try {
    return await waiter.promise;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
