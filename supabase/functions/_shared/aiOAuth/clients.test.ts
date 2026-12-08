import { assert, assertEquals, assertThrows } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError } from "./errors.ts";
import {
  ALL_OAUTH_PROVIDERS,
  OAUTH_CLIENTS,
  OAUTH_PROVIDER_CODE,
  OAUTH_PROVIDER_FLOW,
  USER_OAUTH_PROVIDERS,
  USER_OPENROUTER_CALLBACK_PATH,
  appOrigin,
  oauthProviderForCode,
} from "./clients.ts";

const DEFAULT_APP_ORIGIN = "https://postora.cloud";

function jwtWithPayload(payload: Record<string, unknown>): string {
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

/** Sets PUBLIC_APP_ORIGIN for one test and puts the environment back. */
function withAppOrigin(value: string | undefined, run: () => void): void {
  const previous = Deno.env.get("PUBLIC_APP_ORIGIN");
  try {
    if (value === undefined) Deno.env.delete("PUBLIC_APP_ORIGIN");
    else Deno.env.set("PUBLIC_APP_ORIGIN", value);
    run();
  } finally {
    if (previous === undefined) Deno.env.delete("PUBLIC_APP_ORIGIN");
    else Deno.env.set("PUBLIC_APP_ORIGIN", previous);
  }
}

Deno.test("subscription provider mappings cover all 6 providers and device/paste flows", () => {
  assertEquals(OAUTH_PROVIDER_CODE.openrouter, "openrouter");
  assertEquals(oauthProviderForCode("openrouter"), "openrouter");
  assertEquals(oauthProviderForCode("claude"), "anthropic");
  assertEquals(oauthProviderForCode("openai"), "openai-codex");
  assertEquals(oauthProviderForCode("moonshot"), "kimi-coding");
  assertEquals(oauthProviderForCode("minimax"), "minimax-code");
  assertEquals(oauthProviderForCode("zai"), "zai-coding");
  assertEquals(oauthProviderForCode("nope"), null);
  assertEquals(oauthProviderForCode("constructor"), null);
  assertEquals(oauthProviderForCode("toString"), null);
  assertEquals(oauthProviderForCode("__proto__"), null);
  assertEquals(ALL_OAUTH_PROVIDERS.length, 6);
});

Deno.test("primary flows and Anthropic copy-code redirect URI match the protocol", () => {
  assertEquals(OAUTH_PROVIDER_FLOW.openrouter.flow, "pkce_callback");
  assertEquals(OAUTH_PROVIDER_FLOW.anthropic.flow, "pkce_paste");
  assertEquals(OAUTH_PROVIDER_FLOW["openai-codex"].flow, "device_code");
  assertEquals(OAUTH_PROVIDER_FLOW["openai-codex"].supportsPasteFallback, true);
  assertEquals(OAUTH_PROVIDER_FLOW["kimi-coding"].flow, "device_code");
  assertEquals(OAUTH_PROVIDER_FLOW["minimax-code"].flow, "device_code");
  assertEquals(OAUTH_PROVIDER_FLOW["zai-coding"].flow, "device_code");
  assertEquals(OAUTH_CLIENTS.anthropic.redirectUri(), "https://platform.claude.com/oauth/code/callback");
  const codexUrl = new URL(OAUTH_CLIENTS["openai-codex"].authorizeUrl("chal", "st123456"));
  assertEquals(codexUrl.searchParams.get("originator"), "codex_cli_rs");
});

Deno.test("the openrouter authorize URL carries the S256 challenge, the state and a bare callback", () => {
  const url = new URL(OAUTH_CLIENTS.openrouter.authorizeUrl("challenge-1", "state-1"));

  assertEquals(url.host, "openrouter.ai");
  assertEquals(url.pathname, "/auth");
  assertEquals(url.searchParams.get("code_challenge"), "challenge-1");
  assertEquals(url.searchParams.get("code_challenge_method"), "S256");
  assertEquals(url.searchParams.get("state"), "state-1");

  // OpenRouter appends the code to the callback; a callback that already had a
  // query string could come back with two `?` and lose the code.
  const callback = new URL(url.searchParams.get("callback_url") ?? "");
  assertEquals(callback.pathname, "/admin/settings/ai/oauth/openrouter/callback");
  assertEquals(callback.search, "");
});

Deno.test("the callback origin comes from PUBLIC_APP_ORIGIN and never from a request header", () => {
  withAppOrigin("https://app.example.test", () => {
    assertEquals(appOrigin(), "https://app.example.test");
    assertEquals(
      OAUTH_CLIENTS.openrouter.redirectUri(),
      "https://app.example.test/admin/settings/ai/oauth/openrouter/callback",
    );
  });
});

Deno.test("a localhost PUBLIC_APP_ORIGIN is allowed and anything malformed falls back", () => {
  for (const local of ["http://127.0.0.1:5173", "http://localhost:5173", "http://[::1]:5173"]) {
    withAppOrigin(local, () => {
      assertEquals(appOrigin(), local, `origin: ${local}`);
    });
  }

  const rejected = ["not a url", "http://example.test", "https://user:pass@example.test", "https://example.test/app"];
  for (const value of rejected) {
    withAppOrigin(value, () => {
      assertEquals(appOrigin(), DEFAULT_APP_ORIGIN, `origin: ${value}`);
    });
  }

  withAppOrigin(undefined, () => {
    assertEquals(appOrigin(), DEFAULT_APP_ORIGIN);
  });
});

Deno.test("the openrouter exchange posts the code and the verifier as JSON", () => {
  const request = OAUTH_CLIENTS.openrouter.exchangeRequest("code-1", "state-1", "verifier-1");

  assertEquals(request.url, "https://openrouter.ai/api/v1/auth/keys");
  assertEquals(request.init.method, "POST");
  assertEquals((request.init.headers as Record<string, string>)["content-type"], "application/json");
  assertEquals(JSON.parse(String(request.init.body)), {
    code: "code-1",
    code_verifier: "verifier-1",
    code_challenge_method: "S256",
  });
});

Deno.test("the openrouter key is stored as a permanent credential with no refresh token", () => {
  const { credentials, expiresAt, accountLabel } = OAUTH_CLIENTS.openrouter.credentialsFromToken(
    { key: "sk-or-v1-abc" },
    1_700_000_000_000,
  );

  assertEquals(credentials.access, "sk-or-v1-abc");
  assertEquals(credentials.refresh, "");
  assertEquals(credentials.expires, 8_640_000_000_000_000);
  assertEquals(expiresAt, "9999-12-31T00:00:00Z");
  assertEquals(accountLabel, null);
});

Deno.test("an openrouter exchange response without a key is refused", () => {
  const bodies: unknown[] = [{}, { key: "" }, { key: 42 }, null, "sk-or-v1-abc"];
  for (const body of bodies) {
    assertThrows(
      () => OAUTH_CLIENTS.openrouter.credentialsFromToken(body, 0),
      AiOAuthError,
      "exchange",
      `body: ${JSON.stringify(body)}`,
    );
  }
});

Deno.test("the anthropic token parsing is unchanged", () => {
  const { credentials, expiresAt, accountLabel } = OAUTH_CLIENTS.anthropic.credentialsFromToken(
    { access_token: "fake-anthropic-access", refresh_token: "refresh-1", expires_in: 3600 },
    1_700_000_000_000,
  );

  assertEquals(credentials.access, "fake-anthropic-access");
  assertEquals(credentials.refresh, "refresh-1");
  assertEquals(credentials.expires, 1_700_000_000_000 + 3600 * 1000 - 300_000);
  assertEquals(expiresAt, new Date(1_700_000_000_000 + 3600 * 1000 - 300_000).toISOString());
  assertEquals(accountLabel, null);
  assert(!("accountId" in credentials), "an Anthropic token names no account");
});

Deno.test("a token without the required fields is refused for anthropic too", () => {
  const bodies: unknown[] = [
    { access_token: "fake-anthropic-access" },
    { access_token: "fake-anthropic-access", refresh_token: "r" },
    { refresh_token: "r", expires_in: 3600 },
    { access_token: "", refresh_token: "r", expires_in: 3600 },
  ];
  for (const body of bodies) {
    assertThrows(
      () => OAUTH_CLIENTS.anthropic.credentialsFromToken(body, 0),
      AiOAuthError,
      "missing required fields",
      `body: ${JSON.stringify(body)}`,
    );
  }
});

Deno.test("the codex token parsing keeps the account id and the account label", () => {
  const access = jwtWithPayload({
    email: "dev@example.com",
    "https://api.openai.com/auth": { chatgpt_account_id: "acc_1" },
  });

  const { credentials, accountLabel } = OAUTH_CLIENTS["openai-codex"].credentialsFromToken(
    { access_token: access, refresh_token: "fake-codex-refresh", expires_in: 3600 },
    1_700_000_000_000,
  );

  assertEquals(credentials.accountId, "acc_1");
  assertEquals(credentials.refresh, "fake-codex-refresh");
  assertEquals(accountLabel, "dev@example.com");
});

Deno.test("a codex token without a ChatGPT account id is refused", () => {
  const access = jwtWithPayload({ email: "dev@example.com" });
  assertThrows(
    () =>
      OAUTH_CLIENTS["openai-codex"].credentialsFromToken(
        { access_token: access, refresh_token: "fake-codex-refresh", expires_in: 3600 },
        0,
      ),
    AiOAuthError,
    "no ChatGPT account id",
  );
});

Deno.test("user scope OpenRouter callback uses USER_OPENROUTER_CALLBACK_PATH and USER_OAUTH_PROVIDERS lists the 6 providers", () => {
  assertEquals(USER_OPENROUTER_CALLBACK_PATH, "/settings/ai/oauth/openrouter/callback");
  assertEquals([...USER_OAUTH_PROVIDERS], [
    "anthropic",
    "openai-codex",
    "openrouter",
    "kimi-coding",
    "minimax-code",
    "zai-coding",
  ]);
  withAppOrigin("https://app.example.test", () => {
    assertEquals(
      OAUTH_CLIENTS.openrouter.redirectUri(),
      "https://app.example.test/admin/settings/ai/oauth/openrouter/callback",
    );
    assertEquals(
      OAUTH_CLIENTS.openrouter.redirectUri({ kind: "platform" }),
      "https://app.example.test/admin/settings/ai/oauth/openrouter/callback",
    );
    assertEquals(
      OAUTH_CLIENTS.openrouter.redirectUri({ kind: "user", userId: "user-1" }),
      "https://app.example.test/settings/ai/oauth/openrouter/callback",
    );
    const userAuthUrl = new URL(
      OAUTH_CLIENTS.openrouter.authorizeUrl("chal-u", "state-u", { kind: "user", userId: "user-1" }),
    );
    assertEquals(
      userAuthUrl.searchParams.get("callback_url"),
      "https://app.example.test/settings/ai/oauth/openrouter/callback",
    );
  });
});
