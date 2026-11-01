import { expect, test } from "bun:test";
import { kiroOAuthProvider, refreshKiroCredential } from "./oauth";

test("social refresh uses Kiro Desktop refresh and preserves metadata", async () => {
  let requestUrl = "";
  let requestBody = "";
  let requestHeaders: Headers | undefined;
  const fetchImpl = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requestUrl = String(input);
    requestBody = String(init?.body);
    requestHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({ accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }, { preconnect: globalThis.fetch.preconnect });
  const original = {
    access: "old-access",
    refresh: "old-refresh",
    expires: Date.now() + 120_000,
    kiro: {
      authType: "kiro_desktop" as const,
      apiRegion: "us-east-1",
      profileArn: "arn:aws:codewhisperer:us-east-1:123:profile/social",
      machineId: "machine-1",
    },
  };
  const refreshed = await refreshKiroCredential(original, fetchImpl);
  expect(requestUrl).toBe("https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken");
  expect(requestBody).toBe(JSON.stringify({ refreshToken: "old-refresh" }));
  expect(requestHeaders?.get("user-agent")).toBe("KiroIDE-1.1.70-machine-1");
  expect(refreshed.kiro).toEqual(original.kiro);
  expect(refreshed.access).toBe("new-access");
  expect(refreshed.refresh).toBe("new-refresh");
  expect(refreshed.expires).toBeGreaterThan(Date.now());
  expect(refreshed.expires).toBeLessThan(Date.now() + 3600_000);
});

test("an unexpired credential survives a transient refresh failure and backs off", async () => {
  const original = {
    access: "old-access",
    refresh: "old-refresh",
    expires: Date.now() + 120_000,
    kiro: { authType: "kiro_desktop" as const, machineId: "machine-1" },
  };
  let calls = 0;
  const fetchImpl = Object.assign(async () => {
    calls++;
    return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 });
  }, { preconnect: globalThis.fetch.preconnect });
  await expect(refreshKiroCredential(original, fetchImpl)).resolves.toBe(original);
  // Within the backoff window the still-valid token is reused without another request.
  await expect(refreshKiroCredential(original, fetchImpl)).resolves.toBe(original);
  expect(calls).toBe(1);
});

test("refresh failures that cannot reuse the token reject", async () => {
  const respond = (status: number, body: unknown) => Object.assign(async () => new Response(JSON.stringify(body), { status }), {
    preconnect: globalThis.fetch.preconnect,
  });
  const credential = (expires: number) => ({
    access: "old-access", refresh: "old-refresh", expires, kiro: { authType: "kiro_desktop" as const },
  });
  await expect(refreshKiroCredential(credential(Date.now() - 1), respond(503, { error: "temporarily_unavailable" })))
    .rejects.toThrow(/HTTP 503/);
  await expect(refreshKiroCredential(credential(Date.now() + 120_000), respond(400, { error: "invalid_grant" })))
    .rejects.toThrow(/HTTP 400 \(invalid_grant\)/);
});

test("Builder ID refresh uses the AWS OIDC token endpoint with the registered client", async () => {
  let requestUrl = "";
  let requestBody: Record<string, unknown> = {};
  const fetchImpl = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ accessToken: "oidc-access", expiresIn: 3600 }), { status: 200 });
  }, { preconnect: globalThis.fetch.preconnect });
  const original = {
    access: "old-access",
    refresh: "old-refresh",
    expires: Date.now() + 120_000,
    kiro: { authType: "aws_sso_oidc" as const, ssoRegion: "eu-west-1", clientId: "client", clientSecret: "secret" },
  };
  const refreshed = await refreshKiroCredential(original, fetchImpl);
  expect(requestUrl).toBe("https://oidc.eu-west-1.amazonaws.com/token");
  expect(requestBody).toEqual({ clientId: "client", clientSecret: "secret", grantType: "refresh_token", refreshToken: "old-refresh" });
  expect(refreshed.access).toBe("oidc-access");
  // OIDC omits a rotated refresh token here, so the original one is kept.
  expect(refreshed.refresh).toBe("old-refresh");

  const missingClient = { ...original, kiro: { authType: "aws_sso_oidc" as const } };
  await expect(refreshKiroCredential(missingClient, fetchImpl)).rejects.toThrow(/refresh metadata is missing/);
  const noExpiry = Object.assign(async () => new Response(JSON.stringify({ accessToken: "oidc-access" }), { status: 200 }), {
    preconnect: globalThis.fetch.preconnect,
  });
  // Unlike Kiro Desktop, OIDC must report expiresIn.
  await expect(refreshKiroCredential(original, noExpiry)).rejects.toThrow(/token refresh failed/);
});

test("unified Builder ID callback completes the AWS OIDC device flow", async () => {
  let authUrl = "";
  const ready = Promise.withResolvers<void>();
  const responses = [
    new Response(JSON.stringify({ clientId: "client", clientSecret: "secret" }), { status: 200 }),
    new Response(JSON.stringify({
      deviceCode: "device",
      userCode: "ABCD-EFGH",
      verificationUri: "https://device.sso.us-east-1.amazonaws.com/",
      verificationUriComplete: "https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH",
      interval: 0,
      expiresIn: 60,
    }), { status: 200 }),
    // The device poll keeps waiting through pending approval before the token arrives.
    new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
    new Response(JSON.stringify({
      accessToken: `header.${Buffer.from(JSON.stringify({ email: "builder@example.com" })).toString("base64url")}.signature`,
      refreshToken: "builder-refresh",
      expiresIn: 3600,
    }), { status: 200 }),
  ];
  const fetchImpl = Object.assign(async () => responses.shift()!, { preconnect: globalThis.fetch.preconnect });
  const login = kiroOAuthProvider().login({
    fetch: fetchImpl,
    onAuth(info) {
      if (!authUrl) {
        authUrl = info.url;
        ready.resolve();
      }
    },
  });
  await ready.promise;
  const auth = new URL(authUrl);
  const callback = new URL("http://127.0.0.1:3128/signin/callback");
  callback.searchParams.set("state", auth.searchParams.get("state")!);
  callback.searchParams.set("login_option", "builderid");
  callback.searchParams.set("issuer_url", "https://view.awsapps.com/start/");
  callback.searchParams.set("idc_region", "us-east-1");
  expect((await fetch(callback)).status).toBe(200);
  const credentials = await login;
  expect(credentials.access).toContain("header.");
  expect(credentials.email).toBe("builder@example.com");
  expect(credentials.kiro?.authType).toBe("aws_sso_oidc");
});
