import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamWithThrottle } from "./request";

interface SessionContext {
  readonly sessionManager: { getSessionId(): string };
  readonly modelRegistry: { readonly authStorage: AuthStorage };
  readonly model?: { readonly provider: string; readonly id: string; readonly baseUrl?: string };
}

interface ExtensionApi {
  setLabel(label: string): void;
  registerProvider(id: string, config: Required<Pick<ProviderHooks, "stream">>): void;
  on(event: "session_start" | "session_switch" | "session_branch" | "input",
    handler: (event: { readonly type: string }, ctx: SessionContext) => Promise<void>): void;
}

const PROVIDER_ID = "kiro";
const assignments = new WeakMap<AuthStorage, Map<string, Promise<void>>>();

async function bindSession(event: { readonly type: string }, ctx: SessionContext): Promise<void> {
  const model = ctx.model?.provider === PROVIDER_ID ? ctx.model : undefined;
  if (event.type === "input" && !model) return;
  const auth = ctx.modelRegistry.authStorage;
  const sessionId = ctx.sessionManager.getSessionId();
  const accounts = auth.oauth.accounts(PROVIDER_ID, sessionId);
  if (!sessionId || accounts.length === 0 || accounts.some(account => account.active)) return;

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
  // Model cycling checks credentials before changing the selected provider.
  pi.on("session_start", bindSession);
  pi.on("session_switch", bindSession);
  pi.on("session_branch", bindSession);
  pi.on("input", bindSession);
  pi.registerProvider(PROVIDER_ID, { stream: streamWithThrottle });
}
