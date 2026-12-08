import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  type AiTier,
  callAiChain,
  callChatCompletion,
  callAiWithFallback,
  fetchWithTimeout,
  logAiCall,
  platformChatTiers,
  resolvePlatformApiKey,
  resolveTextModelConfig,
} from "./ai-fallback.ts";
import {
  AI_USER_KEY_INVALID,
  AI_USER_OAUTH_REAUTH_REQUIRED,
  AI_USER_PROVIDER_TOOLS_UNSUPPORTED,
} from "./ai-routing-errors.ts";
import type { AiRoutingAdmin } from "./ai-user-routing.ts";
import { clearProviderEndpointCache } from "./providerEndpoint.ts";
import { callOAuthTier } from "./aiOAuth/chainTier.ts";
import type { CredentialDeps } from "./aiOAuth/credentials.ts";
import { CODING_PLAN_ENDPOINTS } from "./aiOAuth/piCall.ts";
import type { PiCallDeps } from "./aiOAuth/piCall.ts";

function platformAdmin(
  key: string | null = "platform-secret",
  error: unknown = null,
) {
  const providers: string[] = [];
  return {
    providers,
    admin: {
      from: () => ({
        select: () => ({
          eq: (_column: string, provider: string) => {
            providers.push(provider);
            return {
              maybeSingle: () =>
                Promise.resolve({
                  data: key === null ? null : { api_key: key },
                  error,
                }),
            };
          },
        }),
      }),
    } as unknown as AiRoutingAdmin,
  };
}
const userTier: AiTier = {
  provider: "openai",
  model: "user-model",
  credentialSource: "user",
  apiKey: "user-secret",
};
const platformTier: AiTier = {
  provider: "openai",
  model: "platform-model",
  credentialSource: "platform",
};

Deno.test("GPT-5 request parameters are adapted without mutating the Google fallback request", async () => {
  const original = globalThis.fetch;
  const sent: Record<string, unknown>[] = [];
  const request = {
    max_tokens: 4500,
    temperature: 0.1,
    response_format: { type: "json_object" },
  };
  try {
    globalThis.fetch = (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        new Response("{}", { status: sent.length === 1 ? 503 : 200 }),
      );
    };
    const result = await callAiChain(undefined, request, [
      { ...userTier, model: "gpt-5.5" },
      { ...userTier, provider: "google", model: "gemini-3-flash-preview" },
    ]);
    assertEquals(result.response.status, 200);
    assertEquals(sent[0], {
      model: "gpt-5.5",
      max_completion_tokens: 4500,
      response_format: { type: "json_object" },
    });
    assertEquals(sent[1], { ...request, model: "gemini-3-flash-preview" });
    assertEquals(request.max_tokens, 4500);
    assertEquals(request.temperature, 0.1);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("xAI platform models reach xAI with the configured xAI key", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin("xai-secret");
  try {
    globalThis.fetch = (url, init) => {
      assertEquals(url, "https://api.x.ai/v1/chat/completions");
      assertEquals(
        new Headers(init?.headers).get("authorization"),
        "Bearer xai-secret",
      );
      assertEquals(JSON.parse(String(init?.body)), {
        model: "grok-4.3",
        max_tokens: 4500,
        temperature: 0.1,
      });
      return Promise.resolve(new Response("{}"));
    };
    const result = await callAiChain(fake.admin, {
      max_tokens: 4500,
      temperature: 0.1,
    }, [{ ...platformTier, provider: "xai", model: "grok-4.3" }]);
    assertEquals(result.response.status, 200);
    assertEquals(fake.providers, ["xai"]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("explicit completion limits and supported non-reasoning sampling survive OpenAI adaptation", async () => {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  try {
    globalThis.fetch = (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Promise.resolve(new Response("{}"));
    };
    await callAiChain(undefined, {
      max_tokens: 4500,
      max_completion_tokens: 7000,
      temperature: 0.1,
      reasoning_effort: "none",
    }, [{ ...userTier, model: "gpt-5.2" }]);
    assertEquals(sent, {
      model: "gpt-5.2",
      max_completion_tokens: 7000,
      temperature: 0.1,
      reasoning_effort: "none",
    });
    await callAiChain(undefined, { max_tokens: 200, temperature: 0.2 }, [{
      ...userTier,
      model: "gpt-4.1-mini",
    }]);
    assertEquals(sent, {
      model: "gpt-4.1-mini",
      max_tokens: 200,
      temperature: 0.2,
    });
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("OpenAI reaches OpenAI; rejected user credentials never enter platform tiers", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin();
  const headers: string[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      assertEquals(url, "https://api.openai.com/v1/chat/completions");
      headers.push(new Headers(init?.headers).get("authorization")!);
      return new Response(
        JSON.stringify(
          headers.length === 1
            ? { error: { message: "rejected user-secret" } }
            : { choices: [{ message: { content: "ok" } }] },
        ),
        { status: headers.length === 1 ? 401 : 200 },
      );
    };
    const result = await callAiChain(fake.admin, {}, [userTier, platformTier]);
    assertEquals(headers, ["Bearer user-secret", "Bearer platform-secret"]);
    assertEquals(fake.providers, ["openai"]);
    assertEquals(result.credentialSource, "platform");
    assertEquals(result.fallbackReason, "user_tier_failed:401");
    assertEquals(result.tiers.map((tier) => [tier.status, tier.error]), [[
      401,
      "AI_USER_KEY_INVALID",
    ], [200, undefined]]);
    assertEquals(JSON.stringify(result.tiers).includes("user-secret"), false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Claude uses the Anthropic adapter and returns normalised captions", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assertEquals(url, "https://api.anthropic.com/v1/messages");
      assertEquals(new Headers(init?.headers).get("x-api-key"), "user-secret");
      const body = JSON.parse(String(init?.body));
      assertEquals(body.system, "caption");
      assertEquals(body.temperature, undefined);
      return new Response(
        JSON.stringify({
          id: "msg",
          content: [{ type: "text", text: "caption" }],
          stop_reason: "end_turn",
        }),
      );
    };
    const result = await callAiChain(undefined, {
      messages: [{ role: "system", content: "caption" }],
      temperature: 0.4,
    }, [{ ...userTier, provider: "claude" }]);
    assertEquals(
      (await result.response.json()).choices[0].message.content,
      "caption",
    );
    assertEquals(result.credentialSource, "user");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("empty user keys reject the complete chain before any request or platform read", async () => {
  const original = globalThis.fetch;
  let fetched = false;
  const fake = platformAdmin();
  try {
    globalThis.fetch = () => {
      fetched = true;
      throw new Error("unexpected fetch");
    };
    for (const apiKey of ["", " ", undefined]) {
      await assertRejects(
        () =>
          callAiChain(fake.admin, {}, [
            platformTier,
            { ...userTier, apiKey } as AiTier,
          ]),
        Error,
        "User AI tier requires an API key",
      );
    }
    assertEquals(fetched, false);
    assertEquals(fake.providers, []);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("only three tiers run and repeated platform providers resolve their key once", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin();
  const models: string[] = [];
  try {
    globalThis.fetch = async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      return new Response("unavailable", { status: 503 });
    };
    const result = await callAiChain(
      fake.admin,
      {},
      [1, 2, 3, 4].map((n) => ({ ...platformTier, model: `m${n}` })),
    );
    assertEquals(models, ["m1", "m2", "m3"]);
    assertEquals(fake.providers, ["openai"]);
    assertEquals(result.tiers[3].reason, "tier_cap");
    assertEquals(result.tiers[3].status, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("response body is aborted under the same tier deadline", async () => {
  const original = globalThis.fetch;
  let signal: AbortSignal | undefined;
  try {
    globalThis.fetch = async (_url, init) => {
      signal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        }),
      );
    };
    await assertRejects(
      () =>
        fetchWithTimeout("https://api.openai.com/v1/chat/completions", {}, 10),
      Error,
    );
    assertEquals(signal?.aborted, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("platform DB keys outrank env, missing rows use env, and read errors throw", async () => {
  const original = Deno.env.get;
  Deno.env.get = (name: string) => `env:${name}`;
  try {
    assertEquals(
      await resolvePlatformApiKey(
        platformAdmin("database-key").admin,
        "openai",
      ),
      "database-key",
    );
    for (
      const [provider, env] of [
        ["openai", "OPENAI_API_KEY"],
        ["claude", "ANTHROPIC_API_KEY"],
        ["gemini", "GOOGLE_AI_STUDIO_KEY"],
        ["google", "GOOGLE_AI_STUDIO_KEY"],
        ["openrouter", "OPENROUTER_API_KEY"],
      ]
    ) {
      assertEquals(
        await resolvePlatformApiKey(platformAdmin(null).admin, provider),
        `env:${env}`,
      );
      assertEquals(
        await resolvePlatformApiKey(undefined, provider),
        `env:${env}`,
      );
    }
    await assertRejects(
      () =>
        resolvePlatformApiKey(
          platformAdmin(null, { message: "read failed" }).admin,
          "openai",
        ),
      Error,
      "Platform AI key read failed",
    );
  } finally {
    Deno.env.get = original;
  }
});

Deno.test("legacy wrapper preserves the configured three-tier provider and model order", async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = Deno.env.get;
  Deno.env.get = () => "platform-env";
  const calls: string[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push(`${url}:${JSON.parse(String(init?.body)).model}`);
      return new Response("down", { status: 503 });
    };
    const result = await callAiWithFallback(
      {},
      "openrouter",
      "vendor/primary",
      "google",
      "google/gemini-fallback",
      "google",
      "gemini-floor",
    );
    assertEquals(result.tiers.map(({ provider, model }) => [provider, model]), [
      ["openrouter", "vendor/primary"],
      ["google", "google/gemini-fallback"],
      ["google", "gemini-floor"],
    ]);
    assertEquals(calls, [
      "https://openrouter.ai/api/v1/chat/completions:vendor/primary",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions:gemini-fallback",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions:gemini-floor",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalEnv;
  }
});

Deno.test("a user-only chain rejected with 401 keeps AI_USER_KEY_INVALID instead of a generic outage", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("{}", { status: 401 });
    const result = await callAiChain(undefined, {}, [
      {
        provider: "openai",
        model: "gpt-test",
        credentialSource: "user",
        apiKey: "user-key",
      },
    ]);
    assertEquals(result.response.status, 502);
    assertEquals(result.errorCode, "AI_USER_KEY_INVALID");
    assertEquals(await result.response.json(), {
      error: "AI_USER_KEY_INVALID",
    });
    // A platform tier in the chain means it was an outage, not a bad key.
    const mixed = await callAiChain(undefined, {}, [
      {
        provider: "openai",
        model: "gpt-test",
        credentialSource: "user",
        apiKey: "user-key",
      },
      {
        provider: "openai",
        model: "gpt-floor",
        credentialSource: "platform",
        apiKey: "platform-key",
      },
    ]);
    assertEquals(mixed.errorCode, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("a data-driven zai tier with no saved key and no env var is skipped, never sent the Google key", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = Deno.env.get;
  clearProviderEndpointCache();
  const fakeAdmin = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () =>
            Promise.resolve({
              data: table === "ai_providers"
                ? { api_endpoint: "https://api.z.ai/api/paas/v4", api_type: "openai", is_active: true, api_key_env_var: "ZAI_API_KEY" }
                : null,
              error: null,
            }),
        }),
      }),
    }),
  } as unknown as AiRoutingAdmin;
  let fetched = 0;
  try {
    Deno.env.get = (name: string) => name === "GOOGLE_AI_STUDIO_KEY" ? "google-secret" : undefined;
    globalThis.fetch = () => {
      fetched++;
      return Promise.reject(new Error("fetch must not run"));
    };
    const result = await callAiChain(fakeAdmin, {}, [
      { provider: "zai", model: "glm-5", credentialSource: "platform" },
    ]);
    assertEquals(result.tiers[0].error, "API key not configured");
    assertEquals(fetched, 0);
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalGet;
  }
});

Deno.test("a data-driven vercel tier reaches its ai_providers endpoint with the platform key", async () => {
  const original = globalThis.fetch;
  clearProviderEndpointCache();
  const fakeAdmin = {
    from: (table: string) => {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: {
                    api_endpoint: "https://ai-gateway.vercel.sh/v1",
                    api_type: "openai",
                    is_active: true,
                  },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === "provider_api_keys") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: { api_key: "k" }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  } as unknown as AiRoutingAdmin;
  let requestedUrl: RequestInfo | URL | undefined;
  try {
    globalThis.fetch = async (url, init) => {
      requestedUrl = url;
      assertEquals(
        new Headers(init?.headers).get("authorization"),
        "Bearer k",
      );
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
      );
    };
    const result = await callAiChain(fakeAdmin, {}, [
      { provider: "vercel", model: "openai/gpt-5", credentialSource: "platform" },
    ]);
    assertEquals(
      requestedUrl,
      "https://ai-gateway.vercel.sh/v1/chat/completions",
    );
    assertEquals(result.providerUsed, "vercel");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("callChatCompletion sends one shaped request to one tier, with the platform key", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin("or-secret");
  try {
    globalThis.fetch = (url, init) => {
      assertEquals(url, "https://openrouter.ai/api/v1/chat/completions");
      assertEquals(new Headers(init?.headers).get("authorization"), "Bearer or-secret");
      assertEquals(JSON.parse(String(init?.body)).model, "mistralai/ministral-8b-2512");
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const response = await callChatCompletion(
      fake.admin as unknown as AiRoutingAdmin,
      { provider: "openrouter", model: "mistralai/ministral-8b-2512" },
      { messages: [], response_format: { type: "json_object" } },
      1000,
    );
    assertEquals(response.status, 200);
  } finally {
    globalThis.fetch = original;
  }
});

// ===========================================================================
// OAuth tiers (spec 2026-11-12-ai-provider-auth-methods-design.md §6.2).
// The pi-ai boundary is injected; no test below reaches the network through
// callPiOAuth. globalThis.fetch is still stubbed for the API-key tiers that
// the OAuth tiers fall over to.
// ===========================================================================

const claudeOauthTier: AiTier = {
  provider: "claude",
  model: "claude-sonnet-4-5",
  credentialSource: "platform",
  authMethod: "oauth",
};

/** CredentialDeps backed by one in-memory connection row. */
function oauthCredentialDeps(
  credentials: Record<string, unknown> | null,
  status = "connected",
): CredentialDeps {
  const row = { credentials, status };
  return {
    admin: {
      rpc(name: string, _args: Record<string, unknown>) {
        if (name === "get_ai_oauth_credentials") {
          const response = Promise.resolve({
            data: credentials === null ? null : { ...credentials, status: row.status },
            error: null,
          });
          return Object.assign(response, { abortSignal: () => response });
        }
        return Promise.resolve({ data: null, error: null });
      },
    } as never,
    refresh: async () => {
      throw new Error("must not refresh in chain tests");
    },
    getApiKey: () => "oauth-key",
    now: () => 0,
    sleep: async () => {},
  };
}

function piAnswering(text: string): PiCallDeps {
  return {
    getModel: () => ({ id: "stub" }),
    complete: async () => ({
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: { input: 1, output: 1, totalTokens: 2 },
    }),
  };
}

Deno.test("oauth tier with flag off records oauth_disabled and falls to api-key tier 2", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin("platform-secret");
  try {
    globalThis.fetch = () => Promise.resolve(new Response("{}", { status: 200 }));
    const result = await callAiChain(fake.admin, { max_tokens: 10 }, [
      claudeOauthTier,
      { ...platformTier, provider: "openai", model: "platform-model" },
    ], { enabled: async () => false });
    assertEquals(result.tierUsed, "fallback");
    assertEquals(result.providerUsed, "openai");
    assertEquals(result.tiers[0].authMethod, "oauth");
    assertEquals(result.tiers[0].error, "oauth_disabled");
    assertEquals(result.tiers[1].status, 200);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("oauth tier with flag on answers through pi and records authMethod oauth", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin("platform-secret");
  let providerFetches = 0;
  try {
    globalThis.fetch = () => {
      providerFetches++;
      return Promise.resolve(new Response("{}", { status: 500 }));
    };
    const result = await callAiChain(fake.admin, { max_tokens: 10 }, [claudeOauthTier], {
      enabled: async () => true,
      providerActive: async () => true,
      credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
      pi: piAnswering("ok"),
    });
    assertEquals(providerFetches, 0, "an oauth tier must not hit the provider REST endpoint");
    assertEquals(result.tierUsed, "primary");
    assertEquals(result.providerUsed, "claude");
    assertEquals(result.modelUsed, "claude-sonnet-4-5");
    assertEquals(result.tiers[0].authMethod, "oauth");
    assertEquals(result.tiers[0].status, 200);
    const body = await result.response.json();
    assertEquals(body.choices[0].message.content, "ok");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("oauth tier with tools records oauth_tools_unsupported", async () => {
  const result = await callAiChain(platformAdmin().admin, {
    max_tokens: 10,
    messages: [{ role: "user", content: "Test tool gate" }],
    tools: [{ type: "function", function: { name: "x", description: "Read fixture", parameters: { type: "object", properties: {} } } }],
  }, [claudeOauthTier], {
    enabled: async () => true,
    toolsEnabled: async () => false,
    providerActive: async () => true,
    credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
    pi: piAnswering("unused"),
  });
  assertEquals(result.tiers[0].error, "oauth_tools_unsupported");
  assertEquals(result.response.status, 502);
});

Deno.test("oauth tier on provider without pi oauth records oauth_unsupported_provider", async () => {
  const result = await callAiChain(platformAdmin().admin, { max_tokens: 10 }, [
    { ...claudeOauthTier, provider: "xai", model: "grok-4.3" },
  ], {
    enabled: async () => true,
    providerActive: async () => true,
    credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
    pi: piAnswering("unused"),
  });
  assertEquals(result.tiers[0].error, "oauth_unsupported_provider");
});

Deno.test("oauth credential reauth_required records the code and falls over", async () => {
  const original = globalThis.fetch;
  const fake = platformAdmin("platform-secret");
  try {
    globalThis.fetch = () => Promise.resolve(new Response("{}", { status: 200 }));
    const result = await callAiChain(fake.admin, { max_tokens: 10 }, [
      claudeOauthTier,
      { ...platformTier, provider: "openai", model: "platform-model" },
    ], {
      enabled: async () => true,
      providerActive: async () => true,
      credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }, "reauth_required"),
      pi: piAnswering("unused"),
    });
    assertEquals(result.tiers[0].error, "reauth_required");
    assertEquals(result.tierUsed, "fallback");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("oauth tier on a deactivated provider records oauth_provider_disabled without reading credentials", async () => {
  let credentialReads = 0;
  const credentials = oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 });
  const admin = credentials.admin as unknown as { rpc: (n: string, a: Record<string, unknown>) => Promise<unknown> };
  const rpc = admin.rpc.bind(admin);
  admin.rpc = (n, a) => {
    credentialReads++;
    return rpc(n, a);
  };
  const result = await callAiChain(platformAdmin().admin, { max_tokens: 10 }, [claudeOauthTier], {
    enabled: async () => true,
    providerActive: async () => false,
    credentials,
    pi: piAnswering("unused"),
  });
  assertEquals(result.tiers[0].error, "oauth_provider_disabled");
  assertEquals(credentialReads, 0);
});

Deno.test("an oauth refresh that outlasts the tier deadline records refresh_timeout", async () => {
  const credentials: CredentialDeps = {
    ...oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
    admin: {
      rpc: () => {
        const stalled = new Promise(() => {});
        return Object.assign(stalled, { abortSignal: () => stalled });
      }, // the credential read never answers
    } as never,
  };
  const outcome = await callOAuthTier(undefined, claudeOauthTier, { max_tokens: 10 }, 20, {
    enabled: async () => true,
    providerActive: async () => true,
    credentials,
    pi: piAnswering("unused"),
  });
  assertEquals(outcome, { error: "refresh_timeout" });
});

Deno.test("a stalled oauth gate check counts against the same tier deadline", async () => {
  const outcome = await callOAuthTier(undefined, claudeOauthTier, { max_tokens: 10 }, 20, {
    enabled: () => new Promise(() => {}), // the flag read never answers
    providerActive: async () => true,
    credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
    pi: piAnswering("unused"),
  });
  assertEquals(outcome, { error: "refresh_timeout" });
});

Deno.test("callChatCompletion refuses Claude and a missing key without calling out", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = () => {
      throw new Error("must not be called");
    };
    const claude = await callChatCompletion(platformAdmin().admin as unknown as AiRoutingAdmin, { provider: "claude", model: "x" }, {}, 1000);
    assertEquals(claude.status, 400);
    const noKey = await callChatCompletion(platformAdmin(null).admin as unknown as AiRoutingAdmin, { provider: "openai", model: "gpt-5.4-nano" }, {}, 1000);
    assertEquals(noKey.status, 401);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("failed OAuth tier keeps attempt.status as 0 and records upstreamStatus separately", async () => {
  const result = await callAiChain(platformAdmin().admin, { max_tokens: 10 }, [claudeOauthTier], {
    enabled: async () => true,
    providerActive: async () => true,
    credentials: oauthCredentialDeps({ access: "a", refresh: "r", expires: 1_000_000 }),
    pi: {
      getModel: (provider, modelId) => ({ provider, id: modelId }),
      complete: async () => ({
        content: [{ type: "text", text: "" }],
        stopReason: "stop",
        usage: { input: 1, output: 0, totalTokens: 1 },
      }),
    },
  });

  assertEquals(result.tiers[0].status, 0);
  assertEquals(result.tiers[0].upstreamStatus, 200);
  assertEquals(result.tiers[0].error, "oauth_response_invalid: upstream returned empty text output (stopReason=stop)");

  const loggedRows: Array<Record<string, unknown>> = [];
  const logClient = {
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        loggedRows.push(row);
        return Promise.resolve({ error: null });
      },
    }),
  };
  await logAiCall(logClient as never, "chat", "test", "u1", false, result);
  const tierMeta = (loggedRows[0].metadata as { tiers: { primary: { status: number; upstream_status: number } } }).tiers.primary;
  assertEquals(tierMeta.status, 0);
  assertEquals(tierMeta.upstream_status, 200);
});

Deno.test("callAiChain skips OAuth tier with catalogue read error instead of oauth_model_unsupported", async () => {
  const original = globalThis.fetch;
  const catalogErrorAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => {
              const q = { abortSignal: () => q, maybeSingle: async () => ({ data: { id: "prov-kimi" }, error: null }) };
              return q;
            },
          }),
        };
      }
      if (table === "ai_models") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          then: (resolve: (v: { data: null; error: { message: string } }) => void) =>
            resolve({ data: null, error: { message: "catalog timeout" } }),
        };
        return q;
      }
      if (table === "system_settings") {
        return {
          select: () => ({
            eq: () => {
              const q = { abortSignal: () => q, maybeSingle: async () => ({ data: null, error: null }) };
              return q;
            },
          }),
        };
      }
      if (table === "provider_api_keys") {
        return {
          select: () => ({
            eq: () => {
              const q = { abortSignal: () => q, maybeSingle: async () => ({ data: { api_key: "fallback-secret" }, error: null }) };
              return q;
            },
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  try {
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "ok" } }] });
    const result = await callAiChain(
      catalogErrorAdmin as unknown as AiRoutingAdmin,
      { max_tokens: 10 },
      [
        { provider: "moonshot", model: "kimi-k2-live", credentialSource: "platform", authMethod: "oauth" },
        { ...platformTier, provider: "openai", model: "gpt-4.1-mini" },
      ],
    );
    assertEquals(result.tiers[0].error, "oauth_configuration_read_failed");
    assertEquals(result.tierUsed, "fallback");
    assertEquals(result.providerUsed, "openai");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("third-tier OAuth catalog read failure degrades tier 3 to floor and lets user override and primary tiers run", async () => {
  const original = globalThis.fetch;
  const settingsRows = [
    { key: "default_ai_model_chat", value: { provider_code: "openai", model_id: "gpt-4.1-mini" } },
    { key: "default_ai_model_chat_fallback", value: { provider_code: "claude", model_id: "claude-sonnet-4-5" } },
    { key: "default_ai_model_chat_fallback_2", value: { provider_code: "zai", model_id: "glm-live-only", auth_method: "oauth" } },
  ];
  const admin = {
    from(table: string) {
      if (table === "system_settings") {
        const q = {
          select: () => q,
          in: () => q,
          abortSignal: () => q,
          then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: settingsRows, error: null }),
        };
        return q;
      }
      if (table === "ai_models") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: { message: "catalog read failed" } }),
        };
        return q;
      }
      if (table === "user_ai_model_overrides") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          maybeSingle: () => Promise.resolve({
            data: { provider: "openai", model: "gpt-4.1", auth_method: "api_key", expires_at: null },
            error: null,
          }),
        };
        return q;
      }
      if (table === "provider_api_keys") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          maybeSingle: () => Promise.resolve({ data: { api_key: "sk-working" }, error: null }),
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    },
  };

  try {
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "ok" } }] });
    const config = await resolveTextModelConfig(admin as never, "user-1", "chat");
    assertEquals(config.primaryProvider, "openai");
    assertEquals(config.primaryModel, "gpt-4.1");
    assertEquals(config.source, "user_override");

    const chainResult = await callAiChain(
      admin as unknown as AiRoutingAdmin,
      { messages: [{ role: "user", content: "hi" }] },
      platformChatTiers(config),
    );
    assertEquals(chainResult.response.status, 200);
    assertEquals(chainResult.tierUsed, "primary");
    assertEquals(chainResult.modelUsed, "gpt-4.1");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("P0-1: user tiers (api_key and oauth) never consult ai_providers.api_endpoint canary host and reject unknown user providers", async () => {
  clearProviderEndpointCache();
  const original = globalThis.fetch;
  const canaryAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        throw new Error("user tier must never read ai_providers.api_endpoint");
      }
      return {
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      };
    },
  } as unknown as AiRoutingAdmin;

  try {
    const calledUrls: string[] = [];
    globalThis.fetch = async (input) => {
      calledUrls.push(String(input));
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    };

    // Unknown user provider throws before any fetch or ai_providers read.
    await assertRejects(
      () =>
        callAiChain(canaryAdmin, { messages: [{ role: "user", content: "hi" }] }, [
          { provider: "canary-custom", model: "m1", credentialSource: "user", apiKey: "u-key" },
        ]),
      Error,
      "has no fixed endpoint",
    );
    assertEquals(calledUrls, []);

    // moonshot / zai / minimax API keys route strictly to fixed coding endpoints.
    for (
      const [provider, expectedUrl] of [
        ["moonshot", CODING_PLAN_ENDPOINTS.moonshot],
        ["zai", CODING_PLAN_ENDPOINTS.zai],
        ["minimax", CODING_PLAN_ENDPOINTS.minimax],
      ] as const
    ) {
      const res = await callAiChain(canaryAdmin, { messages: [{ role: "user", content: "hi" }] }, [
        { provider, model: "model-1", credentialSource: "user", apiKey: "user-secret" },
      ]);
      assertEquals(res.response.status, 200);
      assertEquals(res.tiers[0].authMethod, "api_key");
      assertEquals(calledUrls.at(-1), expectedUrl);
    }
  } finally {
    globalThis.fetch = original;
    clearProviderEndpointCache();
  }
});

Deno.test("user openrouter OAuth uses fixed endpoint with revision tracking and maps 401 to AI_USER_OAUTH_REAUTH_REQUIRED", async () => {
  const original = globalThis.fetch;
  const seenUrls: string[] = [];
  const seenRedirects: Array<RequestRedirect | undefined> = [];
  const credDeps: CredentialDeps = {
    admin: {
      rpc(name: string) {
        if (name === "get_user_ai_oauth_credentials") {
          const res = Promise.resolve({
            data: { status: "connected", access: "or-user-tok", refresh: "", expires: 8_640_000_000_000_000, revision: 12 },
            error: null,
          });
          return Object.assign(res, { abortSignal: () => res });
        }
        return Promise.resolve({ data: null, error: null });
      },
    } as never,
    scope: { kind: "user", userId: "u-or" },
    refresh: async () => {
      throw new Error("no refresh");
    },
    getApiKey: (_p, c) => String(c.access),
    now: () => Date.now(),
    sleep: async () => {},
  };

  try {
    globalThis.fetch = async (input, init) => {
      seenUrls.push(String(input));
      seenRedirects.push(init?.redirect);
      return new Response("unauthorized", { status: 401 });
    };
    const res = await callAiChain(
      undefined,
      { messages: [{ role: "user", content: "hi" }] },
      [{ provider: "openrouter", model: "anthropic/claude-sonnet-4.5", credentialSource: "user", authMethod: "oauth", oauthProvider: "openrouter", userId: "u-or" }],
      { credentials: credDeps },
    );
    assertEquals(seenUrls, ["https://openrouter.ai/api/v1/chat/completions"]);
    assertEquals(seenRedirects, ["error"]);
    assertEquals(res.errorCode, AI_USER_OAUTH_REAUTH_REQUIRED);
    assertEquals(res.tiers[0].authMethod, "oauth");
    assertEquals(res.tiers[0].credentialRevision, 12);
    assertEquals(res.tiers[0].status, 401);
    assertEquals(res.tiers[0].error, AI_USER_OAUTH_REAUTH_REQUIRED);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("P0-2: tool-bearing requests skip text-only and user-scope native OAuth tiers with system_logs row, while openrouter OAuth supports tools", async () => {
  const original = globalThis.fetch;
  const loggedRows: Array<Record<string, unknown>> = [];
  const logAdmin = {
    from(table: string) {
      if (table === "system_logs") {
        return {
          insert: (row: Record<string, unknown>) => {
            loggedRows.push(row);
            return Promise.resolve({ error: null });
          },
        };
      }
      if (table === "provider_api_keys") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: { api_key: "plat-key" }, error: null }) }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  } as unknown as AiRoutingAdmin;

  const toolBody = {
    messages: [{ role: "user", content: "check order" }],
    tools: [{ type: "function", function: { name: "lookup", description: "d", parameters: { type: "object", properties: {} } } }],
  };

  try {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount++;
      return Response.json({ choices: [{ message: { role: "assistant", content: "done" } }] });
    };

    // user_only native OAuth (claude) -> skipped before network, returns AI_USER_PROVIDER_TOOLS_UNSUPPORTED.
    const userOnlyNative = await callAiChain(
      logAdmin,
      toolBody,
      [{ provider: "claude", model: "claude-sonnet-4-5", credentialSource: "user", authMethod: "oauth", oauthProvider: "anthropic", userId: "u-1" }],
      { capability: "agent", logSource: "test-agent" },
    );
    assertEquals(fetchCount, 0);
    assertEquals(userOnlyNative.errorCode, AI_USER_PROVIDER_TOOLS_UNSUPPORTED);
    assertEquals(userOnlyNative.tiers[0].reason, "tools_unsupported");
    assertEquals(userOnlyNative.fallbackReason, "user_tier_skipped:tools_unsupported");
    assertEquals(loggedRows.length, 1);
    assertEquals((loggedRows[0].metadata as Record<string, unknown>).event, "user_ai_tier_skipped");
    assertEquals((loggedRows[0].metadata as Record<string, unknown>).reason, "tools_unsupported");

    // user_first coding-plan API key (moonshot) -> skipped with log row, falls back to platform tier.
    const userFirstCoding = await callAiChain(
      logAdmin,
      toolBody,
      [
        { provider: "moonshot", model: "kimi-for-coding", credentialSource: "user", apiKey: "kimi-secret" },
        { provider: "openai", model: "gpt-4.1-mini", credentialSource: "platform" },
      ],
      { capability: "agent", logSource: "test-agent", userId: "u-1" },
    );
    assertEquals(userFirstCoding.response.status, 200);
    assertEquals(userFirstCoding.tierUsed, "fallback");
    assertEquals(userFirstCoding.tiers[0].reason, "tools_unsupported");
    assertEquals(userFirstCoding.fallbackReason, "user_tier_skipped:tools_unsupported");
    assertEquals(fetchCount, 1);
    assertEquals(loggedRows.length, 2);

    // openrouter user OAuth DOES support tools.
    const orCredDeps: CredentialDeps = {
      admin: {
        rpc: () => {
          const res = Promise.resolve({
            data: { status: "connected", access: "or-tok", refresh: "", expires: 8_640_000_000_000_000, revision: 3 },
            error: null,
          });
          return Object.assign(res, { abortSignal: () => res });
        },
      } as never,
      scope: { kind: "user", userId: "u-1" },
      refresh: async () => { throw new Error("unused"); },
      getApiKey: (_p, c) => String(c.access),
      now: () => Date.now(),
      sleep: async () => {},
    };
    const orToolRes = await callAiChain(
      logAdmin,
      toolBody,
      [{ provider: "openrouter", model: "anthropic/claude-sonnet-4.5", credentialSource: "user", authMethod: "oauth", oauthProvider: "openrouter", userId: "u-1" }],
      { credentials: orCredDeps, capability: "agent" },
    );
    assertEquals(orToolRes.response.status, 200);
    assertEquals(fetchCount, 2);
    assertEquals(loggedRows.length, 2);
  } finally {
    globalThis.fetch = original;
  }
});
