import { BroadcastChannel, isMainThread } from "node:worker_threads";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { diagnostics, type KiroLogger } from "./diagnostics";
import { isCoolingDown } from "./gate";
import { createKiroStream } from "./request";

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
  readonly logger: KiroLogger;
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

type SessionTarget = { readonly sessionId: string; readonly modelId: string };
type FailoverQuery = SessionTarget & { readonly kind: "failover"; readonly credentialId: number };
type WorkerRequest = (SessionTarget & { readonly kind: "bind" }) | FailoverQuery;

function* alternatives(auth: AuthStorage, { sessionId, modelId, credentialId }: FailoverQuery): Generator<number> {
  const current = auth.sessions.sticky?.(PROVIDER_ID, sessionId);
  if (current?.type !== "oauth" || current.explicit || current.credentialId !== credentialId) return;

  // The global OAuth view excludes overrides. The model pool separately
  // enforces session restrictions and can include non-OAuth rows.
  const accounts = auth.oauth.accounts(PROVIDER_ID);
  if (accounts.length < 2 || !accounts.some(account => account.credentialId === credentialId)) return;
  const pool = auth.limits.credentialBlocks(PROVIDER_ID, sessionId, modelId);
  const now = Date.now();
  if (!pool.some(row => row.credentialId === credentialId && (row.blockedUntilMs ?? 0) <= now)) return;
  for (const row of pool) {
    if (row.credentialId === credentialId || (row.blockedUntilMs ?? 0) > now || isCoolingDown(row.credentialId)) continue;
    if (accounts.some(account => account.credentialId === row.credentialId)) yield row.credentialId;
  }
}

// OMP's worker facade omits sticky(). Only the owner checks pins. Return
// sibling IDs, not credentials, so the worker can also apply its local gate.
const channelName = `kiro:child-binding:${process.pid}`;
const OWNER_TIMEOUT_MS = 2_000;

function serveWorkers(getAuth: () => AuthStorage | undefined): BroadcastChannel {
  const channel = new BroadcastChannel(channelName);
  channel.unref();
  channel.onmessage = ({ data }: { readonly data: unknown }) => {
    if (!data || typeof data !== "object" ||
        !("requestId" in data) || typeof data.requestId !== "string" || !data.requestId ||
        !("expires" in data) || typeof data.expires !== "number" || !Number.isFinite(data.expires) ||
        data.expires <= Date.now() || !("request" in data)) return;
    const { requestId, request } = data;
    if (!request || typeof request !== "object" || !("kind" in request) ||
        !("sessionId" in request) || typeof request.sessionId !== "string" || !request.sessionId ||
        !("modelId" in request) || typeof request.modelId !== "string" || !request.modelId) return;
    const auth = getAuth();
    if (!auth) return;
    const { kind, sessionId, modelId } = request;
    if (kind === "bind") {
      bindChild(auth, sessionId, modelId);
      channel.postMessage({ requestId, bound: true });
    } else if (kind === "failover" && "credentialId" in request && typeof request.credentialId === "number" &&
        Number.isSafeInteger(request.credentialId)) {
      const ids = alternatives(auth, { kind, sessionId, modelId, credentialId: request.credentialId });
      channel.postMessage({ requestId, alternatives: [...ids] });
    }
  };
  return channel;
}

async function requestOwner(request: WorkerRequest): Promise<boolean> {
  const channel = new BroadcastChannel(channelName);
  const requestId = crypto.randomUUID();
  const expires = Date.now() + OWNER_TIMEOUT_MS;
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const timeout = setTimeout(() => {
    if (request.kind === "bind") reject(new DOMException("Kiro child binding timed out", "TimeoutError"));
    else resolve(false);
  }, OWNER_TIMEOUT_MS);
  try {
    channel.onmessage = ({ data }: { readonly data: unknown }) => {
      if (!data || typeof data !== "object" || !("requestId" in data) ||
          data.requestId !== requestId || Date.now() >= expires) return;
      if (request.kind === "bind") {
        if ("bound" in data && data.bound === true) resolve(true);
      } else if ("alternatives" in data && Array.isArray(data.alternatives)) {
        resolve(data.alternatives.some((id: unknown) =>
          typeof id === "number" && Number.isSafeInteger(id) && id !== request.credentialId && !isCoolingDown(id)));
      }
    };
    channel.postMessage({ requestId, request, expires });
    return await promise;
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
    if (!isMainThread) {
      await requestOwner({ kind: "bind", sessionId, modelId: model.id });
      return;
    }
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
  let auth: AuthStorage | undefined;
  let channel: BroadcastChannel | undefined;
  // Model cycling checks credentials before changing the selected provider.
  function onSession(event: { readonly type: string }, ctx: SessionContext): Promise<void> {
    auth = ctx.modelRegistry.authStorage;
    if (isMainThread && ctx.agent?.kind === "main" && event.type === "session_start") {
      channel ??= serveWorkers(() => auth);
    }
    return bindSession(event, ctx);
  }
  pi.on("session_start", onSession);
  pi.on("session_shutdown", async () => {
    channel?.close();
    channel = undefined;
    auth = undefined;
  });
  pi.on("session_switch", onSession);
  pi.on("session_branch", onSession);
  pi.on("input", onSession);
  const stream = createKiroStream((sessionId, modelId, credentialId) => {
    if (!auth || !sessionId || !modelId || !Number.isSafeInteger(credentialId)) return false;
    const query: FailoverQuery = { kind: "failover", sessionId, modelId, credentialId };
    if (!isMainThread && !auth.sessions.sticky) return requestOwner(query);
    return !alternatives(auth, query).next().done;
  }, diagnostics(pi.logger));
  pi.registerProvider(PROVIDER_ID, { stream });
}
