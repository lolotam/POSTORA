import { assertEquals } from "jsr:@std/assert@1";
import { TOOL_REGISTRY, type RegisteredToolName } from "./toolRegistry.ts";
import type { McpAdminClient } from "./index.ts";
import type { ReadSupabaseClient } from "../n8n-api/readRouteHelpers.ts";
import {
  getAgentConfigForOwner,
  getAutomationHandlersForOwner,
  listAgentToolsForOwner,
  listAutoReplyRulesForOwner,
  listConversationModesForOwner,
  listKnowledgeSourcesForOwner,
} from "../n8n-api/automationReadRoutes.ts";
import { listMediaForOwner } from "../n8n-api/mediaRoutes.ts";
import { getTikTokCreatorInfoForOwner, listPinterestBoardsForOwner } from "../n8n-api/platformLookups.ts";
import { checkAllAccountsHealth } from "../n8n-api/postActions.ts";
import { listBrandProfilesForOwner, listPostTemplatesForOwner } from "../n8n-api/profileRoutes.ts";
import {
  getWhatsAppAnalyticsForOwner,
  getWhatsAppCatalogForOwner,
  listWhatsAppTemplatesForOwner,
} from "../n8n-api/whatsappReadRoutes.ts";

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

const VALID_PROVENANCES = new Set(["owner_authored", "postora_generated", "third_party"]);

function assertProvenanceCovered(toolName: RegisteredToolName, payload: unknown): void {
  const entry = TOOL_REGISTRY[toolName];
  const provenance = entry.outputProvenance as Record<string, string>;
  let targetPayload: unknown = payload;
  if (entry.kind === "untrusted_read") {
    const wrapped = payload as Record<string, unknown>;
    assertEquals(typeof wrapped.notice, "string", `${toolName}: missing untrusted-data notice`);
    assertEquals(
      (wrapped.notice as string).includes("untrusted"),
      true,
      `${toolName}: notice must warn about untrusted data`,
    );
    targetPayload = wrapped.content;
  }
  const paths = collectLeafPaths(targetPayload);
  for (const path of paths) {
    const resolved = provenance[path];
    const allowed = entry.kind === "untrusted_read"
      ? VALID_PROVENANCES.has(resolved)
      : resolved === "owner_authored" || resolved === "postora_generated";
    assertEquals(
      allowed,
      true,
      `${toolName}: response field "${path}" has unexpected provenance (got ${String(resolved)})`,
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
  const ownerApiKey = ["postora", "p2"].join("-");
  // Build >=16-char tokens from short pieces to satisfy resolveOAuthToken without long literal secrets.
  const oauthBasicToken = ["oa", "p2", "ok", "1"].join("-").padEnd(20, "0");
  const oauthBasicHash = await base64UrlSha256(oauthBasicToken);
  const oauthEmptyToken = ["oa", "p2", "no", "0"].join("-").padEnd(20, "0");
  const oauthEmptyHash = await base64UrlSha256(oauthEmptyToken);
  const oauthSpoofToken = ["oa", "p2", "sp", "2"].join("-").padEnd(20, "0");
  const oauthSpoofHash = await base64UrlSha256(oauthSpoofToken);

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
                if (hash === oauthSpoofHash) {
                  return Promise.resolve({
                    data: {
                      id: "tok-spoof",
                      user_id: ownerId,
                      expires_at: "2099-01-01T00:00:00Z",
                      revoked_at: null,
                      scopes: ["accounts:read", "posts:read", "automation:read", "whatsapp:read"],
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
      args: { social_account_id: accountId, bookmark: "bm-1" },
      expectedPath: "/functions/v1/n8n-api/api/v1/pinterest/boards",
      expectedQuery: { social_account_id: accountId, bookmark: "bm-1" },
      oauthAllowedWithBasic: true,
      response: {
        success: true,
        social_account_id: accountId,
        boards: [{ id: "board-1", name: "Ideas", privacy: "PUBLIC", pin_count: 5 }],
        next_bookmark: "bm-2",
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
          business_profile: {
            industry: "ecommerce",
            products: "Widgets",
            notes: "Postora Store",
            policies: { shipping: "2 days" },
            faqs: [{ q: "Hours?", a: "9-5" }],
          },
          agent_behavior: {
            tone: "friendly_professional",
            response_length: "short",
            goals: ["answer_pricing"],
            greeting: "Hi",
            instruction_blocks: [{ title: "Tone", body: "Direct" }],
            procedures: {
              order_status: { enabled: true, closing: "Done", prompts: { order_number: "Order #?" } },
              review_request: {
                enabled: true,
                closing: "Thanks",
                prompts: { rating: "Rate?", problem: "Issue?" },
                delay_days: 3,
                review_url: "https://example.com/r",
              },
            },
          },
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
      args: { social_account_id: accountId, limit: 50, after: "tpl_cur_1" },
      expectedPath: "/functions/v1/n8n-api/api/v1/whatsapp/templates",
      expectedQuery: { social_account_id: accountId, limit: "50", after: "tpl_cur_1" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        social_account_id: accountId,
        templates: [{
          name: "order_update",
          language: "en_US",
          status: "APPROVED",
          category: "UTILITY",
          components: [
            { type: "HEADER", format: "TEXT", text: "Update" },
            { type: "BODY", text: "Hello {{1}}" },
            { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://example.com" }] },
          ],
        }],
        next_cursor: "tpl_cur_2",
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
      args: { social_account_id: accountId, catalog_id: "cat_123", limit: 25, after: "cur_1" },
      expectedPath: "/functions/v1/n8n-api/api/v1/whatsapp/catalog",
      expectedQuery: { social_account_id: accountId, catalog_id: "cat_123", limit: "25", after: "cur_1" },
      oauthAllowedWithBasic: false,
      response: {
        success: true,
        social_account_id: accountId,
        catalog_id: "cat_123",
        catalogs: [{ id: "cat_123", name: "Main Catalog" }],
        products: [{
          id: "prod_1",
          retailer_id: "sku-1",
          price: "19.99",
          currency: "USD",
          availability: "in stock",
        }],
        next_cursor: "cur_2",
      },
    },
  ];

  try {
    for (const c of cases) {
      const isUntrusted = TOOL_REGISTRY[c.tool].kind === "untrusted_read";
      const readOrPrimaryEndpoint = isUntrusted ? "/mcp/read" : "/mcp";

      // 1. Offered on expected modes (/mcp/inbox never offers Phase 2 tools; untrusted_read is also refused on /mcp)
      const inboxRes = await callMcpTool(app, "/mcp/inbox", ownerApiKey, c.tool, c.args);
      assertEquals(inboxRes.isError, true, `${c.tool} must not run on /mcp/inbox`);
      if (isUntrusted) {
        n8nCalls.length = 0;
        const fullRes = await callMcpTool(app, "/mcp", ownerApiKey, c.tool, c.args);
        assertEquals(fullRes.isError, true, `${c.tool} must not be offered on /mcp`);
        assertEquals(fullRes.parsed, inboxRes.parsed, `${c.tool} on /mcp must use the existing not-offered error`);
        assertEquals(n8nCalls.length, 0);
      }

      // 2. Empty OAuth grant is refused before hitting backend
      n8nCalls.length = 0;
      const emptyOAuthRes = await callMcpTool(app, readOrPrimaryEndpoint, oauthEmptyToken, c.tool, c.args);
      assertEquals(emptyOAuthRes.isError, true, `${c.tool} must refuse empty OAuth grant`);
      assertEquals(emptyOAuthRes.parsed.code, "SCOPE_NOT_GRANTED");
      assertEquals(n8nCalls.length, 0);

      // 3. Basic OAuth grant (accounts:read + posts:read) allowed iff tool uses existing read scope
      n8nCalls.length = 0;
      nextResponse = { status: 200, data: c.response };
      const basicOAuthRes = await callMcpTool(app, readOrPrimaryEndpoint, oauthBasicToken, c.tool, c.args);
      if (c.oauthAllowedWithBasic) {
        assertEquals(basicOAuthRes.isError, false, `${c.tool} should run with basic OAuth scopes`);
        assertEquals(n8nCalls.length, 1);
      } else {
        assertEquals(basicOAuthRes.isError, true, `${c.tool} must remain API-key only over OAuth`);
        assertEquals(basicOAuthRes.parsed.code, "SCOPE_NOT_GRANTED");
        assertEquals(n8nCalls.length, 0);
      }

      // 4. API key on allowed endpoints forwards exact route & query and covers outputProvenance
      const allowedEndpoints = isUntrusted ? (["/mcp/read"] as const) : (["/mcp", "/mcp/read"] as const);
      for (const endpoint of allowedEndpoints) {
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
        if (isUntrusted) {
          assertEquals(typeof res.parsed.notice, "string");
          assertEquals((res.parsed.notice as string).includes("untrusted"), true);
          assertEquals(res.parsed.content, c.response);
        }
      }
    }

    // 5. Schema validation rejects bad inputs before reaching n8n-api
    n8nCalls.length = 0;
    const badMedia = await callMcpTool(app, "/mcp", ownerApiKey, "list_media", { limit: 101 });
    assertEquals(badMedia.isError, true);
    const badMediaOffset = await callMcpTool(app, "/mcp", ownerApiKey, "list_media", { offset: 100_001 });
    assertEquals(badMediaOffset.isError, true);
    const badTplOffset = await callMcpTool(app, "/mcp", ownerApiKey, "list_post_templates", { offset: 100_001 });
    assertEquals(badTplOffset.isError, true);
    const badKsOffset = await callMcpTool(app, "/mcp", ownerApiKey, "list_knowledge_sources", { offset: 100_001 });
    assertEquals(badKsOffset.isError, true);
    const badCatalog = await callMcpTool(app, "/mcp/read", ownerApiKey, "get_whatsapp_catalog", {
      catalog_id: "../evil",
    });
    assertEquals(badCatalog.isError, true);
    const badCatalogLimit = await callMcpTool(app, "/mcp/read", ownerApiKey, "get_whatsapp_catalog", {
      limit: 101,
    });
    assertEquals(badCatalogLimit.isError, true);
    const badCatalogAfter = await callMcpTool(app, "/mcp/read", ownerApiKey, "get_whatsapp_catalog", {
      catalog_id: "cat_123",
      after: "   ",
    });
    assertEquals(badCatalogAfter.isError, true);
    const badBookmark = await callMcpTool(app, "/mcp/read", ownerApiKey, "list_pinterest_boards", {
      bookmark: "   ",
    });
    assertEquals(badBookmark.isError, true);
    const badBookmarkSpace = await callMcpTool(app, "/mcp/read", ownerApiKey, "list_pinterest_boards", {
      bookmark: "bm 1",
    });
    assertEquals(badBookmarkSpace.isError, true);
    const badBookmarkLen = await callMcpTool(app, "/mcp/read", ownerApiKey, "list_pinterest_boards", {
      bookmark: "b".repeat(2049),
    });
    assertEquals(badBookmarkLen.isError, true);
    const badTemplatesLimit = await callMcpTool(app, "/mcp", ownerApiKey, "list_whatsapp_templates", {
      limit: 101,
    });
    assertEquals(badTemplatesLimit.isError, true);
    const badTemplatesAfter = await callMcpTool(app, "/mcp", ownerApiKey, "list_whatsapp_templates", {
      after: "   ",
    });
    assertEquals(badTemplatesAfter.isError, true);
    const badToolsCursor = await callMcpTool(app, "/mcp", ownerApiKey, "list_agent_tools", {
      platform: "whatsapp",
      cursor: "   ",
    });
    assertEquals(badToolsCursor.isError, true);
    const badModesCursor = await callMcpTool(app, "/mcp", ownerApiKey, "list_conversation_modes", {
      platform: "whatsapp",
      cursor: "   ",
    });
    assertEquals(badModesCursor.isError, true);
    const badRulesCursor = await callMcpTool(app, "/mcp", ownerApiKey, "list_auto_reply_rules", {
      platform: "instagram",
      cursor: "   ",
    });
    assertEquals(badRulesCursor.isError, true);
    const badAgent = await callMcpTool(app, "/mcp", ownerApiKey, "get_agent_config", {
      platform: "tiktok",
    });
    assertEquals(badAgent.isError, true);

    // 6. OAuth token carrying spoofed ungrantable scopes is still refused for automation:read & whatsapp:read
    const spoofAgent = await callMcpTool(app, "/mcp", oauthSpoofToken, "get_agent_config", {
      platform: "whatsapp",
      account_id: accountId,
    });
    assertEquals(spoofAgent.isError, true);
    assertEquals(spoofAgent.parsed.code, "SCOPE_NOT_GRANTED");
    const spoofWa = await callMcpTool(app, "/mcp", oauthSpoofToken, "list_whatsapp_templates", {
      social_account_id: accountId,
    });
    assertEquals(spoofWa.isError, true);
    assertEquals(spoofWa.parsed.code, "SCOPE_NOT_GRANTED");
    assertEquals(n8nCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    Deno.serve = origServe;
    Deno.env.get = origEnvGet;
  }
});

function createD1BackendDb(
  tables: Record<string, Array<Record<string, unknown>>>,
): ReadSupabaseClient {
  return {
    from: (table: string) => {
      const filters: Array<
        { op: "eq" | "in" | "gt" | "gte" | "lte" | "is" | "not" | "or" | "contains"; col?: string; val?: unknown }
      > = [];
      const orderBys: Array<{ col: string; ascending: boolean }> = [];
      let rangeBounds: [number, number] | null = null;
      let limitCount: number | null = null;
      let selectOpts: { count?: "exact" | "planned" | "estimated"; head?: boolean } | undefined;

      const evalOr = (row: Record<string, unknown>, expr: string): boolean =>
        expr.split(",").some((clause) => {
          const dot1 = clause.indexOf(".");
          const dot2 = dot1 === -1 ? -1 : clause.indexOf(".", dot1 + 1);
          if (dot1 === -1 || dot2 === -1) return false;
          const col = clause.slice(0, dot1);
          const op = clause.slice(dot1 + 1, dot2);
          const rawVal = clause.slice(dot2 + 1);
          const rv = row[col];
          if (op === "eq") return String(rv ?? "") === rawVal;
          if (op === "is" && rawVal === "null") return rv === null || rv === undefined;
          if (op === "in" && rawVal.startsWith("(") && rawVal.endsWith(")")) {
            const set = new Set(rawVal.slice(1, -1).split(",").filter(Boolean));
            return set.has(String(rv ?? ""));
          }
          return false;
        });

      const run = () => {
        let rows = (tables[table] ?? []).map((r) => ({ ...r }));
        for (const f of filters) {
          if (f.op === "eq" && f.col) rows = rows.filter((r) => r[f.col!] === f.val);
          else if (f.op === "in" && f.col && Array.isArray(f.val)) {
            const set = new Set(f.val);
            rows = rows.filter((r) => set.has(r[f.col!]));
          } else if (f.op === "gt" && f.col) {
            rows = rows.filter((r) => {
              const rv = r[f.col!];
              if (rv === null || rv === undefined) return false;
              return typeof rv === "number" && typeof f.val === "number"
                ? rv > f.val
                : String(rv).localeCompare(String(f.val)) > 0;
            });
          } else if (f.op === "gte" && f.col) {
            rows = rows.filter((r) => String(r[f.col!] ?? "") >= String(f.val));
          } else if (f.op === "lte" && f.col) {
            rows = rows.filter((r) => String(r[f.col!] ?? "") <= String(f.val));
          } else if (f.op === "is" && f.col) {
            rows = rows.filter((r) => (f.val === null ? r[f.col!] == null : r[f.col!] === f.val));
          } else if (f.op === "not" && f.col) {
            rows = rows.filter((r) => r[f.col!] !== null && r[f.col!] !== undefined);
          } else if (f.op === "or" && typeof f.val === "string") {
            rows = rows.filter((r) => evalOr(r, f.val as string));
          } else if (f.op === "contains" && f.col && Array.isArray(f.val)) {
            rows = rows.filter((r) => Array.isArray(r[f.col!]) && (f.val as unknown[]).every((v) => (r[f.col!] as unknown[]).includes(v)));
          }
        }
        const count = selectOpts?.count ? rows.length : undefined;
        if (selectOpts?.head) return { data: [], error: null, count: count ?? 0 };
        if (orderBys.length > 0) {
          rows.sort((a, b) => {
            for (const ord of orderBys) {
              const av = String(a[ord.col] ?? "");
              const bv = String(b[ord.col] ?? "");
              if (av !== bv) return ord.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
            }
            return 0;
          });
        }
        if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
        else if (limitCount !== null) rows = rows.slice(0, limitCount);
        return count !== undefined ? { data: rows, error: null, count } : { data: rows, error: null };
      };

      const builder = {
        select: (_cols?: string, opts?: { count?: "exact" | "planned" | "estimated"; head?: boolean }) => {
          selectOpts = opts;
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push({ op: "eq", col, val });
          return builder;
        },
        in: (col: string, val: readonly unknown[]) => {
          filters.push({ op: "in", col, val: [...val] });
          return builder;
        },
        gt: (col: string, val: unknown) => {
          filters.push({ op: "gt", col, val });
          return builder;
        },
        gte: (col: string, val: unknown) => {
          filters.push({ op: "gte", col, val });
          return builder;
        },
        lte: (col: string, val: unknown) => {
          filters.push({ op: "lte", col, val });
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters.push({ op: "is", col, val });
          return builder;
        },
        not: (col: string, _op: string, val: unknown) => {
          filters.push({ op: "not", col, val });
          return builder;
        },
        or: (expr: string) => {
          filters.push({ op: "or", val: expr });
          return builder;
        },
        contains: (col: string, val: readonly unknown[]) => {
          filters.push({ op: "contains", col, val: [...val] });
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderBys.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        limit: (n: number) => {
          limitCount = n;
          return builder;
        },
        range: (from: number, to: number) => {
          rangeBounds = [from, to];
          return builder;
        },
        insert: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
          tables[table] = tables[table] ?? [];
          tables[table].push(...(Array.isArray(vals) ? vals : [vals]));
          return Promise.resolve({ error: null });
        },
        maybeSingle: () => {
          const res = run();
          return Promise.resolve({ data: res.data[0] ?? null, error: null });
        },
        then: <TResult1 = { data: Array<Record<string, unknown>> | null; error: null; count?: number | null }>(
          onfulfilled?: ((value: { data: Array<Record<string, unknown>>; error: null; count?: number | null }) => TResult1 | PromiseLike<TResult1>) | null,
        ) => Promise.resolve(run()).then(onfulfilled ?? undefined),
      };
      return builder;
    },
  };
}

Deno.test("MCP Phase 2 (D1): all 15 real backend handlers satisfy strict outputProvenance and strip nested dirty keys", async () => {
  const origServe = Deno.serve;
  const origEnvGet = Deno.env.get;
  const origFetch = globalThis.fetch;

  const ownerId = "d1000000-0000-4000-8000-000000000001";
  const wsId = "d2000000-0000-4000-8000-000000000001";
  const accWa = "d3000000-0000-4000-8000-000000000001";
  const accPin = "d3000000-0000-4000-8000-000000000002";
  const accTt = "d3000000-0000-4000-8000-000000000003";
  const accIg = "d3000000-0000-4000-8000-000000000004";
  const ownerApiKey = ["postora", "d1"].join("-");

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

  const tables: Record<string, Array<Record<string, unknown>>> = {
    workspaces: [{ id: wsId, owner_id: ownerId, is_personal: true, created_at: "2026-01-01T00:00:00Z" }],
    social_profiles: [{ id: "prof-1", user_id: ownerId, name: "Main", is_public: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }],
    social_accounts: [
      {
        id: accWa,
        user_id: ownerId,
        workspace_id: wsId,
        platform: "whatsapp",
        platform_username: "wa_d1",
        access_token: "tok-wa",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-01T00:00:00Z",
        social_profile_id: "prof-1",
        connection_mode: "cloud_api",
        account_metadata: { waba_id: "waba-d1", automation_handler: "internal", comment_automation_handler: "off", media_understanding: "off" },
      },
      {
        id: accPin,
        user_id: ownerId,
        workspace_id: wsId,
        platform: "pinterest",
        platform_username: "pin_d1",
        access_token: "tok-pin",
        token_expires_at: "2099-01-01T00:00:00Z",
        is_active: true,
        social_profile_id: "prof-1",
        account_metadata: {},
      },
      {
        id: accTt,
        user_id: ownerId,
        workspace_id: wsId,
        platform: "tiktok",
        platform_username: "tt_d1",
        access_token: "tok-tt",
        token_expires_at: "2099-01-01T00:00:00Z",
        is_active: true,
        social_profile_id: "prof-1",
        account_metadata: {},
      },
      {
        id: accIg,
        user_id: ownerId,
        workspace_id: wsId,
        platform: "instagram",
        platform_username: "ig_d1",
        access_token: "tok-ig",
        token_expires_at: "2099-01-01T00:00:00Z",
        is_active: true,
        social_profile_id: "prof-1",
        account_metadata: { automation_handler: "internal" },
      },
    ],
    media_files: [{
      id: "m-1",
      user_id: ownerId,
      file_path: "owner/d1/hero.png",
      file_type: "image",
      mime_type: "image/png",
      file_size: 1024,
      storage_bucket: "media",
      folder_path: "/",
      platforms: ["instagram"],
      keep_forever: true,
      created_at: "2026-12-01T00:00:00Z",
      expires_at: null,
    }],
    post_templates: [{
      id: "tpl-1",
      user_id: ownerId,
      name: "D1 Template",
      caption: "Hello",
      platforms: ["instagram"],
      hashtags: ["#d1"],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    }],
    ai_agent_configs: [{
      id: "cfg-d1",
      social_account_id: accWa,
      platform: "whatsapp",
      is_enabled: true,
      default_mode: "ai_first",
      persona_instructions: "Be concise",
      business_profile_text: "Acme",
      language_mode: "auto",
      model: "openai/gpt-4o",
      fallback_model_1: null,
      fallback_model_2: null,
      temperature: 0.3,
      admin_phone_numbers: ["+15550001234"],
      daily_message_cap: 50,
      reply_cooldown_seconds: 5,
      max_tool_iterations: 3,
      handoff_on_request: true,
      handoff_on_low_confidence: false,
      business_profile: {
        industry: "ecommerce",
        products: "Shoes",
        notes: "Acme",
        policies: { shipping: "1 day", sneaky_policy: "strip_me" },
        faqs: [{ q: "Size?", a: "True to size", injected: "strip_me" }],
        secret_leak: "strip_me",
      },
      agent_behavior: {
        tone: "friendly_professional",
        response_length: "short",
        goals: ["answer_pricing"],
        greeting: "Welcome",
        instruction_blocks: [{ title: "Polite", body: "Be helpful", extra: "strip_me" }],
        procedures: {
          order_status: {
            enabled: true,
            closing: "Done",
            prompts: { order_number: "Order #?", injected: "strip_me" },
          },
        },
        system_override: "strip_me",
      },
      escalation_timeout_minutes: 30,
      web_search_enabled: false,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    }],
    ai_agent_tools: [{
      id: "t-1",
      user_id: ownerId,
      social_account_id: accWa,
      platform: "whatsapp",
      scope: "account",
      name: "orders",
      connector_type: "custom_rest",
      created_at: "2026-12-01T00:00:00Z",
    }],
    messaging_cache: [{
      id: "c1000000-0000-4000-8000-000000000001",
      user_id: ownerId,
      workspace_id: wsId,
      social_account_id: accWa,
      platform: "whatsapp",
      conversation_id: "wa_d1_conv",
      last_message_at: "2026-12-03T00:00:00Z",
      unread_count: 2,
    }],
    ai_conversation_modes: [{
      user_id: ownerId,
      platform: "whatsapp",
      conversation_id: "wa_d1_conv",
      mode: "human_first",
      updated_at: "2026-12-03T00:00:00Z",
      expires_at: null,
    }],
    whatsapp_auto_replies: [{
      id: "war-d1",
      user_id: ownerId,
      name: "Night",
      rule_type: "away",
      keywords: [],
      reply_message: "Closed",
      is_active: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    }],
    messenger_auto_replies: [{
      id: "mar-d1",
      user_id: ownerId,
      platform: "instagram",
      name: "Price",
      rule_type: "keyword",
      keywords: ["price"],
      reply_message: "$10",
      is_active: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    }],
    comment_workflow_rules: [{
      id: "cwr-d1",
      user_id: ownerId,
      social_account_id: accIg,
      platform: "instagram",
      name: "DM",
      is_active: true,
      match_type: "contains",
      keywords: ["dm"],
      public_replies: ["Sent"],
      dm_message: "Hi",
      media_file_id: null,
      target_post_id: null,
      send_once_per_user: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    }],
    ai_knowledge_sources: [{
      id: "ks-d1",
      user_id: ownerId,
      file_name: "Guide.pdf",
      source_type: "pdf",
      status: "ready",
      visibility: "shared",
      chunk_count: 5,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    }],
    ai_knowledge_source_accounts: [],
    whatsapp_message_analytics: [{
      user_id: ownerId,
      social_account_id: accWa,
      date: "2026-12-04",
      conversations_opened: 3,
      messages_sent: 7,
      messages_received: 8,
      templates_sent: 1,
      avg_response_time_minutes: 2,
    }],
    system_logs: [],
  };
  const db = createD1BackendDb(tables);

  const upstreamFetcher = ((input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes("pinterest.com/v5/user_account")) {
      return Promise.resolve(Response.json({ username: "pin_d1" }));
    }
    if (u.includes("pinterest.com")) {
      return Promise.resolve(Response.json({
        items: [{ id: "b-1", name: "Lookbook", privacy: "PUBLIC", pin_count: 4, owner: { username: "pin_d1" } }],
        bookmark: "next-pin-d1",
      }));
    }
    if (u.includes("creator_info")) {
      return Promise.resolve(Response.json({
        data: {
          privacy_level_options: ["SELF_ONLY"],
          comment_disabled: false,
          duet_disabled: false,
          stitch_disabled: true,
          max_video_post_duration_sec: 180,
        },
        error: { code: "ok" },
      }));
    }
    if (u.includes("tiktokapis.com")) {
      return Promise.resolve(Response.json({ data: { user: { display_name: "TT D1" } } }));
    }
    if (u.includes("message_templates")) {
      return Promise.resolve(Response.json({
        data: [{
          name: "welcome",
          language: "en_US",
          status: "APPROVED",
          category: "UTILITY",
          components: [
            { type: "HEADER", format: "TEXT", text: "Hi", example: { header_text: ["x"] }, header_handle: ["h1"] },
            { type: "BUTTONS", buttons: [{ type: "URL", text: "Go", url: "https://example.com", extra_payload: "strip_me" }] },
          ],
        }],
      }));
    }
    if (u.includes("product_catalogs")) {
      return Promise.resolve(Response.json({ data: [{ id: "cat_d1", name: "D1 Catalog" }] }));
    }
    if (u.includes("/products")) {
      return Promise.resolve(Response.json({
        data: [{ id: "p_d1", retailer_id: "sku-1", name: "Shoe", description: "Red", price: "50", currency: "USD", availability: "in stock" }],
      }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;

  const routeMap: Record<string, (url: URL) => Promise<{ status: number; body: Record<string, unknown> }>> = {
    "/functions/v1/n8n-api/api/v1/pinterest/boards": (u) => listPinterestBoardsForOwner({ supabase: db, fetcher: upstreamFetcher }, ownerId, u),
    "/functions/v1/n8n-api/api/v1/tiktok/creator-info": (u) => getTikTokCreatorInfoForOwner({ supabase: db, fetcher: upstreamFetcher }, ownerId, u),
    "/functions/v1/n8n-api/api/v1/accounts/health/all": (u) =>
      checkAllAccountsHealth(
        {
          supabase: db,
          fetcher: fetch,
          now: () => new Date("2026-12-04T00:00:00Z"),
          supabaseUrl: "https://api-fixture.invalid",
          serviceRoleKey: "srk-1",
        },
        ownerId,
        {
          platform: u.searchParams.get("platform")?.trim() || undefined,
          onlyUnhealthy: u.searchParams.get("only_unhealthy") === "true",
        },
      ),
    "/functions/v1/n8n-api/api/v1/media": (u) => listMediaForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/profiles": (u) => listBrandProfilesForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/templates": (u) => listPostTemplatesForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/agent": (u) => getAgentConfigForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/tools": (u) => listAgentToolsForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/conversation-modes": (u) => listConversationModesForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/auto-replies": (u) => listAutoReplyRulesForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/handlers": (u) => getAutomationHandlersForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/automation/knowledge-sources": (u) => listKnowledgeSourcesForOwner(db, ownerId, u),
    "/functions/v1/n8n-api/api/v1/whatsapp/templates": (u) => listWhatsAppTemplatesForOwner({ supabase: db, fetcher: upstreamFetcher }, ownerId, u),
    "/functions/v1/n8n-api/api/v1/whatsapp/analytics": (u) =>
      getWhatsAppAnalyticsForOwner({ supabase: db, now: () => new Date("2026-12-04T12:00:00Z") }, ownerId, u),
    "/functions/v1/n8n-api/api/v1/whatsapp/catalog": (u) => getWhatsAppCatalogForOwner({ supabase: db, fetcher: upstreamFetcher }, ownerId, u),
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const handler = routeMap[u.pathname];
    if (!handler) {
      return Response.json({ success: false, error: { code: "NOT_FOUND", message: u.pathname } }, { status: 404 });
    }
    if (u.pathname === "/functions/v1/n8n-api/api/v1/pinterest/boards") {
      assertEquals(new Headers(init?.headers).get("x-api-key"), ownerApiKey);
    }
    const res = await handler(u);
    return Response.json(res.body, { status: res.status });
  }) as typeof fetch;

  const admin = {
    from: (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: { id: ownerId, api_key: ownerApiKey }, error: null }),
            }),
          }),
        };
      }
      if (table === "system_logs") {
        return { insert: () => Promise.resolve({ error: null }) };
      }
      throw new Error(`Unexpected admin table: ${table}`);
    },
  } as unknown as McpAdminClient;

  const app = createMcpApp({
    admin,
    supabaseUrl: "https://api-fixture.invalid",
    apiOrigin: "https://api-fixture.invalid",
    appOrigin: "https://app-fixture.invalid",
  });

  const d1Calls: Array<{ tool: RegisteredToolName; args: Record<string, unknown> }> = [
    { tool: "list_pinterest_boards", args: { social_account_id: accPin } },
    { tool: "get_tiktok_creator_info", args: { social_account_id: accTt } },
    { tool: "check_all_accounts_health", args: {} },
    { tool: "list_media", args: {} },
    { tool: "list_brand_profiles", args: {} },
    { tool: "list_post_templates", args: {} },
    { tool: "get_agent_config", args: { platform: "whatsapp", account_id: accWa } },
    { tool: "list_agent_tools", args: { platform: "whatsapp", account_id: accWa } },
    { tool: "list_conversation_modes", args: { platform: "whatsapp", account_id: accWa } },
    { tool: "list_auto_reply_rules", args: { platform: "instagram", account_id: accIg, rule_kind: "all" } },
    { tool: "get_automation_handlers", args: { platform: "whatsapp", account_id: accWa } },
    { tool: "list_knowledge_sources", args: { account_id: accWa } },
    { tool: "list_whatsapp_templates", args: { social_account_id: accWa } },
    { tool: "get_whatsapp_analytics", args: { social_account_id: accWa, days: 7 } },
    { tool: "get_whatsapp_catalog", args: { social_account_id: accWa, catalog_id: "cat_d1" } },
  ];

  try {
    for (const c of d1Calls) {
      const res = await callMcpTool(app, "/mcp/read", ownerApiKey, c.tool, c.args);
      assertEquals(res.isError, false, `${c.tool} D1 call failed: ${res.rawText}`);
      assertProvenanceCovered(c.tool, res.parsed);
      const serialized = JSON.stringify(res.parsed);
      assertEquals(serialized.includes("strip_me"), false, `${c.tool} leaked unprojected nested value`);
      assertEquals(serialized.includes("header_handle"), false, `${c.tool} leaked header_handle`);
      if (c.tool === "list_conversation_modes") {
        assertEquals((res.parsed.modes as unknown[]).length, 1);
      }
      if (c.tool === "get_tiktok_creator_info") {
        assertEquals("creator_username" in res.parsed, false);
        assertEquals("creator_nickname" in res.parsed, false);
      }
      if (c.tool === "list_pinterest_boards") {
        assertEquals(typeof res.parsed.notice, "string");
        assertEquals((res.parsed.notice as string).includes("untrusted"), true);
        assertEquals(res.parsed.content, {
          success: true,
          social_account_id: accPin,
          boards: [{ id: "b-1", name: "Lookbook", privacy: "PUBLIC", pin_count: 4 }],
          next_bookmark: "next-pin-d1",
        });
        const provenance = TOOL_REGISTRY.list_pinterest_boards.outputProvenance;
        assertEquals(provenance["boards[].id"], "third_party");
        assertEquals(provenance.next_bookmark, "third_party");
      }
      if (c.tool === "get_whatsapp_catalog") {
        assertEquals(typeof res.parsed.notice, "string");
        assertEquals((res.parsed.notice as string).includes("untrusted"), true);
        const content = res.parsed.content as Record<string, unknown>;
        const products = content.products as Array<Record<string, unknown>>;
        assertEquals(products.length, 1);
        assertEquals("name" in products[0], false);
        assertEquals("description" in products[0], false);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
