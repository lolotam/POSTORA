import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchPinterestBoards } from "../_shared/pinterestBoards.ts";
import { fetchTextWithDeadline } from "../_shared/request-timeout.ts";
import { fetchPublishStatus, queryCreatorInfo } from "../_shared/tiktokContentPostingApi.ts";
import { fetchTikTokOAuthCreatorInfo } from "../_shared/tiktokCreatorInfo.ts";
import { listConversationModes } from "../partner-api/v1/conversationModes.ts";
import { encodeCursor } from "../partner-api/v1/pagination.ts";
import {
  getAgentConfigForOwner,
  getAutomationHandlersForOwner,
  listAgentToolsForOwner,
  listAutoReplyRulesForOwner,
  listConversationModesForOwner,
  listKnowledgeSourcesForOwner,
} from "./automationReadRoutes.ts";
import { verifyOwnedActiveAccountId } from "./automationAuthority.ts";
import { listMediaForOwner } from "./mediaRoutes.ts";
import { getTikTokCreatorInfoForOwner, listPinterestBoardsForOwner } from "./platformLookups.ts";
import { checkAllAccountsHealth, handleCheckAllAccountsHealth, type PostActionDeps } from "./postActions.ts";
import { listBrandProfilesForOwner, listPostTemplatesForOwner } from "./profileRoutes.ts";
import {
  fetchAllPaged,
  type ReadQueryBuilder,
  type ReadQueryResult,
  type ReadSupabaseClient,
  type ReadTableClient,
} from "./readRouteHelpers.ts";
import {
  getWhatsAppAnalyticsForOwner,
  getWhatsAppCatalogForOwner,
  listWhatsAppTemplatesForOwner,
} from "./whatsappReadRoutes.ts";

const fakeTok = (s: string) => ["tok", s].join("-");

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const WS_OWNED = "33333333-3333-4333-8333-333333333333";
const WS_SECOND = "34444444-3444-4344-8344-344444444444";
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

type Filter = {
  op: "eq" | "in" | "gt" | "gte" | "lte" | "is" | "not" | "or" | "contains";
  col?: string;
  opName?: string;
  val?: unknown;
};

function splitTopLevelCommas(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function compareScalar(rowVal: unknown, targetStr: string): number {
  if (typeof rowVal === "number") {
    const num = Number(targetStr);
    if (!Number.isNaN(num)) return rowVal - num;
  }
  return String(rowVal ?? "").localeCompare(targetStr);
}

function matchesOrClause(row: Record<string, unknown>, clause: string): boolean {
  if (clause.startsWith("and(") && clause.endsWith(")")) {
    const inner = splitTopLevelCommas(clause.slice(4, -1));
    return inner.every((sub) => matchesOrClause(row, sub));
  }
  const firstDot = clause.indexOf(".");
  if (firstDot === -1) return false;
  const col = clause.slice(0, firstDot);
  const rest = clause.slice(firstDot + 1);
  const secondDot = rest.indexOf(".");
  if (secondDot === -1) return false;
  const op = rest.slice(0, secondDot);
  const rawVal = rest.slice(secondDot + 1);
  const rowVal = row[col];

  if (op === "eq") {
    if (rawVal === "true") return rowVal === true;
    if (rawVal === "false") return rowVal === false;
    return String(rowVal ?? "") === rawVal;
  }
  if (op === "is" && rawVal === "null") {
    return rowVal === null || rowVal === undefined;
  }
  if (op === "in" && rawVal.startsWith("(") && rawVal.endsWith(")")) {
    const allowed = new Set(
      rawVal.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean),
    );
    return allowed.has(String(rowVal ?? ""));
  }
  if (op === "lt") return rowVal !== null && rowVal !== undefined && compareScalar(rowVal, rawVal) < 0;
  if (op === "lte") return rowVal !== null && rowVal !== undefined && compareScalar(rowVal, rawVal) <= 0;
  if (op === "gt") return rowVal !== null && rowVal !== undefined && compareScalar(rowVal, rawVal) > 0;
  if (op === "gte") return rowVal !== null && rowVal !== undefined && compareScalar(rowVal, rawVal) >= 0;
  return false;
}

class MemorySupabase implements ReadSupabaseClient {
  tables: Record<string, Array<Record<string, unknown>>>;
  reads: Array<{ table: string; filters: Filter[] }> = [];
  rowCap: number | null;
  failOnRead?: (table: string, readIndexForTable: number) => boolean;

  constructor(
    tables: Record<string, Array<Record<string, unknown>>>,
    options: { rowCap?: number; failOnRead?: (table: string, readIndexForTable: number) => boolean } = {},
  ) {
    this.tables = tables;
    this.rowCap = options.rowCap ?? null;
    this.failOnRead = options.failOnRead;
  }

  from(table: string): ReadTableClient {
    const filters: Filter[] = [];
    const orderBys: Array<{ col: string; ascending: boolean }> = [];
    let rangeBounds: [number, number] | null = null;
    let limitCount: number | null = null;
    let selectedCols = "*";
    let selectOpts: { count?: "exact" | "planned" | "estimated"; head?: boolean } | undefined;

    const runQuery = (): ReadQueryResult => {
      const readIdxForTable = this.reads.filter((r) => r.table === table).length;
      this.reads.push({ table, filters: [...filters] });
      if (this.failOnRead?.(table, readIdxForTable)) {
        return { data: null, error: { message: `Simulated ${table} read failure` } };
      }
      let rows = (this.tables[table] ?? []).map((r) => ({ ...r }));

      for (const f of filters) {
        if (f.op === "eq" && f.col) {
          rows = rows.filter((r) => r[f.col!] === f.val);
        } else if (f.op === "in" && f.col && Array.isArray(f.val)) {
          const set = new Set(f.val);
          rows = rows.filter((r) => set.has(r[f.col!]));
        } else if (f.op === "gt" && f.col) {
          rows = rows.filter((r) => {
            const rv = r[f.col!];
            if (rv === null || rv === undefined) return false;
            if (typeof rv === "number" && typeof f.val === "number") return rv > f.val;
            return String(rv).localeCompare(String(f.val)) > 0;
          });
        } else if (f.op === "gte" && f.col) {
          rows = rows.filter((r) => {
            const rv = r[f.col!];
            if (rv === null || rv === undefined) return false;
            if (typeof rv === "number" && typeof f.val === "number") return rv >= f.val;
            return String(rv).localeCompare(String(f.val)) >= 0;
          });
        } else if (f.op === "lte" && f.col) {
          rows = rows.filter((r) => {
            const rv = r[f.col!];
            if (rv === null || rv === undefined) return false;
            if (typeof rv === "number" && typeof f.val === "number") return rv <= f.val;
            return String(rv).localeCompare(String(f.val)) <= 0;
          });
        } else if (f.op === "is" && f.col) {
          if (f.val === null) {
            rows = rows.filter((r) => r[f.col!] === null || r[f.col!] === undefined);
          } else {
            rows = rows.filter((r) => r[f.col!] === f.val);
          }
        } else if (f.op === "not" && f.col) {
          if (f.opName === "is" && f.val === null) {
            rows = rows.filter((r) => r[f.col!] !== null && r[f.col!] !== undefined);
          } else {
            rows = rows.filter((r) => r[f.col!] !== f.val);
          }
        } else if (f.op === "or" && typeof f.val === "string") {
          const clauses = splitTopLevelCommas(f.val);
          rows = rows.filter((r) => clauses.some((clause) => matchesOrClause(r, clause)));
        } else if (f.op === "contains" && f.col && Array.isArray(f.val)) {
          rows = rows.filter((r) => {
            const arr = r[f.col!];
            return Array.isArray(arr) && (f.val as unknown[]).every((v) => arr.includes(v));
          });
        }
      }

      const exactCount = selectOpts?.count ? rows.length : undefined;
      if (selectOpts?.head) {
        return { data: [], error: null, count: exactCount ?? 0 };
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

      if (this.rowCap !== null) {
        rows = rows.slice(0, this.rowCap);
      }

      if (selectedCols !== "*") {
        const cols = selectedCols.split(",").map((c) => c.trim()).filter(Boolean);
        rows = rows.map((row) => {
          const projected: Record<string, unknown> = {};
          for (const c of cols) projected[c] = row[c] ?? null;
          return projected;
        });
      }

      return exactCount !== undefined
        ? { data: rows, error: null, count: exactCount }
        : { data: rows, error: null };
    };

    const builder: ReadQueryBuilder & ReadTableClient = {
      select: (
        cols = "*",
        opts?: { count?: "exact" | "planned" | "estimated"; head?: boolean },
      ) => {
        selectedCols = cols;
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
      not: (col: string, opName: string, val: unknown) => {
        filters.push({ op: "not", col, opName, val });
        return builder;
      },
      or: (expr: string) => {
        const idx = filters.findIndex((f) => f.op === "or");
        if (idx >= 0) {
          filters[idx] = { op: "or", val: expr };
        } else {
          filters.push({ op: "or", val: expr });
        }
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
      insert: (rowsOrRow: Record<string, unknown> | Array<Record<string, unknown>>) => {
        this.tables[table] = this.tables[table] ?? [];
        const list = Array.isArray(rowsOrRow) ? rowsOrRow : [rowsOrRow];
        this.tables[table].push(...list);
        return Promise.resolve({ error: null });
      },
      maybeSingle: () => {
        const res = runQuery();
        if (res.error) {
          return Promise.resolve({ data: null, error: res.error });
        }
        return Promise.resolve({ data: res.data?.[0] ?? null, error: null });
      },
      then: <TResult1 = ReadQueryResult, TResult2 = never>(
        onfulfilled?: ((value: ReadQueryResult) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): Promise<TResult1 | TResult2> => Promise.resolve(runQuery()).then(onfulfilled, onrejected),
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
      { id: "prof-1", user_id: OWNER, name: "Brand A", share_token: ["share", "val", "1"].join("-"), is_public: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      { id: "prof-foreign", user_id: OTHER_USER, name: "Foreign", share_token: ["other", "val", "2"].join("-"), is_public: true, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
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
        file_path: ["https://storage.example/media/user/photo.jpg?sig=", "val"].join(""),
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
        agent_behavior: { tone: "friendly_professional" },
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
        url: "https://internal.example.local/hook",
        secret: ["never", "expose", "val"].join("-"),
        credentials_secret_id: ["vault", "ref", "id"].join("-"),
        settings: { header_val: ["internal", "val"].join("-") },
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
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "pin_owner" }));
        }
        return Promise.resolve(Response.json({
          items: [{ id: "b1", name: "My Board", privacy: "PUBLIC", pin_count: 7, owner: { username: "pin_owner" } }],
        }));
      }) as typeof fetch,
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
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "pin_owner" }));
        }
        return Promise.resolve(new Response("RAW_PROVIDER_ERR", { status: 500 }));
      }) as typeof fetch,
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
  assertEquals("creator_username" in routeRes.body, false);
  assertEquals("creator_nickname" in routeRes.body, false);
  assertEquals(routeRes.body.privacy_level_options, ["PUBLIC_TO_EVERYONE", "SELF_ONLY"]);
  assertEquals(routeRes.body.duet_disabled, true);
});

Deno.test("check_all_accounts_health: summarizes health, excludes foreign-workspace accounts, filters unhealthy, and scrubs raw error/username/tokens", async () => {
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
  assertEquals(serialized.includes(ACC_WA_FOREIGN_WS), false);
  assertEquals(allRes.body.summary, { total: 6, healthy: 3, unhealthy: 2, indeterminate: 1 });

  const unhealthyRes = await checkAllAccountsHealth(deps, OWNER, { onlyUnhealthy: true });
  assertEquals(unhealthyRes.status, 200);
  assertEquals((unhealthyRes.body.accounts as unknown[]).length, 2);
  assertEquals(unhealthyRes.body.summary, { total: 6, healthy: 3, unhealthy: 2, indeterminate: 1 });
});

Deno.test("list_media, list_brand_profiles, list_post_templates: owner isolation, pagination bounds, no secrets/signed URLs", async () => {
  const db = new MemorySupabase(baseTables());

  const mediaRes = await listMediaForOwner(db, OWNER, new URL("https://api.example/api/v1/media?limit=10&offset=0"));
  assertEquals(mediaRes.status, 200);
  const mediaText = JSON.stringify(mediaRes.body);
  assertEquals(mediaText.includes("storage.example"), false);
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
  assertEquals(profilesText.includes("share-val-1"), false);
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
  assertEquals(JSON.stringify(toolsOk.body).includes("never-expose"), false);
  assertEquals(JSON.stringify(toolsOk.body).includes("vault-ref"), false);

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
    { supabase: db, now: () => new Date("2026-12-04T00:00:00Z") },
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

Deno.test("Round 2 Stage A: handleCheckAllAccountsHealth refusal log, rowCap paging, and classifyRefreshErrorCode priority", async () => {
  const tables = baseTables();
  tables.social_accounts.push(
    {
      id: "b1111111-1111-4111-8111-111111111101",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      platform: "facebook",
      platform_username: "fb_rate",
      access_token: "tok-1",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: false,
      failure_count: 1,
      last_refresh_error: "429 Too Many Requests for token refresh",
      is_active: true,
      connected_at: "2026-01-09T00:00:00Z",
      social_profile_id: null,
      account_metadata: {},
    },
    {
      id: "b1111111-1111-4111-8111-111111111102",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      platform: "youtube",
      platform_username: "yt_up",
      access_token: "tok-2",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: false,
      failure_count: 1,
      last_refresh_error: "502 Bad Gateway during token exchange",
      is_active: true,
      connected_at: "2026-01-10T00:00:00Z",
      social_profile_id: null,
      account_metadata: {},
    },
    {
      id: "b1111111-1111-4111-8111-111111111103",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      platform: "linkedin",
      platform_username: "li_perm",
      access_token: "tok-3",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: true,
      failure_count: 1,
      last_refresh_error: "403 Forbidden: permission revoked",
      is_active: true,
      connected_at: "2026-01-11T00:00:00Z",
      social_profile_id: null,
      account_metadata: {},
    },
    {
      id: "b1111111-1111-4111-8111-111111111104",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      platform: "threads",
      platform_username: "th_bare",
      access_token: "tok-4",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: false,
      failure_count: 1,
      last_refresh_error: "token_budget_exceeded",
      is_active: true,
      connected_at: "2026-01-12T00:00:00Z",
      social_profile_id: null,
      account_metadata: {},
    },
    {
      id: "b1111111-1111-4111-8111-111111111105",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      platform: "reddit",
      platform_username: "rd_exp",
      access_token: "tok-5",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: true,
      failure_count: 1,
      last_refresh_error: "invalid_grant from upstream oauth",
      is_active: true,
      connected_at: "2026-01-13T00:00:00Z",
      social_profile_id: null,
      account_metadata: {},
    },
  );
  const db = new MemorySupabase(tables, { rowCap: 2 });
  const deps: PostActionDeps = {
    supabase: db,
    fetcher: fetch,
    now: () => new Date("2026-12-03T00:00:00Z"),
    supabaseUrl: "https://api-fixture.invalid",
    serviceRoleKey: "srk-1",
  };

  const invalidRes = await handleCheckAllAccountsHealth(
    new Request("https://api.example/api/v1/accounts/health/all?only_unhealthy=maybe"),
    db,
    OWNER,
    new URL("https://api.example/api/v1/accounts/health/all?only_unhealthy=maybe"),
  );
  assertEquals(invalidRes.status, 400);
  assertEquals(db.tables.system_logs.length, 1);
  assertEquals(db.tables.system_logs[0].source, "n8n-api");
  assertEquals(db.tables.system_logs[0].message, "/api/v1/accounts/health/all refused: INVALID_REQUEST");
  assertEquals(db.tables.system_logs[0].metadata, {
    route: "/api/v1/accounts/health/all",
    code: "INVALID_REQUEST",
    status: 400,
  });

  const pagedRes = await checkAllAccountsHealth(deps, OWNER, {});
  assertEquals(pagedRes.status, 200);
  // 6 owned-workspace active base accounts (ACC_WA_FOREIGN_WS excluded) + 5 pushed = 11
  assertEquals((pagedRes.body.summary as { total: number }).total, 11);
  assertEquals(
    (pagedRes.body.accounts as Array<{ id: string }>).some((a) => a.id === ACC_WA_FOREIGN_WS),
    false,
  );
  const byId = new Map(
    (pagedRes.body.accounts as Array<{ id: string; refresh_error_code: string | null }>).map((a) => [
      a.id,
      a.refresh_error_code,
    ]),
  );
  assertEquals(byId.get("b1111111-1111-4111-8111-111111111101"), "RATE_LIMITED");
  assertEquals(byId.get("b1111111-1111-4111-8111-111111111102"), "UPSTREAM_ERROR");
  assertEquals(byId.get("b1111111-1111-4111-8111-111111111103"), "PERMISSION_REVOKED");
  assertEquals(byId.get("b1111111-1111-4111-8111-111111111104"), "UNKNOWN_ERROR");
  assertEquals(byId.get("b1111111-1111-4111-8111-111111111105"), "TOKEN_EXPIRED");
});

Deno.test("Round 2 Stage A: WhatsApp routes reject ACC_WA_FOREIGN_WS with 404 before provider fetch", async () => {
  const db = new MemorySupabase(baseTables());
  let fetchCalls = 0;
  const spyFetcher = (() => {
    fetchCalls++;
    return Promise.resolve(Response.json({ data: [] }));
  }) as typeof fetch;

  const tpl = await listWhatsAppTemplatesForOwner(
    { supabase: db, fetcher: spyFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA_FOREIGN_WS}`),
  );
  const analytics = await getWhatsAppAnalyticsForOwner(
    { supabase: db, now: () => new Date("2026-12-04T00:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA_FOREIGN_WS}`),
  );
  const catalog = await getWhatsAppCatalogForOwner(
    { supabase: db, fetcher: spyFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA_FOREIGN_WS}`),
  );

  assertEquals(tpl.status, 404);
  assertEquals(analytics.status, 404);
  assertEquals(catalog.status, 404);
  assertEquals(fetchCalls, 0);
  assertEquals(db.tables.system_logs.length, 3);
});

Deno.test("Round 2 Stage A: automationAuthority multi-workspace, workspace_id=null, expired modes, and Partner API parity", async () => {
  const tables = baseTables();
  const ACC_IG_WS2 = "a7777777-7777-4777-8777-222222222222";
  const ACC_IG_NULL_WS = "a7777777-7777-4777-8777-333333333333";
  const ACC_IG_FOREIGN = "a7777777-7777-4777-8777-444444444444";

  tables.workspaces.push({
    id: WS_SECOND,
    owner_id: OWNER,
    is_personal: false,
    created_at: "2026-01-02T00:00:00Z",
  });
  tables.social_accounts.push(
    {
      id: ACC_IG_WS2,
      user_id: OWNER,
      workspace_id: WS_SECOND,
      platform: "instagram",
      platform_username: "ig_ws2",
      access_token: "tok-ig2",
      token_expires_at: "2099-01-01T00:00:00Z",
      is_active: true,
      account_metadata: { automation_handler: "internal" },
    },
    {
      id: ACC_IG_NULL_WS,
      user_id: OWNER,
      workspace_id: null,
      platform: "instagram",
      platform_username: "ig_null",
      access_token: "tok-ign",
      token_expires_at: "2099-01-01T00:00:00Z",
      is_active: true,
      account_metadata: { automation_handler: "off" },
    },
    {
      id: ACC_IG_FOREIGN,
      user_id: OWNER,
      workspace_id: WS_FOREIGN,
      platform: "instagram",
      platform_username: "ig_for",
      access_token: "tok-igf",
      token_expires_at: "2099-01-01T00:00:00Z",
      is_active: true,
      account_metadata: {},
    },
  );
  tables.ai_agent_configs.push(
    {
      id: "cfg-ws2",
      social_account_id: ACC_IG_WS2,
      platform: "instagram",
      is_enabled: true,
      default_mode: "ai_first",
      admin_phone_numbers: [],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      id: "cfg-null",
      social_account_id: ACC_IG_NULL_WS,
      platform: "instagram",
      is_enabled: true,
      default_mode: "human_first",
      admin_phone_numbers: [],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
  );
  tables.ai_agent_tools.push(
    {
      id: "tool-ig-ws2",
      user_id: OWNER,
      social_account_id: ACC_IG_WS2,
      platform: "instagram",
      scope: "account",
      name: "ws2_tool",
      connector_type: "custom_rest",
      created_at: "2026-12-02T00:00:00Z",
    },
    {
      id: "tool-ig-null",
      user_id: OWNER,
      social_account_id: ACC_IG_NULL_WS,
      platform: "instagram",
      scope: "account",
      name: "null_ws_tool",
      connector_type: "custom_rest",
      created_at: "2026-12-03T00:00:00Z",
    },
    {
      id: "tool-ig-foreign",
      user_id: OWNER,
      social_account_id: ACC_IG_FOREIGN,
      platform: "instagram",
      scope: "account",
      name: "foreign_tool",
      connector_type: "custom_rest",
      created_at: "2026-12-04T00:00:00Z",
    },
  );
  tables.ai_conversation_modes.push(
    {
      user_id: OWNER,
      platform: "whatsapp",
      conversation_id: "wa_expired",
      mode: "human_first",
      updated_at: "2026-12-01T00:00:00Z",
      expires_at: "2020-01-01T00:00:00Z",
    },
    {
      user_id: OWNER,
      platform: "whatsapp",
      conversation_id: "wa_future",
      mode: "human_first",
      updated_at: "2026-12-04T00:00:00Z",
      expires_at: "2099-01-01T00:00:00Z",
    },
  );
  tables.messaging_cache.push(
    {
      id: "11111111-1111-4111-8111-111111111200",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      social_account_id: ACC_WA,
      platform: "whatsapp",
      conversation_id: "wa_expired",
      last_message_at: "2026-12-03T11:00:00Z",
    },
    {
      id: "11111111-1111-4111-8111-111111111201",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      social_account_id: ACC_WA,
      platform: "whatsapp",
      conversation_id: "wa_future",
      last_message_at: "2026-12-03T12:00:00Z",
    },
  );
  tables.comment_workflow_rules.push(
    {
      id: "cwr-ws2",
      user_id: OWNER,
      social_account_id: ACC_IG_WS2,
      platform: "instagram",
      name: "WS2 CW",
      is_active: true,
      match_type: "contains",
      keywords: ["ws2"],
      public_replies: ["ok"],
      send_once_per_user: true,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      id: "cwr-foreign",
      user_id: OWNER,
      social_account_id: ACC_IG_FOREIGN,
      platform: "instagram",
      name: "Foreign CW",
      is_active: true,
      match_type: "contains",
      keywords: ["bad"],
      public_replies: ["bad"],
      send_once_per_user: true,
      created_at: "2026-12-03T00:00:00Z",
      updated_at: "2026-12-03T00:00:00Z",
    },
  );

  const db = new MemorySupabase(tables);

  const ws2Cfg = await getAgentConfigForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=instagram&account_id=${ACC_IG_WS2}`),
  );
  assertEquals(ws2Cfg.status, 200);
  const nullWsCfg = await getAgentConfigForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=instagram&account_id=${ACC_IG_NULL_WS}`),
  );
  assertEquals(nullWsCfg.status, 200);
  const foreignCfg = await getAgentConfigForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=instagram&account_id=${ACC_IG_FOREIGN}`),
  );
  assertEquals(foreignCfg.status, 404);

  const igTools = await listAgentToolsForOwner(
    db,
    OWNER,
    new URL("https://api.example/api/v1/automation/tools?platform=instagram"),
  );
  assertEquals(igTools.status, 200);
  assertEquals(
    (igTools.body.tools as Array<{ name: string }>).map((t) => t.name),
    ["null_ws_tool", "ws2_tool"],
  );

  const igRules = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL("https://api.example/api/v1/automation/auto-replies?platform=instagram&rule_kind=comment_workflow"),
  );
  assertEquals(igRules.status, 200);
  assertEquals(
    (igRules.body.comment_workflow_rules as Array<{ id: string }>).map((r) => r.id),
    ["cwr-ws2", "cwr-1"],
  );

  // Active modes skip expired overrides
  const activeModes = await listConversationModesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/conversation-modes?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(activeModes.status, 200);
  assertEquals((activeModes.body.modes as unknown[]).length, 2);

  // Default Partner API listConversationModes preserves expired rows for backward compatibility
  const partnerModes = await listConversationModes(
    { admin: db, workspaceId: WS_OWNED, platform: "whatsapp", accountIds: [ACC_WA], requestId: "req-partner-1" },
    [ACC_WA],
    { limit: 20, cursor: null },
  );
  assertEquals(partnerModes.data.length, 3);
});

Deno.test("Round 2 Stage B/C: strict projection on get_agent_config and list_whatsapp_templates", async () => {
  const tables = baseTables();
  tables.ai_agent_configs[0] = {
    ...tables.ai_agent_configs[0],
    business_profile: {
      industry: "ecommerce",
      products: "Widgets",
      notes: "Ships daily",
      policies: { shipping: "2 days", sneaky_policy: "drop" },
      faqs: [{ q: "Hours?", a: "9-5", injected: "drop" }],
      unknown_profile_key: "secret_leak",
    },
    agent_behavior: {
      tone: "friendly_professional",
      response_length: "short",
      goals: ["answer_pricing", "bogus_goal"],
      greeting: "Hello!",
      instruction_blocks: [{ title: "Rule", body: "Be direct", extra: "drop" }],
      procedures: {
        order_status: {
          enabled: true,
          closing: "Done",
          prompts: { order_number: "Order #?", injected: "drop" },
          extra_proc_prop: "drop",
        },
        review_request: {
          enabled: true,
          closing: "Thanks",
          prompts: { rating: "1-5?", problem: "What happened?" },
          delay_days: 3,
          review_url: "https://example.com/review",
          consent_attested_at: "2026-12-01T00:00:00Z",
        },
        bogus_proc: { enabled: true },
      },
      unknown_behavior_key: "drop",
    },
  };
  const db = new MemorySupabase(tables);

  const cfgRes = await getAgentConfigForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=whatsapp&account_id=${ACC_WA}`),
  );
  assertEquals(cfgRes.status, 200);
  const cfg = cfgRes.body.config as Record<string, unknown>;
  assertEquals(cfg.business_profile, {
    industry: "ecommerce",
    products: "Widgets",
    notes: "Ships daily",
    policies: { shipping: "2 days" },
    faqs: [{ q: "Hours?", a: "9-5" }],
  });
  assertEquals(cfg.agent_behavior, {
    tone: "friendly_professional",
    response_length: "short",
    goals: ["answer_pricing"],
    greeting: "Hello!",
    instruction_blocks: [{ title: "Rule", body: "Be direct" }],
    procedures: {
      order_status: {
        enabled: true,
        closing: "Done",
        prompts: { order_number: "Order #?" },
      },
      review_request: {
        enabled: true,
        closing: "Thanks",
        prompts: { rating: "1-5?", problem: "What happened?" },
        consent_attested_at: "2026-12-01T00:00:00Z",
        delay_days: 3,
        review_url: "https://example.com/review",
      },
    },
  });

  const tplRes = await listWhatsAppTemplatesForOwner(
    {
      supabase: db,
      fetcher: (() =>
        Promise.resolve(Response.json({
          data: [{
            name: "promo",
            language: "en_US",
            status: "APPROVED",
            category: "MARKETING",
            components: [
              {
                type: "HEADER",
                format: "TEXT",
                text: "Sale",
                example: { header_text: ["50%"] },
                header_handle: ["h_secret"],
              },
              {
                type: "BUTTONS",
                buttons: [{
                  type: "URL",
                  text: "Shop",
                  url: "https://example.com",
                  extra_payload: "drop",
                }],
              },
            ],
          }],
        }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA}`),
  );
  assertEquals(tplRes.status, 200);
  const templates = tplRes.body.templates as Array<{ components: unknown }>;
  assertEquals(templates[0].components, [
    { type: "HEADER", format: "TEXT", text: "Sale" },
    { type: "BUTTONS", buttons: [{ type: "URL", text: "Shop", url: "https://example.com" }] },
  ]);
});

Deno.test("Round 2 Stage B/C: composite and legacy cursors on listAutoReplyRulesForOwner + blank cursor + max offset", async () => {
  const tables = baseTables();
  const tiedTs = "2026-12-03T00:00:00Z";
  tables.messenger_auto_replies = [
    {
      id: "11111111-1111-4111-8111-000000000003",
      user_id: OWNER,
      platform: "instagram",
      name: "AR 3",
      rule_type: "keyword",
      keywords: ["c"],
      reply_message: "c",
      is_active: true,
      created_at: tiedTs,
      updated_at: tiedTs,
    },
    {
      id: "11111111-1111-4111-8111-000000000002",
      user_id: OWNER,
      platform: "instagram",
      name: "AR 2",
      rule_type: "keyword",
      keywords: ["b"],
      reply_message: "b",
      is_active: true,
      created_at: tiedTs,
      updated_at: tiedTs,
    },
    {
      id: "11111111-1111-4111-8111-000000000001",
      user_id: OWNER,
      platform: "instagram",
      name: "AR 1",
      rule_type: "keyword",
      keywords: ["a"],
      reply_message: "a",
      is_active: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
  tables.comment_workflow_rules = [
    {
      id: "22222222-2222-4222-8222-000000000002",
      user_id: OWNER,
      social_account_id: ACC_IG,
      platform: "instagram",
      name: "CW 2",
      is_active: true,
      match_type: "contains",
      keywords: ["x"],
      public_replies: ["y"],
      send_once_per_user: true,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      id: "22222222-2222-4222-8222-000000000001",
      user_id: OWNER,
      social_account_id: ACC_IG,
      platform: "instagram",
      name: "CW 1",
      is_active: true,
      match_type: "contains",
      keywords: ["x"],
      public_replies: ["y"],
      send_once_per_user: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
  const db = new MemorySupabase(tables);

  // Page 1: limit=2 -> ar has 3 items (so nextAr != null), cw has 2 (exhausted -> nextCw == null)
  const p1 = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=all&limit=2`),
  );
  assertEquals(p1.status, 200);
  assertEquals((p1.body.auto_reply_rules as Array<{ id: string }>).map((r) => r.id), [
    "11111111-1111-4111-8111-000000000003",
    "11111111-1111-4111-8111-000000000002",
  ]);
  assertEquals((p1.body.comment_workflow_rules as Array<{ id: string }>).map((r) => r.id), [
    "22222222-2222-4222-8222-000000000002",
    "22222222-2222-4222-8222-000000000001",
  ]);
  const cursor1 = p1.body.next_cursor as string;
  assertEquals(typeof cursor1, "string");

  // Page 2 with composite cursor { ar, cw: null } -> returns AR 1 and skips CW completely
  const p2 = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=all&limit=2&cursor=${encodeURIComponent(cursor1)}`,
    ),
  );
  assertEquals(p2.status, 200);
  assertEquals((p2.body.auto_reply_rules as Array<{ id: string }>).map((r) => r.id), [
    "11111111-1111-4111-8111-000000000001",
  ]);
  assertEquals(p2.body.comment_workflow_rules, []);
  assertEquals(p2.body.next_cursor, null);

  // Reverse: CW has more while AR finished (comment_workflow-only cursor compatibility)
  const cwOnlyP1 = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=comment_workflow&limit=1`),
  );
  assertEquals(cwOnlyP1.status, 200);
  const cwCursor = cwOnlyP1.body.next_cursor as string;
  assertEquals(typeof cwCursor, "string");

  const cwOnlyP2 = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=comment_workflow&limit=1&cursor=${encodeURIComponent(cwCursor)}`,
    ),
  );
  assertEquals(cwOnlyP2.status, 200);
  assertEquals((cwOnlyP2.body.comment_workflow_rules as Array<{ id: string }>).map((r) => r.id), [
    "22222222-2222-4222-8222-000000000001",
  ]);
  assertEquals(cwOnlyP2.body.next_cursor, null);

  // Legacy single { t, i } cursor on rule_kind=all resumes ar and restarts cw
  const legacySingle = encodeCursor({
    timestamp: tiedTs,
    id: "11111111-1111-4111-8111-000000000002",
  });
  const legacyAll = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=all&limit=2&cursor=${encodeURIComponent(legacySingle)}`,
    ),
  );
  assertEquals(legacyAll.status, 200);
  assertEquals((legacyAll.body.auto_reply_rules as Array<{ id: string }>).map((r) => r.id), [
    "11111111-1111-4111-8111-000000000001",
  ]);
  assertEquals((legacyAll.body.comment_workflow_rules as unknown[]).length, 2);

  // Incompatible composite cursor + blank cursor -> 400 INVALID_CURSOR
  const badForCw = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/auto-replies?platform=instagram&account_id=${ACC_IG}&rule_kind=comment_workflow&cursor=${encodeURIComponent(cursor1)}`,
    ),
  );
  assertEquals(badForCw.status, 400);
  assertEquals((badForCw.body.error as { code: string }).code, "INVALID_CURSOR");

  const blankCursor = await listAutoReplyRulesForOwner(
    db,
    OWNER,
    new URL(`https://api.example/api/v1/automation/auto-replies?platform=instagram&cursor=%20%20`),
  );
  assertEquals(blankCursor.status, 400);
  assertEquals((blankCursor.body.error as { code: string }).code, "INVALID_CURSOR");

  const escapedUnicode = btoa(String.raw`{"ar":{"t":"2026-12-01T00:00:00Z","i":"\u2603"},"cw":null}`);
  const unicodeCursorUrl = new URL("https://api.example/api/v1/automation/auto-replies?platform=instagram");
  unicodeCursorUrl.searchParams.set("cursor", escapedUnicode);
  const unicodeCursor = await listAutoReplyRulesForOwner(db, OWNER, unicodeCursorUrl);
  assertEquals(unicodeCursor.status, 400);
  assertEquals((unicodeCursor.body.error as { code: string }).code, "INVALID_CURSOR");

  const badOffset = await listMediaForOwner(db, OWNER, new URL("https://api.example/api/v1/media?offset=100001"));
  assertEquals(badOffset.status, 400);
  const badKsOffset = await listKnowledgeSourcesForOwner(
    db,
    OWNER,
    new URL("https://api.example/api/v1/automation/knowledge-sources?offset=100001"),
  );
  assertEquals(badKsOffset.status, 400);
});

Deno.test("Round 2 Stage B/C: TikTok allowlist & null flags, Pinterest owner.username & live handle lookup, malformed JSON & stalled body timeout", async () => {
  const tables = baseTables();
  const ACC_PIN_NUM = "a5555555-5555-4555-8555-111111111119";
  tables.social_accounts.push({
    id: ACC_PIN_NUM,
    user_id: OWNER,
    workspace_id: WS_OWNED,
    platform: "pinterest",
    platform_username: "987654321",
    access_token: fakeTok("pn-num"),
    token_expires_at: "2099-01-01T00:00:00Z",
    is_active: true,
    account_metadata: {},
  });
  const db = new MemorySupabase(tables);

  // TikTok: filters unknown privacy values; if all filtered on ok -> 502; omitted flags stay null; blocked null duration
  const ttMixed = await getTikTokCreatorInfoForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("creator_info")) {
          return Promise.resolve(Response.json({
            data: {
              privacy_level_options: ["FUTURE_UNKNOWN", "SELF_ONLY"],
              duet_disabled: true,
              max_video_post_duration_sec: 120,
            },
            error: { code: "ok" },
          }));
        }
        return Promise.resolve(Response.json({ data: { user: { display_name: "TT" } } }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/tiktok/creator-info?social_account_id=${ACC_TT}`),
  );
  assertEquals(ttMixed.status, 200);
  assertEquals(ttMixed.body.privacy_level_options, ["SELF_ONLY"]);
  assertEquals(ttMixed.body.comment_disabled, null);
  assertEquals(ttMixed.body.duet_disabled, true);
  assertEquals(ttMixed.body.stitch_disabled, null);

  const ttAllDisallowed = await getTikTokCreatorInfoForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("creator_info")) {
          return Promise.resolve(Response.json({
            data: {
              privacy_level_options: ["UNKNOWN_ONLY"],
              max_video_post_duration_sec: 120,
            },
            error: { code: "ok" },
          }));
        }
        return Promise.resolve(Response.json({ data: { user: { display_name: "TT" } } }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/tiktok/creator-info?social_account_id=${ACC_TT}`),
  );
  assertEquals(ttAllDisallowed.status, 502);

  const ttBlocked = await getTikTokCreatorInfoForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("creator_info")) {
          return Promise.resolve(Response.json({
            error: { code: "spam_risk_too_many_posts", message: "blocked" },
          }));
        }
        return Promise.resolve(Response.json({ data: { user: { display_name: "TT" } } }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/tiktok/creator-info?social_account_id=${ACC_TT}`),
  );
  assertEquals(ttBlocked.status, 200);
  assertEquals(ttBlocked.body.creator_posting_blocked, true);
  assertEquals(ttBlocked.body.comment_disabled, null);
  assertEquals(ttBlocked.body.max_video_post_duration_sec, null);

  // Pinterest: excludes foreign owner.username while keeping next_bookmark
  const pinFiltered = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "pin_owner" }));
        }
        return Promise.resolve(Response.json({
          items: [
            { id: "b-own", name: "Own", owner: { username: "PIN_OWNER" } },
            { id: "b-other", name: "Other", owner: { username: "someone_else" } },
            { id: "b-none", name: "MissingOwner" },
          ],
          bookmark: "cur-2",
        }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(pinFiltered.status, 200);
  assertEquals((pinFiltered.body.boards as Array<{ id: string }>).map((b) => b.id), ["b-own"]);
  assertEquals(pinFiltered.body.next_bookmark, "cur-2");

  // Numeric platform_username falls back to /v5/user_account
  const pinNumeric = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "real_pin_handle" }));
        }
        return Promise.resolve(Response.json({
          items: [{ id: "b-match", name: "Mine", owner: { username: "Real_Pin_Handle" } }],
        }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN_NUM}`),
  );
  assertEquals(pinNumeric.status, 200);
  assertEquals((pinNumeric.body.boards as Array<{ id: string }>).map((b) => b.id), ["b-match"]);

  // Failed /v5/user_account fails closed with 502
  const pinNumericFail = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(new Response("down", { status: 500 }));
        }
        return Promise.resolve(Response.json({ items: [] }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN_NUM}`),
  );
  assertEquals(pinNumericFail.status, 502);

  // Malformed provider JSON -> 502 (not 200 empty)
  for (const badJson of ["null", "[]", "{not-json", JSON.stringify({ items: "not-array" })]) {
    const pinBad = await listPinterestBoardsForOwner(
      {
        supabase: db,
        fetcher: ((input: RequestInfo | URL) => {
          if (String(input).includes("/v5/user_account")) {
            return Promise.resolve(Response.json({ username: "pin_owner" }));
          }
          return Promise.resolve(new Response(badJson, { status: 200 }));
        }) as typeof fetch,
      },
      OWNER,
      new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
    );
    assertEquals(pinBad.status, 502);
  }
  const tplBad = await listWhatsAppTemplatesForOwner(
    {
      supabase: db,
      fetcher: (() => Promise.resolve(new Response("null", { status: 200 }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA}`),
  );
  assertEquals(tplBad.status, 502);

  // Stalled body after headers cancels reader cleanly under fetchTextWithDeadline
  let cancelled = false;
  const stalledFetch = (() => {
    const stream = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as typeof fetch;

  let timedOut = false;
  try {
    await fetchTextWithDeadline("https://api.example/stalled", {}, 25, stalledFetch);
  } catch {
    timedOut = true;
  }
  assertEquals(timedOut, true);
  assertEquals(cancelled, true);
});

Deno.test("Round 2 Stage B/C: WABA multi-page catalogs, analytics rowCap & UTC date window, knowledge sources >100 links", async () => {
  const tables = baseTables();
  // 6 messaging_cache rows with 3 unread rows (total_unread = 12) tested under rowCap: 2
  tables.messaging_cache = [
    { id: "00000000-0000-4000-8000-000000000001", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 3 },
    { id: "00000000-0000-4000-8000-000000000002", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 0 },
    { id: "00000000-0000-4000-8000-000000000003", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 4 },
    { id: "00000000-0000-4000-8000-000000000004", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 0 },
    { id: "00000000-0000-4000-8000-000000000005", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 5 },
    { id: "00000000-0000-4000-8000-000000000006", user_id: OWNER, workspace_id: WS_OWNED, social_account_id: ACC_WA, platform: "whatsapp", unread_count: 0 },
  ];
  tables.whatsapp_message_analytics = [
    { id: "an-1", user_id: OWNER, social_account_id: ACC_WA, date: "2026-10-01", conversations_opened: 99, messages_sent: 1, messages_received: 1, templates_sent: 0, avg_response_time_minutes: 1 },
    { id: "an-2", user_id: OWNER, social_account_id: ACC_WA, date: "2026-11-28", conversations_opened: 2, messages_sent: 5, messages_received: 6, templates_sent: 1, avg_response_time_minutes: 2 },
    { id: "an-3", user_id: OWNER, social_account_id: ACC_WA, date: "2026-12-01", conversations_opened: 3, messages_sent: 6, messages_received: 7, templates_sent: 1, avg_response_time_minutes: 2 },
    { id: "an-4", user_id: OWNER, social_account_id: ACC_WA, date: "2026-12-04", conversations_opened: 4, messages_sent: 8, messages_received: 9, templates_sent: 2, avg_response_time_minutes: 3 },
    { id: "an-5", user_id: OWNER, social_account_id: ACC_WA, date: "2026-12-05", conversations_opened: 88, messages_sent: 1, messages_received: 1, templates_sent: 0, avg_response_time_minutes: 1 },
  ];
  const analyticsDb = new MemorySupabase(tables, { rowCap: 2 });
  const analyticsRes = await getWhatsAppAnalyticsForOwner(
    { supabase: analyticsDb, now: () => new Date("2026-12-04T15:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA}&days=7`),
  );
  assertEquals(analyticsRes.status, 200);
  assertEquals(analyticsRes.body.summary, { total_conversations: 6, total_unread: 12 });
  assertEquals(
    (analyticsRes.body.analytics as Array<{ date: string }>).map((r) => r.date),
    ["2026-12-04", "2026-12-01", "2026-11-28"],
  );

  // WABA multi-page catalog lookup stops on page 2 when target found, and passes products limit/after/next_cursor
  const fetchedUrls: string[] = [];
  const multiPageCatalogFetcher = ((input: RequestInfo | URL) => {
    const raw = String(input);
    fetchedUrls.push(raw);
    const u = new URL(raw);
    if (u.pathname.endsWith("/product_catalogs")) {
      const after = u.searchParams.get("after");
      if (!after) {
        return Promise.resolve(Response.json({
          data: [{ id: "cat_p1", name: "P1" }],
          paging: { next: "https://graph.facebook.com/v22.0/waba-1/product_catalogs?after=c2", cursors: { after: "c2" } },
        }));
      }
      if (after === "c2") {
        return Promise.resolve(Response.json({
          data: [{ id: "cat_p2", name: "P2" }],
          paging: { next: "https://graph.facebook.com/v22.0/waba-1/product_catalogs?after=c3", cursors: { after: "c3" } },
        }));
      }
      return Promise.resolve(Response.json({ data: [{ id: "cat_p3", name: "P3" }] }));
    }
    return Promise.resolve(Response.json({
      data: [{ id: "prod_2", name: "Second Product" }],
      paging: { next: "https://graph.facebook.com/v22.0/cat_p2/products?after=p_next", cursors: { after: "p_next" } },
    }));
  }) as typeof fetch;

  const catFoundP2 = await getWhatsAppCatalogForOwner(
    { supabase: analyticsDb, fetcher: multiPageCatalogFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_p2&limit=1&after=p1`),
  );
  assertEquals(catFoundP2.status, 200);
  assertEquals(catFoundP2.body.next_cursor, "p_next");
  assertEquals(fetchedUrls.some((u) => u.includes("after=c3")), false);
  assertEquals(fetchedUrls.some((u) => u.includes("/cat_p2/products") && u.includes("limit=1") && u.includes("after=p1")), true);

  // Repeating catalog cursor -> 502 PROVIDER_UNAVAILABLE; after without catalog_id -> 400
  const missingCatForAfter = await getWhatsAppCatalogForOwner(
    { supabase: analyticsDb },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&after=p1`),
  );
  assertEquals(missingCatForAfter.status, 400);

  const repeatingFetcher = (() =>
    Promise.resolve(Response.json({
      data: [{ id: "cat_other", name: "Other" }],
      paging: { next: "https://graph.facebook.com/v22.0/waba-1/product_catalogs?after=loop", cursors: { after: "loop" } },
    }))) as typeof fetch;
  const repeatRes = await getWhatsAppCatalogForOwner(
    { supabase: analyticsDb, fetcher: repeatingFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_missing`),
  );
  assertEquals(repeatRes.status, 502);

  // Page cap (>20 pages) -> 502 PROVIDER_UNAVAILABLE
  let pageCount = 0;
  const pageCapFetcher = (() => {
    pageCount++;
    const nextCur = `page_${pageCount + 1}`;
    return Promise.resolve(Response.json({
      data: [{ id: `cat_${pageCount}`, name: `C${pageCount}` }],
      paging: { next: `https://graph.facebook.com/v22.0/waba-1/product_catalogs?after=${nextCur}`, cursors: { after: nextCur } },
    }));
  }) as typeof fetch;
  const capRes = await getWhatsAppCatalogForOwner(
    { supabase: analyticsDb, fetcher: pageCapFetcher },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_missing`),
  );
  assertEquals(capRes.status, 502);
  assertEquals(pageCount, 20);

  // Knowledge sources with >100 links under rowCap: 50
  const ksTables = baseTables();
  ksTables.ai_knowledge_sources = [];
  ksTables.ai_knowledge_source_accounts = [];
  for (let i = 1; i <= 105; i++) {
    const id = `ks-${String(i).padStart(3, "0")}`;
    ksTables.ai_knowledge_sources.push({
      id,
      user_id: OWNER,
      file_name: `Doc-${i}.txt`,
      source_type: "text",
      status: "ready",
      visibility: "restricted",
      chunk_count: 1,
      created_at: `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      updated_at: "2026-12-01T00:00:00Z",
    });
    ksTables.ai_knowledge_source_accounts.push({ source_id: id, social_account_id: ACC_WA });
  }
  const ksDb = new MemorySupabase(ksTables, { rowCap: 50 });
  const ksPage = await listKnowledgeSourcesForOwner(
    ksDb,
    OWNER,
    new URL(`https://api.example/api/v1/automation/knowledge-sources?account_id=${ACC_WA}&limit=10&offset=100`),
  );
  assertEquals(ksPage.status, 200);
  assertEquals((ksPage.body.sources as unknown[]).length, 5);
  assertEquals(ksPage.body.has_more, false);
});

Deno.test("Round 3: workspace tenancy on profiles/health, sole & mixed null-workspace, multi-account auto-replies, uppercase UUIDs", async () => {
  // 1. Foreign-workspace account assigned to an owned profile is excluded from listBrandProfilesForOwner,
  // and workspaces read failure returns 500 on both health and profiles.
  const profTables = baseTables();
  profTables.social_accounts.push({
    id: "a2222222-2222-4222-8222-999999999999",
    user_id: OWNER,
    workspace_id: WS_FOREIGN,
    platform: "facebook",
    platform_username: "fb_foreign",
    access_token: fakeTok("fw2"),
    is_active: true,
    connected_at: "2026-01-09T00:00:00Z",
    social_profile_id: "prof-1",
    account_metadata: {},
  });
  const profDb = new MemorySupabase(profTables);
  const profRes = await listBrandProfilesForOwner(profDb, OWNER, new URL("https://api.example/api/v1/profiles"));
  assertEquals(profRes.status, 200);
  assertEquals((profRes.body.profiles as Array<{ account_count: number }>)[0].account_count, 3);
  assertEquals(JSON.stringify(profRes.body).includes("a2222222-2222-4222-8222-999999999999"), false);
  assertEquals(JSON.stringify(profRes.body).includes(ACC_WA_FOREIGN_WS), false);

  const wsFailDb = new MemorySupabase(baseTables(), {
    failOnRead: (table) => table === "workspaces",
  });
  const wsFailProf = await listBrandProfilesForOwner(wsFailDb, OWNER, new URL("https://api.example/api/v1/profiles"));
  assertEquals(wsFailProf.status, 500);
  const wsFailHealth = await checkAllAccountsHealth(
    {
      supabase: wsFailDb,
      fetcher: fetch,
      now: () => new Date("2026-12-04T00:00:00Z"),
      supabaseUrl: "https://api-fixture.invalid",
      serviceRoleKey: "srk-1",
    },
    OWNER,
    {},
  );
  assertEquals(wsFailHealth.status, 500);

  // 2. Sole owned legacy account (workspace_id = null) even when owner has a personal workspace
  const legacyTables = baseTables();
  const ACC_LEGACY_IG = "a7777777-7777-4777-8777-555555555555";
  legacyTables.social_accounts = [
    {
      id: ACC_LEGACY_IG,
      user_id: OWNER,
      workspace_id: null,
      platform: "instagram",
      platform_username: "legacy_ig",
      access_token: fakeTok("legacy"),
      is_active: true,
      account_metadata: { automation_handler: "internal" },
    },
  ];
  legacyTables.ai_agent_configs = [
    {
      id: "cfg-legacy",
      social_account_id: ACC_LEGACY_IG,
      platform: "instagram",
      is_enabled: true,
      default_mode: "ai_first",
      admin_phone_numbers: [],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
  legacyTables.messaging_cache = [
    {
      id: "11111111-1111-4111-8111-111111111301",
      user_id: OWNER,
      workspace_id: null,
      social_account_id: ACC_LEGACY_IG,
      platform: "instagram",
      conversation_id: "ig_legacy_1",
      last_message_at: "2026-12-03T10:00:00Z",
    },
  ];
  legacyTables.ai_conversation_modes = [
    {
      user_id: OWNER,
      platform: "instagram",
      conversation_id: "ig_legacy_1",
      mode: "human_first",
      updated_at: "2026-12-03T10:00:00Z",
      expires_at: null,
    },
  ];
  const legacyDb = new MemorySupabase(legacyTables);
  const legacyCfg = await getAgentConfigForOwner(
    legacyDb,
    OWNER,
    new URL("https://api.example/api/v1/automation/agent?platform=instagram"),
  );
  assertEquals(legacyCfg.status, 200);
  assertEquals(legacyCfg.body.account_id, ACC_LEGACY_IG);
  const legacyModes = await listConversationModesForOwner(
    legacyDb,
    OWNER,
    new URL("https://api.example/api/v1/automation/conversation-modes?platform=instagram"),
  );
  assertEquals(legacyModes.status, 200);
  assertEquals((legacyModes.body.modes as unknown[]).length, 1);

  // Partner caller without ownerUserId must NOT be widened to NULL workspace even if allowNullWorkspace is passed
  const partnerNullRefused = await listConversationModes(
    { admin: legacyDb, workspaceId: "", platform: "instagram", accountIds: [ACC_LEGACY_IG], requestId: "req-partner-2" },
    [ACC_LEGACY_IG],
    { limit: 20, cursor: null },
    { allowNullWorkspace: true, workspaceIds: [] },
  );
  assertEquals(partnerNullRefused.data.length, 0);

  // 3. Mixed workspaces (WS_OWNED + WS_SECOND + workspace_id=null) + keyset cursor continuation together
  const mixedTables = baseTables();
  const ACC_IG_2 = "a7777777-7777-4777-8777-666666666666";
  const ACC_IG_NULL = "a7777777-7777-4777-8777-777777777770";
  const ACC_IG_FOR = "a7777777-7777-4777-8777-888888888888";
  mixedTables.workspaces.push({ id: WS_SECOND, owner_id: OWNER, is_personal: false, created_at: "2026-01-02T00:00:00Z" });
  mixedTables.social_accounts.push(
    { id: ACC_IG_2, user_id: OWNER, workspace_id: WS_SECOND, platform: "instagram", is_active: true, account_metadata: {} },
    { id: ACC_IG_NULL, user_id: OWNER, workspace_id: null, platform: "instagram", is_active: true, account_metadata: {} },
    { id: ACC_IG_FOR, user_id: OWNER, workspace_id: WS_FOREIGN, platform: "instagram", is_active: true, account_metadata: {} },
  );
  mixedTables.messaging_cache = [
    {
      id: "11111111-1111-4111-8111-000000000003",
      user_id: OWNER,
      workspace_id: WS_SECOND,
      social_account_id: ACC_IG_2,
      platform: "instagram",
      conversation_id: "ig_c3",
      last_message_at: "2026-12-03T12:00:00Z",
    },
    {
      id: "11111111-1111-4111-8111-000000000002",
      user_id: OWNER,
      workspace_id: null,
      social_account_id: ACC_IG_NULL,
      platform: "instagram",
      conversation_id: "ig_c2",
      last_message_at: "2026-12-03T12:00:00Z",
    },
    {
      id: "11111111-1111-4111-8111-000000000001",
      user_id: OWNER,
      workspace_id: WS_OWNED,
      social_account_id: ACC_IG,
      platform: "instagram",
      conversation_id: "ig_c1",
      last_message_at: "2026-12-03T11:00:00Z",
    },
    {
      id: "11111111-1111-4111-8111-000000000099",
      user_id: OWNER,
      workspace_id: WS_FOREIGN,
      social_account_id: ACC_IG_FOR,
      platform: "instagram",
      conversation_id: "ig_c_for",
      last_message_at: "2026-12-03T13:00:00Z",
    },
  ];
  mixedTables.ai_conversation_modes = [
    { user_id: OWNER, platform: "instagram", conversation_id: "ig_c3", mode: "human_first", updated_at: "2026-12-03T12:00:00Z", expires_at: null },
    { user_id: OWNER, platform: "instagram", conversation_id: "ig_c2", mode: "human_then_ai", updated_at: "2026-12-03T12:00:00Z", expires_at: null },
    { user_id: OWNER, platform: "instagram", conversation_id: "ig_c1", mode: "ai_first", updated_at: "2026-12-03T11:00:00Z", expires_at: null },
    { user_id: OWNER, platform: "instagram", conversation_id: "ig_c_for", mode: "human_first", updated_at: "2026-12-03T13:00:00Z", expires_at: null },
  ];
  const mixedDb = new MemorySupabase(mixedTables);
  const m1 = await listConversationModesForOwner(
    mixedDb,
    OWNER,
    new URL("https://api.example/api/v1/automation/conversation-modes?platform=instagram&limit=1"),
  );
  assertEquals(m1.status, 200);
  assertEquals((m1.body.modes as Array<{ id: string }>).map((m) => m.id), ["conv_11111111-1111-4111-8111-000000000003"]);
  const m2 = await listConversationModesForOwner(
    mixedDb,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/conversation-modes?platform=instagram&limit=1&cursor=${encodeURIComponent(String(m1.body.next_cursor))}`,
    ),
  );
  assertEquals(m2.status, 200);
  assertEquals((m2.body.modes as Array<{ id: string }>).map((m) => m.id), ["conv_11111111-1111-4111-8111-000000000002"]);
  const m3 = await listConversationModesForOwner(
    mixedDb,
    OWNER,
    new URL(
      `https://api.example/api/v1/automation/conversation-modes?platform=instagram&limit=1&cursor=${encodeURIComponent(String(m2.body.next_cursor))}`,
    ),
  );
  assertEquals(m3.status, 200);
  assertEquals((m3.body.modes as Array<{ id: string }>).map((m) => m.id), ["conv_11111111-1111-4111-8111-000000000001"]);
  assertEquals(m3.body.next_cursor, null);

  // 4. Multi-account auto-replies with omitted account_id (rule_kind=all) succeeds
  const multiRules = await listAutoReplyRulesForOwner(
    mixedDb,
    OWNER,
    new URL("https://api.example/api/v1/automation/auto-replies?platform=instagram&rule_kind=all"),
  );
  assertEquals(multiRules.status, 200);
  assertEquals((multiRules.body.auto_reply_rules as unknown[]).length, 1);
  assertEquals((multiRules.body.comment_workflow_rules as unknown[]).length, 1);

  // 5. Uppercase UUID canonicalization across automation & single-account routes
  const upperCfg = await getAgentConfigForOwner(
    mixedDb,
    OWNER,
    new URL(`https://api.example/api/v1/automation/agent?platform=whatsapp&account_id=${ACC_WA.toUpperCase()}`),
  );
  assertEquals(upperCfg.status, 200);
  assertEquals(upperCfg.body.account_id, ACC_WA);
  const upperVerify = await verifyOwnedActiveAccountId(
    mixedDb,
    OWNER,
    "/api/v1/automation/knowledge-sources",
    ACC_WA.toUpperCase(),
  );
  assertEquals(upperVerify, { ok: true, accountId: ACC_WA });
  const upperWa = await getWhatsAppAnalyticsForOwner(
    { supabase: mixedDb, now: () => new Date("2026-12-04T00:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA.toUpperCase()}`),
  );
  assertEquals(upperWa.status, 200);
  assertEquals(upperWa.body.social_account_id, ACC_WA);
});

Deno.test("Round 3: TikTok non-2xx/401, Pinterest rename/bookmark/privacy, WhatsApp QR/WABA/paging/catalog omission, scan exhaustion", async () => {
  const db = new MemorySupabase(baseTables());

  // 1. TikTok non-2xx fake success and 401 schema-valid JSON body
  const tt401Creator = await queryCreatorInfo(
    (() => Promise.resolve(Response.json({ message: "Unauthorized" }, { status: 401 }))) as typeof fetch,
    fakeTok("tt"),
    null,
    null,
  );
  assertEquals(tt401Creator.kind, "token_invalid");

  const tt500FakeOk = await queryCreatorInfo(
    (() =>
      Promise.resolve(Response.json({
        data: { privacy_level_options: ["SELF_ONLY"], max_video_post_duration_sec: 60 },
        error: { code: "ok" },
      }, { status: 500 }))) as typeof fetch,
    fakeTok("tt"),
    null,
    null,
  );
  assertEquals(tt500FakeOk.kind, "unavailable");

  const tt429Blocked = await queryCreatorInfo(
    (() =>
      Promise.resolve(Response.json({
        data: { privacy_level_options: ["SELF_ONLY"], max_video_post_duration_sec: 60 },
        error: { code: "spam_risk_too_many_posts" },
      }, { status: 429 }))) as typeof fetch,
    fakeTok("tt"),
    null,
    null,
  );
  assertEquals(tt429Blocked.kind, "blocked");
  if (tt429Blocked.kind === "blocked") {
    assertEquals(tt429Blocked.capabilities, null);
  }

  const creatorErrorCases = [
    { status: 401, code: "spam_risk_too_many_posts", expected: "token_invalid" },
    { status: 429, code: "toString", expected: "unavailable" },
  ];
  const creatorErrorResults = await Promise.all(creatorErrorCases.map(async ({ status, code }) => [
    code,
    (await queryCreatorInfo(
      () => Promise.resolve(Response.json({ error: { code } }, { status })),
      fakeTok("tt"),
      null,
      null,
    )).kind,
  ]));
  assertEquals(creatorErrorResults, creatorErrorCases.map(({ code, expected }) => [code, expected]));

  const tt401Status = await fetchPublishStatus(
    (() => Promise.resolve(Response.json({ message: "Unauthorized" }, { status: 401 }))) as typeof fetch,
    fakeTok("tt"),
    "pub-1",
  );
  assertEquals(tt401Status, { kind: "unavailable", code: "TOKEN_INVALID" });

  const tt500Complete = await fetchPublishStatus(
    (() => Promise.resolve(Response.json({ data: { status: "PUBLISH_COMPLETE" } }, { status: 500 }))) as typeof fetch,
    fakeTok("tt"),
    "pub-1",
  );
  assertEquals(tt500Complete, { kind: "unavailable", code: "PROVIDER_UNAVAILABLE" });

  // 2. Pinterest: renamed handle uses live /v5/user_account, privacy allowlist, bookmark boundaries
  const pinRenamed = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "renamed_pin_handle" }));
        }
        return Promise.resolve(Response.json({
          items: [
            { id: "b-new", name: "Renamed", privacy: "WEIRD_LABEL", pin_count: 2, owner: { username: "renamed_pin_handle" } },
            { id: "b-sec", name: "Secret", privacy: "SECRET", pin_count: 1, owner: { username: "renamed_pin_handle" } },
          ],
        }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}&bookmark=${"b".repeat(2048)}`),
  );
  assertEquals(pinRenamed.status, 200);
  assertEquals((pinRenamed.body.boards as Array<{ privacy: string | null }>)[0].privacy, null);
  assertEquals((pinRenamed.body.boards as Array<{ privacy: string | null }>)[1].privacy, "SECRET");

  const pinTooLongBm = await listPinterestBoardsForOwner(
    { supabase: db },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}&bookmark=${"b".repeat(2049)}`),
  );
  assertEquals(pinTooLongBm.status, 400);

  const pinUpstreamBadBm = await listPinterestBoardsForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        if (String(input).includes("/v5/user_account")) {
          return Promise.resolve(Response.json({ username: "pin_owner" }));
        }
        return Promise.resolve(Response.json({ items: [], bookmark: "bad bookmark" }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/pinterest/boards?social_account_id=${ACC_PIN}`),
  );
  assertEquals(pinUpstreamBadBm.status, 502);

  // 3. WhatsApp: QR without token -> 400; bad WABA -> 409; analytics with needs_reauth -> 200
  const waEdgeTables = baseTables();
  const qrAcc = waEdgeTables.social_accounts.find((a) => a.id === ACC_WA_QR)!;
  qrAcc.access_token = null;
  qrAcc.needs_reauth = true;
  const ACC_WA_BAD_WABA = "a1111111-1111-4111-8111-999999999991";
  waEdgeTables.social_accounts.push({
    id: ACC_WA_BAD_WABA,
    user_id: OWNER,
    workspace_id: WS_OWNED,
    platform: "whatsapp",
    access_token: null,
    needs_reauth: true,
    is_active: true,
    connection_mode: "cloud_api",
    account_metadata: { waba_id: "../evil" },
  });
  const waMain = waEdgeTables.social_accounts.find((a) => a.id === ACC_WA)!;
  waMain.needs_reauth = true;
  waMain.access_token = null;

  const waEdgeDb = new MemorySupabase(waEdgeTables);
  let waFetchCalls = 0;
  const spyWaFetch = (() => {
    waFetchCalls++;
    return Promise.resolve(Response.json({ data: [] }));
  }) as typeof fetch;

  const qrTpl = await listWhatsAppTemplatesForOwner(
    { supabase: waEdgeDb, fetcher: spyWaFetch },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA_QR}`),
  );
  assertEquals(qrTpl.status, 400);
  assertEquals((qrTpl.body.error as { code: string }).code, "UNSUPPORTED_CONNECTION_MODE");

  const qrCat = await getWhatsAppCatalogForOwner(
    { supabase: waEdgeDb, fetcher: spyWaFetch },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA_QR}`),
  );
  assertEquals(qrCat.status, 400);
  assertEquals((qrCat.body.error as { code: string }).code, "UNSUPPORTED_CONNECTION_MODE");

  const badWabaTpl = await listWhatsAppTemplatesForOwner(
    { supabase: waEdgeDb, fetcher: spyWaFetch },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA_BAD_WABA}`),
  );
  assertEquals(badWabaTpl.status, 409);
  assertEquals((badWabaTpl.body.error as { code: string }).code, "ACCOUNT_NOT_CONNECTED");
  assertEquals(waFetchCalls, 0);

  const localAnalyticsReauth = await getWhatsAppAnalyticsForOwner(
    { supabase: waEdgeDb, now: () => new Date("2026-12-04T00:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA}&days=7`),
  );
  assertEquals(localAnalyticsReauth.status, 200);

  // 4. Templates pagination + closed allowlists + malformed paging.next -> 502
  const tplPaged = await listWhatsAppTemplatesForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        const u = new URL(String(input));
        assertEquals(u.searchParams.get("limit"), "1");
        assertEquals(u.searchParams.get("after"), "cur_0");
        return Promise.resolve(Response.json({
          data: [{
            name: "t1",
            language: "en",
            status: "BOGUS_STATUS",
            category: "BOGUS_CAT",
            components: [
              { type: "UNKNOWN_COMP", text: "drop" },
              { type: "HEADER", format: "BOGUS_FMT", text: "Head" },
              { type: "BUTTONS", buttons: [{ type: "UNKNOWN_BTN", text: "drop" }, { type: "URL", text: "Go", url: "https://x.test" }] },
            ],
          }],
          paging: { next: "https://graph.facebook.com/v22.0/waba-1/message_templates?after=cur_1", cursors: { after: "cur_1" } },
        }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA}&limit=1&after=cur_0`),
  );
  assertEquals(tplPaged.status, 200);
  assertEquals(tplPaged.body.next_cursor, "cur_1");
  const tpl0 = (tplPaged.body.templates as Array<Record<string, unknown>>)[0];
  assertEquals(tpl0.status, null);
  assertEquals(tpl0.category, null);
  assertEquals(tpl0.components, [
    { type: "HEADER", text: "Head" },
    { type: "BUTTONS", buttons: [{ type: "URL", text: "Go", url: "https://x.test" }] },
  ]);

  const tplBadPaging = await listWhatsAppTemplatesForOwner(
    {
      supabase: db,
      fetcher: (() => Promise.resolve(Response.json({ data: [], paging: { next: "" } }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/templates?social_account_id=${ACC_WA}`),
  );
  assertEquals(tplBadPaging.status, 502);

  // 5. Catalog omits product name & description, normalizes currency & availability, rejects malformed paging.next
  const catalogCalls: string[] = [];
  const catRes = await getWhatsAppCatalogForOwner(
    {
      supabase: db,
      fetcher: ((input: RequestInfo | URL) => {
        const u = String(input);
        catalogCalls.push(u);
        if (u.includes("product_catalogs")) {
          return Promise.resolve(Response.json({ data: [{ id: "cat_1", name: "Store" }] }));
        }
        return Promise.resolve(Response.json({
          data: [{
            id: "p1",
            retailer_id: "sku-1",
            name: "Leaked Name",
            description: "Leaked Desc",
            price: "12.00",
            currency: "FAKE_CCY",
            availability: "bogus_avail",
          }],
        }));
      }) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}&catalog_id=cat_1`),
  );
  assertEquals(catRes.status, 200);
  const prodCall = catalogCalls.find((u) => u.includes("/products")) ?? "";
  assertEquals(prodCall.includes("name"), false);
  assertEquals(prodCall.includes("description"), false);
  const prod0 = (catRes.body.products as Array<Record<string, unknown>>)[0];
  assertEquals("name" in prod0, false);
  assertEquals("description" in prod0, false);
  assertEquals(prod0.currency, null);
  assertEquals(prod0.availability, null);

  const catBadPaging = await getWhatsAppCatalogForOwner(
    {
      supabase: db,
      fetcher: (() => Promise.resolve(Response.json({ data: [{ id: "cat_1", name: "Store" }], paging: { next: 123 } }))) as typeof fetch,
    },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/catalog?social_account_id=${ACC_WA}`),
  );
  assertEquals(catBadPaging.status, 502);

  // 6. Scan budget exact exhaustion vs overflow vs probe failure (fetchAllPaged + WhatsApp unread scan)
  const scanTables = baseTables();
  scanTables.post_templates = [1, 2, 3, 4].map((n) => ({
    id: `t-${n}`,
    user_id: OWNER,
    name: `T${n}`,
  }));
  const exactDb = new MemorySupabase(scanTables);
  const exactPaged = await fetchAllPaged(
    () => exactDb.from("post_templates").select("id").eq("user_id", OWNER).order("id", { ascending: true }),
    2,
    2,
  );
  assertEquals(exactPaged.error, null);
  assertEquals(exactPaged.rows.length, 4);

  scanTables.post_templates.push({ id: "t-5", user_id: OWNER, name: "T5" });
  const overflowPaged = await fetchAllPaged(
    () => exactDb.from("post_templates").select("id").eq("user_id", OWNER).order("id", { ascending: true }),
    2,
    2,
  );
  assertEquals(overflowPaged.error?.code, "SCAN_BUDGET_EXCEEDED");

  const probeFailDb = new MemorySupabase(scanTables, {
    failOnRead: (table, idx) => table === "post_templates" && idx === 2,
  });
  const probeFailed = await fetchAllPaged(
    () => probeFailDb.from("post_templates").select("id").eq("user_id", OWNER).order("id", { ascending: true }),
    2,
    2,
  );
  assertEquals(probeFailed.error?.message, "Simulated post_templates read failure");

  const unreadTables = baseTables();
  unreadTables.messaging_cache = Array.from({ length: 100 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    user_id: OWNER,
    workspace_id: WS_OWNED,
    social_account_id: ACC_WA,
    platform: "whatsapp",
    unread_count: 1,
  }));
  const unreadExactDb = new MemorySupabase(unreadTables, { rowCap: 1 });
  const unreadExactRes = await getWhatsAppAnalyticsForOwner(
    { supabase: unreadExactDb, now: () => new Date("2026-12-04T00:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA}`),
  );
  assertEquals(unreadExactRes.status, 200);
  assertEquals((unreadExactRes.body.summary as { total_unread: number }).total_unread, 100);

  unreadTables.messaging_cache.push({
    id: "00000000-0000-4000-8000-000000000101",
    user_id: OWNER,
    workspace_id: WS_OWNED,
    social_account_id: ACC_WA,
    platform: "whatsapp",
    unread_count: 1,
  });
  const unreadOverDb = new MemorySupabase(unreadTables, { rowCap: 1 });
  const unreadOverRes = await getWhatsAppAnalyticsForOwner(
    { supabase: unreadOverDb, now: () => new Date("2026-12-04T00:00:00Z") },
    OWNER,
    new URL(`https://api.example/api/v1/whatsapp/analytics?social_account_id=${ACC_WA}`),
  );
  assertEquals(unreadOverRes.status, 500);
  assertEquals(unreadOverDb.tables.system_logs.length, 1);
});
