import { waitForRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";

const MAX_CONCURRENT = 4;
type Account = number | string;

export interface Admission {
  succeed(): void;
  release(): void;
}

interface Waiter {
  readonly resolve: (slot: Admission) => void;
  readonly reject: (error: unknown) => void;
}

interface Cooldown {
  readonly until: number;
  phase: "waiting" | "ready" | "probing";
}

interface Gate {
  readonly account: Account;
  readonly queue: Set<Waiter>;
  active: number;
  cooldown?: Cooldown;
}

const gates = new Map<Account, Gate>();

function dispatch(gate: Gate): void {
  const cooldown = gate.cooldown;
  if (cooldown && cooldown.phase !== "ready") return;
  if (!gate.active && !gate.queue.size) {
    gates.delete(gate.account);
    return;
  }
  for (const waiter of gate.queue) {
    if (gate.active >= MAX_CONCURRENT) break;
    gate.queue.delete(waiter);
    gate.active++;
    if (cooldown) cooldown.phase = "probing";
    waiter.resolve({
      succeed() {
        // A late success from before the 429 cannot clear a newer cooldown.
        if (cooldown && gate.cooldown === cooldown) {
          gate.cooldown = undefined;
          dispatch(gate);
        }
      },
      release() {
        if (cooldown && gate.cooldown === cooldown) cooldown.phase = "ready";
        gate.active--;
        dispatch(gate);
      },
    });
    if (cooldown) break;
  }
}

export function isCoolingDown(credentialId: number): boolean {
  return gates.get(credentialId)?.cooldown !== undefined;
}

export async function acquire(account: Account, signal?: AbortSignal): Promise<Admission> {
  signal?.throwIfAborted();
  const gate = gates.get(account) ?? { account, active: 0, queue: new Set<Waiter>() };
  gates.set(account, gate);
  const waiter = Promise.withResolvers<Admission>();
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

// A shared wait outlives any single caller. Each caller can still abort its
// own queue entry. Concurrent 429s can only extend the account's deadline.
export function beginCooldown(account: Account, delayMs: number, retryWait: Parameters<typeof waitForRetry>[0]): void {
  const gate = gates.get(account);
  if (!gate) return;
  const until = Date.now() + delayMs;
  if (gate.cooldown?.phase === "waiting" && gate.cooldown.until >= until) return;
  const cooldown: Cooldown = { until, phase: "waiting" };
  gate.cooldown = cooldown;
  void waitForRetry(retryWait, delayMs).then(() => {
    if (gate.cooldown !== cooldown) return;
    cooldown.phase = "ready";
    dispatch(gate);
  }, error => {
    if (gate.cooldown !== cooldown) return;
    gate.cooldown = undefined;
    for (const waiter of gate.queue) waiter.reject(error);
    gate.queue.clear();
    dispatch(gate);
  });
}
