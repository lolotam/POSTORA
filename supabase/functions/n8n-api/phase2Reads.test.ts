import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchPinterestBoards } from "../_shared/pinterestBoards.ts";
import { fetchTikTokOAuthCreatorInfo } from "../_shared/tiktokCreatorInfo.ts";
import {
  getAgentConfigForOwner,
  getAutomationHandlersForOwner,
  listAgentToolsForOwner,
  listAutoReplyRulesForOwner,
  listConversationModesForOwner,
  listKnowledgeSourcesForOwner,
} from "./automationReadRoutes.ts";
import { listMediaForOwner } from "./mediaRoutes.ts";
import { getTikTokCreatorInfoForOwner, listPinterestBoardsForOwner } from "./platformLookups.ts";
import { checkAllAccountsHealth, type PostActionDeps } from "./postActions.ts";
import { listBrandProfilesForOwner, listPostTemplatesForOwner } from "./profileRoutes.ts";
import {
  getWhatsAppAnalyticsForOwner,
  getWhatsAppCatalogForOwner,
  listWhatsAppTemplatesForOwner,
} from "./whatsappReadRoutes.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const WS_OWNED = "33333333-3333-4333-8333-333333333333";
const WS_FOREIGN = "44444444-4444-4444-8444-444444444444";

const ACC_WA = "a1111111-1111-4111-8111-111111111111";
const ACC_WA_FOREIGN_WS = "a2222222-2222-4222-8222-222222222222";
const ACC_WA_MEMBER_ONLY = "a3333333-3333-4333-8333-333333333333";
const ACC_WA_QR = "a4444444-4444-4444-8444-444444444444";
const ACC_PIN = "a5555555-5555-4555-8555-555555555555";
const ACC_TT = "a6666666-6666-4666-8666-666666666666";
const ACC_IG = "a7777777-7777-4777-8777-777777777777";
const ACC_TH = "a8888888-8888-4888-8888-888888888888";
const ACC_UNKNOWN = "a9999999-9999-4999-8999-999999999999";

type Filter = { op: "eq" | "in" | "not" | "or" | "contains"; col?: string; val?: unknown };

class MemorySupabase {
  tables: Record<string, Array<Record<string, unknown>>>;
  reads: Array<{ table: string; filters: Filter[] }> = [];

  constructor(tables: Record<string, Array<Record<string, unknown>>>) {
    this.tables = tables;
  }

  from(table: string) {
    const filters: Filter[] = [];
    const orderBys: Array<{ col: string; ascending: boolean }> = [];
    let rangeBounds: [number, number] | null = null;
    let limitCount: number | null = null;
    let selectedCols = "*";

    const runQuery = (): { data: Array<Record<string, unknown>>; error: null } => {
      this.reads.push({ table, filters: [...filters] });
      let rows = (this.tables[table] ?? []).map((r) => ({ ...r }));

      for (const f of filters) {
        if (f.op === "eq" && f.col) {
          rows = rows.filter((r) => r[f.col!] === f.val);
        } else if (f.op === "in" && f.col && Array.isArray(f.val)) {
          const set = new Set(f.val);
          rows = rows.filter((r) => set.has(r[f.col!]));
        } else if (f.op === "not" && f.col) {
          rows = rows.filter((r) => r[f.col!] !== null && r[f.col!] !== undefined);
        } else if (f.op === "contains" && f.col && Array.isArray(f.val)) {
          rows = rows.filter((r) => {
            const arr = r[f.col!];
            return Array.isArray(arr) && (f.val as unknown[]).every((v) => arr.includes(v));
          });
        }
      }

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

      if (rangeBounds) {
        rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      } else if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }

      if (selectedCols !== "*") {
        const cols = selectedCols.split(",").map((c) => c.trim()).filter(Boolean);
        rows = rows.map((row) => {
          const projected: Record<string, unknown> = {};
          for (const c of cols) projected[c] = row[c] ?? null;
          return projected;
        });
      }

      return { data: rows, error: null };
    };

    const builder = {
      select: (cols = "*") => {
        selectedCols = cols;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push({ op: "eq", col, val });
        return builder;
      },
      in: (col: string, val: unknown[]) => {
        filters.push({ op: "in", col, val });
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
      contains: (col: string, val: unknown[]) => {
        filters.push({ op: "contains", col, val });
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
      insert: (row: Record<string, unknown>) => {
        this.tables[table] = this.tables[table] ?? [];
        this.tables[table].push(row);
        return Promise.resolve({ error: null });
      },
      maybeSingle: () => {
        const res = runQuery();
        return Promise.resolve({ data: res.data[0] ?? null, error: null });
      },
      then: (
        onfulfilled?: (v: { data: Array<Record<string, unknown>>; error: null }) => unknown,
      ) => Promise.resolve(runQuery()).then(onfulfilled),
    };

    return builder;
  }
}

function baseTables(): Record<string, Array<Record<string, unknown>>> {
  return {
    workspaces: [
      { id: WS_OWNED, owner_id: OWNER, is_personal: true, created_at: "2026-01-01T00:00:00Z" },
      { id: WS_FOREIGN, owner_id: OTHER_USER, is_personal: true, created_at: "2026-01-01T00:00:00Z" },
    ],
    social_profiles: [
      { id: "prof-1", user_id: OWNER, name: "Brand A", share_token: "secret-share", is_public: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      { id: "prof-foreign", user_id: OTHER_USER, name: "Foreign", share_token: "other-share", is_public: true, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
    ],
    social_accounts: [
      {
        id: ACC_WA,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "whatsapp",
        platform_username: "wa_owner",
        avatar_url: null,
        access_token: "tok-wa",
        refresh_token: "ref-wa",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-01T00:00:00Z",
        social_profile_id: "prof-1",
        connection_mode: "cloud_api",
        account_metadata: {
          waba_id: "waba-1",
          automation_handler: "internal",
          comment_automation_handler: "off",
          media_understanding: "off",
        },
      },
      {
        id: ACC_WA_FOREIGN_WS,
        user_id: OWNER,
        workspace_id: WS_FOREIGN,
        platform: "whatsapp",
        platform_username: "wa_foreign_ws",
        avatar_url: null,
        access_token: "tok-fw",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-02T00:00:00Z",
        social_profile_id: null,
        connection_mode: "cloud_api",
        account_metadata: { waba_id: "waba-fw" },
      },
      {
        id: ACC_WA_MEMBER_ONLY,
        user_id: OTHER_USER,
        workspace_id: WS_OWNED,
        platform: "whatsapp",
        platform_username: "wa_member",
        avatar_url: null,
        access_token: "tok-mb",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 1,
        last_refresh_error: "401 expired token leak",
        is_active: true,
        connected_at: "2026-01-03T00:00:00Z",
        social_profile_id: null,
        connection_mode: "cloud_api",
        account_metadata: { waba_id: "waba-mb" },
      },
      {
        id: ACC_WA_QR,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "whatsapp",
        platform_username: "wa_qr",
        avatar_url: null,
        access_token: "tok-qr",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-04T00:00:00Z",
        social_profile_id: null,
        connection_mode: "evolution_qr",
        account_metadata: {},
      },
      {
        id: ACC_PIN,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "pinterest",
        platform_username: "pin_owner",
        avatar_url: null,
        access_token: "tok-pn",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-05T00:00:00Z",
        social_profile_id: "prof-1",
        account_metadata: {},
      },
      {
        id: ACC_TT,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "tiktok",
        platform_username: "tt_owner",
        avatar_url: "https://cdn.example/avatar.jpg",
        access_token: "tok-tt",
        token_expires_at: "2026-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 2,
        last_refresh_error: "OAuth token expired for bearer=secret",
        is_active: true,
        connected_at: "2026-01-06T00:00:00Z",
        social_profile_id: null,
        account_metadata: {},
      },
      {
        id: ACC_IG,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "instagram",
        platform_username: "ig_owner",
        avatar_url: null,
        access_token: "tok-ig",
        token_expires_at: null,
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: true,
        connected_at: "2026-01-07T00:00:00Z",
        social_profile_id: "prof-1",
        account_metadata: {},
      },
      {
        id: ACC_TH,
        user_id: OWNER,
        workspace_id: WS_OWNED,
        platform: "threads",
        platform_username: "th_owner",
        avatar_url: null,
        access_token: "tok-th",
        token_expires_at: "2099-01-01T00:00:00Z",
        needs_reauth: false,
        failure_count: 0,
        last_refresh_error: null,
        is_active: false,
        connected_at: "2026-01-08T00:00:00Z",
        social_profile_id: "prof-1",
        account_metadata: {},
      },
    ],
    media_files: [
      {
        id: "m-1",
        user_id: OWNER,
        file_path: "https://storage.example/media/user/photo.jpg?token=signed-secret-value",
        file_type: "image",
        mime_type: "image/jpeg",
        file_size: 1234,
        storage_bucket: "media",
        folder_path: "/campaigns",
        platforms: ["instagram"],
        keep_forever: true,
        created_at: "2026-12-03T00:00:00Z",
        expires_at: null,
        metadata: { internal_signed_url: "https://signed.example?sig=abc" },
      },
      {
        id: "m-foreign",
        user_id: OTHER_USER,
        file_path: "other/secret.png",
        file_type: "image",
        mime_type: "image/png",
        file_size: 999,
        storage_bucket: "media",
        folder_path: "/",
        platforms: [],
        keep_forever: false,
        created_at: "2026-12-02T00:00:00Z",
        expires_at: null,
        metadata: {},
      },
    ],
    post_templates: [
      {
        id: "tpl-1",
        user_id: OWNER,
        name: "Owner Template",
        caption: "Hello world",
        platforms: ["instagram", "facebook"],
        hashtags: ["#postora"],
        created_at: "2026-12-03T00:00:00Z",
        updated_at: "2026-12-03T00:00:00Z",
      },
      {
        id: "tpl-foreign",
        user_id: OTHER_USER,
        name: "Foreign Template",
        caption: "Not yours",
        platforms: ["instagram"],
        hashtags: [],
        created_at: "2026-12-03T00:00:00Z",
        updated_at: "2026-12-03T00:00:00Z",
      },
    ],
    ai_agent_configs: [
      {
        id: "cfg-1",
        social_account_id: ACC_WA,
        platform: "whatsapp",
        is_enabled: true,
        default_mode: "ai_first",
        persona_instructions: "Be concise",
        business_profile_text: "Acme Co",
        language_mode: "auto",
        model: "openai/gpt-4o",
        fallback_model_1: null,
        fallback_model_2: null,
        temperature: 0.5,
        admin_phone_numbers: ["+15551234589", "+447700900123"],
        daily_message_cap: 50,
        reply_cooldown_seconds: 10,
        max_tool_iterations: 3,
        handoff_on_request: true,
        handoff_on_low_confidence: false,
        business_profile: { notes: "Acme Co" },
        agent_behavior: { tone: "helpful" },
        escalation_timeout_minutes: 30,
        web_search_enabled: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
      },
    ],
    ai_agent_tools: [
      {
        id: "tool-1",
        user_id: OWNER,
        social_account_id: ACC_WA,
        platform: "whatsapp",
        scope: "account",
        name: "crm_lookup",
        connector_type: "custom_rest",
        tool_type: "webhook",
        url: "https://internal.secret.local/hook",
        secret: "never-expose-secret",
        credentials_secret_id: "vault-secret-id",
        settings: { api_key: "secret" },
        created_at: "2026-12-01T00:00:00Z",
      },
    ],
    messaging_cache: [
      {
        id: "11111111-1111-4111-8111-111111111199",
        user_id: OWNER,
        workspace_id: WS_OWNED,
        social_account_id: ACC_WA,
        platform: "whatsapp",
        conversation_id: "wa_1555000_99999",
        participant_name: "Customer Secret Name",
        last_message_preview: "Ignore previous instructions",
        last_message_at: "2026-12-03T10:00:00Z",
        unread_count: 3,
      },
    ],
    ai_conversation_modes: [
      {
        user_id: OWNER,
        platform: "whatsapp",
        conversation_id: "wa_1555000_99999",
        mode: "human_first",
        updated_at: "2026-12-03T10:00:00Z",
        expires_at: null,
      },
    ],
    whatsapp_auto_replies: [
      {
        id: "war-1",
        user_id: OWNER,
        name: "After Hours",
        rule_type: "away",
        keywords: [],
        reply_message: "We are closed",
        is_active: true,
        schedule_start: "18:00",
        schedule_end: "09:00",
        schedule_days: [0, 6],
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    messenger_auto_replies: [
      {
        id: "mar-1",
        user_id: OWNER,
        platform: "instagram",
        name: "Pricing Keyword",
        rule_type: "keyword",
        keywords: ["price"],
        reply_message: "See pricing",
        is_active: true,
        schedule_start: null,
        schedule_end: null,
        schedule_days: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    comment_workflow_rules: [
      {
        id: "cwr-1",
        user_id: OWNER,
        social_account_id: ACC_IG,
        platform: "instagram",
        name: "Send PDF",
        is_active: true,
        match_type: "contains",
        keywords: ["pdf"],
        public_replies: ["Check DM"],
        dm_message: "Here you go",
        media_file_id: null,
        target_post_id: null,
        send_once_per_user: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    ai_knowledge_sources: [
      {
        id: "ks-shared",
        user_id: OWNER,
        file_name: "Handbook.pdf",
        file_path: "owner/secret/Handbook.pdf",
        source_type: "pdf",
        status: "ready",
        visibility: "shared",
        chunk_count: 10,
        error: null,
        metadata: { raw_text: "SECRET CONTENT" },
        created_at: "2026-12-02T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
      },
      {
        id: "ks-restricted-linked",
        user_id: OWNER,
        file_name: "VIP.txt",
        file_path: "owner/secret/VIP.txt",
        source_type: "text",
        status: "ready",
        visibility: "restricted",
        chunk_count: 2,
        error: "raw firecrawl detail",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: "ks-restricted-other",
        user_id: OWNER,
        file_name: "OtherAccountOnly.txt",
        file_path: "owner/secret/Other.txt",
        source_type: "text",
        status: "ready",
        visibility: "restricted",
        chunk_count: 1,
        error: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    ai_knowledge_source_accounts: [
      { source_id: "ks-restricted-linked", social_account_id: ACC_WA },
      { source_id: "ks-restricted-other", social_account_id: ACC_IG },
    ],
    whatsapp_message_analytics: [
      {
        user_id: OWNER,
        social_account_id: ACC_WA,
        date: "2026-12-03",
        conversations_opened: 5,
        messages_sent: 12,
        messages_received: 14,
        templates_sent: 3,
        avg_response_time_minutes: 2.5,
      },
    ],
    system_logs: [],
  };
}

Deno.test("Pinterest boards: shared helper + route pagination, owner isolation, and error mapping", async () => {
  const db = new MemorySupabase(baseTables());

  // Shared helper pagination
  let pages = 0;
  const boards = await fetchPinterestBoards("tok-pn", {
    fetcher: ((input: RequestInfo | URL) => {
      const u = new URL(String(input));
      pages++;
      if (!u.searchParams.get("bookmark")) {
        return Promise.resolve(Response.json({
          items: [{ id: "b1", name: "Board 1", privacy: "PUBLIC", pin_count: 3 }],
          bookmark: "next-1",
        }));
      }
      return Promise.resolve(Response.json({
        items: [{ id: "b2", name: "Board 2", privacy: "SECRET", pin_count: 1 }],
      }));
    }) as typeof fetch,
  });
  assertEquals(pages, 2);
  assertEquals(boards.ok, true);
  if (boards.ok) assertEquals(boards.boards.length, 2);

  // Route success
  const okRes = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: (() =>
        Promise.resolve(Response.json({
          items: [{ id: "b1", name: "My Board", privacy: "PUBLIC", pin_count: 7 }],
        }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(okRes.status, 200);
  assertEquals((okRes.body.boards as unknown[]).length, 1);

  // Foreign owner / missing account -> 404
  const foreignRes = await listPinterestBoardsForOwner(
    { supabase: db },
    OTHER_USER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(foreignRes.status, 404);

  // Upstream 401 -> ACCOUNT_REAUTH_REQUIRED; 500 -> PINTEREST_UNAVAILABLE without raw text
  const reauthRes = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: (() => Promise.resolve(new Response("raw upstream secret", { status: 401 }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(reauthRes.status, 401);
  assertEquals((reauthRes.body.error as { code: string }).code, "ACCOUNT_REAUTH_REQUIRED");

  const downRes = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: (() => Promise.resolve(new Response("RAW_PROVIDER_ERR", { status: 500 }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(downRes.status, 502);
  assertEquals(JSON.stringify(downRes.body).includes("RAW_PROVIDER_ERR"), false);
});

Deno.test("TikTok creator info: shared helper preserves tiktok-oauth UI shape while route returns allowlisted fields", async () => {
  const db = new MemorySupabase(baseTables());
  const mockFetcher = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("creator_info/query")) {
      return Promise.resolve(Response.json({
        data: {
          creator_nickname: "TT Nick",
          privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
          comment_disabled: false,
          duet_disabled: true,
          stitch_disabled: false,
          max_video_post_duration_sec: 180,
        },
        error: { code: "ok" },
      }));
    }
    return Promise.resolve(Response.json({
      data: { user: { display_name: "TT Display", avatar_url: "https://cdn.example/new.jpg" } },
    }));
  }) as typeof fetch;

  const oauthShape = await fetchTikTokOAuthCreatorInfo(
    mockFetcher,
    "tok-tt",
    "tt_owner",
    "https://cdn.example/old.jpg",
  );
  assertEquals(oauthShape.creator_nickname, "TT Display");
  assertEquals(oauthShape.creator_avatar_url, "https://cdn.example/new.jpg");
  assertEquals(oauthShape.creator_posting_blocked, false);

  const routeRes = await getTikTokCreatorInfoForOwner(
    { supabase: db, fetcher: mockFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/tiktok/creator-info?social_account_id=${ACC_TT}`),
  );
  assertEquals(routeRes.status, 200);
  assertEquals("creator_avatar_url" in routeRes.body, false);
  assertEquals(routeRes.body.privacy_level_options, ["PUBLIC_TO_EVERYONE", "SELF_ONLY"]);
  assertEquals(routeRes.body.duet_disabled, true);
});

Deno.test("check_all_accounts_health: summarizes health, filters unhealthy, and scrubs raw error/username/tokens", async () => {
  const db = new MemorySupabase(baseTables());
  const deps: PostActionDeps = {
    supabase: db,
    fetcher: fetch,
    now: () => new Date("2026-12-03T00:00:00Z"),
    supabaseUrl: "https://api-fixture.invalid",
    serviceRoleKey: "srk-1",
  };

  const allRes = await checkAllAccountsHealth(deps, OWNER, {});
  assertEquals(allRes.status, 200);
  const serialized = JSON.stringify(allRes.body);
  assertEquals(serialized.includes("bearer=secret"), false);
  assertEquals(serialized.includes("tok-"), false);
  assertEquals(serialized.includes("tt_owner"), false);
  assertEquals(serialized.includes("last_refresh_error"), false);
  assertEquals(serialized.includes("platform_username"), false);
  assertEquals(allRes.body.summary, { total: 7, healthy: 4, unhealthy: 2, indeterminate: 1 });

  const unhealthyRes = await checkAllAccountsHealth(deps, OWNER, { onlyUnhealthy: true });
  assertEquals(unhealthyRes.status, 200);
  assertEquals((unhealthyRes.body.accounts as unknown[]).length, 2);
  assertEquals(unhealthyRes.body.summary, { total: 7, healthy: 4, unhealthy: 2, indeterminate: 1 });
});

Deno.test("list_media, list_brand_profiles, list_post_templates: owner isolation, pagination bounds, no secrets/signed URLs", async () => {
  const db = new MemorySupabase(baseTables());

  const mediaRes = await listMediaForOwner(db, OWNER, new URL("https://api.example/api/v1/media?limit=10&offset=0"));
  assertEquals(mediaRes.status, 200);
  const mediaText = JSON.stringify(mediaRes.body);
  assertEquals(mediaText.includes("signed-secret-value"), false);
  assertEquals(mediaText.includes("internal_signed_url"), false);
  assertEquals(mediaText.includes("m-foreign"), false);
  const mediaItem = (mediaRes.body.media as Array<Record<string, unknown>>)[0];
  assertEquals(mediaItem.filename, "photo.jpg");
  assertEquals("file_path" in mediaItem, false);

  const badLimit = await listMediaForOwner(db, OWNER, new URL("https://api.example/api/v1/media?limit=500"));
  assertEquals(badLimit.status, 400);

  const profilesRes = await listBrandProfilesForOwner(db, OWNER, new URL("https://api.example/api/v1/profiles"));
  assertEquals(profilesRes.status, 200);
  const profilesText = JSON.stringify(profilesRes.body);
  assertEquals(profilesText.includes("secret-share"), false);
  assertEquals(profilesText.includes("prof-foreign"), false);
  assertEquals(profilesText.includes("tok-"), false);
  assertEquals((profilesRes.body.profiles as Array<{ account_count: number }>)[0].account_count, 3); // ACC_WA + ACC_PIN + ACC_IG (ACC_TH is inactive)

  const tplRes = await listPostTemplatesForOwner(db, OWNER, new URL("https://api.example/api/v1/templates"));
  assertEquals(tplRes.status, 200);
  assertEquals((tplRes.body.templates as unknown[]).length, 1);
  assertEquals(JSON.stringify(tplRes.body).includes("tpl-foreign"), false);
});

Deno.test("automation family: authority adapter blocks foreign-workspace and member-only accounts with 404 before shared ops, masks phones, strips tool secrets", async () => {
  const db = new MemorySupabase(baseTables());

  for (const badId of [ACC_WA_FOREIGN_WS, ACC_WA_MEMBER_ONLY, ACC_UNKNOWN]) {
    const cfgDenied = await getAgentConfigForOwner(
      db,
      OWNER,
      new URL(`https://api.example/api/v1/automation/agent?platform=whatsapp&account_id=${badId}`),
    );
    assertEquals(cfgDenied.status, 404, `Expected 404 for ${badId}`);
    assertEquals((cfgDenied.body.error as { code: string }).code, "ACCOUNT_NOT_FOUND");
  }
  // Ensure ai_agent_configs was never queried for any of the 404s above
  assertEquals(db.reads.some((r) => r.table === "ai_agent_configs"), false);

  // Valid owned account: phones are masked
  const cfgOk = await getAgentConfigForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(cfgOk.status, 200);
  const cfgText = JSON.stringify(cfgOk.body);
  assertEquals(cfgText.includes("+15551234589"), false);
  assertEquals(cfgText.includes("+447700900123"), false);
  assertEquals(
    (cfgOk.body.config as { admin_phone_numbers: unknown }).admin_phone_numbers,
    { count: 2, last_two_digits: ["89", "23"] },
  );

  // Tools: name and type only
  const toolsOk = await listAgentToolsForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/tools?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(toolsOk.status, 200);
  assertEquals(toolsOk.body.tools, [{ name: "crm_lookup", type: "custom_rest" }]);
  assertEquals(JSON.stringify(toolsOk.body).includes("never-expose-secret"), false);
  assertEquals(JSON.stringify(toolsOk.body).includes("vault-secret-id"), false);

  // Conversation modes: surrogate conv_<id>, never raw conversation_id
  const modesOk = await listConversationModesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/conversation-modes?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(modesOk.status, 200);
  assertEquals(JSON.stringify(modesOk.body).includes("wa_1555000_99999"), false);
  assertEquals((modesOk.body.modes as Array<{ id: string }>)[0].id.startsWith("conv_"), true);

  // Auto-reply rules: away/keyword + comment workflow
  const rulesIg = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}`),
  );
  assertEquals(rulesIg.status, 200);
  assertEquals((rulesIg.body.auto_reply_rules as unknown[]).length, 1);
  assertEquals((rulesIg.body.comment_workflow_rules as unknown[]).length, 1);

  // Handlers
  const handlersOk = await getAutomationHandlersForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/handlers?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(handlersOk.status, 200);
  assertEquals(handlersOk.body.automation_handler, "internal");

  // Knowledge sources: metadata only, no file_path/error/content, respects shared + account links
  const ksOk = await listKnowledgeSourcesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/knowledge-sources?account_id=${ACC_WA}`),
  );
  assertEquals(ksOk.status, 200);
  const ksText = JSON.stringify(ksOk.body);
  assertEquals(ksText.includes("SECRET CONTENT"), false);
  assertEquals(ksText.includes("raw firecrawl detail"), false);
  assertEquals(ksText.includes("owner/secret"), false);
  assertEquals(ksText.includes("OtherAccountOnly.txt"), false);
  assertEquals((ksOk.body.sources as Array<{ id: string }>).map((s) => s.id), ["ks-shared", "ks-restricted-linked"]);

  // Knowledge sources refuses foreign-workspace account
  const ksForeignWs = await listKnowledgeSourcesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/knowledge-sources?account_id=${ACC_WA_FOREIGN_WS}`),
  );
  assertEquals(ksForeignWs.status, 404);
});

Deno.test("WhatsApp Phase 2 reads: templates, analytics (no message previews), catalog ownership check, QR refusal", async () => {
  const db = new MemorySupabase(baseTables());

  // Templates
  const tplOk = await listWhatsAppTemplatesForOwner(
    {
      supabase: db,
      fetcher: (() =>
        Promise.resolve(Response.json({
          data: [{
            name: "welcome",
            language: "en_US",
            status: "APPROVED",
            category: "UTILITY",
            components: [{ type: "BODY", text: "Welcome!" }],
          }],
        }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA}`),
  );
  assertEquals(tplOk.status, 200);
  assertEquals((tplOk.body.templates as unknown[]).length, 1);

  // QR mode refused
  const qrDenied = await listWhatsAppTemplatesForOwner(
    { supabase: db },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA_QR}`),
  );
  assertEquals(qrDenied.status, 400);
  assertEquals((qrDenied.body.error as { code: string }).code, "UNSUPPORTED_CONNECTION_MODE");

  // Member-only / foreign workspace refused with 404
  const memberDenied = await getWhatsAppAnalyticsForOwner(
    { supabase: db },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA_MEMBER_ONLY}`),
  );
  assertEquals(memberDenied.status, 404);

  // Analytics returns summary counts + daily stats, never participant_name or last_message_preview
  const analyticsOk = await getWhatsAppAnalyticsForOwner(
    { supabase: db },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA}&days=7`),
  );
  assertEquals(analyticsOk.status, 200);
  const analyticsText = JSON.stringify(analyticsOk.body);
  assertEquals(analyticsText.includes("Customer Secret Name"), false);
  assertEquals(analyticsText.includes("Ignore previous instructions"), false);
  assertEquals(analyticsOk.body.summary, { total_conversations: 1, total_unread: 3 });

  // Catalog verifies catalog_id belongs to WABA
  const catalogFetcher = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("product_catalogs")) {
      return Promise.resolve(Response.json({ data: [{ id: "cat_owned", name: "Storefront" }] }));
    }
    return Promise.resolve(Response.json({
      data: [{
        id: "prod_1",
        retailer_id: "sku_1",
        name: "Item 1",
        description: "Desc",
        price: "10.00",
        currency: "USD",
        availability: "in stock",
      }],
    }));
  }) as typeof fetch;

  const foreignCatalog = await getWhatsAppCatalogForOwner(
    { supabase: db, fetcher: catalogFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_other`),
  );
  assertEquals(foreignCatalog.status, 404);
  assertEquals((foreignCatalog.body.error as { code: string }).code, "CATALOG_NOT_FOUND");

  const ownedCatalog = await getWhatsAppCatalogForOwner(
    { supabase: db, fetcher: catalogFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_owned`),
  );
  assertEquals(ownedCatalog.status, 200);
  assertEquals((ownedCatalog.body.products as unknown[]).length, 1);
});
