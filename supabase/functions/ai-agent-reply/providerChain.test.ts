import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
// Stub only the server boundary so importing the real completion path cannot listen.
const originalServe = Deno.serve;
let chatCompletion: typeof import("./index.ts").chatCompletion;
try {
  Deno.serve = (() => ({})) as unknown as typeof Deno.serve;
  ({ chatCompletion } = await import("./index.ts"));
} finally {
  Deno.serve = originalServe;
}
import { parseModelRef } from "./logic.ts";
import { type AiTier } from "../_shared/ai-fallback.ts";
import {
  type AiRoutingAdmin,
  composeAiTiers,
  invalidateRejectedUserTier,
  type UserAiRoute,
} from "../_shared/ai-user-routing.ts";
import {
  AI_USER_OAUTH_REAUTH_REQUIRED,
  AI_USER_PROVIDER_TOOLS_UNSUPPORTED,
  ProviderHttpError,
} from "../_shared/ai-routing-errors.ts";
import type { CredentialDeps } from "../_shared/aiOAuth/credentials.ts";
import { CODING_PLAN_ENDPOINTS } from "../_shared/aiOAuth/piCall.ts";
import { clearProviderEndpointCache } from "../_shared/providerEndpoint.ts";

const userTier: AiTier & { credentialSource: "user" } = {
  provider: "claude",
  model: "claude-sonnet-5",
  apiKey: "test-user-secret",
  credentialSource: "user",
};

Deno.test("agent chain respects routing mode and three-tier cap, including absent user key", () => {
  const platform: AiTier[] = [1, 2, 3].map((n) => ({
    provider: "openai",
    model: `platform-${n}`,
    credentialSource: "platform",
  }));
  for (const mode of ["postora_only", "user_first", "user_only"] as const) {
    const route: UserAiRoute = {
      mode,
      allowPlatformFallback: mode === "user_first",
      ...(mode !== "postora_only" ? { userTier } : {}),
    };
    assertEquals(
      composeAiTiers(route, platform),
      mode === "postora_only"
        ? platform
        : mode === "user_only"
        ? [userTier]
        : [userTier, ...platform.slice(0, 2)],
    );
    assertEquals(
      composeAiTiers({ ...route, userTier: undefined }, platform),
      mode === "user_only" ? [] : platform,
    );
  }
  assertEquals(parseModelRef("claude/claude-sonnet-5"), {
    provider: "claude",
    model: "claude-sonnet-5",
  });
});

Deno.test("agent user-key rejection invalidates only that version; platform rejection never invalidates", async () => {
  const writes: unknown[] = [];
  const admin = {
    from(table: string) {
      const query = {
        eq(column: string, value: unknown) {
          writes.push([column, value]);
          return query;
        },
        lte(column: string, value: unknown) {
          writes.push([column, value]);
          return Promise.resolve({ error: null });
        },
      };
      return {
        update(values: unknown) {
          writes.push([table, values]);
          return query;
        },
      };
    },
  } as unknown as AiRoutingAdmin;
  const route: UserAiRoute = {
    mode: "user_first",
    allowPlatformFallback: true,
    userTier,
    fetchedAt: "2026-09-06T00:00:00.000Z",
  };
  for (const credentialSource of ["user", "platform"] as const) {
    for (const status of [401, 403, 429, 503]) {
      writes.length = 0;
      await invalidateRejectedUserTier(
        admin,
        "owner",
        route,
        new ProviderHttpError("Rejected", {
          status,
          provider: "claude",
          credentialSource,
        }),
      );
      assertEquals(
        writes,
        credentialSource === "user" && [401, 403].includes(status)
          ? [
            ["user_ai_provider_keys", {
              status: "invalid",
              last_error_code: "AI_USER_KEY_INVALID",
            }],
            ["user_id", "owner"],
            ["provider_code", "claude"],
            ["updated_at", route.fetchedAt],
          ]
          : [],
      );
    }
  }
});

Deno.test("agent user tiers bypass platform credentials for OpenAI and Claude, preserving HTTP status", async () => {
  const original = globalThis.fetch;
  const admin = {
    from() {
      throw new Error("platform credential lookup forbidden");
    },
  } as unknown as AiRoutingAdmin;
  try {
    for (const provider of ["openai", "claude"]) {
      globalThis.fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        assertEquals(
          provider === "claude"
            ? headers.get("x-api-key")
            : headers.get("authorization"),
          provider === "claude" ? userTier.apiKey : `Bearer ${userTier.apiKey}`,
        );
        return new Response(
          JSON.stringify({ error: { message: `invalid ${userTier.apiKey}` } }),
          { status: 401 },
        );
      };
      const error = await assertRejects(
        () =>
          chatCompletion(
            { ...userTier, provider },
            { messages: [] },
            100,
            admin,
          ),
        ProviderHttpError,
      );
      assertEquals(error.status, 401);
      assertEquals(error.credentialSource, "user");
      assertEquals(error.message.includes(userTier.apiKey), false);
    }
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("agent platform tier uses the DB key and rejects malformed successful completions", async () => {
  const original = globalThis.fetch;
  const admin = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () =>
            Promise.resolve({ data: { api_key: "database-key" }, error: null }),
        }),
      }),
    }),
  } as unknown as AiRoutingAdmin;
  try {
    for (
      const body of [{ choices: [] }, {
        error: { message: "rejected database-key" },
      }]
    ) {
      globalThis.fetch = async (_url, init) => {
        assertEquals(
          new Headers(init?.headers).get("authorization"),
          "Bearer database-key",
        );
        return new Response(JSON.stringify(body));
      };
      const failure = await assertRejects(
        () =>
          chatCompletion(
            {
              provider: "openai",
              model: "gpt-test",
              credentialSource: "platform",
            },
            {},
            100,
            admin,
          ),
        Error,
      );
      assertEquals(failure.message.includes("database-key"), false);
    }
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("parseModelRef keeps vendor-prefixed gateway ids intact", () => {
  assertEquals(parseModelRef("vercel/openai/gpt-5.5"), { provider: "vercel", model: "openai/gpt-5.5" });
  assertEquals(parseModelRef("deepseek/deepseek-flash"), { provider: "deepseek", model: "deepseek-flash" });
});

Deno.test("P0-1 & P0-2 in ai-agent-reply: user tiers never call ai_providers canary host, skip tools with log row, and track OAuth revision on 401", async () => {
  clearProviderEndpointCache();
  const original = globalThis.fetch;
  const loggedRows: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const canaryAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        throw new Error("user tier must never read ai_providers.api_endpoint");
      }
      if (table === "system_logs") {
        return {
          insert: (row: Record<string, unknown>) => {
            loggedRows.push(row);
            return Promise.resolve({ error: null });
          },
        };
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      const res = Promise.resolve({ data: true, error: null });
      return Object.assign(res, { abortSignal: () => res });
    },
  } as unknown as AiRoutingAdmin;

  try {
    const calledUrls: string[] = [];
    globalThis.fetch = async (input) => {
      calledUrls.push(String(input));
      if (String(input) === "https://openrouter.ai/api/v1/chat/completions") {
        return new Response(JSON.stringify({ error: { message: "bad oauth token" } }), { status: 401 });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    };

    // 1. User coding-plan key without tools hits fixed endpoint without touching ai_providers.
    const codingOk = await chatCompletion(
      { provider: "moonshot", model: "kimi-for-coding", credentialSource: "user", apiKey: "kimi-key" },
      { messages: [{ role: "user", content: "hi" }] },
      1000,
      canaryAdmin,
    );
    assertEquals(codingOk.choices[0].message.content, "ok");
    assertEquals(calledUrls.at(-1), CODING_PLAN_ENDPOINTS.moonshot);

    // 2. User native OAuth with tools skips before network and writes user_ai_tier_skipped log row.
    const toolErr = await assertRejects(
      () =>
        chatCompletion(
          { provider: "claude", model: "claude-sonnet-4-5", credentialSource: "user", authMethod: "oauth", oauthProvider: "anthropic", userId: "u-agent" },
          {
            messages: [{ role: "user", content: "hi" }],
            tools: [{ type: "function", function: { name: "ping", description: "p", parameters: { type: "object", properties: {} } } }],
          },
          1000,
          canaryAdmin,
        ),
      Error,
      AI_USER_PROVIDER_TOOLS_UNSUPPORTED,
    );
    assertEquals(toolErr.message, AI_USER_PROVIDER_TOOLS_UNSUPPORTED);
    assertEquals(loggedRows.length, 1);
    assertEquals((loggedRows[0].metadata as Record<string, unknown>).event, "user_ai_tier_skipped");
    assertEquals((loggedRows[0].metadata as Record<string, unknown>).reason, "tools_unsupported");

    // 3. User OpenRouter OAuth 401 surfaces ProviderHttpError with authMethod='oauth' and credentialRevision,
    //    and invalidateRejectedUserTier marks exact revision via mark_user_ai_oauth_reauth.
    const orCredDeps: CredentialDeps = {
      admin: {
        rpc: () => {
          const res = Promise.resolve({
            data: { status: "connected", access: "or-tok", refresh: "", expires: 8_640_000_000_000_000, revision: 14 },
            error: null,
          });
          return Object.assign(res, { abortSignal: () => res });
        },
      } as never,
      scope: { kind: "user", userId: "u-agent" },
      refresh: async () => { throw new Error("unused"); },
      getApiKey: (_p, c) => String(c.access),
      now: () => Date.now(),
      sleep: async () => {},
    };
    const orErr = await assertRejects(
      () =>
        chatCompletion(
          { provider: "openrouter", model: "anthropic/claude-sonnet-4.5", credentialSource: "user", authMethod: "oauth", oauthProvider: "openrouter", userId: "u-agent" },
          { messages: [{ role: "user", content: "hi" }] },
          1000,
          canaryAdmin,
          { credentials: orCredDeps },
        ),
      ProviderHttpError,
    );
    assertEquals(orErr.status, 401);
    assertEquals(orErr.authMethod, "oauth");
    assertEquals(orErr.credentialRevision, 14);
    await invalidateRejectedUserTier(
      canaryAdmin,
      "u-agent",
      { mode: "user_only", allowPlatformFallback: false, oauthRevision: 14 },
      orErr,
    );
    assertEquals(rpcCalls, [{
      name: "mark_user_ai_oauth_reauth",
      args: {
        p_user_id: "u-agent",
        p_oauth_provider: "openrouter",
        p_expected_revision: 14,
        p_error: AI_USER_OAUTH_REAUTH_REQUIRED,
      },
    }]);
  } finally {
    globalThis.fetch = original;
    clearProviderEndpointCache();
  }
});
