import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  type AiRoutingAdmin,
  invalidateRejectedUserChainTiers,
  invalidateRejectedUserTier,
  markUserKeyInvalid,
  markUserOAuthReauth,
  resolveUserAiRoute,
  USER_PROVIDER_CODES,
} from "./ai-user-routing.ts";
import {
  AI_USER_KEY_INVALID,
  AI_USER_OAUTH_REAUTH_REQUIRED,
  ProviderHttpError,
} from "./ai-routing-errors.ts";

function fakeAdmin(
  options: {
    global?: boolean;
    override?: Record<string, unknown>;
    preferences?: Record<string, unknown>[];
    key?: unknown;
    row?: Record<string, unknown> | null;
    fail?: string;
  } = {},
) {
  const reads: string[] = [];
  const filters: unknown[][] = [];
  const writes: Record<string, unknown>[] = [];
  const rpcCalls: unknown[][] = [];
  const admin = {
    from(table: string) {
      reads.push(table);
      const result = () => ({
        data: table === "app_settings"
          ? { value: options.global ?? true }
          : table === "user_feature_overrides"
          ? options.override ?? null
          : table === "user_ai_routing_preferences"
          ? options.preferences ?? []
          : table === "user_ai_provider_keys"
          ? (options.row === undefined ? { updated_at: "2026-09-06T00:00:00.000Z" } : options.row)
          : null,
        error: options.fail === table
          ? { message: "database unavailable" }
          : null,
      });
      const query = {
        eq(column: string, value: unknown) {
          filters.push([table, column, value]);
          return query;
        },
        in(column: string, value: unknown) {
          filters.push([table, column, value]);
          return query;
        },
        maybeSingle: () => Promise.resolve(result()),
        then: (resolve: (value: ReturnType<typeof result>) => unknown) =>
          Promise.resolve(result()).then(resolve),
      };
      return {
        select: () => query,
        update(values: Record<string, unknown>) {
          writes.push(values);
          return query;
        },
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push([name, args]);
      const apiKey = options.key === undefined ? "user-secret" : options.key;
      return Promise.resolve({
        data: apiKey === null ? [] : [{
          api_key: apiKey,
          status: "active",
          updated_at: "2026-09-06T00:00:00.000Z",
        }],
        error: options.fail === "rpc" ? { message: "vault failed" } : null,
      });
    },
  } as unknown as AiRoutingAdmin;
  return { admin, reads, filters, writes, rpcCalls };
}
const preference = (mode = "user_only", capability = "*") => ({
  capability,
  mode,
  preferred_provider_code: "claude",
  preferred_model_id: "claude-sonnet-5",
  allow_platform_fallback: mode === "user_first",
});

Deno.test("flag off avoids preferences and vault; unexpired user overrides win in both directions", async () => {
  for (
    const [global, override, expected] of [
      [false, undefined, false],
      [false, { enabled: true, expires_at: null }, true],
      [true, { enabled: false, expires_at: null }, false],
      [false, { enabled: true, expires_at: "2000-01-01" }, false],
    ] as const
  ) {
    const fake = fakeAdmin({ global, override, preferences: [preference()] });
    const route = await resolveUserAiRoute(fake.admin, "owner", "chat");
    assertEquals(route.mode, expected ? "user_only" : "postora_only");
    if (!expected) {
      assertEquals(route.reason, "flag_off");
      assertEquals(fake.reads, ["app_settings", "user_feature_overrides"]);
      assertEquals(fake.rpcCalls, []);
    }
    assertEquals(
      fake.filters.some((filter) =>
        filter[0] === "user_feature_overrides" && filter[1] === "user_id" &&
        filter[2] === "owner"
      ),
      true,
    );
  }
});

Deno.test("capability preference beats wildcard and resolves only the owner's provider key", async () => {
  const fake = fakeAdmin({
    preferences: [preference(), {
      ...preference("user_first", "agent"),
      preferred_provider_code: "openai",
      preferred_model_id: "gpt-test",
    }],
  });
  const route = await resolveUserAiRoute(fake.admin, "owner-2", "agent");
  assertEquals(route.mode, "user_first");
  assertEquals(route.userTier, {
    provider: "openai",
    model: "gpt-test",
    credentialSource: "user",
    apiKey: "user-secret",
  });
  // fetchedAt is the row's own updated_at from the same snapshot as the key.
  assertEquals(route.fetchedAt, "2026-09-06T00:00:00.000Z");
  assertEquals(fake.rpcCalls, [["get_user_ai_provider_key_snapshot", {
    p_user_id: "owner-2",
    p_provider_code: "openai",
  }]]);
  assertEquals(
    fake.filters.some((filter) =>
      filter[0] === "user_ai_routing_preferences" && filter[1] === "user_id" &&
      filter[2] === "owner-2"
    ),
    true,
  );
});

Deno.test("missing key fails closed for user_only and permits consented user_first fallback", async () => {
  for (const mode of ["user_only", "user_first"] as const) {
    const fake = fakeAdmin({ preferences: [preference(mode)], key: null });
    assertEquals(await resolveUserAiRoute(fake.admin, "owner", "chat"), {
      mode,
      allowPlatformFallback: mode === "user_first",
      reason: "user_key_missing",
    });
  }
});

Deno.test("missing preferences use Postora and malformed RPC payloads never become missing keys", async () => {
  assertEquals(await resolveUserAiRoute(fakeAdmin().admin, "owner", "chat"), {
    mode: "postora_only",
    allowPlatformFallback: false,
    reason: "no_preference",
  });
  await assertRejects(
    () =>
      resolveUserAiRoute(
        fakeAdmin({
          preferences: [preference()],
          key: [{ api_key: "not-a-scalar" }],
        }).admin,
        "owner",
        "chat",
      ),
    Error,
    "Invalid AI provider key response",
  );
});

Deno.test("flag, override, preference and RPC failures all throw", async () => {
  for (
    const fail of [
      "app_settings",
      "user_feature_overrides",
      "user_ai_routing_preferences",
      "rpc",
    ]
  ) {
    await assertRejects(
      () =>
        resolveUserAiRoute(
          fakeAdmin({ preferences: [preference()], fail }).admin,
          "owner",
          "chat",
        ),
      Error,
    );
  }
});

Deno.test("key invalidation is scoped to user, provider and the fetched key version; errors throw", async () => {
  const fake = fakeAdmin();
  const fetchedAt = "2026-09-06T00:00:00.000Z";
  await markUserKeyInvalid(fake.admin, "owner", "claude", fetchedAt);
  assertEquals(fake.writes, [{
    status: "invalid",
    last_error_code: "AI_USER_KEY_INVALID",
  }]);
  assertEquals(fake.filters, [["user_ai_provider_keys", "user_id", "owner"], [
    "user_ai_provider_keys",
    "provider_code",
    "claude",
  ], ["user_ai_provider_keys", "updated_at", fetchedAt]]);
  await assertRejects(
    () =>
      markUserKeyInvalid(
        fakeAdmin({ fail: "user_ai_provider_keys" }).admin,
        "owner",
        "claude",
        fetchedAt,
      ),
    Error,
  );
});

function fakeOAuthAdmin(options: {
  byokFlag?: unknown;
  oauthFlag?: unknown;
  oauthOverride?: Record<string, unknown> | null;
  oauthProviders?: unknown;
  preferences?: Record<string, unknown>[];
  oauthStatuses?: unknown;
  keySnapshot?: unknown;
  failTable?: string;
  failKey?: string;
  failRpc?: string;
} = {}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const writes: Array<Record<string, unknown>> = [];
  const admin = {
    from(table: string) {
      let eqKey: unknown;
      let eqFeature: unknown;
      const result = () => {
        if (options.failTable === table && (!options.failKey || options.failKey === eqKey || options.failKey === eqFeature)) {
          return { data: null, error: { message: "db error" } };
        }
        if (table === "app_settings") {
          if (eqKey === "feature_byok_providers") return { data: { value: options.byokFlag ?? true }, error: null };
          if (eqKey === "feature_user_ai_oauth") return { data: { value: options.oauthFlag ?? true }, error: null };
          if (eqKey === "user_ai_oauth_providers") {
            return {
              data: options.oauthProviders === undefined
                ? { value: ["anthropic", "openai-codex", "openrouter", "kimi-coding", "minimax-code", "zai-coding"] }
                : options.oauthProviders === null
                ? null
                : { value: options.oauthProviders },
              error: null,
            };
          }
        }
        if (table === "user_feature_overrides") {
          if (eqFeature === "feature_user_ai_oauth") return { data: options.oauthOverride ?? null, error: null };
          return { data: null, error: null };
        }
        if (table === "user_ai_routing_preferences") {
          return { data: options.preferences ?? [], error: null };
        }
        return { data: null, error: null };
      };
      const query = {
        eq(column: string, value: unknown) {
          if (column === "key") eqKey = value;
          if (column === "feature_key") eqFeature = value;
          return query;
        },
        in: () => query,
        abortSignal: () => query,
        maybeSingle: () => Promise.resolve(result()),
        then: (resolve: (value: ReturnType<typeof result>) => unknown) =>
          Promise.resolve(result()).then(resolve),
      };
      return {
        select: () => query,
        update(values: Record<string, unknown>) {
          writes.push(values);
          return query;
        },
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      if (options.failRpc === name) {
        const res = Promise.resolve({ data: null, error: { message: "rpc error" } });
        return Object.assign(res, { abortSignal: () => res });
      }
      if (name === "get_user_ai_oauth_statuses") {
        const res = Promise.resolve({ data: options.oauthStatuses ?? [], error: null });
        return Object.assign(res, { abortSignal: () => res });
      }
      if (name === "get_user_ai_provider_key_snapshot") {
        const res = Promise.resolve({ data: options.keySnapshot ?? [], error: null });
        return Object.assign(res, { abortSignal: () => res });
      }
      const res = Promise.resolve({ data: true, error: null });
      return Object.assign(res, { abortSignal: () => res });
    },
  } as unknown as AiRoutingAdmin;
  return { admin, rpcCalls, writes };
}

Deno.test("USER_PROVIDER_CODES covers all 7 codes and resolveUserAiRoute resolves user OAuth with zero cross-kind fallback", async () => {
  assertEquals(USER_PROVIDER_CODES, ["openai", "claude", "gemini", "openrouter", "moonshot", "zai", "minimax"]);

  // Connected OAuth preference returns userTier with oauthRevision and never reads API keys.
  const connected = fakeOAuthAdmin({
    preferences: [{
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "moonshot",
      preferred_model_id: "kimi-for-coding",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    }],
    oauthStatuses: [{
      oauth_provider: "kimi-coding",
      provider_code: "moonshot",
      status: "connected",
      revision: 5,
    }],
  });
  const route = await resolveUserAiRoute(connected.admin, "user-1", "chat");
  assertEquals(route, {
    mode: "user_only",
    allowPlatformFallback: false,
    oauthRevision: 5,
    userTier: {
      provider: "moonshot",
      model: "kimi-for-coding",
      credentialSource: "user",
      authMethod: "oauth",
      oauthProvider: "kimi-coding",
      userId: "user-1",
    },
  });
  assertEquals(connected.rpcCalls.some((c) => c.name === "get_user_ai_provider_key_snapshot"), false);

  // Missing, reauth_required, and disabled never cross-fall-back to API keys.
  const missing = fakeOAuthAdmin({
    preferences: [{
      capability: "chat",
      mode: "user_first",
      preferred_provider_code: "claude",
      preferred_model_id: "claude-sonnet-4-5",
      preferred_auth_method: "oauth",
      allow_platform_fallback: true,
    }],
    oauthStatuses: [],
    keySnapshot: [{ api_key: "should-never-use", updated_at: "2026-01-01" }],
  });
  assertEquals(await resolveUserAiRoute(missing.admin, "user-1", "chat"), {
    mode: "user_first",
    allowPlatformFallback: true,
    reason: "user_oauth_missing",
  });
  assertEquals(missing.rpcCalls.some((c) => c.name === "get_user_ai_provider_key_snapshot"), false);

  const reauth = fakeOAuthAdmin({
    preferences: [{
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "claude",
      preferred_model_id: "claude-sonnet-4-5",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    }],
    oauthStatuses: [{ oauth_provider: "anthropic", status: "reauth_required", revision: 2 }],
  });
  assertEquals(await resolveUserAiRoute(reauth.admin, "user-1", "chat"), {
    mode: "user_only",
    allowPlatformFallback: false,
    reason: "user_oauth_reauth_required",
  });

  const flagOff = fakeOAuthAdmin({
    oauthFlag: false,
    preferences: [{
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "claude",
      preferred_model_id: "claude-sonnet-4-5",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    }],
  });
  assertEquals(await resolveUserAiRoute(flagOff.admin, "user-1", "chat"), {
    mode: "user_only",
    allowPlatformFallback: false,
    reason: "user_oauth_disabled",
  });

  const providerBlocked = fakeOAuthAdmin({
    oauthProviders: ["openrouter"],
    preferences: [{
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "claude",
      preferred_model_id: "claude-sonnet-4-5",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    }],
  });
  assertEquals(await resolveUserAiRoute(providerBlocked.admin, "user-1", "chat"), {
    mode: "user_only",
    allowPlatformFallback: false,
    reason: "user_oauth_disabled",
  });
});

Deno.test("OAuth routing rejects gemini/invalid model and throws on every DB read failure (Rule 3)", async () => {
  const geminiOAuth = fakeOAuthAdmin({
    preferences: [{
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "gemini",
      preferred_model_id: "gemini-2.5-flash",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    }],
  });
  await assertRejects(() => resolveUserAiRoute(geminiOAuth.admin, "user-1", "chat"), Error, "Invalid AI routing preference");

  for (
    const failOpts of [
      { failTable: "app_settings", failKey: "feature_user_ai_oauth" },
      { failTable: "app_settings", failKey: "user_ai_oauth_providers" },
      { failTable: "user_feature_overrides" },
      { failRpc: "get_user_ai_oauth_statuses" },
    ]
  ) {
    const f = fakeOAuthAdmin({
      ...failOpts,
      preferences: [{
        capability: "chat",
        mode: "user_only",
        preferred_provider_code: "claude",
        preferred_model_id: "claude-sonnet-4-5",
        preferred_auth_method: "oauth",
        allow_platform_fallback: false,
      }],
    });
    await assertRejects(() => resolveUserAiRoute(f.admin, "user-1", "chat"), Error);
  }
});

Deno.test("OAuth invalidation marks exact revision, throws when revision is missing, and never cross-marks API keys", async () => {
  const f = fakeOAuthAdmin();
  await markUserOAuthReauth(f.admin, "user-1", "claude", 9);
  assertEquals(f.rpcCalls, [{
    name: "mark_user_ai_oauth_reauth",
    args: {
      p_user_id: "user-1",
      p_oauth_provider: "anthropic",
      p_expected_revision: 9,
      p_error: AI_USER_OAUTH_REAUTH_REQUIRED,
    },
  }]);
  assertEquals(f.writes.length, 0);

  // invalidateRejectedUserTier uses ProviderHttpError.credentialRevision over route.oauthRevision
  const f2 = fakeOAuthAdmin();
  await invalidateRejectedUserTier(
    f2.admin,
    "user-1",
    { mode: "user_only", allowPlatformFallback: false, oauthRevision: 4 },
    new ProviderHttpError("rejected", {
      status: 401,
      provider: "openrouter",
      credentialSource: "user",
      authMethod: "oauth",
      credentialRevision: 6,
    }),
  );
  assertEquals(f2.rpcCalls[0], {
    name: "mark_user_ai_oauth_reauth",
    args: {
      p_user_id: "user-1",
      p_oauth_provider: "openrouter",
      p_expected_revision: 6,
      p_error: AI_USER_OAUTH_REAUTH_REQUIRED,
    },
  });

  // Missing revision throws instead of silently skipping
  await assertRejects(
    () =>
      invalidateRejectedUserTier(
        f2.admin,
        "user-1",
        { mode: "user_only", allowPlatformFallback: false },
        new ProviderHttpError("rejected", {
          status: 401,
          provider: "openrouter",
          credentialSource: "user",
          authMethod: "oauth",
        }),
      ),
    Error,
    "AI OAuth revision missing",
  );

  // invalidateRejectedUserChainTiers branches cleanly on authMethod
  const f3 = fakeOAuthAdmin();
  await invalidateRejectedUserChainTiers(
    f3.admin,
    "user-1",
    { mode: "user_first", allowPlatformFallback: true, fetchedAt: "ts-1", oauthRevision: 3 },
    [
      { credentialSource: "user", authMethod: "oauth", provider: "moonshot", error: AI_USER_OAUTH_REAUTH_REQUIRED, credentialRevision: 8 },
      { credentialSource: "user", authMethod: "api_key", provider: "openai", error: AI_USER_KEY_INVALID },
    ],
  );
  assertEquals(f3.rpcCalls[0], {
    name: "mark_user_ai_oauth_reauth",
    args: {
      p_user_id: "user-1",
      p_oauth_provider: "kimi-coding",
      p_expected_revision: 8,
      p_error: AI_USER_OAUTH_REAUTH_REQUIRED,
    },
  });
  assertEquals(f3.writes, [{ status: "invalid", last_error_code: AI_USER_KEY_INVALID }]);

  await assertRejects(
    () =>
      invalidateRejectedUserChainTiers(
        f3.admin,
        "user-1",
        { mode: "user_only", allowPlatformFallback: false },
        [{ credentialSource: "user", authMethod: "oauth", provider: "claude", error: AI_USER_OAUTH_REAUTH_REQUIRED }],
      ),
    Error,
    "AI OAuth revision missing",
  );
});
