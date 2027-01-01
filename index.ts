import { BroadcastChannel, isMainThread } from "node:worker_threads";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { isCoolingDown } from "./gate";
import { streamWithThrottle } from "./request";

interface SessionContext {
  readonly agent?: { readonly kind: "main" | "sub" };
  readonly sessionManager: {
    getSessionId(): string;
    getBranch?(): readonly { readonly type: string; readonly provider?: string }[];
  };
  readonly modelRegistry: { readonly authStorage: AuthStorage };
  readonly model?: { readonly provider: string; readonly id: string; readonly baseUrl?: string };
}

interface ExtensionApi {
  setLabel(label: string): void;
  registerProvider(id: string, config: Required<Pick<ProviderHooks, "stream">>): void;
  on(event: "session_start" | "session_switch" | "session_branch" | "session_shutdown" | "input",
    handler: (event: { readonly type: string }, ctx: SessionContext) => Promise<void>): void;
}

const PROVIDER_ID = "kiro";
const assignments = new WeakMap<AuthStorage, Map<string, Promise<void>>>();
const lastChildAccount = new WeakMap<AuthStorage, number>();
const assignedChildren = new WeakSet<SessionContext["sessionManager"]>();

function bindChild(auth: AuthStorage, sessionId: string, modelId: string): void {
  // OMP copies the parent's automatic affinity before session_start.
  const current = auth.sessions.sticky?.(PROVIDER_ID, sessionId);
  if (current?.explicit || (current && current.type !== "oauth")) return;
  const accounts = auth.oauth.accounts(PROVIDER_ID, sessionId);
  if (!accounts.length || (!current && accounts.some(account => account.active))) return;

  // Reserve synchronously: parallel children must advance the cursor before
  // any of them awaits token refresh or usage ranking. OMP resolves the key.
  const pool = auth.limits.credentialBlocks(PROVIDER_ID, sessionId, modelId);
  const previous = lastChildAccount.get(auth) ?? current?.credentialId;
  const start = pool.findIndex(row => row.credentialId === previous) + 1;
  const now = Date.now();
  for (let i = 0; i < pool.length; i++) {
    const { credentialId, blockedUntilMs } = pool[(start + i) % pool.length];
    if ((blockedUntilMs ?? 0) > now || isCoolingDown(credentialId)) continue;
    if (auth.sessions.pin(PROVIDER_ID, sessionId, credentialId, { restoredAtMs: now })) {
      lastChildAccount.set(auth, credentialId);
      return;
    }
  }
}

// OMP workers share the main auth store via RPC, but its worker facade omits
// sticky(). Keep pin checks and the cursor on the owner; never send credentials.
const channelName = `kiro:child-binding:${process.pid}`;

function serveWorkers(auth: AuthStorage): BroadcastChannel {
  const channel = new BroadcastChannel(channelName);
  channel.unref();
  channel.onmessage = ({ data }: { readonly data: unknown }) => {
    if (!data || typeof data !== "object" ||
        !("sessionId" in data) || typeof data.sessionId !== "string" || !data.sessionId ||
        !("modelId" in data) || typeof data.modelId !== "string" ||
        !("expires" in data) || typeof data.expires !== "number" || data.expires <= Date.now()) return;
    bindChild(auth, data.sessionId, data.modelId);
    channel.postMessage(data.sessionId);
  };
  return channel;
}

async function requestBinding(sessionId: string, modelId: string): Promise<void> {
  const channel = new BroadcastChannel(channelName);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timeout = setTimeout(() => reject(new DOMException("Kiro child binding timed out", "TimeoutError")), 2_000);
  try {
    channel.onmessage = ({ data }) => {
      if (data === sessionId) resolve();
    };
    channel.postMessage({ sessionId, modelId, expires: Date.now() + 2_000 });
    await promise;
  } finally {
    clearTimeout(timeout);
    channel.close();
  }
}

async function bindSession(event: { readonly type: string }, ctx: SessionContext): Promise<void> {
  const model = ctx.model?.provider === PROVIDER_ID ? ctx.model : undefined;
  if (event.type === "input" && !model) return;
  const auth = ctx.modelRegistry.authStorage;
  const sessionId = ctx.sessionManager.getSessionId();
  if (!sessionId) return;
  if (ctx.agent?.kind === "sub" && event.type === "session_start" && model) {
    const manager = ctx.sessionManager;
    if (assignedChildren.has(manager) ||
        manager.getBranch?.().some(entry => entry.type === "credential_pin" && entry.provider === PROVIDER_ID)) return;
    assignedChildren.add(manager);
    if (!isMainThread) return requestBinding(sessionId, model.id);
    return bindChild(auth, sessionId, model.id);
  }
  const accounts = auth.oauth.accounts(PROVIDER_ID, sessionId);
  if (accounts.length === 0 || accounts.some(account => account.active)) return;

  let pending = assignments.get(auth);
  if (!pending) assignments.set(auth, pending = new Map());
  const existing = pending.get(sessionId);
  if (existing) return existing;

  // Without a session ID OMP starts at its round-robin cursor instead of a session hash.
  const assignment = auth.keys.getWithCredential(PROVIDER_ID, undefined, {
    modelId: model?.id,
    baseUrl: model?.baseUrl,
  }).then(selected => {
    // A manual pin or restored binding can arrive while OMP resolves the credential.
    if (selected?.credentialId !== undefined &&
        !auth.oauth.accounts(PROVIDER_ID, sessionId).some(account => account.active)) {
      auth.sessions.pin(PROVIDER_ID, sessionId, selected.credentialId, { restoredAtMs: Date.now() });
    }
  });
  pending.set(sessionId, assignment);
  try {
    await assignment;
  } finally {
    pending.delete(sessionId);
  }
}

export default function kiroPolicies(pi: ExtensionApi): void {
  pi.setLabel("Kiro policies");
  let channel: BroadcastChannel | undefined;
  // Model cycling checks credentials before changing the selected provider.
  pi.on("session_start", async (event, ctx) => {
    if (isMainThread && ctx.agent?.kind === "main") channel ??= serveWorkers(ctx.modelRegistry.authStorage);
    await bindSession(event, ctx);
  });
  pi.on("session_shutdown", async () => {
    channel?.close();
    channel = undefined;
  });
  pi.on("session_switch", bindSession);
  pi.on("session_branch", bindSession);
  pi.on("input", bindSession);
  pi.registerProvider(PROVIDER_ID, { stream: streamWithThrottle });
}
