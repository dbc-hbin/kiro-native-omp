export interface KiroLogger {
  debug(message: string, fields: Record<string, unknown>): void;
}

interface Trace {
  readonly id: number;
  readonly model: string;
  readonly sessionId?: string;
  readonly account: string;
}

interface Throttle {
  readonly event: "retry" | "handoff" | "stop";
  readonly scope: "account" | "model";
  readonly attempt: number;
  readonly reason?: string;
  readonly delayMs?: number;
  readonly retryAfterMs?: number;
}

export type StartTrace = (
  key: object,
  model: string,
  source: { readonly sessionId?: string; readonly credentialId?: number },
) => {
  sent(): void;
  throttle(details: Throttle): void;
  finish(attempt: number, outcome: "success" | "error" | "aborted"): void;
};

const aliases = new Map<number, string>();
let sequence = 0;

function accountTag(credentialId?: number): string {
  if (credentialId === undefined) return "fixed";
  const tag = aliases.get(credentialId) ?? `oauth-${aliases.size + 1}`;
  aliases.set(credentialId, tag);
  return tag;
}

// OMP invokes the provider again for a replacement credential. Its retry
// observer belongs to the logical request and is shared across auth attempts.
export function diagnostics(logger: KiroLogger): StartTrace {
  const handoffs = new WeakMap<object, Trace>();
  return (key, model, source) => {
    let trace: Trace | undefined;
    const write = (active: Trace, fields: Record<string, unknown>) => {
      logger.debug("Kiro throttle", { trace: active.id, model, account: active.account, ...fields });
    };
    return {
      sent() {
        const previous = handoffs.get(key);
        if (!previous || previous.model !== model || previous.sessionId !== source.sessionId) return;
        handoffs.delete(key);
        const account = accountTag(source.credentialId);
        trace = { ...previous, account };
        if (previous.account !== account) write(trace, { event: "switched", from: previous.account, attempt: 1 });
      },
      throttle(details: Throttle) {
        trace ??= { id: ++sequence, model, sessionId: source.sessionId, account: accountTag(source.credentialId) };
        const reason = details.reason;
        write(trace, { ...details, reason: reason && /^[A-Z][A-Z0-9_]{0,95}$/.test(reason) ? reason : "UNKNOWN" });
        if (details.event === "handoff") handoffs.set(key, trace);
      },
      finish(attempt: number, outcome: "success" | "error" | "aborted") {
        if (trace && handoffs.get(key) !== trace) write(trace, { event: "result", attempt, outcome });
      },
    };
  };
}
