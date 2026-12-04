import { assertEquals } from "jsr:@std/assert@1";
import { TOOL_REGISTRY, type RegisteredToolName } from "./toolRegistry.ts";
import type { McpAdminClient } from "./index.ts";

type MockResponse = { status: number; data: unknown };

function base64UrlSha256(text: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)).then((buf) => {
    const bytes = new Uint8Array(buf);
    let str = "";
    for (const b of bytes) str += String.fromCharCode(b);
    return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  });
}

function collectLeafPaths(value: unknown, prefix = ""): string[] {
  if (value === null || value === undefined || typeof value !== "object") {
    return prefix ? [prefix] : [];
  }
  if (Array.isArray(value)) {
    const arrayPrefix = `${prefix}[]`;
    if (value.length === 0) return [];
    const paths = new Set<string>();
    for (const item of value) {
      for (const p of collectLeafPaths(item, arrayPrefix)) {
        paths.add(p);
      }
    }
    return [...paths];
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return prefix ? [prefix] : [];
  const paths: string[] = [];
  for (const [k, v] of entries) {
    const next = prefix ? `${prefix}.${k}` : k;
    for (const p of collectLeafPaths(v, next)) {
      paths.push(p);
    }
  }
  return paths;
}

function assertProvenanceCovered(toolName: RegisteredToolName, payload: unknown): void {
  const provenance = TOOL_REGISTRY[toolName].outputProvenance as Record<string, string>;
  const paths = collectLeafPaths(payload);
  for (const path of paths) {
    const direct = provenance[path];
    // Allow declared container objects/arrays like `config.business_profile` or `templates[].components`
    // to cover nested owner-authored keys inside structured JSON objects or arrays.
    const ancestorMatch = Object.keys(provenance).find((declared) =>
      (path.startsWith(`${declared}.`) || path.startsWith(`${declared}[]`)) &&
      provenance[declared] === "owner_authored"
    );
    const resolved = direct ?? (ancestorMatch ? provenance[ancestorMatch] : undefined);
    assertEquals(
      resolved === "owner_authored" || resolved === "postora_generated",
      true,
      `${toolName}: response field "${path}" is missing or not owner_authored/postora_generated in outputProvenance (got ${String(resolved)})`,
    );
  }
}

async function callMcpTool(
  app: { fetch: (req: Request) => Response | Promise<Response> },
  path: "/mcp" | "/mcp/read" | "/mcp/inbox",
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ httpStatus: number; isError: boolean; parsed: Record<string, unknown>; rawText: string }> {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const rpc = await res.json();
  if (rpc.error) {
    return {
      httpStatus: res.status,
      isError: true,
      parsed: rpc.error,
      rawText: JSON.stringify(rpc.error),
    };
  }
  const text: string = rpc.result?.content?.[0]?.text ?? "";
  let parsed: Record<string, unknown> = {};
  const errorJsonPrefixMatch = text.match(/^Postora API error \d+: (.+)$/);
  try {
    parsed = JSON.parse(errorJsonPrefixMatch ? errorJsonPrefixMatch[1] : text);
  } catch {
    parsed = { text };
  }
  return {
    httpStatus: res.status,
    isError: Boolean(rpc.result?.isError),
    parsed,
    rawText: text,
  };
}

Deno.test("MCP Phase 2: all 15 read tools enforce scopes, endpoint split, input validation, and outputProvenance", async () => {
  const origServe = Deno.serve;
  const origEnvGet = Deno.env.get;
  const origFetch = globalThis.fetch;

  const ownerId = "a2000000-0000-4000-8000-000000000001";
  const accountId = "b2000000-0000-4000-8000-000000000001";
  const ownerApiKey = "postora-p2";
  // Build >=16-char tokens from short pieces to satisfy resolveOAuthToken without long literal secrets.
  const oauthBasicToken = ["oa", "p2", "ok", "1"].join("-").padEnd(20, "0");
  const oauthBasicHash = await base64UrlSha256(oauthBasicToken);
  const oauthEmptyToken = ["oa", "p2", "no", "0"].join("-").padEnd(20, "0");
  const oauthEmptyHash = await base64UrlSha256(oauthEmptyToken);

  Deno.env.get = (k: string) =>
    k === "SUPABASE_URL"
      ? "https://api-fixture.invalid"
      : k === "SUPABASE_SERVICE_ROLE_KEY"
      ? "srk-1"
      : undefined;
  Deno.serve = (() => ({}) as unknown as Deno.HttpServer<Deno.NetAddr>) as unknown as typeof Deno.serve;

  const { createMcpApp } = await import("./index.ts");
  Deno.serve = origServe;
  Deno.env.get = origEnvGet;

  const n8nCalls: Array<{ method: string; pathname: string; searchParams: URLSearchParams }> = [];
  let nextResponse: MockResponse = { status: 200, data: { success: true } };

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    n8nCalls.push({
      method: init?.method ?? "GET",
      pathname: url.pathname,
      searchParams: url.searchParams,
    });
    return Promise.resolve(Response.json(nextResponse.data, { status: nextResponse.status }));
  }) as typeof fetch;

  const admin = {
    from: (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { id: ownerId, api_key: ownerApiKey },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === "mcp_oauth_tokens") {
        return {
          select: () => ({
            eq: (_col: string, hash: string) => ({
              maybeSingle: () => {
                if (hash === oauthBasicHash) {
                  return Promise.resolve({
                    data: {
                      id: "tok-basic",
                      user_id: ownerId,
                      expires_at: "2099-01-01T00:00:00Z",
                      revoked_at: null,
                      scopes: ["accounts:read", "posts:read"],
                    },
                    error: null,
                  });
                }
                if (hash === oauthEmptyHash) {
                  return Promise.resolve({
                    data: {
                      id: "tok-empty",
                      user_id: ownerId,
                      expires_at: "2099-01-01T00:00:00Z",
                      revoked_at: null,
                      scopes: [],
                    },
                    error: null,
                  });
                }
                return Promise.resolve({ data: null, error: null });
              },
            }),
          }),
          update: () => ({ eq: () => ({ then: () => {} }) }),
        };
      }
      if (table === "system_logs") {
        return { insert: () => Promise.resolve({ error: null }) };
      }
      throw new Error(`Unexpected admin table query: ${table}`);
    },
  } as unknown as McpAdminClient;

  const app = createMcpApp({
    admin,
    supabaseUrl: "https://api-fixture.invalid",
    apiOrigin: "https://api-fixture.invalid",
    appOrigin: "https://app-fixture.invalid",
  });

  const cases: Array<{
    tool: RegisteredToolName;
    args: Record<string, unknown>;
    expectedPath: string;
    expectedQuery?: Record<string, string>;
    oauthAllowedWithBasic: boolean;
    response: Record<string, unknown>;
  }> = [
    {
      tool: "list_pinterest_boards",
      args: { social_account_id: accountId },
      expectedPath: "/functions/v1/n8n-api/api/v1/pinterest/boards",
      expectedQuery: { social_account_id: accountId },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        social_account_id: accountId,
        boards: [{ id: "board-1", name: "Ideas", privacy: "PUBLIC", pin_count: 5 }],
      },
    },
    {
      tool: "get_tiktok_creator_info",
      args: { social_account_id: accountId },
      expectedPath: "/functions/v1/n8n-api/api/v1/tiktok/creator-info",
      expectedQuery: { social_account_id: accountId },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        social_account_id: accountId,
        creator_username: "creator",
        creator_nickname: "Creator",
        privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
        comment_disabled: false,
        duet_disabled: false,
        stitch_disabled: true,
        max_video_post_duration_sec: 600,
        creator_posting_blocked: false,
        posting_blocked_reason: null,
      },
    },
    {
      tool: "check_all_accounts_health",
      args: { platform: "instagram", only_unhealthy: true },
      expectedPath: "/functions/v1/n8n-api/api/v1/accounts/health/all",
      expectedQuery: { platform: "instagram", only_unhealthy: "true" },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        summary: { total: 2, healthy: 1, unhealthy: 1, indeterminate: 0 },
        accounts: [{
          id: accountId,
          platform: "instagram",
          is_active: true,
          needs_reauth: true,
          failure_count: 2,
          refresh_error_code: "TOKEN_EXPIRED",
          token_expires_at: "2026-12-01T00:00:00Z",
          token_expired: true,
          days_until_expiry: -3,
          healthy: false,
        }],
      },
    },
    {
      tool: "list_media",
      args: { file_type: "image", limit: 10, offset: 0 },
      expectedPath: "/functions/v1/n8n-api/api/v1/media",
      expectedQuery: { file_type: "image", limit: "10", offset: "0" },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        limit: 10,
        offset: 0,
        has_more: false,
        media: [{
          id: "m-1",
          filename: "banner.png",
          file_type: "image",
          mime_type: "image/png",
          file_size: 2048,
          storage_bucket: "media",
          folder_path: "/",
          platforms: ["instagram"],
          keep_forever: true,
          created_at: "2026-12-01T00:00:00Z",
          expires_at: null,
        }],
      },
    },
    {
      tool: "list_brand_profiles",
      args: { include_inactive_accounts: false },
      expectedPath: "/functions/v1/n8n-api/api/v1/profiles",
      expectedQuery: { include_inactive_accounts: "false" },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        profiles: [{
          id: "prof-1",
          name: "Main Brand",
          is_public: false,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          account_count: 1,
          accounts: [{
            id: accountId,
            platform: "instagram",
            is_active: true,
            needs_reauth: false,
            connected_at: "2026-12-01T00:00:00Z",
          }],
        }],
        unassigned_accounts: [],
      },
    },
    {
      tool: "list_post_templates",
      args: { platform: "instagram", limit: 25, offset: 0 },
      expectedPath: "/functions/v1/n8n-api/api/v1/templates",
      expectedQuery: { platform: "instagram", limit: "25", offset: "0" },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        limit: 25,
        offset: 0,
        has_more: false,
        templates: [{
          id: "tpl-1",
          name: "Launch",
          caption: "Out now",
          platforms: ["instagram"],
          hashtags: ["#launch"],
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        }],
      },
    },
    {
      tool: "get_agent_config",
      args: { platform: "whatsapp", account_id: accountId },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/agent",
      expectedQuery: { platform: "whatsapp", account_id: accountId },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        account_id: accountId,
        config: {
          id: "cfg-1",
          social_account_id: accountId,
          platform: "whatsapp",
          is_enabled: true,
          default_mode: "ai_first",
          persona_instructions: "Helpful assistant",
          business_profile_text: "Postora Store",
          language_mode: "auto",
          model: "openai/gpt-4o",
          fallback_model_1: null,
          fallback_model_2: null,
          temperature: 0.4,
          admin_phone_numbers: { count: 1, last_two_digits: ["89"] },
          daily_message_cap: 100,
          reply_cooldown_seconds: 5,
          max_tool_iterations: 4,
          handoff_on_request: true,
          handoff_on_low_confidence: true,
          business_profile: { notes: "Postora Store" },
          agent_behavior: { tone: "friendly" },
          escalation_timeout_minutes: 60,
          web_search_enabled: false,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-02T00:00:00Z",
        },
      },
    },
    {
      tool: "list_agent_tools",
      args: { platform: "whatsapp", account_id: accountId, limit: 10 },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/tools",
      expectedQuery: { platform: "whatsapp", account_id: accountId, limit: "10" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        tools: [{ name: "store_lookup", type: "custom_rest" }],
        next_cursor: null,
      },
    },
    {
      tool: "list_conversation_modes",
      args: { platform: "whatsapp", account_id: accountId, limit: 20 },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/conversation-modes",
      expectedQuery: { platform: "whatsapp", account_id: accountId, limit: "20" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        modes: [{
          id: "conv_1",
          platform: "whatsapp",
          mode: "human_first",
          updated_at: "2026-12-01T00:00:00Z",
          expires_at: null,
        }],
        next_cursor: null,
      },
    },
    {
      tool: "list_auto_reply_rules",
      args: { platform: "instagram", account_id: accountId, rule_kind: "all", limit: 15 },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/auto-replies",
      expectedQuery: { platform: "instagram", account_id: accountId, rule_kind: "all", limit: "15" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        auto_reply_rules: [{
          id: "ar-1",
          platform: "instagram",
          name: "Hours",
          rule_type: "away",
          keywords: ["hours"],
          reply_message: "Open 9-5",
          is_active: true,
          schedule_start: "17:00",
          schedule_end: "09:00",
          schedule_days: [1, 2],
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        }],
        comment_workflow_rules: [{
          id: "cw-1",
          social_account_id: accountId,
          platform: "instagram",
          name: "Guide DM",
          is_active: true,
          match_type: "contains",
          keywords: ["guide"],
          public_replies: ["Sent!"],
          dm_message: "Here is the guide",
          media_file_id: null,
          target_post_id: null,
          send_once_per_user: true,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        }],
        next_cursor: null,
      },
    },
    {
      tool: "get_automation_handlers",
      args: { platform: "facebook", account_id: accountId },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/handlers",
      expectedQuery: { platform: "facebook", account_id: accountId },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        account_id: accountId,
        platform: "facebook",
        automation_handler: "internal",
        comment_automation_handler: "off",
        media_understanding: "off",
      },
    },
    {
      tool: "list_knowledge_sources",
      args: { account_id: accountId, status: "ready", limit: 20, offset: 0 },
      expectedPath: "/functions/v1/n8n-api/api/v1/automation/knowledge-sources",
      expectedQuery: { account_id: accountId, status: "ready", limit: "20", offset: "0" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        limit: 20,
        offset: 0,
        has_more: false,
        sources: [{
          id: "ks-1",
          name: "FAQ.pdf",
          source_type: "pdf",
          status: "ready",
          visibility: "shared",
          chunk_count: 14,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        }],
      },
    },
    {
      tool: "list_whatsapp_templates",
      args: { social_account_id: accountId },
      expectedPath: "/functions/v1/n8n-api/api/v1/whatsapp/templates",
      expectedQuery: { social_account_id: accountId },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        social_account_id: accountId,
        templates: [{
          name: "order_update",
          language: "en_US",
          status: "APPROVED",
          category: "UTILITY",
          components: [{ type: "BODY", text: "Hello {{1}}" }],
        }],
      },
    },
    {
      tool: "get_whatsapp_analytics",
      args: { social_account_id: accountId, days: 7 },
      expectedPath: "/functions/v1/n8n-api/api/v1/whatsapp/analytics",
      expectedQuery: { social_account_id: accountId, days: "7" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        social_account_id: accountId,
        days: 7,
        summary: { total_conversations: 12, total_unread: 3 },
        analytics: [{
          date: "2026-12-03",
          conversations_opened: 4,
          messages_sent: 10,
          messages_received: 11,
          templates_sent: 2,
          avg_response_time_minutes: 3.5,
        }],
      },
    },
    {
      tool: "get_whatsapp_catalog",
      args: { social_account_id: accountId, catalog_id: "cat_123" },
      expectedPath: "/functions/v1/n8n-api/api/v1/whatsapp/catalog",
      expectedQuery: { social_account_id: accountId, catalog_id: "cat_123" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        social_account_id: accountId,
        catalog_id: "cat_123",
        catalogs: [{ id: "cat_123", name: "Main Catalog" }],
        products: [{
          id: "prod_1",
          retailer_id: "sku-1",
          name: "Widget",
          description: "A fine widget",
          price: "19.99",
          currency: "USD",
          availability: "in stock",
        }],
      },
    },
  ];

  try {
    for (const c of cases) {
      // 1. Offered on /mcp and /mcp/read; refused on /mcp/inbox
      const inboxRes = await callMcpTool(app, "/mcp/inbox", ownerApiKey, c.tool, c.args);
      assertEquals(inboxRes.isError, true, `${c.tool} must not run on /mcp/inbox`);

      // 2. Empty OAuth grant is refused before hitting backend
      n8nCalls.length = 0;
      const emptyOAuthRes = await callMcpTool(app, "/mcp", oauthEmptyToken, c.tool, c.args);
      assertEquals(emptyOAuthRes.isError, true, `${c.tool} must refuse empty OAuth grant`);
      assertEquals(emptyOAuthRes.parsed.code, "SCOPE_NOT_GRANTED");
      assertEquals(n8nCalls.length, 0);

      // 3. Basic OAuth grant (accounts:read + posts:read) allowed iff tool uses existing read scope
      n8nCalls.length = 0;
      nextResponse = { status: 200, data: c.response };
      const basicOAuthRes = await callMcpTool(app, "/mcp", oauthBasicToken, c.tool, c.args);
      if (c.oauthAllowedWithBasic) {
        assertEquals(basicOAuthRes.isError, false, `${c.tool} should run with basic OAuth scopes`);
        assertEquals(n8nCalls.length, 1);
      } else {
        assertEquals(basicOAuthRes.isError, true, `${c.tool} must remain API-key only over OAuth`);
        assertEquals(basicOAuthRes.parsed.code, "SCOPE_NOT_GRANTED");
        assertEquals(n8nCalls.length, 0);
      }

      // 4. API key on /mcp and /mcp/read forwards exact route & query and covers outputProvenance
      for (const endpoint of ["/mcp", "/mcp/read"] as const) {
        n8nCalls.length = 0;
        nextResponse = { status: 200, data: c.response };
        const res = await callMcpTool(app, endpoint, ownerApiKey, c.tool, c.args);
        assertEquals(res.isError, false, `${c.tool} failed on ${endpoint}: ${res.rawText}`);
        assertEquals(n8nCalls.length, 1);
        assertEquals(n8nCalls[0].method, "GET");
        assertEquals(n8nCalls[0].pathname, c.expectedPath);
        for (const [k, v] of Object.entries(c.expectedQuery ?? {})) {
          assertEquals(n8nCalls[0].searchParams.get(k), v, `${c.tool} query param ${k}`);
        }
        assertProvenanceCovered(c.tool, res.parsed);
      }
    }

    // 5. Schema validation rejects bad inputs before reaching n8n-api
    n8nCalls.length = 0;
    const badMedia = await callMcpTool(app, "/mcp", ownerApiKey, "list_media", { limit: 101 });
    assertEquals(badMedia.isError, true);
    const badCatalog = await callMcpTool(app, "/mcp", ownerApiKey, "get_whatsapp_catalog", {
      catalog_id: "../evil",
    });
    assertEquals(badCatalog.isError, true);
    const badAgent = await callMcpTool(app, "/mcp", ownerApiKey, "get_agent_config", {
      platform: "tiktok",
    });
    assertEquals(badAgent.isError, true);
    assertEquals(n8nCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    Deno.serve = origServe;
    Deno.env.get = origEnvGet;
  }
});
