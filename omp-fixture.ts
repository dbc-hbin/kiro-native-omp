import { afterEach, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import type { StreamOptions } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { decodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import kiroExtension from "./index";

export const model = buildModel({
  id: "claude-opus-5.5",
  name: "Claude Opus 5.5",
  api: "kiro-api",
  provider: "kiro",
  baseUrl: "https://runtime.us-east-1.kiro.dev/",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 32_000,
});

export const throttled = (headers: Record<string, string> = {}, reason = "USER_REQUEST_RATE_EXCEEDED") => new Response(
  JSON.stringify({ __type: "com.amazon.kiro.runtimeservice#ThrottlingException", message: "Too many requests, please wait before trying again.", reason }),
  { status: 429, headers },
);

export function credential(id: string) {
  return {
    type: "oauth" as const, access: `token-${id}`, refresh: `refresh-${id}`,
    expires: Date.now() + 3_600_000, accountId: id, region: "us-east-1",
    kiroProfileArn: `arn:aws:codewhisperer:us-east-1:123456789012:profile/${id}`,
  };
}

export function authStorage(store: SqliteAuthCredentialStore) {
  return new AuthStorage(store, { usageProviderResolver: () => undefined });
}

type Api = Parameters<typeof kiroExtension>[0];
type LifecycleEvent = Parameters<Api["on"]>[0];

export function useKiro() {
  const handlers = new Map<LifecycleEvent, Parameters<Api["on"]>[1]>();
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const clock: Pick<StreamOptions, "providerRetryWait"> = {};
  let previousHooks: ProviderHooks | undefined;

  beforeEach(() => {
    logs.length = 0;
    previousHooks = getProviderHooks(model.provider);
    kiroExtension({
      setLabel() {},
      logger: { debug(message, fields) { logs.push({ message, fields }); } },
      on(event, handler) { handlers.set(event, handler); },
      registerProvider(id, { stream }) {
        // 19.9.1 drops providerRetryWait when mapping simple options. Inject the test clock after mapping.
        setProviderHooks(id, { stream: (target, context, options) => stream(target, context, { ...options, ...clock }) });
      },
    });
  });

  afterEach(() => {
    setProviderHooks(model.provider, previousHooks);
    handlers.clear();
    delete clock.providerRetryWait;
  });

  async function accountFixture(ids: readonly string[]) {
    const store = new SqliteAuthCredentialStore(new Database(":memory:"));
    for (const id of ids) await store.upsertAuthCredential(model.provider, credential(id));
    const auth = authStorage(store);
    await auth.credentials.reload();
    const emit = (event: LifecycleEvent, session: string, { storage = auth, selectedModel = model } = {}) => {
      const handler = handlers.get(event);
      if (!handler) throw new Error(`No handler for ${event}`);
      return handler({ type: event }, {
        model: selectedModel,
        modelRegistry: { authStorage: storage },
        sessionManager: { getSessionId: () => session },
      });
    };
    const key = async (session: string, storage = auth) => {
      const value = await storage.keys.get(model.provider, session);
      if (!value) throw new Error(`Missing Kiro key for ${session}`);
      return value;
    };
    const token = async (session: string, storage = auth) => decodeKiroCredential(await key(session, storage)).token;
    return { store, auth, emit, key, token };
  }
  return { accountFixture, clock, logs };
}
