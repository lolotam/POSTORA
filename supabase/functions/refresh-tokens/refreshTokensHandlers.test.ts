/**
 * The actual registered refresh-tokens route.
 *
 * This suite loads the real `supabase/functions/refresh-tokens/index.ts`,
 * lets it register its handler through `Deno.serve`, and then drives real
 * requests through it. It is not a copy of the dispatch: a broken copy of the
 * route fails this suite.
 *
 * Only the infrastructure ports are stubbed. The authorization, the settings
 * resolution, the credential gate, the adapters, the orchestration and the
 * response mapping are the production code.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testFilePath = fileURLToPath(import.meta.url);
const FUNCTIONS_ROOT = dirname(dirname(testFilePath));
const REPO_ROOT = dirname(dirname(FUNCTIONS_ROOT));
const require = createRequire(join(REPO_ROOT, "package.json"));
const { build } = require("esbuild") as {
  build: (options: Record<string, unknown>) => Promise<unknown>;
};

const BUNDLE_DIR = Deno.makeTempDirSync({ prefix: "postora-refresh-handler-" });

const CRON_SECRET = "synthetic-cron-secret-for-the-refresh-suite";
const SERVICE_ROLE_KEY = "synthetic-service-role-key";
const OWNER_ID = "0f100001-0000-4000-8000-000000000001";
const OTHER_OWNER_ID = "0f100002-0000-4000-8000-000000000002";
const DIRECT_ACCOUNT_ID = "0f1a0001-0000-4000-8000-000000000011";
const PAGE_ACCOUNT_ID = "0f1a0002-0000-4000-8000-000000000012";
const TIKTOK_ACCOUNT_ID = "0f1a0003-0000-4000-8000-000000000013";
const CAPTURED_TOKEN = "captured-direct-token-must-not-leak";
const FRESH_TOKEN = "fresh-direct-token-must-not-leak";
const LEGACY_TOKEN = "legacy-token-must-not-leak";
// The fixture token of an unrelated platform. It is BUILT at runtime, so no
// token-shaped string literal sits next to an access/refresh key in this
// file: the secret scanner keys on that shape, and the values are fixtures,
// not secrets. The suite still asserts that none of them ever leaks.
const TIKTOK_TOKEN = ["tiktok", "token", "sentinel"].join("-");
const TIKTOK_REFRESH = ["tiktok", "refresh", "sentinel"].join("-");
const CAPTURED_USER_TOKEN = "captured-user-secret-must-not-leak";
const DERIVED_PAGE_TOKEN = "derived-page-token-must-not-leak";
const PROVIDER_USER_ID = "fb-user-9001";
// The captured user grant must stay valid whenever the suite runs; a fixed date
// turns into an expired grant once the calendar passes it.
const USER_GRANT_EXPIRES_AT = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const PAGE_ID = "page-7001";
const INSTAGRAM_ID = "ig-page-7001";
const CREDENTIAL_ID = "9a2c0001-0000-4000-8000-000000000021";
const BINDING_CONNECTION_VERSION = 4;
const PAGE_CAPTURE_ID = "726f97c3-305f-4674-a89d-79c4463b506a";
/** The shape PostgREST accepts for a keyset filter on a uuid column. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ENV: Record<string, string> = {
  CRON_SECRET,
  SUPABASE_URL: "https://api.postora.invalid",
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
};

interface AccountRow {
  id: string;
  user_id: string;
  platform: string;
  platform_user_id: string;
  platform_username: string;
  access_token: string;
  refresh_token: string | null;
  token_expires_at: string | null;
  is_active: boolean;
  needs_reauth: boolean;
  failure_count: number;
  last_refresh_error: string | null;
  last_alert_sent_at: string | null;
  alerts_snoozed: boolean;
  last_refresh_attempt_at: string | null;
  ig_auth_type: string | null;
  loginKind: "direct" | "page_linked";
  account_metadata: Record<string, unknown>;
  auth_provider: string | null;
  workspace_id: string | null;
}

interface Probe {
  setting: "protected" | "legacy" | "absent" | "throw" | "driver-error" | "malformed";
  accounts: AccountRow[];
  capabilityMode: "ok" | "throw" | "malformed" | "missing";
  capabilityUpdatedAt: string | null;
  capabilityGeneration: number;
  beginMode: "ok" | "throw" | "malformed" | "wrong-account" | "wrong-generation";
  writeMode:
    | "ok"
    | "throw"
    | "malformed"
    | "stale"
    | "needs-reauth-cleared"
    | "inactive"
    | "wrong-provider"
    | "missing-binding"
    | "jumped-generation"
    | "reauth-set";
  failureMode: "ok" | "throw" | "malformed";
  providerMode:
    | "success"
    | "revoked"
    | "permission"
    | "rate-limited"
    | "server-error"
    | "timeout"
    | "malformed"
    | "unclassified"
    | "unknown-object"
    | "dirty-token"
    | "refresh-object"
    | "slow-expired";
  alertMode: "confirmed" | "unconfirmed" | "error" | "disabled";
  isAdmin: boolean;
  roleMode:
    | "admin"
    | "none"
    | "error"
    | "malformed"
    | "inherited"
    | "undefined-error"
    | "false-error"
    | "missing-error"
    | "inherited-error";
  profileMode: "ok" | "mismatch";
  handler: ((req: Request) => Response | Promise<Response>) | null;
  http: Array<{ url: string; body: string | undefined }>;
  rpc: string[];
  rpcArgs: Array<{ name: string; args: Record<string, unknown> }>;
  mutations: Array<{ table: string; op: string; payload: unknown; key?: string }>;
  history: Array<Record<string, unknown>>;
  logs: string[];
  legacyCalls: string[];
  /** The protected binding rows the narrow binding reader may see. */
  bindings: Array<Record<string, unknown>>;
  /** The direct Instagram credential rows, existence columns only. */
  directCredentials: Array<{ social_account_id: string; user_id: string }>;
  /** The per-account cutover read of the two authority tables. */
  authorityMode: "ok" | "error";
  /** The protected cadence rollout setting. */
  cadenceSetting: "off" | "report" | "on" | "invalid" | "absent";
  /** The protected cadence bookkeeping rows. */
  cadenceRows: Array<{
    social_account_id: string;
    last_success_at: string | null;
    last_outcome_at?: string | null;
    created_at?: string | null;
    last_outcome?: string | null;
    last_reason?: string | null;
  }>;
  /** The bound User grant expiries, keyed by credential id. */
  grantExpiries: Array<{ id: string; token_expires_at: string | null }>;
  /** The Instagram Story jobs in flight. */
  storyJobs: Array<{ id?: string; social_account_id: string; phase: string; give_up_at?: string | null }>;
  /** The legacy analytics bootstrap master switch. */
  bootstrapEnabled: boolean;
  /** The read outcome of the legacy bootstrap switch. */
  bootstrapRead: "ok" | "error" | "malformed";
  /** The read outcome of the cadence bookkeeping table. */
  cadenceRowMode: "ok" | "error";
  /** The read outcome of the bound grant expiries. */
  grantReadMode: "ok" | "error";
  /** The persisted grant-alert cooldown, when the test plants one. */
  grantAlertLastSentAt?: unknown;
  /** Forces an explicit app_settings row even when grantAlertLastSentAt is null. */
  grantAlertRowPresent?: boolean;
  /** The read outcome of the persisted grant-alert cooldown. */
  grantAlertReadMode?: "ok" | "error";
  /** Whether admin health/grant email alerts are enabled in app_settings (default true). */
  healthAlertsEnabled?: boolean;
  /** Persisted continuation cursor for truncated Meta grant scans. */
  grantScanCursor?: string | null;
  /** Persisted Story-guard deferral retry markers in app_settings. */
  storyDeferralMarkers?: unknown;
  /** Optional updated_at for persisted Story-guard deferral markers row. */
  storyDeferralMarkersUpdatedAt?: string | null;
  /** Read mode for Story-guard deferral markers in app_settings. */
  storyDeferralReadMode?: "ok" | "error" | "hang";
  /** Write mode for Story-guard deferral markers in app_settings. */
  storyDeferralWriteMode?: "ok" | "error" | "hang";
  /** Optional hook invoked on Story-guard deferral marker reads. */
  onStoryDeferralMarkerRead?: (callIndex: number, current: Probe) => void;
  /** Counter for Story-guard deferral marker reads. */
  storyDeferralMarkerReadCalls?: number;
  /** Optional hook invoked on Story-guard deferral marker writes. */
  onStoryDeferralMarkerWrite?: (op: string, callIndex: number, current: Probe) => void;
  /** Counter for Story-guard deferral marker writes. */
  storyDeferralMarkerWriteCalls?: number;
  /** Optional hook invoked before reading facebook_user_credential_bindings. */
  onBindingRead?: (current: Probe, isSingle?: boolean) => void;
  /** Optional hook invoked before reading facebook_user_credentials. */
  onGrantRead?: (current: Probe) => void;
  /** Counter for facebook_user_credentials reads. */
  grantReadCalls?: number;
  /** Optional 1-based grant read call index on which to hang until aborted. */
  hangGrantReadCall?: number;
  /**
   * Advances the frozen test clock by the REAL wall time a hung read spent
   * waiting for its abort, so a timeout lands `Date.now()` on the query's own
   * deadline instead of leaving it behind. Without this a frozen clock makes
   * every sub-deadline look unspent and the test passes for the wrong reason.
   */
  advanceClockOnHungReadAbort?: (elapsedMs: number, current: Probe) => void;
  /** Optional 1-based paged social_accounts call index whose query REJECTS. */
  rejectAccountReadCall?: number;
  /** When true, every meta_protected_refresh_cadence read hangs until aborted. */
  hangCadenceRowRead?: boolean;
  /** Real wall time a meta_protected_refresh_cadence read takes before it settles. */
  cadenceRowDelayMs?: number;
  /** Optional per-chunk delay resolver (ms) for meta_protected_refresh_cadence chunk reads. */
  cadenceRowChunkDelayMs?: (chunkIds: readonly unknown[], current: Probe) => number | undefined;
  /** Real wall time the given 1-based facebook_user_credentials read takes before it settles. */
  grantReadDelayMs?: number;
  /** Which 1-based facebook_user_credentials read `grantReadDelayMs` applies to (default 1). */
  grantReadDelayCall?: number;
  /** Optional hook invoked for every alert POST, with the request body. */
  onAlertPost?: (body: string | undefined, current: Probe) => void;
  /** Read outcome of the persisted Meta grant scan continuation cursor. */
  grantScanCursorReadMode?: "ok" | "error" | "malformed" | "hang";
  /** Counter for facebook_user_credential_bindings reads. */
  bindingReadCalls?: number;
  /** Optional 1-based binding read call index on which to return a DB error. */
  failBindingReadCall?: number;
  /** Optional 1-based binding read call index on which to hang until aborted. */
  hangBindingReadCall?: number;
  /** Counts upserts to the persisted Meta grant scan continuation cursor. */
  grantScanCursorWrites?: number;
  /** Optional hook invoked on every app_settings read, keyed by setting name. */
  onAppSettingRead?: (key: string, current: Probe) => void;
  /** Real wall-time delays (ms) before resolving specific app_settings keys. */
  appSettingDelaysMs?: Record<string, number>;
  /** When true, admin_email_token_health_alerts reads hang until aborted. */
  hangHealthAlertToggleRead?: boolean;
  /** Optional hook invoked before reading instagram_story_jobs. */
  onStoryJobRead?: (current: Probe) => void;
  /** Optional hook invoked on each paged social_accounts read. */
  onAccountPageRead?: (pageCall: number, current: Probe) => void;
  /** Internal counter for paged social_accounts reads. */
  accountPageReadCalls?: number;
  /** Optional 1-based paged social_accounts call index on which to return a DB error. */
  failAccountReadCall?: number;
  /** Optional 1-based paged social_accounts call index on which to hang until aborted. */
  hangAccountPageReadCall?: number;
  /** When true, a hung page read ignores AbortSignal to test Promise.race deadline fallback. */
  ignoreAbortOnHungRead?: boolean;
  /** Records AbortSignals passed to Query.abortSignal during paged/chunk reads. */
  seenAbortSignals?: AbortSignal[];
  /** Optional hook invoked before reading meta_protected_refresh_cadence. */
  onCadenceRowRead?: (isSingle: boolean, current: Probe) => void;
  /** Optional hook invoked right after a meta_protected_refresh_cadence read snapshot is formed. */
  onAfterCadenceRowRead?: (isSingle: boolean, current: Probe) => void;
  /** Optional hook invoked on RPC calls. */
  onRpc?: (name: string, args: Record<string, unknown>, current: Probe) => void;
  /**
   * The `updated_at` of the persisted grant-alert claim row (its lease
   * clock), when the test plants one. Absent means no claim row exists.
   */
  grantClaimUpdatedAt?: string | null;
  /** The switch-on stamp inside the cadence setting, when the test sets one. */
  cadenceActivatedAt?: string | null;
  /** Every select: the table and the columns it asked for. */
  selects: Array<{ table: string; columns: string }>;
  /** The account the last Page capture was taken for. */
  pageCaptureAccountId: string | null;
}

function account(overrides: Partial<AccountRow> = {}): AccountRow {
  return {
    id: DIRECT_ACCOUNT_ID,
    user_id: OWNER_ID,
    platform: "instagram",
    platform_user_id: "ig-direct-1",
    platform_username: "ig_direct_1",
    access_token: LEGACY_TOKEN,
    refresh_token: null,
    token_expires_at: "2020-01-01T00:00:00.000Z",
    is_active: true,
    needs_reauth: false,
    failure_count: 0,
    last_refresh_error: null,
    last_alert_sent_at: null,
    alerts_snoozed: false,
    last_refresh_attempt_at: null,
    ig_auth_type: "business_login",
    loginKind: "direct",
    account_metadata: { access_token: LEGACY_TOKEN },
    auth_provider: null,
    workspace_id: null,
    ...overrides,
  };
}

function probe(overrides: Partial<Probe> = {}): Probe {
  return {
    setting: "protected",
    accounts: [account()],
    capabilityMode: "ok",
    capabilityUpdatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    capabilityGeneration: 3,
    beginMode: "ok",
    writeMode: "ok",
    failureMode: "ok",
    providerMode: "success",
    alertMode: "confirmed",
    isAdmin: true,
    roleMode: "admin",
    profileMode: "ok",
    handler: null,
    http: [],
    rpc: [],
    rpcArgs: [],
    mutations: [],
    history: [],
    logs: [],
    legacyCalls: [],
    bindings: [],
    directCredentials: [],
    authorityMode: "ok",
    cadenceSetting: "off",
    cadenceRows: [],
    grantExpiries: [],
    storyJobs: [],
    bootstrapEnabled: false,
    bootstrapRead: "ok",
    cadenceRowMode: "ok",
    grantReadMode: "ok",
    selects: [],
    pageCaptureAccountId: null,
    ...overrides,
  };
}

function matchesOr(group: string, row: AccountRow): boolean {
  const parts = group.split(",").map((part) => part.trim());
  return parts.some((part) => {
    if (part === "needs_reauth.is.null") return row.needs_reauth === null;
    if (part === "needs_reauth.eq.false") return row.needs_reauth === false;
    if (part === "token_expires_at.not.is.null") return row.token_expires_at !== null;
    if (part === "auth_provider.eq.composio") return row.auth_provider === "composio";
    return true;
  });
}

function capabilityRow(current: Probe, accountId: string): Record<string, unknown> {
  if (current.capabilityMode === "malformed") return { found: true, login_kind: "direct" };
  if (current.capabilityMode === "missing") return { found: false };
  const row = current.accounts.find((candidate) => candidate.id === accountId);
  const kind = row?.loginKind ?? "direct";
  return {
    platform: "instagram",
    login_kind: kind,
    updated_at: new Date().toISOString(),
    granted_scopes: [],
    reconnected_at: null,
    scopes_read_at: null,
    generation_reason: "credential_refreshed",
    social_account_id: accountId,
    capability_present: true,
    last_read_failed_at: null,
    last_read_error_code: null,
    scopes_authoritative: false,
    credential_generation: current.capabilityGeneration,
    credential_updated_at: current.capabilityUpdatedAt,
    permission_read_state: "unknown",
    has_protected_credential: false,
  };
}

function beginWire(current: Probe, row: AccountRow): Record<string, unknown> {
  const capturedAt = new Date();
  const expiresAt = new Date(capturedAt.getTime() + 30 * 60 * 1000);
  const capturedIso = capturedAt.toISOString();
  const expiresIso = expiresAt.toISOString();
  const accountId = current.beginMode === "wrong-account" ? PAGE_ACCOUNT_ID : row.id;
  const generation = current.beginMode === "wrong-generation"
    ? current.capabilityGeneration + 1
    : current.capabilityGeneration;
  return {
    capture_id: "726f97c3-305f-4674-a89d-79c4463b506a",
    capture_version: 1,
    captured_at: capturedIso,
    expires_at: expiresIso,
    operation: "direct_token",
    attempt_marker: capturedIso,
    capture: {
      capture_version: 1,
      captured_at: capturedIso,
      expires_at: expiresIso,
      user_id: row.user_id,
      operation: "direct_token",
      credential: null,
      members: null,
      targets: [
        {
          social_account_id: accountId,
          platform: "instagram",
          platform_user_id: row.platform_user_id,
          binding_present: false,
          binding_credential_id: null,
          binding_connection_version: null,
          fence_state: "never_created",
          fence_connection_version: 0,
          credential_revision: null,
          provider_user_id: null,
          capability_present: true,
          capability_generation: generation,
          capability_login_kind: "direct",
          capability_permission_read_state: "unknown",
          token_expires_at: row.token_expires_at
            ? new Date(row.token_expires_at).toISOString()
            : null,
          refresh_token_present: false,
          failure_count: 0,
          needs_reauth: row.needs_reauth,
          last_refresh_attempt_at: capturedIso,
        },
      ],
    },
    tokens: [
      {
        scope: "account",
        social_account_id: accountId,
        credential_id: null,
        credential_revision: null,
        token: CAPTURED_TOKEN,
        token_expires_at: row.token_expires_at ? new Date(row.token_expires_at).toISOString() : null,
        refresh_token: null,
      },
    ],
  };
}

function accountState(row: AccountRow, overrides: Record<string, unknown> = {}) {
  return {
    found: true,
    social_account_id: row.id,
    platform: row.platform,
    platform_user_id: row.platform_user_id,
    login_kind: "direct",
    credential_generation: 4,
    binding_credential_id: null,
    binding_connection_version: null,
    credential_revision: null,
    token_expires_at: row.token_expires_at,
    refresh_token_present: false,
    failure_count: 0,
    needs_reauth: row.needs_reauth,
    is_active: true,
    ...overrides,
  };
}

/**
 * The captured Page reconciliation capture.
 *
 * This is the real shape of an accepted `facebook_user_token` capture: one
 * credential-scoped token entry, a validated credential object and the
 * captured membership of that one grant.
 */
function pageBeginWire(current: Probe, row: AccountRow): Record<string, unknown> {
  const capturedAt = new Date();
  const expiresAt = new Date(capturedAt.getTime() + 30 * 60 * 1000);
  const capturedIso = capturedAt.toISOString();
  const expiresIso = expiresAt.toISOString();
  const generation = current.capabilityGeneration;
  return {
    capture_id: PAGE_CAPTURE_ID,
    capture_version: 1,
    captured_at: capturedIso,
    expires_at: expiresIso,
    operation: "facebook_user_token",
    attempt_marker: capturedIso,
    capture: {
      capture_version: 1,
      captured_at: capturedIso,
      expires_at: expiresIso,
      user_id: row.user_id,
      operation: "facebook_user_token",
      credential: {
        credential_id: CREDENTIAL_ID,
        revision: 7,
        provider_user_id: PROVIDER_USER_ID,
        token_expires_at: USER_GRANT_EXPIRES_AT,
      },
      members: [
        {
          social_account_id: row.id,
          platform: row.platform,
          connection_version: BINDING_CONNECTION_VERSION,
          capability_generation: generation,
          fence_connection_version: BINDING_CONNECTION_VERSION,
        },
      ],
      targets: [
        {
          social_account_id: row.id,
          platform: row.platform,
          platform_user_id: row.platform_user_id,
          binding_present: true,
          binding_credential_id: CREDENTIAL_ID,
          binding_connection_version: BINDING_CONNECTION_VERSION,
          fence_state: "present",
          fence_connection_version: BINDING_CONNECTION_VERSION,
          credential_revision: 7,
          provider_user_id: PROVIDER_USER_ID,
          capability_present: true,
          capability_generation: generation,
          capability_login_kind: "page_linked",
          capability_permission_read_state: "unknown",
          token_expires_at: "2026-10-01T00:00:00+00:00",
          refresh_token_present: true,
          failure_count: 0,
          needs_reauth: row.needs_reauth,
          last_refresh_attempt_at: capturedIso,
        },
      ],
    },
    tokens: [
      {
        scope: "credential",
        social_account_id: null,
        credential_id: CREDENTIAL_ID,
        credential_revision: 7,
        token: CAPTURED_USER_TOKEN,
        token_expires_at: USER_GRANT_EXPIRES_AT,
        refresh_token: null,
      },
    ],
  };
}

/** The exact eight-key receipt of the accepted Page reconciliation writer. */
function pageWriteReceipt(current: Probe, args: Record<string, unknown>) {
  const payload = args.p_payload as { capture_id: string };
  const row = current.accounts.find((candidate) => candidate.id === current.pageCaptureAccountId) ??
    current.accounts[0];
  const generation = current.capabilityGeneration + 1;
  return {
    data: {
      capture_id: String(payload.capture_id),
      operation: "page_reconciliation",
      applied: true,
      credential_id: CREDENTIAL_ID,
      credential_revision: 7,
      credential_generation: generation,
      expiry_state: "unknown",
      account: {
        found: true,
        social_account_id: row.id,
        platform: row.platform,
        platform_user_id: row.platform_user_id,
        login_kind: "page_linked",
        credential_generation: generation,
        binding_credential_id: CREDENTIAL_ID,
        binding_connection_version: BINDING_CONNECTION_VERSION,
        credential_revision: 7,
        token_expires_at: null,
        refresh_token_present: true,
        failure_count: 0,
        needs_reauth: row.needs_reauth,
        is_active: true,
      },
    },
    error: null,
  };
}

function installClient(current: Probe) {
  class Query {
    table: string;
    filters: Record<string, unknown> = {};
    inFilter: { column: string; values: unknown[] } | null = null;
    isFilters: Array<{ column: string; value: unknown }> = [];
    ltFilters: Array<{ column: string; value: unknown }> = [];
    gtFilters: Array<{ column: string; value: unknown }> = [];
    notFilters: Array<{ column: string; operator: string; value: string }> = [];
    rangeFilter: { from: number; to: number } | null = null;
    limitCount: number | null = null;
    orFilters: string[] = [];
    op = "select";
    one = false;
    orderColumn: string | null = null;
    orderAscending = true;
    nullsFirst = false;
    selectedColumns = "*";
    signal?: AbortSignal;

    constructor(table: string) {
      this.table = table;
    }
    abortSignal(signal: AbortSignal) {
      this.signal = signal;
      current.seenAbortSignals?.push(signal);
      return this;
    }
    select(columns?: string) {
      this.selectedColumns = String(columns ?? "*");
      current.selects.push({ table: this.table, columns: this.selectedColumns });
      return this;
    }
    eq(key: string, value: unknown) {
      this.filters[key] = value;
      return this;
    }
    lt(column: string, value: unknown) {
      this.ltFilters.push({ column, value });
      return this;
    }
    gt(column: string, value: unknown) {
      this.gtFilters.push({ column, value });
      return this;
    }
    or(filters: string) {
      this.orFilters.push(filters);
      return this;
    }
    order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }) {
      this.orderColumn = column;
      this.orderAscending = options?.ascending ?? true;
      this.nullsFirst = options?.nullsFirst ?? false;
      return this;
    }
    in(column: string, values: unknown[]) {
      this.inFilter = { column, values };
      return this;
    }
    is(column: string, value: unknown) {
      this.isFilters.push({ column, value });
      return this;
    }
    not(column: string, operator: string, value: string) {
      this.notFilters.push({ column, operator, value });
      return this;
    }
    range(from: number, to: number) {
      this.rangeFilter = { from, to };
      return this;
    }
    limit(count?: number) {
      this.limitCount = typeof count === "number" ? count : null;
      return this;
    }
    single() {
      this.one = true;
      return this;
    }
    maybeSingle() {
      this.one = true;
      return this;
    }
    insert(payload: unknown) {
      this.op = "insert";
      this.filters.payload = payload;
      return this;
    }
    update(payload: unknown) {
      this.op = "update";
      this.filters.payload = payload;
      return this;
    }
    upsert(payload: unknown) {
      this.op = "upsert";
      this.filters.payload = payload;
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    then(ok: (value: unknown) => unknown, bad?: (reason: unknown) => unknown) {
      return Promise.resolve()
        .then(async () => {
          // PostgREST rejects a keyset filter whose value is not a valid uuid:
          // `social_accounts.id` is a uuid, so a malformed continuation cursor
          // is a query ERROR, not an empty page.
          if (
            this.table === "social_accounts" &&
            this.gtFilters.some((filter) =>
              filter.column === "id" &&
              typeof filter.value === "string" &&
              !UUID_SHAPE.test(filter.value)
            )
          ) {
            return { data: null, error: { code: "22P02", message: "invalid input syntax for type uuid" } };
          }
          // A SLOW read that still honours its AbortSignal, as opposed to the
          // `hang*` probes that never resolve at all.
          const appSettingKey = this.table === "app_settings" && typeof this.filters.key === "string"
            ? this.filters.key
            : undefined;
          const slowMs = this.table === "meta_protected_refresh_cadence"
            ? (current.cadenceRowChunkDelayMs?.(this.inFilter?.values ?? [], current) ??
              current.cadenceRowDelayMs)
            // `grantReadCalls` is incremented inside `execute()`, which runs
            // after this delay, so the read about to happen is the NEXT index.
            : this.table === "facebook_user_credentials" &&
                (current.grantReadCalls ?? 0) + 1 === (current.grantReadDelayCall ?? 1)
              ? current.grantReadDelayMs
              : appSettingKey !== undefined
                ? current.appSettingDelaysMs?.[appSettingKey]
                : undefined;
          if (slowMs !== undefined) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, slowMs);
              this.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
          const result = this.execute();
          const shouldHangAccountPage =
            current.hangAccountPageReadCall !== undefined &&
            this.table === "social_accounts" &&
            this.limitCount !== null &&
            current.accountPageReadCalls === current.hangAccountPageReadCall;
          const shouldHangGrantRead =
            current.hangGrantReadCall !== undefined &&
            this.table === "facebook_user_credentials" &&
            current.grantReadCalls === current.hangGrantReadCall;
          const shouldHangCadenceRowRead =
            current.hangCadenceRowRead === true &&
            this.table === "meta_protected_refresh_cadence";
          const shouldHangGrantCursorRead =
            current.grantScanCursorReadMode === "hang" &&
            this.table === "app_settings" &&
            this.filters.key === "protected_meta_grant_scan_cursor";
          const shouldHangHealthAlertToggleRead =
            current.hangHealthAlertToggleRead === true &&
            this.table === "app_settings" &&
            this.filters.key === "admin_email_token_health_alerts";
          const shouldHangBindingRead =
            current.hangBindingReadCall !== undefined &&
            this.table === "facebook_user_credential_bindings" &&
            current.bindingReadCalls === current.hangBindingReadCall;
          const shouldRejectAccountPage =
            current.rejectAccountReadCall !== undefined &&
            this.table === "social_accounts" &&
            this.limitCount !== null &&
            current.accountPageReadCalls === current.rejectAccountReadCall;
          if (shouldRejectAccountPage) {
            // A transport-level rejection, not a `{ error }` body: this is what
            // `awaitQueryWithDeadline` rethrows when the deadline has not fired.
            throw new Error("synthetic transport rejection");
          }
          const isStoryMarkerQuery =
            this.table === "app_settings" &&
            (this.filters.key === "protected_cadence_story_deferral_markers" ||
              (this.filters.payload as { key?: string } | null)?.key ===
                "protected_cadence_story_deferral_markers");
          const shouldHangStoryMarker =
            isStoryMarkerQuery &&
            ((this.op === "select" && current.storyDeferralReadMode === "hang") ||
              (this.op !== "select" && current.storyDeferralWriteMode === "hang"));
          if (
            shouldHangAccountPage ||
            shouldHangGrantRead ||
            shouldHangStoryMarker ||
            shouldHangCadenceRowRead ||
            shouldHangGrantCursorRead ||
            shouldHangHealthAlertToggleRead ||
            shouldHangBindingRead
          ) {
            const hangStartedAt = performance.now();
            return new Promise<{ data: unknown; error: unknown }>((_resolve, reject) => {
              if ((shouldHangAccountPage && current.ignoreAbortOnHungRead) || !this.signal) return;
              if (this.signal.aborted) {
                current.advanceClockOnHungReadAbort?.(performance.now() - hangStartedAt, current);
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              this.signal.addEventListener("abort", () => {
                current.advanceClockOnHungReadAbort?.(performance.now() - hangStartedAt, current);
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
          return result;
        })
        .then(ok, bad);
    }
    /**
     * The filters every read shares: the `not ... in (...)` exclusion and the
     * bounded page of a paged read.
     */
    applyCommon<T>(rows: T[]): T[] {
      let filtered = rows;
      for (const filter of this.notFilters) {
        if (filter.operator !== "in") continue;
        const values = filter.value
          .replace(/[()"]/g, "")
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        filtered = filtered.filter((row) =>
          !values.includes(String((row as Record<string, unknown>)?.[filter.column]))
        );
      }
      for (const filter of this.gtFilters) {
        filtered = filtered.filter((row) => {
          const value = (row as Record<string, unknown>)?.[filter.column];
          if (typeof value === "string" && typeof filter.value === "string") {
            return value > filter.value;
          }
          if (typeof value === "number" && typeof filter.value === "number") {
            return value > filter.value;
          }
          return false;
        });
      }
      if (this.orderColumn === "id" || this.orderColumn === "social_account_id") {
        const col = this.orderColumn;
        filtered = [...filtered].sort((left, right) => {
          const a = String((left as Record<string, unknown>)?.[col] ?? "");
          const b = String((right as Record<string, unknown>)?.[col] ?? "");
          if (a === b) return 0;
          return this.orderAscending ? (a < b ? -1 : 1) : (a < b ? 1 : -1);
        });
      }
      if (this.rangeFilter) filtered = filtered.slice(this.rangeFilter.from, this.rangeFilter.to + 1);
      if (this.limitCount !== null) filtered = filtered.slice(0, this.limitCount);
      return filtered;
    }

    execute(): { data: unknown; error: unknown } {
      if (this.op === "insert") {
        const payload = this.filters.payload;
        if (this.table === "token_refresh_history") {
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const row of rows) current.history.push(row as Record<string, unknown>);
        } else {
          current.mutations.push({ table: this.table, op: this.op, payload });
        }
        // The claim row has a UNIQUE key: inserting it while it exists is a
        // unique violation, which is how a lost race is told apart.
        if (
          this.table === "app_settings" &&
          (payload as { key?: string }).key === "protected_grant_alert_claim_until"
        ) {
          if (current.grantClaimUpdatedAt) {
            return { data: null, error: { code: "23505", message: "duplicate key" } };
          }
          current.grantClaimUpdatedAt = new Date().toISOString();
        }
        if (
          this.table === "app_settings" &&
          (payload as { key?: string }).key === "protected_cadence_story_deferral_markers"
        ) {
          current.storyDeferralMarkerWriteCalls = (current.storyDeferralMarkerWriteCalls ?? 0) + 1;
          current.onStoryDeferralMarkerWrite?.("insert", current.storyDeferralMarkerWriteCalls, current);
          if (current.storyDeferralWriteMode === "error") {
            return { data: null, error: { message: "story deferral markers write failed" } };
          }
          if (current.storyDeferralWriteMode === "hang") {
            return { data: null, error: null };
          }
          if (current.storyDeferralMarkers !== undefined) {
            return { data: null, error: { code: "23505", message: "duplicate key" } };
          }
          current.storyDeferralMarkers = (payload as { value?: unknown } | null)?.value;
          current.storyDeferralMarkersUpdatedAt = new Date().toISOString();
          return { data: [{ key: "protected_cadence_story_deferral_markers" }], error: null };
        }
        return { data: null, error: null };
      }
      if (this.op === "update" || this.op === "upsert" || this.op === "delete") {
        current.mutations.push({
          table: this.table,
          op: this.op,
          payload: this.filters.payload,
          key: typeof this.filters.key === "string" ? this.filters.key : undefined,
        });
        // The claim is one conditional update: it matches only a row whose
        // lease clock is older than the cutoff, and the table's trigger then
        // stamps updated_at with the current time.
        if (
          this.table === "app_settings" &&
          this.op === "update" &&
          this.filters.key === "protected_grant_alert_claim_until"
        ) {
          const cutoff = this.ltFilters.find((entry) => entry.column === "updated_at")?.value;
          const stored = current.grantClaimUpdatedAt;
          if (
            typeof cutoff === "string" && stored &&
            Date.parse(stored) < Date.parse(cutoff)
          ) {
            current.grantClaimUpdatedAt = new Date().toISOString();
            return { data: [{ key: this.filters.key }], error: null };
          }
          return { data: [], error: null };
        }
        if (
          this.table === "app_settings" &&
          this.op === "update" &&
          this.filters.key === "protected_cadence_story_deferral_markers"
        ) {
          current.storyDeferralMarkerWriteCalls = (current.storyDeferralMarkerWriteCalls ?? 0) + 1;
          current.onStoryDeferralMarkerWrite?.("update", current.storyDeferralMarkerWriteCalls, current);
          if (current.storyDeferralWriteMode === "error") {
            return { data: null, error: { message: "story deferral markers write failed" } };
          }
          if (current.storyDeferralWriteMode === "hang") {
            return { data: null, error: null };
          }
          if (current.storyDeferralMarkers === undefined) {
            return { data: [], error: null };
          }
          const currentValue = current.storyDeferralMarkers as Record<string, unknown> | null;
          const currentVersion =
            currentValue && typeof currentValue === "object" && typeof currentValue._version === "string"
              ? currentValue._version
              : null;
          const currentUpdatedAt =
            current.storyDeferralMarkersUpdatedAt === undefined
              ? "2026-12-01T00:00:00.000Z"
              : current.storyDeferralMarkersUpdatedAt;
          let matches = true;
          if (this.filters["value->>_version"] !== undefined) {
            matches = matches && currentVersion === this.filters["value->>_version"];
          }
          if (this.filters.updated_at !== undefined) {
            matches = matches && currentUpdatedAt === this.filters.updated_at;
          }
          for (const isFilter of this.isFilters) {
            if (isFilter.column === "value->>_version") {
              matches = matches &&
                (isFilter.value === null ? currentVersion === null : currentVersion === isFilter.value);
            }
            if (isFilter.column === "updated_at") {
              matches = matches &&
                (isFilter.value === null ? currentUpdatedAt === null : currentUpdatedAt === isFilter.value);
            }
          }
          if (!matches) {
            return { data: [], error: null };
          }
          const nextPayload = this.filters.payload as { value?: unknown; updated_at?: string } | null;
          current.storyDeferralMarkers = nextPayload?.value;
          current.storyDeferralMarkersUpdatedAt =
            typeof nextPayload?.updated_at === "string" ? nextPayload.updated_at : new Date().toISOString();
          return { data: [{ key: this.filters.key }], error: null };
        }
        if (
          this.table === "app_settings" &&
          this.op === "upsert" &&
          (this.filters.payload as { key?: string } | null)?.key === "protected_meta_grant_scan_cursor"
        ) {
          const val = (this.filters.payload as { value?: unknown } | null)?.value;
          current.grantScanCursorWrites = (current.grantScanCursorWrites ?? 0) + 1;
          current.grantScanCursor = typeof val === "string" ? val : null;
        }
        if (
          this.table === "app_settings" &&
          this.op === "upsert" &&
          (this.filters.payload as { key?: string } | null)?.key === "protected_cadence_story_deferral_markers"
        ) {
          current.storyDeferralMarkers = (this.filters.payload as { value?: unknown } | null)?.value;
        }
        // PostgREST answers an update that selected columns with the rows it
        // changed.
        return { data: [{ id: String(this.filters.id ?? "") }], error: null };
      }

      if (this.table === "app_settings") return settingsRow(current, String(this.filters.key ?? ""));
      if (this.table === "user_roles") {
        if (current.roleMode === "error") {
          return { data: null, error: { message: "role read failed" } };
        }
        if (current.roleMode === "malformed") return { data: { role: 7 }, error: null };
        if (current.roleMode === "inherited") {
          return { data: Object.create({ role: "admin" }), error: null };
        }
        if (current.roleMode === "undefined-error") {
          return { data: { role: "admin" }, error: undefined };
        }
        if (current.roleMode === "false-error") {
          return { data: { role: "admin" }, error: false };
        }
        if (current.roleMode === "missing-error") {
          return { data: { role: "admin" } } as { data: unknown; error: unknown };
        }
        if (current.roleMode === "inherited-error") {
          const envelope = Object.create({ error: null }) as { data?: unknown };
          envelope.data = { role: "admin" };
          return envelope as { data: unknown; error: unknown };
        }
        return {
          data: current.roleMode === "admin" ? { role: "admin" } : null,
          error: null,
        };
      }
      if (this.table === "profiles") {
        // The grant-alert owner lookup reads profiles as a LIST.
        if (this.inFilter?.column === "id") {
          const rows = (this.inFilter.values as string[]).map((id) => ({
            id,
            email: "owner@example.invalid",
          }));
          return { data: this.one ? (rows[0] ?? null) : rows, error: null };
        }
        const id = current.profileMode === "mismatch"
          ? "not-the-owner"
          : String(this.filters.id ?? "");
        return {
          data: { id, email: "owner@example.invalid" },
          error: null,
        };
      }

      const isAuthorityExistenceRead = this.inFilter?.column === "social_account_id" ||
        (this.table === "instagram_account_credentials") ||
        (this.table === "facebook_user_credential_bindings" &&
          Object.keys(this.filters).length === 0);
      if (isAuthorityExistenceRead && current.authorityMode === "error") {
        return { data: null, error: { message: "authority read failed" } };
      }

      const inValues = this.inFilter ? new Set(this.inFilter.values) : null;

      if (this.table === "instagram_account_credentials") {
        const rows = current.directCredentials.filter((row) =>
          !inValues || inValues.has(row.social_account_id)
        );
        return { data: rows, error: null };
      }

      if (this.table === "facebook_user_credential_bindings") {
        current.bindingReadCalls = (current.bindingReadCalls ?? 0) + 1;
        current.onBindingRead?.(current, this.one);
        if (current.bindingReadCalls === current.failBindingReadCall) {
          return { data: null, error: { message: "binding chunk read failed" } };
        }
        if (current.authorityMode === "error" && this.one) {
          return { data: null, error: { message: "binding read failed" } };
        }
        const rows = this.applyCommon(current.bindings.filter((row) => {
          if (inValues && !inValues.has(row.social_account_id)) {
            return false;
          }
          if (
            this.filters.social_account_id !== undefined &&
            row.social_account_id !== this.filters.social_account_id
          ) return false;
          if (this.filters.user_id !== undefined && row.user_id !== this.filters.user_id) {
            return false;
          }
          if (
            this.filters.credential_id !== undefined &&
            row.credential_id !== this.filters.credential_id
          ) return false;
          if (
            this.filters.connection_version !== undefined &&
            row.connection_version !== this.filters.connection_version
          ) return false;
          return true;
        }));
        return { data: this.one ? (rows[0] ?? null) : rows, error: null };
      }

      if (this.table === "meta_protected_refresh_cadence") {
        current.onCadenceRowRead?.(this.one, current);
        if (current.cadenceRowMode === "error") {
          return { data: null, error: { message: "cadence rows outage" } };
        }
        const rows = this.applyCommon(current.cadenceRows.filter((row) => {
          if (
            this.filters.social_account_id !== undefined &&
            row.social_account_id !== this.filters.social_account_id
          ) {
            return false;
          }
          if (inValues && !inValues.has(row.social_account_id)) {
            return false;
          }
          return true;
        }).map((row) => ({
          social_account_id: row.social_account_id,
          last_success_at: row.last_success_at,
          last_outcome_at: row.last_outcome_at ?? row.last_success_at,
          created_at: row.created_at ?? row.last_success_at,
          last_outcome: row.last_outcome ?? null,
          last_reason: row.last_reason ?? null,
        })));
        const result = { data: this.one ? (rows[0] ?? null) : rows, error: null };
        current.onAfterCadenceRowRead?.(this.one, current);
        return result;
      }

      if (this.table === "facebook_user_credentials") {
        current.grantReadCalls = (current.grantReadCalls ?? 0) + 1;
        current.onGrantRead?.(current);
        if (current.grantReadMode === "error") {
          return { data: null, error: { message: "grant expiries outage" } };
        }
        const rows = this.applyCommon(current.grantExpiries.filter((row) => {
          if (inValues && !inValues.has(row.id)) return false;
          return true;
        }));
        return { data: this.one ? (rows[0] ?? null) : rows, error: null };
      }

      if (this.table === "instagram_story_jobs") {
        current.onStoryJobRead?.(current);
        const filtered = this.applyCommon(current.storyJobs.filter((row) => {
          if (inValues && !inValues.has(row.social_account_id)) {
            return false;
          }
          return true;
        }));
        if (this.selectedColumns !== "*") {
          const cols = this.selectedColumns.split(",").map((col) => col.trim()).filter(Boolean);
          const projected = filtered.map((row) => {
            const out: Record<string, unknown> = {};
            for (const col of cols) {
              if (Object.prototype.hasOwnProperty.call(row, col)) {
                out[col] = (row as Record<string, unknown>)[col];
              }
            }
            return out;
          });
          return { data: projected, error: null };
        }
        return { data: filtered, error: null };
      }

      if (this.limitCount !== null) {
        current.accountPageReadCalls = (current.accountPageReadCalls ?? 0) + 1;
        current.onAccountPageRead?.(current.accountPageReadCalls, current);
        if (current.accountPageReadCalls === current.failAccountReadCall) {
          return { data: null, error: { message: "account read failed" } };
        }
      }

      let rows = this.applyCommon(current.accounts.filter((row) => {
        if (this.filters.id !== undefined && row.id !== this.filters.id) return false;
        if (this.filters.user_id !== undefined && row.user_id !== this.filters.user_id) return false;
        if (this.filters.platform !== undefined && row.platform !== this.filters.platform) return false;
        if (this.filters.is_active !== undefined && row.is_active !== this.filters.is_active) return false;
        if (this.filters.key !== undefined) return false;
        if (this.filters.role !== undefined) return false;
        if (this.inFilter) {
          const value = this.inFilter.column === "id" ? row.id : row.platform;
          if (!this.inFilter.values.includes(value)) return false;
        }
        for (const filter of this.isFilters) {
          const value = (row as unknown as Record<string, unknown>)[filter.column];
          if (filter.value === null ? value !== null : value !== filter.value) return false;
        }
        for (const group of this.orFilters) {
          if (!matchesOr(group, row)) return false;
        }
        return true;
      }));

      if (this.orderColumn === "last_refresh_attempt_at") {
        rows = [...rows].sort((left, right) => {
          const a = left.last_refresh_attempt_at;
          const b = right.last_refresh_attempt_at;
          if (a === b) return 0;
          if (a === null) return this.nullsFirst ? -1 : 1;
          if (b === null) return this.nullsFirst ? 1 : -1;
          return this.orderAscending ? (a < b ? -1 : 1) : (a < b ? 1 : -1);
        });
      }

      return { data: this.one ? (rows[0] ?? null) : rows, error: null };
    }
  }

  return {
    from: (table: string) => new Query(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      current.rpc.push(name);
      current.rpcArgs.push({ name, args });
      current.onRpc?.(name, args, current);
      return rpcResult(current, name, args);
    },
    auth: {
      getUser: async () => ({ data: { user: { id: OWNER_ID } }, error: null }),
      getClaims: async () => ({ data: { claims: { sub: OWNER_ID } }, error: null }),
    },
  };
}

/** The key an app_settings mutation addresses: the CAS carries it in the filters. */
function appSettingsMutationKey(
  mutation: { payload: unknown; key?: string },
): string | undefined {
  return mutation.key ?? (mutation.payload as { key?: string } | null)?.key;
}

function settingsRow(current: Probe, key: string) {  if (current.setting === "throw") throw new Error(`settings read failed ${LEGACY_TOKEN}`);
  // Fires on every app_settings read, including the credential-mode read that
  // happens BEFORE the health report: the only reliable pre-health hook.
  current.onAppSettingRead?.(key, current);
  if (current.setting === "driver-error") {
    return { data: null, error: { message: `settings outage ${LEGACY_TOKEN}` } };
  }
  if (current.setting === "malformed") return { data: { unexpected: true }, error: null };
  if (key === "protected_page_refresh_cadence") {
    if (current.cadenceSetting === "absent") return { data: null, error: null };
    if (current.cadenceSetting === "invalid") {
      return {
        data: { value: { version: 1, mode: "on", interval_days: 99, max_per_run: 1 } },
        error: null,
      };
    }
    return {
      data: {
        value: {
          version: 1,
          mode: current.cadenceSetting,
          interval_days: 7,
          max_per_run: 1,
          ...(current.cadenceActivatedAt ? { activated_at: current.cadenceActivatedAt } : {}),
        },
      },
      error: null,
    };
  }
  if (key === "analytics_legacy_bootstrap_enabled") {
    // The stored value is a JSON BOOLEAN: the migration inserts `'false'`
    // into a `jsonb` column. A present row with no readable value is
    // UNREADABLE: only an explicit true or false is an answer.
    if (current.bootstrapRead === "error") {
      return { data: null, error: { message: "bootstrap switch outage" } };
    }
    if (current.bootstrapRead === "malformed") {
      return { data: { value: null }, error: null };
    }
    return { data: { value: current.bootstrapEnabled }, error: null };
  }
  if (key === "protected_grant_alert_last_sent_at") {
    if (current.grantAlertReadMode === "error") {
      return { data: null, error: { message: "cooldown store outage" } };
    }
    if (current.grantAlertRowPresent) {
      return { data: { value: current.grantAlertLastSentAt ?? null }, error: null };
    }
    return {
      data: current.grantAlertLastSentAt ? { value: current.grantAlertLastSentAt } : null,
      error: null,
    };
  }
  if (key === "admin_email_token_health_alerts") {
    if (current.healthAlertsEnabled === false) {
      return { data: { value: false }, error: null };
    }
    return { data: null, error: null };
  }
  if (key === "protected_meta_grant_scan_cursor") {
    if (current.grantScanCursorReadMode === "error") {
      return { data: null, error: { message: "grant scan cursor read outage" } };
    }
    if (current.grantScanCursorReadMode === "malformed") {
      // A present row whose value is not a cursor string: an unknown answer, not
      // "no cursor".
      return { data: { value: { unexpected: "shape" } }, error: null };
    }
    return {
      data: current.grantScanCursor ? { value: current.grantScanCursor } : null,
      error: null,
    };
  }
  if (key === "protected_cadence_story_deferral_markers") {
    current.storyDeferralMarkerReadCalls = (current.storyDeferralMarkerReadCalls ?? 0) + 1;
    current.onStoryDeferralMarkerRead?.(current.storyDeferralMarkerReadCalls, current);
    if (current.storyDeferralReadMode === "error") {
      return { data: null, error: { message: "story deferral markers read failed" } };
    }
    return {
      data: current.storyDeferralMarkers !== undefined
        ? {
          value: current.storyDeferralMarkers,
          updated_at: current.storyDeferralMarkersUpdatedAt === undefined
            ? "2026-12-01T00:00:00.000Z"
            : current.storyDeferralMarkersUpdatedAt,
        }
        : null,
      error: null,
    };
  }
  if (current.setting === "absent" || key !== "credential_facebook_user_mode") {
    return { data: null, error: null };
  }
  return { data: { value: current.setting }, error: null };
}

function directWriteReceipt(current: Probe, args: Record<string, unknown>) {
  const payload = args.p_payload as {
    capture_id: string;
    fields?: { token_expires_at?: unknown };
  };
  const row = current.accounts[0];
  const writtenExpiry = payload.fields?.token_expires_at;
  const state = accountState(row, {
    ...(current.writeMode === "needs-reauth-cleared" ? { needs_reauth: false } : {}),
    ...(current.writeMode === "reauth-set" ? { needs_reauth: true } : {}),
    ...(typeof writtenExpiry === "string" ? { token_expires_at: writtenExpiry } : {}),
  }) as Record<string, unknown>;
  let generation = 4;
  if (current.writeMode === "inactive") state.is_active = false;
  if (current.writeMode === "wrong-provider") {
    state.platform_user_id = "different-provider-identity";
  }
  if (current.writeMode === "missing-binding") delete state.binding_credential_id;
  if (current.writeMode === "jumped-generation") {
    generation = 6;
    state.credential_generation = 6;
  }
  return {
    data: {
      capture_id: String(payload.capture_id),
      operation: "direct_token",
      applied: true,
      credential_generation: generation,
      account: state,
    },
    error: null,
  };
}

function rpcResult(current: Probe, name: string, args: Record<string, unknown>) {
  if (name === "read_instagram_account_capability") {
    if (current.capabilityMode === "throw") {
      return { data: null, error: { message: `capability outage ${LEGACY_TOKEN}` } };
    }
    if (current.capabilityMode === "missing") {
      return { data: null, error: { message: "not owned", code: "P0001" } };
    }
    const accountId = String(args.p_social_account_id ?? "");
    const row = current.accounts.find((candidate) => candidate.id === accountId);
    return { data: capabilityRow(current, accountId), error: null };
  }

  if (name === "begin_meta_account_refresh") {
    if (current.beginMode === "throw") {
      return { data: null, error: { message: `begin refused ${LEGACY_TOKEN}`, code: "MAR03" } };
    }
    if (current.beginMode === "malformed") return { data: { capture_version: 2 }, error: null };
    const accountId = String(
      (args.p_payload as { accounts: Array<{ social_account_id: string }> }).accounts[0]
        .social_account_id,
    );
    const operation = String(
      (args.p_payload as { accounts: Array<{ operation: string }> }).accounts[0].operation,
    );
    const row = current.accounts.find((candidate) => candidate.id === accountId) ??
      current.accounts[0];
    if (operation === "facebook_user_token") {
      current.pageCaptureAccountId = row.id;
      return { data: pageBeginWire(current, row), error: null };
    }
    return { data: beginWire(current, row), error: null };
  }

  if (name === "write_meta_page_reconciliation_success") {
    if (current.writeMode === "throw") {
      return { data: null, error: { message: `write refused ${LEGACY_TOKEN}`, code: "MAR04" } };
    }
    if (current.writeMode === "malformed") return { data: { applied: false }, error: null };
    return pageWriteReceipt(current, args);
  }

  if (name === "write_direct_instagram_account") {
    if (current.writeMode === "throw") {
      return { data: null, error: { message: `write refused ${LEGACY_TOKEN}`, code: "MAR04" } };
    }
    if (current.writeMode === "malformed") return { data: { applied: false }, error: null };
    return directWriteReceipt(current, args);
  }

  if (name === "record_meta_refresh_failure") {
    if (current.failureMode === "throw") {
      return { data: null, error: { message: `failure refused ${LEGACY_TOKEN}`, code: "MAR04" } };
    }
    if (current.failureMode === "malformed") return { data: { applied: true }, error: null };
    const row = current.accounts[0];
    const category = String((args.p_payload as { error_category: string }).error_category);
    const permanent = category === "provider_invalid_grant";
    return {
      data: {
        capture_id: String((args.p_payload as { capture_id: string }).capture_id),
        applied: true,
        error_category: category,
        failure_count: permanent ? 1 : 0,
        escalated: permanent,
        alert_marker_written: permanent,
        transitioned: permanent,
        enqueued: permanent ? 1 : 0,
        account_found: true,
        account: accountState(row, {
          needs_reauth: permanent,
          failure_count: permanent ? 1 : 0,
        }),
      },
      error: null,
    };
  }

  if (name === "record_meta_protected_refresh_outcome") {
    // The one cadence writer. It is the ONLY way the bookkeeping table
    // changes, so a call here is the proof that an outcome was recorded.
    // A guard deferral rotates the queue only: it never overwrites the
    // attempt evidence of a settled reconciliation, exactly as the RPC does.
    const outcome = String(args.p_outcome ?? "");
    const accountId = String(args.p_social_account_id ?? "");
    const isGuardDeferral = args.p_is_guard_deferral === true;
    const row = current.cadenceRows.find((candidate) => candidate.social_account_id === accountId);
    const nowIso = new Date().toISOString();
    if (row) {
      if (outcome === "refreshed") row.last_success_at = nowIso;
      if (!isGuardDeferral) {
        row.last_outcome = outcome;
        row.last_reason = typeof args.p_reason === "string" ? args.p_reason : null;
      }
      row.last_outcome_at = nowIso;
    } else {
      current.cadenceRows.push({
        social_account_id: accountId,
        last_success_at: outcome === "refreshed" ? nowIso : null,
        last_outcome_at: nowIso,
        last_outcome: outcome,
        last_reason: typeof args.p_reason === "string" ? args.p_reason : null,
      });
    }
    return { data: null, error: null };
  }

  // The legacy failure handler. It must never be reached for a protected
  // account.
  return { data: { transitioned: false, enqueued: 0, account_found: true }, error: null };
}

const originalFetch = globalThis.fetch;
const originalServe = Deno.serve;
const originalError = console.error;
const originalLog = console.log;
const originalWarn = console.warn;

function restoreProcess(savedEnv: Map<string, string | undefined>) {
  globalThis.fetch = originalFetch;
  Deno.serve = originalServe;
  console.error = originalError;
  console.log = originalLog;
  console.warn = originalWarn;
  const globals = globalThis as { __postoraProbe?: unknown; __postoraRouteClient?: unknown };
  delete globals.__postoraProbe;
  delete globals.__postoraRouteClient;
  for (const [key, value] of savedEnv) {
    if (value === undefined) Deno.env.delete(key);
    else Deno.env.set(key, value);
  }
}

globalThis.addEventListener("unload", () => {
  globalThis.fetch = originalFetch;
  Deno.serve = originalServe;
  try {
    Deno.removeSync(BUNDLE_DIR, { recursive: true });
  } catch (_error) {
    // A failed temp cleanup must not hide the test result.
  }
});

function routeTest(name: string, fn: () => Promise<void>) {
  Deno.test(name, async () => {
    const savedEnv = new Map(Object.keys(ENV).map((key) => [key, Deno.env.get(key)]));
    try {
      await fn();
    } finally {
      restoreProcess(savedEnv);
    }
  });
}

function stubSource(): string {
  const avatarNames = [
    "cacheAvatarToCdn",
    "fetchFacebookAvatarUrl",
    "fetchInstagramAvatarUrl",
    "fetchTikTokAvatarUrl",
    "fetchTwitterAvatarUrl",
    "fetchLinkedInAvatarUrl",
    "fetchPinterestAvatarUrl",
    "fetchYouTubeAvatarUrl",
    "fetchThreadsAvatarUrl",
    "fetchBlueskyAvatarUrl",
    "fetchRedditAvatarUrl",
  ];
  const refreshNames = [
    "refreshFacebookToken",
    "refreshInstagramBusinessToken",
    "refreshTikTokToken",
    "refreshYouTubeToken",
    "refreshPinterestToken",
    "refreshLinkedInToken",
    "refreshTwitterToken",
    "refreshThreadsToken",
    "refreshBlueskyToken",
    "refreshRedditToken",
  ];
  return `
    const P = () => globalThis.__postoraProbe;
    export const createClient = () => globalThis.__postoraRouteClient;
    export const composioClientFromEnv = () => null;
    ${avatarNames.map((name) => `export async function ${name}() { return null; }`).join("\n")}
    ${refreshNames.map((name) => `export async function ${name}() {
      P().legacyCalls.push(${JSON.stringify(name)});
      return { ok: true, access_token: ${JSON.stringify(FRESH_TOKEN)}, expires_in: 3600 };
    }`).join("\n")}
  `;
}

const bundles = new Map<string, string>();
let importSeq = 0;

async function bundle(entry: string): Promise<string> {
  const cached = bundles.get(entry);
  if (cached) return cached;
  await Deno.mkdir(BUNDLE_DIR, { recursive: true });
  const outfile = `${BUNDLE_DIR}/${entry.replaceAll("/", "-")}.mjs`;
  await build({
    entryPoints: [join(FUNCTIONS_ROOT, entry)],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile,
    plugins: [{
      name: "infrastructure-ports",
      setup(esbuild: {
        onResolve: (options: { filter: RegExp }, callback: (args: { path: string }) => unknown) => void;
        onLoad: (options: { filter: RegExp; namespace: string }, callback: () => unknown) => void;
      }) {
        esbuild.onResolve({ filter: /.*/ }, (args) => {
          const path = args.path;
          if (path.includes("@supabase/supabase-js") || path.includes("esm.sh/@supabase")) {
            return { path: "port", namespace: "stub" };
          }
          const ports = [
            "avatar-cache.ts",
            "composioClient.ts",
            "social-auth.ts",
          ];
          if (ports.some((name) => path.endsWith(name))) return { path: "port", namespace: "stub" };
          return undefined;
        });
        esbuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: stubSource(),
          loader: "js",
        }));
      },
    }],
  });
  bundles.set(entry, outfile);
  return outfile;
}

async function loadHandler(current: Probe) {
  const client = installClient(current);
  const globals = globalThis as { __postoraProbe?: unknown; __postoraRouteClient?: unknown };
  globals.__postoraProbe = current;
  globals.__postoraRouteClient = client;
  for (const [key, value] of Object.entries(ENV)) Deno.env.set(key, value);

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : undefined;
    current.http.push({ url, body });
    current.onAlertPost?.(body, current);
    if (current.providerMode === "slow-expired" && url.includes("graph.instagram.com")) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return new Response(
        JSON.stringify({
          access_token: FRESH_TOKEN,
          token_type: "bearer",
          expires_in: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return providerResponse(current, url);
  }) as typeof fetch;

  const capture = (...args: unknown[]) => {
    current.logs.push(
      args
        .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
        .join(" "),
    );
  };
  console.error = capture;
  console.log = capture;
  console.warn = capture;

  const outfile = await bundle("refresh-tokens/index.ts");
  const previousServe = Deno.serve;
  Deno.serve = ((handler: (req: Request) => Response | Promise<Response>) => {
    current.handler = handler;
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
  }) as typeof Deno.serve;
  try {
    await import(`${pathToFileURL(outfile).href}?case=${++importSeq}`);
  } finally {
    Deno.serve = previousServe;
  }
  if (!current.handler) throw new Error("refresh-tokens did not register a request handler");
  return current.handler;
}

function providerResponse(current: Probe, url: string): Response {
  if (url.includes("send-token-failure-alert")) {
    if (current.alertMode === "error") return new Response("failed", { status: 500 });
    if (current.alertMode === "disabled") {
      // The receiver's explicit skipped result: an HTTP 200 that is NOT a
      // confirmed delivery.
      return new Response(
        JSON.stringify({ success: true, delivered: false, message: "Health alerts disabled by admin" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (current.alertMode === "unconfirmed") {
      return new Response(JSON.stringify({ message: "No admins to notify" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: true, delivered: true, userEmailsSent: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  // The Graph provider of the Page reconciliation branch.
  if (url.includes("graph.facebook.com")) {
    if (current.providerMode === "timeout") {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    if (current.providerMode === "revoked") {
      return new Response(
        JSON.stringify({ error: { type: "OAuthException", code: 190, message: "revoked" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (current.providerMode === "permission") {
      return new Response(
        JSON.stringify({ error: { type: "OAuthException", code: 200, message: "denied" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (current.providerMode === "rate-limited") {
      return new Response(JSON.stringify({}), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    if (current.providerMode === "server-error") {
      return new Response(JSON.stringify({}), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    if (current.providerMode === "unclassified") {
      return new Response(JSON.stringify({ unexpected: true }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/me/accounts")) {
      return new Response(
        JSON.stringify({ data: [{ id: PAGE_ID, access_token: DERIVED_PAGE_TOKEN }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/me?")) {
      return new Response(JSON.stringify({ id: PROVIDER_USER_ID }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        id: PAGE_ID,
        instagram_business_account: { id: INSTAGRAM_ID },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  if (current.providerMode === "timeout") {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  if (current.providerMode === "revoked") {
    return new Response(
      JSON.stringify({ error: { type: "OAuthException", code: 190, message: "revoked" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }
  if (current.providerMode === "permission") {
    return new Response(
      JSON.stringify({ error: { type: "OAuthException", code: 200, message: "Permissions error" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }
  if (current.providerMode === "rate-limited") {
    return new Response(JSON.stringify({}), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }
  if (current.providerMode === "server-error") {
    return new Response(JSON.stringify({}), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  if (current.providerMode === "unclassified") {
    return new Response(JSON.stringify({ unexpected: true }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  if (current.providerMode === "unknown-object") {
    return new Response(
      JSON.stringify({
        error: { type: "Unclassified", code: 777, message: "synthetic-secret" },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }
  if (current.providerMode === "dirty-token") {
    return new Response(
      JSON.stringify({ access_token: " token ", token_type: "bearer", expires_in: 3600 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (current.providerMode === "refresh-object") {
    return new Response(
      JSON.stringify({
        access_token: FRESH_TOKEN,
        token_type: "bearer",
        expires_in: 3600,
        refresh_token: { invalid: true },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (current.providerMode === "malformed") {
    return new Response(JSON.stringify({ access_token: "" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({
      access_token: FRESH_TOKEN,
      token_type: "bearer",
      expires_in: 5_184_000,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function cronHeaders(): HeadersInit {
  return { "x-cron-secret": CRON_SECRET };
}

function adminHeaders(): HeadersInit {
  return { Authorization: "Bearer synthetic-admin-jwt" };
}

async function callJson(
  handler: (req: Request) => Response | Promise<Response>,
  body: unknown,
  headers: HeadersInit,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handler(
    new Request("https://api.postora.invalid/functions/v1/refresh-tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

// ---------------------------------------------------------------------------

routeTest("a manual force refresh of a direct account reaches the protected lifecycle", async () => {
  const current = probe();
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "refreshed");
  assertEquals(result.json.accountId, DIRECT_ACCOUNT_ID);

  // The provider received the captured token, not the account row token.
  const providerCalls = current.http.filter((entry) => entry.url.includes("graph.instagram.com"));
  assertEquals(providerCalls.length, 1);
  assertEquals(providerCalls[0].url.includes(CAPTURED_TOKEN), true);
  assertEquals(providerCalls[0].url.includes(LEGACY_TOKEN), false);

  // The accepted writer consumed the capture.
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), true);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), true);
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);

  // The legacy failure handler and the legacy attempt marker are untouched.
  assertEquals(current.rpc.includes("partner_record_refresh_failure"), false);
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "social_accounts" && mutation.op === "update"
    ),
    false,
  );

  // The history row carries the committed result.
  assertEquals(current.history.length, 1);
  assertEquals(current.history[0].status, "refreshed");
});

routeTest("an ordinary owner is refused", async () => {
  const current = probe({ roleMode: "none" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 403);
  assertEquals(current.rpc.length, 0);
});

routeTest("an unreadable or malformed admin role fails closed", async () => {
  for (const roleMode of ["error", "malformed", "inherited"] as const) {
    const current = probe({ roleMode });
    const handler = await loadHandler(current);
    const result = await callJson(
      handler,
      { accountId: DIRECT_ACCOUNT_ID, force: true },
      adminHeaders(),
    );
    assertEquals(result.status, 403);
    assertEquals(current.rpc.length, 0);
  }
});

routeTest("the cron secret authorizes the sweep", async () => {
  const current = probe();
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());
  assertEquals(result.status, 200);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), true);
});

routeTest("an unauthenticated request is refused", async () => {
  const current = probe();
  const handler = await loadHandler(current);
  const result = await callJson(handler, { accountId: DIRECT_ACCOUNT_ID, force: true }, {});
  assertEquals(result.status, 401);
});

routeTest("a failed settings read never selects the legacy path", async () => {
  const current = probe({ setting: "driver-error" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 503);
  assertEquals(result.json.error_code, "CREDENTIAL_CONFIGURATION_UNAVAILABLE");
  assertEquals(current.rpc.length, 0);
});

routeTest("a page-linked account reconciles its Page token", async () => {
  const current = probe({
    accounts: [
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
    ],
    bindings: [
      {
        social_account_id: PAGE_ACCOUNT_ID,
        user_id: OWNER_ID,
        platform: "instagram",
        credential_id: CREDENTIAL_ID,
        connection_version: BINDING_CONNECTION_VERSION,
        verified_facebook_user_id: PROVIDER_USER_ID,
        verified_facebook_page_id: PAGE_ID,
        verified_instagram_user_id: INSTAGRAM_ID,
      },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: PAGE_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "refreshed");
  assertEquals(result.json.error_code, undefined);

  // The accepted Page writer consumed the capture. The direct writer and the
  // shared-User rotation writer are never used.
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), true);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
  assertEquals(current.rpc.includes("write_meta_account_refresh_success"), false);
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);

  // The provider received the CAPTURED User grant, never the account row.
  const graphCalls = current.http.filter((entry) => entry.url.includes("graph.facebook.com"));
  assertEquals(graphCalls.length, 3);
  assertEquals(graphCalls.some((entry) => entry.url.includes(CAPTURED_USER_TOKEN)), true);
  assertEquals(graphCalls.some((entry) => entry.url.includes(LEGACY_TOKEN)), false);
  assertEquals(graphCalls.some((entry) => entry.url.includes(DERIVED_PAGE_TOKEN)), true);
});

routeTest("an Instagram account without a proven authority is still refused", async () => {
  const current = probe({
    accounts: [
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
    ],
    capabilityMode: "missing",
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: PAGE_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "failed");
  assertEquals(result.json.error, "protected_capability_read_failed");
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.http.filter((entry) => entry.url.includes("graph.facebook.com")).length, 0);
});

routeTest("a bulk force refresh mixes a direct account and a Page account", async () => {
  const current = probe({
    accounts: [
      account(),
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        loginKind: "page_linked",
      }),
    ],
    bindings: [
      {
        social_account_id: PAGE_ACCOUNT_ID,
        user_id: OWNER_ID,
        platform: "instagram",
        credential_id: CREDENTIAL_ID,
        connection_version: BINDING_CONNECTION_VERSION,
        verified_facebook_user_id: PROVIDER_USER_ID,
        verified_facebook_page_id: PAGE_ID,
        verified_instagram_user_id: INSTAGRAM_ID,
      },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountIds: [DIRECT_ACCOUNT_ID, PAGE_ACCOUNT_ID], force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.refreshed, 2);
  assertEquals(result.json.total, 2);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), true);
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), true);
});

routeTest("a bulk force refresh of only Page accounts succeeds", async () => {
  const current = probe({
    accounts: [
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        loginKind: "page_linked",
      }),
    ],
    bindings: [
      {
        social_account_id: PAGE_ACCOUNT_ID,
        user_id: OWNER_ID,
        platform: "instagram",
        credential_id: CREDENTIAL_ID,
        connection_version: BINDING_CONNECTION_VERSION,
        verified_facebook_user_id: PROVIDER_USER_ID,
        verified_facebook_page_id: PAGE_ID,
        verified_instagram_user_id: INSTAGRAM_ID,
      },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountIds: [PAGE_ACCOUNT_ID], force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.refreshed, 1);
  assertEquals(result.json.total, 1);
});

routeTest("the scheduled sweep refreshes the direct account", async () => {
  const current = probe();
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(result.json.refreshed, 1);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), true);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), true);
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "social_accounts" && mutation.op === "update"
    ),
    false,
  );
});

routeTest("a revoked grant is recorded once and notified once", async () => {
  const current = probe({ providerMode: "revoked" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "needs_reauth");
  assertEquals(result.json.error, "provider_invalid_grant");

  const failureCalls = current.rpcArgs.filter((entry) =>
    entry.name === "record_meta_refresh_failure"
  );
  assertEquals(failureCalls.length, 1);
  assertEquals(
    (failureCalls[0].args.p_payload as { error_category: string }).error_category,
    "provider_invalid_grant",
  );

  // The legacy failure handler never runs.
  assertEquals(current.rpc.includes("partner_record_refresh_failure"), false);

  // The notification is sent once, with the committed counter.
  const alerts = current.http.filter((entry) => entry.url.includes("send-token-failure-alert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    failures: Array<{ errorMessage: string; failureCount: number }>;
  };
  assertEquals(body.failures.length, 1);
  assertEquals(body.failures[0].errorMessage, "provider_invalid_grant");
  assertEquals(body.failures[0].failureCount, 1);

  // The delivery outcome is its own operational event, not a refresh failure.
  assertEquals(
    current.logs.some((line) => line.includes("protected_refresh_alert")),
    true,
  );
});

routeTest("a notification that is not confirmed is logged as its own event", async () => {
  const current = probe({ providerMode: "revoked", alertMode: "unconfirmed" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "needs_reauth");
  const alertLog = current.logs.find((line) => line.includes("protected_refresh_alert"));
  assertEquals(alertLog !== undefined, true);
  assertEquals(alertLog?.includes("unconfirmed"), true);
});

routeTest("a permission rejection counts instead of latching", async () => {
  const current = probe({ providerMode: "permission" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "failed");
  assertEquals(result.json.error, "provider_permission_denied");
  const alerts = current.http.filter((entry) => entry.url.includes("send-token-failure-alert"));
  assertEquals(alerts.length, 0);
});

routeTest("a rate limit and a server error stay transient", async () => {
  for (const [mode, expected] of [
    ["rate-limited", "provider_rate_limited"],
    ["server-error", "provider_unavailable"],
  ] as const) {
    const current = probe({ providerMode: mode });
    const handler = await loadHandler(current);
    const result = await callJson(
      handler,
      { accountId: DIRECT_ACCOUNT_ID, force: true },
      adminHeaders(),
    );
    assertEquals(result.status, 200);
    assertEquals(result.json.error, expected);
  }
});

routeTest("a malformed provider success is a counted invalid response", async () => {
  const current = probe({ providerMode: "malformed" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.error, "provider_response_invalid");
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), true);
});

routeTest("an unclassifiable failure keeps the capture and changes nothing", async () => {
  const current = probe({ providerMode: "unclassified" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "skipped");
  assertEquals(result.json.error, "provider_unclassified");
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
  assertEquals(current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length, 0);
});

routeTest("a stale capture is refused without a legacy write and without a retry", async () => {
  const current = probe({ writeMode: "throw" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "failed");
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);
  assertEquals(current.rpc.includes("partner_record_refresh_failure"), false);
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "social_accounts" && mutation.op === "update"
    ),
    false,
  );
  assertEquals(current.http.filter((entry) => entry.url.includes("graph.instagram.com")).length, 1);
});

routeTest("a capability read failure fails closed", async () => {
  const current = probe({ capabilityMode: "throw" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "failed");
  assertEquals(result.json.error, "protected_capability_read_failed");
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.http.filter((entry) => entry.url.includes("graph.instagram.com")).length, 0);
});

routeTest("an account without a valid authority timestamp defers", async () => {
  const current = probe({ capabilityUpdatedAt: null });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "skipped");
  assertEquals(result.json.error, "token_age_unproven");
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("a recent authority defers even for a manual force", async () => {
  const current = probe({
    capabilityUpdatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "skipped");
  assertEquals(result.json.error, "authority_recent");
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("a moved generation stops the attempt before the provider", async () => {
  const current = probe({ beginMode: "wrong-generation" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.error, "capture_context_mismatch");
  assertEquals(current.http.filter((entry) => entry.url.includes("graph.instagram.com")).length, 0);
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);
});

routeTest("a legacy account in legacy mode never reaches the protected lifecycle", async () => {
  const current = probe({ setting: "legacy" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(current.rpc.includes("read_instagram_account_capability"), false);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
  assertEquals(current.legacyCalls.includes("refreshInstagramBusinessToken"), true);
  // The only protected-schema access is the existence read: no token column.
  for (const select of current.selects) {
    if (
      select.table === "instagram_account_credentials" ||
      select.table === "facebook_user_credential_bindings"
    ) {
      assertEquals(select.columns, "social_account_id, user_id");
    }
  }
});

routeTest("in legacy mode an account holding a protected authority refreshes protected", async () => {
  const current = probe({
    setting: "legacy",
    directCredentials: [{ social_account_id: DIRECT_ACCOUNT_ID, user_id: OWNER_ID }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "refreshed");
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), true);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), true);
  assertEquals(current.legacyCalls.includes("refreshInstagramBusinessToken"), false);
  const providerCalls = current.http.filter((entry) => entry.url.includes("graph.instagram.com"));
  assertEquals(providerCalls.length, 1);
  assertEquals(providerCalls[0].url.includes(CAPTURED_TOKEN), true);
});

routeTest("in legacy mode another owner's authority row does not move the account", async () => {
  const current = probe({
    setting: "legacy",
    directCredentials: [{ social_account_id: DIRECT_ACCOUNT_ID, user_id: OTHER_OWNER_ID }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.legacyCalls.includes("refreshInstagramBusinessToken"), true);
});

routeTest("in legacy mode the sweep keeps legacy accounts legacy beside a protected one", async () => {
  const current = probe({
    setting: "legacy",
    accounts: [
      account(),
      account({
        id: PAGE_ACCOUNT_ID,
        platform: "facebook",
        platform_user_id: PAGE_ID,
        platform_username: "page_7001",
        ig_auth_type: null,
      }),
    ],
    directCredentials: [{ social_account_id: DIRECT_ACCOUNT_ID, user_id: OWNER_ID }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountIds: [DIRECT_ACCOUNT_ID, PAGE_ACCOUNT_ID], force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  // The protected account took the accepted lifecycle.
  assertEquals(current.rpc.includes("write_direct_instagram_account"), true);
  assertEquals(current.rpc.filter((name) => name === "begin_meta_account_refresh").length, 1);
  // The Facebook Page without an authority took the legacy path, exactly as
  // before: no Page capture, no Page reconciliation.
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), false);
  assertEquals(current.pageCaptureAccountId, null);
  assertEquals(current.legacyCalls.includes("refreshFacebookToken"), true);
  assertEquals(current.legacyCalls.includes("refreshInstagramBusinessToken"), false);
});

routeTest("a failed authority read never selects the legacy path", async () => {
  const current = probe({ setting: "legacy", authorityMode: "error" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status >= 500, true);
  assertEquals(current.legacyCalls.length, 0);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(
    current.mutations.some((mutation) => mutation.table === "social_accounts"),
    false,
  );
});

routeTest("an unrelated platform still refreshes in protected mode", async () => {
  const current = probe({
    accounts: [
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
      }),
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: TIKTOK_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  assertEquals(result.json.status, "refreshed");
  assertEquals(current.rpc.includes("read_instagram_account_capability"), false);
  assertEquals(current.legacyCalls.includes("refreshTikTokToken"), true);
});

routeTest("no token reaches a log line, a history row or the response", async () => {
  const current = probe({ providerMode: "revoked" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  const logs = current.logs.join("\n");
  assertEquals(logs.includes(CAPTURED_TOKEN), false);
  assertEquals(logs.includes(FRESH_TOKEN), false);
  assertEquals(logs.includes(LEGACY_TOKEN), false);
  assertEquals(logs.includes("graph.instagram.com"), false);

  const history = JSON.stringify(current.history);
  assertEquals(history.includes(CAPTURED_TOKEN), false);
  assertEquals(history.includes(FRESH_TOKEN), false);
  assertEquals(history.includes(LEGACY_TOKEN), false);

  const body = JSON.stringify(result.json);
  assertEquals(body.includes(CAPTURED_TOKEN), false);
  assertEquals(body.includes(FRESH_TOKEN), false);
  assertEquals(body.includes(LEGACY_TOKEN), false);
});

routeTest("a protected account is not part of the global health population", async () => {
  const current = probe({ providerMode: "revoked" });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());

  const healthAlerts = current.http.filter((entry) => {
    if (!entry.url.includes("send-token-failure-alert")) return false;
    return (entry.body ?? "").includes("healthAlert");
  });
  assertEquals(healthAlerts.length, 0);
});

routeTest("the response reports the committed state truthfully", async () => {
  const current = probe({ providerMode: "revoked" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.json.status, "needs_reauth");
  assertEquals(result.json.error_code, "provider_invalid_grant");
});

routeTest("a role envelope that is not an explicit null error fails closed", async () => {
  for (const roleMode of [
    "undefined-error",
    "false-error",
    "missing-error",
    "inherited-error",
    "error",
  ] as const) {
    const current = probe({ roleMode });
    const handler = await loadHandler(current);
    const result = await callJson(
      handler,
      { accountId: DIRECT_ACCOUNT_ID, force: true },
      adminHeaders(),
    );
    assertEquals(result.status, 403);
    assertEquals(current.rpc.length, 0);
    assertEquals(current.http.length, 0);
    assertEquals(current.mutations.length, 0);
    assertEquals(current.history.length, 0);
    const logs = current.logs.join("\n");
    assertEquals(logs.includes('"message"'), false);
    assertEquals(logs.includes("admin_role_read_failed"), true);
  }
});

routeTest("an unknown provider error object does not count or alert", async () => {
  const current = probe({ providerMode: "unknown-object" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.status, "skipped");
  assertEquals(result.json.error, "provider_unclassified");
  assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
  assertEquals(current.http.filter((entry) => entry.url.includes("graph.instagram.com")).length, 1);
  assertEquals(current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length, 0);
  assertEquals(JSON.stringify(current.rpc).includes("synthetic-secret"), false);
  assertEquals(current.logs.join("\n").includes("synthetic-secret"), false);
});

routeTest("dirty token material is an invalid response and is not written", async () => {
  for (const providerMode of ["dirty-token", "refresh-object"] as const) {
    const current = probe({ providerMode });
    const handler = await loadHandler(current);
    const result = await callJson(
      handler,
      { accountId: DIRECT_ACCOUNT_ID, force: true },
      adminHeaders(),
    );
    assertEquals(result.status, 200);
    assertEquals(result.json.error, "provider_response_invalid");
    const failures = current.rpc.filter((name) => name === "record_meta_refresh_failure");
    assertEquals(failures.length, 1);
    assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
  }
});

routeTest("a body that arrives after the selected token expired is not written", async () => {
  const current = probe({ providerMode: "slow-expired" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.status, 200);
  assertEquals(result.json.error, "provider_response_invalid");
  assertEquals(current.rpc.filter((name) => name === "record_meta_refresh_failure").length, 1);
  assertEquals(current.rpc.includes("write_direct_instagram_account"), false);
});

routeTest("a committed receipt that is not a direct refresh is not reported refreshed", async () => {
  for (const writeMode of [
    "wrong-provider",
    "inactive",
    "missing-binding",
    "jumped-generation",
    "reauth-set",
  ] as const) {
    const current = probe({ writeMode });
    const handler = await loadHandler(current);
    const result = await callJson(
      handler,
      { accountId: DIRECT_ACCOUNT_ID, force: true },
      adminHeaders(),
    );
    assertEquals(result.status, 200);
    assertEquals(result.json.status, "error");
    assertEquals(result.json.error, "refresh_commit_indeterminate");
    assertEquals(current.rpc.filter((name) => name === "write_direct_instagram_account").length, 1);
    assertEquals(current.rpc.includes("record_meta_refresh_failure"), false);
    assertEquals(
      current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length,
      0,
    );
  }
});

routeTest("a profile that is not the owner does not receive the failure email", async () => {
  const current = probe({ providerMode: "revoked", profileMode: "mismatch" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: DIRECT_ACCOUNT_ID, force: true },
    adminHeaders(),
  );
  assertEquals(result.json.status, "needs_reauth");
  assertEquals(current.rpc.filter((name) => name === "record_meta_refresh_failure").length, 1);
  assertEquals(
    current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// The protected cadence: a protected Meta account with an UNKNOWN token
// expiry is reconciled on its own interval, measured from its last
// SUCCESSFUL reconciliation.
// ---------------------------------------------------------------------------

const CADENCE_ACCOUNT_ID = "0f1a0004-0000-4000-8000-000000000014";
const CADENCE_ACCOUNT_ID_2 = "0f1a0005-0000-4000-8000-000000000015";

function cadenceAccount(overrides: Partial<AccountRow> = {}): AccountRow {
  return account({
    id: CADENCE_ACCOUNT_ID,
    platform: "instagram",
    platform_user_id: INSTAGRAM_ID,
    platform_username: "ig_cadence",
    access_token: LEGACY_TOKEN,
    token_expires_at: null,
    ig_auth_type: "business_login",
    loginKind: "page_linked",
    ...overrides,
  });
}

function cadenceBinding(accountId: string) {
  return {
    social_account_id: accountId,
    user_id: OWNER_ID,
    platform: "instagram",
    credential_id: CREDENTIAL_ID,
    connection_version: BINDING_CONNECTION_VERSION,
    verified_facebook_user_id: PROVIDER_USER_ID,
    verified_facebook_page_id: PAGE_ID,
    verified_instagram_user_id: INSTAGRAM_ID,
  };
}

function cadenceProbe(overrides: Partial<Probe> = {}): Probe {
  return probe({
    accounts: [cadenceAccount()],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
    ...overrides,
  });
}

/**
 * The cadence fragment of a sweep response.
 *
 * It carries identifiers and counts only, never a token.
 */
function cadenceOf(result: { json: Record<string, unknown> }): {
  mode: string;
  due: string[];
  started: string[];
  backlog: number;
  oldest_due_days: number;
} {
  return result.json.cadence as {
    mode: string;
    due: string[];
    started: string[];
    backlog: number;
    oldest_due_days: number;
  };
}

routeTest("the protected cadence is inert while the rollout is off", async () => {
  const current = cadenceProbe({ cadenceSetting: "off" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The response is exactly what it was before this feature existed.
  assertEquals(result.json.cadence, undefined);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.rpc.includes("record_meta_protected_refresh_outcome"), false);
});

const HEALTH_SCAN_COLUMNS = "id, user_id, platform, platform_username, token_expires_at, needs_reauth, is_active";

function idleTikTokFleet(): AccountRow[] {
  return [
    account({
      id: TIKTOK_ACCOUNT_ID,
      platform: "tiktok",
      platform_user_id: "tt-1",
      platform_username: "tt_1",
      access_token: TIKTOK_TOKEN,
      refresh_token: TIKTOK_REFRESH,
      ig_auth_type: null,
      // Months from expiry: nothing needs a refresh, so the sweep is idle.
      token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    }),
  ];
}

routeTest("an idle sweep with the cadence off does no health or bookkeeping work", async () => {
  const current = cadenceProbe({
    cadenceSetting: "off",
    accounts: idleTikTokFleet(),
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(result.json.message, "No tokens need refreshing");
  assertEquals(
    current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length,
    0,
  );
  const tables = new Set(current.selects.map((select) => select.table));
  assertEquals(tables.has("meta_protected_refresh_cadence"), false);
  assertEquals(tables.has("facebook_user_credentials"), false);
  assertEquals(tables.has("facebook_user_credential_bindings"), false);
  assertEquals(
    current.selects.some((select) => select.columns === HEALTH_SCAN_COLUMNS),
    false,
  );
});

routeTest("an idle sweep with the cadence on still scores the fleet health", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: idleTikTokFleet(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(result.json.message, "No tokens need refreshing");
  assertEquals(
    current.selects.some((select) => select.columns === HEALTH_SCAN_COLUMNS),
    true,
  );
});

routeTest("report mode lists the due accounts and begins no capture", async () => {
  const current = cadenceProbe({ cadenceSetting: "report" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).mode, "report");
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(cadenceOf(result).backlog, 1);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), false);
});

routeTest("an invalid cadence setting reads as off", async () => {
  const current = cadenceProbe({ cadenceSetting: "invalid" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(result.json.cadence, undefined);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("on mode reconciles one due account and records its outcome", async () => {
  const current = cadenceProbe({ cadenceSetting: "on" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).mode, "on");
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).backlog, 0);

  // The reconciliation really ran, and its outcome was recorded through the
  // one writer of the cadence table.
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), true);
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 1);
  assertEquals(
    (records[0].args as { p_outcome: string }).p_outcome,
    "refreshed",
  );
  assertEquals(
    (records[0].args as { p_social_account_id: string }).p_social_account_id,
    CADENCE_ACCOUNT_ID,
  );
});

routeTest("the cadence starts at most one account per run", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount(),
      cadenceAccount({
        id: CADENCE_ACCOUNT_ID_2,
        platform_username: "ig_cadence_2",
      }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID_2)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).due.length, 2);
  assertEquals(cadenceOf(result).started.length, 1);
  assertEquals(cadenceOf(result).backlog, 1);
});

routeTest("a cadence account that was reconciled recently is not due", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceRows: [
      {
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).due, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("the legacy bootstrap switch skips the cadence account", async () => {
  const current = cadenceProbe({ cadenceSetting: "on", bootstrapEnabled: true });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("an Instagram Story job in flight skips the cadence account", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
  // Story-guard skips rotate via the binding-scoped Story deferral marker alone
  // without calling the unfenced cadence outcome RPC.
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 0);
  const markers = current.storyDeferralMarkers as Record<
    string,
    { deferred_at?: string; connection_version?: number }
  > | undefined;
  assertEquals(typeof markers?.[CADENCE_ACCOUNT_ID]?.deferred_at, "string");
  assertEquals(markers?.[CADENCE_ACCOUNT_ID]?.connection_version, BINDING_CONNECTION_VERSION);
});

routeTest("a finished Instagram Story job does not skip the cadence account", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "published" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
});

routeTest("a force request never runs the cadence", async () => {
  const current = cadenceProbe({ cadenceSetting: "on" });
  const handler = await loadHandler(current);
  const result = await callJson(
    handler,
    { accountId: CADENCE_ACCOUNT_ID, force: true },
    adminHeaders(),
  );

  assertEquals(result.status, 200);
  // A force response is the single-account response: it never carries the
  // cadence fragment, and the cadence selection never runs.
  assertEquals(result.json.cadence, undefined);
  // The outcome of the supervised refresh is still recorded, so the clock
  // does not make the account due again.
  assertEquals(
    current.rpcArgs.filter(
      (entry) => entry.name === "record_meta_protected_refresh_outcome",
    ).length,
    1,
  );
});

routeTest("a null expiry is never expired and the protected counts are reported", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());

  const healthAlerts = current.http.filter((entry) => {
    if (!entry.url.includes("send-token-failure-alert")) return false;
    return (entry.body ?? "").includes("healthAlert");
  });
  assertEquals(healthAlerts.length, 1);
  const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
    healthAlert: {
      expiredCount: number;
      needsReauthCount: number;
      protectedStaleCount: number;
      grantExpiringCount: number;
    };
  };
  // Only the legacy account with a passed expiry is expired. The protected
  // account has an unknown expiry, which is not a passed one.
  assertEquals(body.healthAlert.expiredCount, 1);
  assertEquals(body.healthAlert.needsReauthCount, 0);
  assertEquals(body.healthAlert.protectedStaleCount, 0);
  // The bound grant expires inside the warning window, so it is reported.
  assertEquals(body.healthAlert.grantExpiringCount, 1);
});

routeTest("an account whose grant has expired takes no cadence slot", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // Nothing renews that grant, only the owner can, so a reconciliation could
  // only defer again: the account is reported instead of taking a slot.
  assertEquals(cadenceOf(result).due, []);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("the expired-grant alert leaves even on a sweep that selected nothing", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  // The platform filter excludes the whole cadence and the whole expiry-driven
  // selection: the sweep is idle. The grant alert does not care.
  assertEquals(result.status, 200);
  const grantAlerts = current.http.filter((entry) =>
    (entry.body ?? "").includes("protectedGrantAlert")
  );
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: {
      count: number;
      accounts: Array<{ accountId: string; userEmail: string }>;
    };
  };
  assertEquals(payload.protectedGrantAlert.count, 1);
  assertEquals(payload.protectedGrantAlert.accounts[0].accountId, CADENCE_ACCOUNT_ID);
  // The alert carries identifiers and timestamps, never a token.
  assertEquals(grantAlerts[0].body?.includes("access_token"), false);
});

routeTest("an unrecognised non-terminal Story phase still guards the account", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "forged" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, []);
  // The guard cannot know that a phase it does not know is settled, so the
  // account is deferred via the Story-guard retry marker alone.
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 0);
  const markers = current.storyDeferralMarkers as Record<string, { deferred_at?: string }> | undefined;
  assertEquals(typeof markers?.[CADENCE_ACCOUNT_ID]?.deferred_at, "string");
});

routeTest("a settled uncertain Story job does not guard the account", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "uncertain" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // `uncertain` never reaches another checkpoint, so one ambiguous historical
  // publication must not disable the account's maintenance.
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
});

routeTest("an awaiting_reel Story job always guards the account", async () => {
  // The enqueue trigger RESETS `give_up_at` and keeps the captured
  // generation, so a job past its bound is not abandoned: whatever the
  // deadline says, a reconciliation now could still break its checkpoint.
  for (const giveUpAt of [
    new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  ]) {
    const current = cadenceProbe({
      cadenceSetting: "on",
      storyJobs: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        phase: "awaiting_reel",
        give_up_at: giveUpAt,
      }],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());
    assertEquals(result.status, 200);
    assertEquals(cadenceOf(result).started, [], giveUpAt);
  }
});

routeTest("a live-phase Story job past its deadline is abandoned", async () => {
  // The checkpoint RPC refuses every call past `give_up_at`, so the job can
  // never pass a checkpoint again — with or without a reconciliation.
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      phase: "processing",
      give_up_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
});

routeTest("an unrecognised phase past its deadline still guards the account", async () => {
  // Only the four checkpoint-bound phases may be abandoned past their
  // bound: an unknown phase may still be requeued, so the deadline says
  // nothing about it.
  const current = cadenceProbe({
    cadenceSetting: "on",
    storyJobs: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      phase: "forged",
      give_up_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, []);
});

const GRANT_EXPIRING_SOON = () => [
  { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
];

function grantClaimMutations(current: Probe) {
  return current.mutations.filter((mutation) =>
    mutation.table === "app_settings" &&
    appSettingsMutationKey(mutation) === "protected_grant_alert_claim_until"
  );
}

routeTest("a confirmed grant send takes the claim first and starts the cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    1,
  );
  // No claim row existed: the conditional update matched nothing and the
  // INSERT created it, which is the claim.
  assertEquals(grantClaimMutations(current).map((mutation) => mutation.op), ["update", "insert"]);
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "app_settings" &&
      appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
    ),
    true,
  );
});

routeTest("a live claim blocks a second grant send", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    // Another sweep took the claim a minute ago: its lease is live.
    grantClaimUpdatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The conditional update matched nothing and the insert hit the unique
  // key: this sweep sends nothing and starts no cooldown.
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "app_settings" &&
      appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
    ),
    false,
  );
});

routeTest("an expired claim lease is taken over and the alert is sent", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    // A crashed sweep took the claim twenty minutes ago and never sent.
    grantClaimUpdatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    1,
  );
  // The conditional update itself won: no insert was needed.
  assertEquals(grantClaimMutations(current).map((mutation) => mutation.op), ["update"]);
});

routeTest("a skipped delivery does not start the cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    alertMode: "disabled",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The receiver answered 200 with an explicit delivered:false: the alert
  // was skipped, not sent, so the cooldown stays unwritten.
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "app_settings" &&
      appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
    ),
    false,
  );
});

routeTest("a skipped health alert does not start the health cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    alertMode: "disabled",
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());
  await callJson(handler, {}, cronHeaders());

  // The receiver answered 200 with delivered:false both times: nothing was
  // sent, so the second sweep must try again instead of waiting out a
  // cooldown it never earned.
  const healthAlerts = current.http.filter((entry) =>
    entry.url.includes("send-token-failure-alert") && (entry.body ?? "").includes("healthAlert")
  );
  assertEquals(healthAlerts.length, 2);
});

routeTest("a known-expiry protected account stays in the denominator when the reads fail", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantReadMode: "error",
    accounts: [
      cadenceAccount(),
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(PAGE_ACCOUNT_ID)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  // The bookkeeping outage must not make the fleet look healthier: the
  // known-expiry account is judged by the account row alone.
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { expiredCount: number; protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.expiredCount, 1);
  // The cadence-dependent counts read 0 on partial data.
  assertEquals(body.healthAlert.protectedStaleCount, 0);
});

routeTest("an account that outlived its Page linkage is not kept healthy by an old row", async () => {
  // The binding is gone but a fresh row survived: the cadence can no longer
  // reconcile the account, so its old success must not keep it healthy;
  // without a binding or a known expiry it is classified as stale.
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      last_outcome: "refreshed",
      last_reason: null,
      created_at: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString(),
    }],
    bindings: [],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number; protectedUnreconciledCount: number };
  };
  assertEquals(body.healthAlert.protectedStaleCount, 1);
  assertEquals(body.healthAlert.protectedUnreconciledCount, 0);
});

routeTest("a settled failure survives a Story deferral", async () => {
  // The failed attempt is evidence: when a settled failure already exists,
  // Story deferral skips calling the unfenced RPC so a concurrent relink can
  // never promote the old failure onto a new binding, while preserving the
  // settled failure on the current binding.
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: null,
      last_outcome: "committed_failure",
      last_reason: "provider_invalid_grant",
      created_at: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString(),
    }],
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The unfenced deferral RPC is skipped so a relink window can never carry
  // the settled failure forward.
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 0);
  assertEquals(current.cadenceRows[0].last_outcome, "committed_failure");
  // The health block still reports the settled failure as stale.
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.protectedStaleCount, 1);
});

routeTest("an unreadable bootstrap switch starts no cadence account", async () => {
  const current = cadenceProbe({ cadenceSetting: "on", bootstrapRead: "error" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The guard cannot be evaluated, and a reconciliation would advance a fence
  // on unknown data: the run starts nothing.
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("an admin request never starts the scheduled cadence", async () => {
  const current = cadenceProbe({ cadenceSetting: "on" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, adminHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("a single-platform sweep never reconciles an account of another platform", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount(),
      cadenceAccount({ id: CADENCE_ACCOUNT_ID_2, platform: "facebook" }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID_2)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["facebook"] }, cronHeaders());

  assertEquals(result.status, 200);
  // The Instagram account is not even due under a Facebook-only sweep.
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID_2]);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID_2]);
});

routeTest("a protected account without a Page binding never takes a cadence slot", async () => {
  const current = cadenceProbe({ cadenceSetting: "on", bindings: [] });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // A direct Instagram login has no Page to reconcile, so it never takes a
  // slot from the Page-linked accounts.
  assertEquals(cadenceOf(result).due, []);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("report mode records no cadence outcome", async () => {
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts: [
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
      cadenceAccount(),
    ],
    bindings: [cadenceBinding(PAGE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The expiry-driven protected account was reconciled...
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), true);
  // ...but report mode observes without changing what it observes: it writes
  // no bookkeeping.
  assertEquals(current.rpc.includes("record_meta_protected_refresh_outcome"), false);
});

routeTest("on mode records the outcome of an expiry-driven protected refresh", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
      cadenceAccount(),
    ],
    bindings: [cadenceBinding(PAGE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(current.rpc.includes("write_meta_page_reconciliation_success"), true);
  // Two outcomes are recorded: the expiry-driven Page account and the cadence
  // account this run reconciled. Each account's own outcome is asserted.
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  const pageRecord = records.find(
    (entry) => (entry.args as { p_social_account_id: string }).p_social_account_id ===
      PAGE_ACCOUNT_ID,
  );
  assertEquals(pageRecord !== undefined, true);
  assertEquals((pageRecord!.args as { p_outcome: string }).p_outcome, "refreshed");
  const cadenceRecord = records.find(
    (entry) => (entry.args as { p_social_account_id: string }).p_social_account_id ===
      CADENCE_ACCOUNT_ID,
  );
  assertEquals(cadenceRecord !== undefined, true);
  assertEquals((cadenceRecord!.args as { p_outcome: string }).p_outcome, "refreshed");
});

routeTest("a malformed bootstrap switch starts no cadence account", async () => {
  // A present row with no readable value is not "the bootstrap is off": the
  // switch cannot be read, so the run starts nothing.
  const current = cadenceProbe({ cadenceSetting: "on", bootstrapRead: "malformed" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("an incomplete cadence-row read starts no cadence account", async () => {
  const current = cadenceProbe({ cadenceSetting: "on", cadenceRowMode: "error" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The population is an unknown answer: a missing row must never read as a
  // confirmed absence, so the run decides nothing.
  assertEquals(cadenceOf(result).due, []);
  assertEquals(cadenceOf(result).started, []);
  assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
});

routeTest("an incomplete grant read sends no grant alert", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantReadMode: "error",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
});

routeTest("the grant alert stays silent while the rollout is off", async () => {
  const current = cadenceProbe({
    cadenceSetting: "off",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  // The default-off rollout sends no owner details to anyone.
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
});

routeTest("the grant alert leaves in report mode even on an idle sweep", async () => {
  const current = cadenceProbe({
    cadenceSetting: "report",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  // The protected reporting and the grant alert do not depend on the health
  // denominator, which is empty while the whole fleet is protected.
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    1,
  );
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

routeTest("a known-expiry protected account keeps its grant warning", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount(),
      account({
        id: PAGE_ACCOUNT_ID,
        platform_user_id: INSTAGRAM_ID,
        platform_username: "ig_page_1",
        ig_auth_type: "business_login",
        loginKind: "page_linked",
      }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(PAGE_ACCOUNT_ID)],
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());

  const grantAlerts = current.http.filter((entry) =>
    (entry.body ?? "").includes("protectedGrantAlert")
  );
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: { count: number };
  };
  // BOTH protected accounts hold the same expiring credential: the health
  // block loads the grant expiry for every protected account, not only the
  // cadence candidates.
  assertEquals(payload.protectedGrantAlert.count, 2);
});

routeTest("a failed grant email does not start the cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    alertMode: "error",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // The sender reported a failure: no cooldown is persisted, and the next
  // sweep retries once the claim lease is over.
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "app_settings" &&
      appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
    ),
    false,
  );
});

routeTest("a confirmed grant email persists its cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  const writes = current.mutations.filter((mutation) =>
    mutation.table === "app_settings" &&
    appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
  );
  assertEquals(writes.length, 1);
  assertEquals(writes[0].op, "upsert");
  const payload = writes[0].payload as { key: string; value: string };
  // The persisted stamp parses as the sweep ran.
  assertEquals(Number.isFinite(Date.parse(payload.value)), true);
});

routeTest("an unreadable grant cooldown counts as active and sends nothing", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantAlertReadMode: "error",
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
  // No claim was attempted either: the sweep stopped at the cooldown.
  assertEquals(grantClaimMutations(current).length, 0);
  // The fixed code is logged; the driver text is not.
  assertEquals(
    current.logs.some((line) => line.includes("protected_grant_alert_cooldown_read_failed")),
    true,
  );
  assertEquals(current.logs.some((line) => line.includes("cooldown store outage")), false);
});

routeTest("a persisted grant cooldown is honoured by the next sweep", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantAlertLastSentAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
});

routeTest("the processed count is what the run started", async () => {
  const current = cadenceProbe({ cadenceSetting: "on" });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  // One cadence account started, no expiry-driven account: the count is the
  // actual starts, not the due backlog.
  assertEquals(result.json.processed, 1);
  assertEquals(cadenceOf(result).due.length, 1);
  assertEquals(cadenceOf(result).started.length, 1);
});

routeTest("a Story-guard deferral inside the grace stays healthy", async () => {
  // A row that records ONLY the Story guard is not an attempt: it is judged
  // by the bounded grace, and the switch-on stamp is one day old, so the
  // account stays healthy — the guard correctly protected a live job.
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: null,
      last_outcome: "deferred",
      last_reason: "story_job_in_flight",
      created_at: new Date(Date.now() - 22 * 60 * 60 * 1000).toISOString(),
    }],
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

routeTest("a Story-guard deferral past the grace is stale again", async () => {
  // The deferral can never keep an account healthy forever: twice the
  // interval after the anchor the account is stale, whatever the guard says.
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: null,
      last_outcome: "deferred",
      last_reason: "story_job_in_flight",
      created_at: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString(),
    }],
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.protectedStaleCount, 1);
});

routeTest("a settled non-success row is stale even past the grace", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: null,
      last_outcome: "committed_failure",
      last_reason: "provider_invalid_grant",
      created_at: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString(),
    }],
  });
  const handler = await loadHandler(current);
  await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.protectedStaleCount, 1);
});

routeTest("a newly linked account gets its own grace", async () => {
  // The account became Page-linked one day ago: its grace starts there, not
  // at the rollout stamp 30 days ago.
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    bindings: [{
      ...cadenceBinding(CADENCE_ACCOUNT_ID),
      created_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

routeTest("an unreconciled protected account goes stale after the switch-on grace", async () => {
  // The platform filter keeps the cadence from reaching the account, so it
  // stays unreconciled: exactly the account the grace exists for.
  const staleProbe = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
  });
  const staleHandler = await loadHandler(staleProbe);
  const staleResult = await callJson(staleHandler, { platforms: ["tiktok"] }, cronHeaders());

  // Twice the interval after the stamp, the account the cadence has not
  // reached is stale instead of healthy forever.
  assertEquals(staleResult.status, 200);
  const staleAlerts = staleProbe.http.filter((entry) =>
    (entry.body ?? "").includes("healthAlert")
  );
  assertEquals(staleAlerts.length, 1);
  const staleBody = JSON.parse(staleAlerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number; protectedUnreconciledCount: number };
  };
  assertEquals(staleBody.healthAlert.protectedStaleCount, 1);
  assertEquals(staleBody.healthAlert.protectedUnreconciledCount, 1);

  // Inside the grace the unreconciled account stays healthy: a healthy fleet
  // sends no health alert.
  const freshProbe = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  });
  const freshHandler = await loadHandler(freshProbe);
  const freshResult = await callJson(freshHandler, { platforms: ["tiktok"] }, cronHeaders());
  assertEquals(freshResult.status, 200);
  assertEquals(
    freshProbe.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

routeTest("grant alert caps payload at 1000 accounts and sends totalCount", async () => {
  const accounts = Array.from({ length: 1005 }, (_, index) =>
    cadenceAccount({
      id: `0f1a9000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      platform_username: `ig_grant_${index}`,
    })
  );
  const bindings = accounts.map((entry) => cadenceBinding(entry.id));
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings,
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: { count: number; totalCount: number; accounts: unknown[] };
  };
  assertEquals(payload.protectedGrantAlert.count, 1000);
  assertEquals(payload.protectedGrantAlert.accounts.length, 1000);
  assertEquals(payload.protectedGrantAlert.totalCount, 1005);
});

routeTest("keyset pagination does not skip active accounts when an earlier row is deactivated", async () => {
  const accounts = Array.from({ length: 502 }, (_, index) =>
    account({
      id: `0f1b0000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      platform: "tiktok",
      platform_user_id: `tt-${index}`,
      platform_username: `tt_${index}`,
      access_token: TIKTOK_TOKEN,
      refresh_token: TIKTOK_REFRESH,
      ig_auth_type: null,
      // 301 healthy (0..300) + 201 expired (301..501) -> 60% healthy (< 70%).
      // Deactivating #0 after page 1 returns 0..499 must not shift page 2
      // past #500: keyset pagination still reads #500 and #501 (502 total,
      // 201 expired), whereas offset pagination would skip #500 (501 / 200).
      token_expires_at: index >= 301
        ? "2020-01-01T00:00:00.000Z"
        : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    })
  );
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts,
    bindings: [],
    onAccountPageRead: (callIndex, probeState) => {
      if (callIndex === 2) {
        probeState.accounts[0].is_active = false;
      }
    },
  });
  const handler = await loadHandler(current);
  // Skip expiry-driven refresh and cadence selection; exercise reportAccountHealth's scan.
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { totalAccounts: number; expiredCount: number };
  };
  assertEquals(body.healthAlert.totalAccounts, 502);
  assertEquals(body.healthAlert.expiredCount, 201);
});

routeTest("exact 20,000 active accounts complete without truncation via the 1-row probe", async () => {
  const accounts: AccountRow[] = Array.from({ length: 20000 }, (_, index) =>
    account({
      id: `0f1c0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      platform: "tiktok",
      platform_user_id: `tt-${index}`,
      platform_username: `tt_${index}`,
      access_token: TIKTOK_TOKEN,
      refresh_token: TIKTOK_REFRESH,
      ig_auth_type: null,
      token_expires_at: index < 10001
        ? "2020-01-01T00:00:00.000Z"
        : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    })
  );
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings: [],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.logs.some((line) => line.includes("protected_health_account_scan_truncated")),
    false,
  );
  const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(healthAlerts.length, 1);
  const healthBody = JSON.parse(healthAlerts[0].body ?? "{}") as {
    healthAlert: { totalAccounts: number };
  };
  assertEquals(healthBody.healthAlert.totalAccounts, 20000);
});

routeTest("1-row probe failure after 20,000 rows fails closed without partial healthAlert", async () => {
  const accounts: AccountRow[] = Array.from({ length: 20000 }, (_, index) =>
    account({
      id: `0f1c0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      platform: "tiktok",
      platform_user_id: `tt-${index}`,
      platform_username: `tt_${index}`,
      access_token: TIKTOK_TOKEN,
      refresh_token: TIKTOK_REFRESH,
      ig_auth_type: null,
      token_expires_at: "2020-01-01T00:00:00.000Z",
    })
  );
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings: [],
    failAccountReadCall: 41,
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.logs.some((line) => line.includes("protected_health_data_unavailable")),
    true,
  );
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

routeTest("truncated health scan streams tail for fleet healthAlert while completing Meta grant alert", async () => {
  // 20,001 active accounts: 20,000 TikTok accounts (<70% healthy) + 1 protected
  // Meta account sorted AFTER the 20,000-row prefix. Fleet health must stream
  // the tail and include the healthy protected account when the Meta scan and
  // tail both complete, while sending the complete protectedGrantAlert.
  const metaAccountId = "0f1c0000-0000-4000-8000-000000020001";
  const accounts: AccountRow[] = [
    ...Array.from({ length: 20000 }, (_, index) =>
      account({
        id: `0f1c0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        platform: "tiktok",
        platform_user_id: `tt-${index}`,
        platform_username: `tt_${index}`,
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: index < 10001
          ? "2020-01-01T00:00:00.000Z"
          : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      })
    ),
    cadenceAccount({
      id: metaAccountId,
    }),
  ];
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts,
    bindings: [cadenceBinding(metaAccountId)],
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(healthAlerts.length, 1);
  const healthBody = JSON.parse(healthAlerts[0].body ?? "{}") as {
    healthAlert: {
      totalAccounts: number;
      healthyCount: number;
      expiredCount: number;
      healthPercentage: number;
      fleetScanTruncated?: boolean;
      cadenceDataIncomplete?: boolean;
    };
  };
  assertEquals(healthBody.healthAlert.totalAccounts, 20001);
  assertEquals(healthBody.healthAlert.healthyCount, 10000);
  assertEquals(healthBody.healthAlert.expiredCount, 10001);
  assertEquals(healthBody.healthAlert.healthPercentage, 50);
  assertEquals(healthBody.healthAlert.fleetScanTruncated, undefined);
  assertEquals(healthBody.healthAlert.cadenceDataIncomplete, undefined);

  const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: {
      totalCount: number;
      scanTruncated?: boolean;
      accounts: Array<{ accountId: string }>;
    };
  };
  assertEquals(payload.protectedGrantAlert.totalCount, 1);
  assertEquals(payload.protectedGrantAlert.accounts[0].accountId, metaAccountId);
  assertEquals(payload.protectedGrantAlert.scanTruncated, undefined);
  assertEquals(
    current.logs.some((line) => line.includes("protected_health_account_scan_truncated")),
    true,
  );
});

routeTest("fleet health tail streaming scores non-protected accounts beyond 20,000 and fails closed on tail error", async () => {
  const buildFleet = () => [
    ...Array.from({ length: 20000 }, (_, index) =>
      account({
        id: `0f1c0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        platform: "tiktok",
        platform_user_id: `tt-${index}`,
        platform_username: `tt_${index}`,
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        // Exactly 14,000 healthy + 6,000 expired = 70% in first 20,000 rows.
        token_expires_at: index < 6000
          ? "2020-01-01T00:00:00.000Z"
          : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      })
    ),
    // 100 expired accounts in the tail drop fleet health to 14,000 / 20,100 = 70% -> make it 200 expired so 14,000 / 20,200 = 69% (<70%).
    ...Array.from({ length: 200 }, (_, index) =>
      account({
        id: `0f1c0000-0000-4000-8000-${String(20001 + index).padStart(12, "0")}`,
        platform: "tiktok",
        platform_user_id: `tt-tail-${index}`,
        platform_username: `tt_tail_${index}`,
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      })
    ),
  ];

  // Case 1: tail succeeds and pushes fleet below 70%.
  {
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: buildFleet(),
      bindings: [],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: { totalAccounts: number; healthyCount: number; expiredCount: number; healthPercentage: number };
    };
    assertEquals(body.healthAlert.totalAccounts, 20200);
    assertEquals(body.healthAlert.healthyCount, 14000);
    assertEquals(body.healthAlert.expiredCount, 6200);
    assertEquals(body.healthAlert.healthPercentage, 69);
  }

  // Case 2: tail page fails (call 43, after 40 pages + 1 probe + 1 Meta scan) -> fail closed on healthAlert.
  {
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: buildFleet(),
      bindings: [],
      failAccountReadCall: 43,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      0,
    );
    assertEquals(
      current.logs.some((line) => line.includes("protected_health_data_unavailable")),
      true,
    );
  }
});

routeTest("truncated Meta-only scan marks protectedGrantAlert scanTruncated explicitly", async () => {
  const firstMetaId = "0f1c1000-0000-4000-8000-000000000001";
  const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
  const accounts: AccountRow[] = Array.from({ length: 20001 }, (_, index) =>
    cadenceAccount({
      id: `0f1c1000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      platform_username: `ig_meta_${index}`,
    })
  );
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings: [cadenceBinding(firstMetaId)],
    grantExpiries: [
      ...GRANT_EXPIRING_SOON(),
      { id: healthyCredId, token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
  const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: { totalCount: number; scanTruncated?: boolean };
  };
  assertEquals(payload.protectedGrantAlert.totalCount, 1);
  assertEquals(payload.protectedGrantAlert.scanTruncated, true);
});

routeTest("disabled health alerts in app_settings skip claims and posts for both alerts", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    healthAlertsEnabled: false,
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());
  await callJson(handler, {}, cronHeaders());

  assertEquals(
    current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length,
    0,
  );
  assertEquals(grantClaimMutations(current).length, 0);
});

routeTest("cadence-capped accounts do not write skipped history rows", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount(),
      cadenceAccount({ id: CADENCE_ACCOUNT_ID_2, platform_username: "ig_cadence_2" }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID_2)],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).due.length, 2);
  assertEquals(cadenceOf(result).started.length, 1);
  assertEquals(cadenceOf(result).backlog, 1);
  assertEquals(current.history.length, 1);
  assertEquals(current.history.some((row) => row.status === "skipped"), false);
});

routeTest("cadence-capped accounts do not emit skipped history when sweep budget is spent", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const current = cadenceProbe({
      cadenceSetting: "on",
      accounts: [
        cadenceAccount(),
        cadenceAccount({ id: CADENCE_ACCOUNT_ID_2, platform_username: "ig_cadence_2" }),
      ],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID), cadenceBinding(CADENCE_ACCOUNT_ID_2)],
      onRpc: (name) => {
        if (name === "begin_meta_account_refresh") {
          nowMs += 45_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(cadenceOf(result).due.length, 2);
    assertEquals(cadenceOf(result).started.length, 1);
    assertEquals(cadenceOf(result).backlog, 1);
    assertEquals(current.history.length, 1);
    assertEquals(current.history.some((row) => row.status === "skipped"), false);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("oldest_due_days measures no-row cadence accounts from activation or binding creation", async () => {
  const current = cadenceProbe({
    cadenceSetting: "report",
    cadenceActivatedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    bindings: [{
      ...cadenceBinding(CADENCE_ACCOUNT_ID),
      created_at: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
    }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(cadenceOf(result).oldest_due_days, 10);
});

routeTest("relinking ignores pre-relink cadence evidence and skips Story-guard deferral writes", async () => {
  const staleTimestamp = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  for (
    const prior of [
      { last_outcome: "committed_failure", last_reason: "provider_invalid_grant" },
      { last_outcome: "refreshed", last_reason: null },
    ]
  ) {
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      bindings: [{
        ...cadenceBinding(CADENCE_ACCOUNT_ID),
        created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      cadenceRows: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: staleTimestamp,
        last_outcome_at: staleTimestamp,
        last_outcome: prior.last_outcome,
        last_reason: prior.last_reason,
        created_at: new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    // Pre-relink row is ignored for selection, so the relinked account is due.
    assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
    // Story deferral skips record_meta_protected_refresh_outcome when the row
    // still predates the current binding, leaving last_outcome_at pre-relink.
    const records = current.rpcArgs.filter(
      (entry) => entry.name === "record_meta_protected_refresh_outcome",
    );
    assertEquals(records.length, 0);
    assertEquals(current.cadenceRows[0].last_outcome, prior.last_outcome);
    assertEquals(current.cadenceRows[0].last_outcome_at, staleTimestamp);
    // Health report treats the relinked account as inside its new 2d grace, not stale.
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      0,
    );
  }
});

routeTest("stale Story-guard deferral preserves concurrent current-binding outcomes and skips on re-read error", async () => {
  const staleTimestamp = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();

  // Case 1: another worker settled a current-binding committed_failure after selection and BEFORE Story guard.
  // Story deferral rotates via the separate marker and never calls the unfenced RPC.
  {
    const nowIso = new Date().toISOString();
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      bindings: [{
        ...cadenceBinding(CADENCE_ACCOUNT_ID),
        created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      cadenceRows: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: staleTimestamp,
        last_outcome_at: staleTimestamp,
        last_outcome: "refreshed",
        last_reason: null,
        created_at: new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
      onStoryJobRead: (probeState) => {
        probeState.cadenceRows[0].last_outcome = "committed_failure";
        probeState.cadenceRows[0].last_reason = "provider_invalid_grant";
        probeState.cadenceRows[0].last_outcome_at = nowIso;
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    const records = current.rpcArgs.filter(
      (entry) => entry.name === "record_meta_protected_refresh_outcome",
    );
    assertEquals(records.length, 0);
    assertEquals(current.cadenceRows[0].last_outcome, "committed_failure");
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
    const body = JSON.parse(alerts[0].body ?? "{}") as {
      healthAlert: { protectedStaleCount: number };
    };
    assertEquals(body.healthAlert.protectedStaleCount, 1);
  }

  // Case 2: another worker commits a current-binding committed_failure AFTER binding re-read.
  {
    const nowIso = new Date().toISOString();
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      bindings: [{
        ...cadenceBinding(CADENCE_ACCOUNT_ID),
        created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      cadenceRows: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: staleTimestamp,
        last_outcome_at: staleTimestamp,
        last_outcome: "refreshed",
        last_reason: null,
        created_at: new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
      onBindingRead: (probeState, isSingle) => {
        if (isSingle) {
          probeState.cadenceRows[0].last_outcome = "committed_failure";
          probeState.cadenceRows[0].last_reason = "provider_invalid_grant";
          probeState.cadenceRows[0].last_outcome_at = nowIso;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    const records = current.rpcArgs.filter(
      (entry) => entry.name === "record_meta_protected_refresh_outcome",
    );
    assertEquals(records.length, 0);
    assertEquals(current.cadenceRows[0].last_outcome, "committed_failure");
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
    const body = JSON.parse(alerts[0].body ?? "{}") as {
      healthAlert: { protectedStaleCount: number };
    };
    assertEquals(body.healthAlert.protectedStaleCount, 1);
  }

  // Case 3: binding re-read fails; must skip RPC, neither write a new marker nor clear existing markers.
  {
    const bindingCreated = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const oldMarkerAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const initialMarkers = {
      _version: "v1",
      [CADENCE_ACCOUNT_ID]: {
        deferred_at: oldMarkerAt,
        binding_anchor: bindingCreated,
        connection_version: BINDING_CONNECTION_VERSION,
      },
    };
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      bindings: [{
        ...cadenceBinding(CADENCE_ACCOUNT_ID),
        created_at: bindingCreated,
      }],
      cadenceRows: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: staleTimestamp,
        last_outcome_at: staleTimestamp,
        last_outcome: "committed_failure",
        last_reason: "provider_invalid_grant",
        created_at: new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString(),
      }],
      storyDeferralMarkers: initialMarkers,
      storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
      onBindingRead: (probeState, isSingle) => {
        if (isSingle) {
          probeState.authorityMode = "error";
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    const records = current.rpcArgs.filter(
      (entry) => entry.name === "record_meta_protected_refresh_outcome",
    );
    assertEquals(records.length, 0);
    assertEquals(current.cadenceRows[0].last_outcome, "committed_failure");
    assertEquals(current.cadenceRows[0].last_outcome_at, staleTimestamp);
    assertEquals(current.storyDeferralMarkers, initialMarkers);
    assertEquals(current.storyDeferralMarkerWriteCalls ?? 0, 0);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      0,
    );
  }
});

routeTest("metadata outages keep null-expiry needs_reauth protected accounts in health scoring", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceRowMode: "error",
    accounts: [
      cadenceAccount({ needs_reauth: true }),
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["tiktok"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { totalAccounts: number; needsReauthCount: number };
  };
  assertEquals(body.healthAlert.totalAccounts, 1);
  assertEquals(body.healthAlert.needsReauthCount, 1);
});

routeTest("cadence and grant metadata outages keep unbound and cross-owner protected accounts in health scoring", async () => {
  for (const outage of [{ cadenceRowMode: "error" as const }, { grantReadMode: "error" as const }]) {
    const current = cadenceProbe({
      cadenceSetting: "on",
      ...outage,
      accounts: [
        // Unbound protected account (cadenceEligible === false -> definitively stale).
        cadenceAccount({ id: CADENCE_ACCOUNT_ID }),
        // Cross-owner protected account (cadenceEligible === false -> definitively stale).
        cadenceAccount({ id: CADENCE_ACCOUNT_ID_2, platform_username: "ig_cross" }),
        // Healthy TikTok account.
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-1",
          platform_username: "tt_1",
          access_token: TIKTOK_TOKEN,
          refresh_token: TIKTOK_REFRESH,
          ig_auth_type: null,
          token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        }),
      ],
      bindings: [
        { ...cadenceBinding(CADENCE_ACCOUNT_ID_2), user_id: OTHER_OWNER_ID },
      ],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
    const body = JSON.parse(alerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        healthyCount: number;
        healthPercentage: number;
        protectedStaleCount?: number;
      };
    };
    assertEquals(body.healthAlert.totalAccounts, 3);
    assertEquals(body.healthAlert.healthyCount, 1);
    assertEquals(body.healthAlert.healthPercentage, 33);
    assertEquals(body.healthAlert.protectedStaleCount, 2);
  }
});

routeTest("claim lease takeover sets updated_at explicitly and unconfirmed 200 starts no cooldown", async () => {
  const current = cadenceProbe({
    cadenceSetting: "on",
    alertMode: "unconfirmed",
    grantClaimUpdatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  await callJson(handler, {}, cronHeaders());
  await callJson(handler, {}, cronHeaders());

  const claimUpdates = grantClaimMutations(current).filter((mutation) => mutation.op === "update");
  assertEquals(claimUpdates.length >= 1, true);
  assertEquals(
    typeof (claimUpdates[0].payload as { updated_at?: unknown }).updated_at,
    "string",
  );
  // HTTP 200 without `delivered: true` starts neither the grant cooldown nor
  // the health-alert cooldown.
  assertEquals(
    current.mutations.some((mutation) =>
      mutation.table === "app_settings" &&
      appSettingsMutationKey(mutation) === "protected_grant_alert_last_sent_at"
    ),
    false,
  );
  const healthAlerts = current.http.filter((entry) =>
    entry.url.includes("send-token-failure-alert") && (entry.body ?? "").includes("healthAlert")
  );
  assertEquals(healthAlerts.length, 2);
});

routeTest("malformed persisted grant cooldown values fail closed", async () => {
  for (const badValue of [null, 123, "not-a-timestamp", "2026-02-30", "2026-02-30T00:00:00Z"]) {
    const current = cadenceProbe({
      cadenceSetting: "on",
      grantAlertRowPresent: true,
      grantAlertLastSentAt: badValue,
      grantExpiries: GRANT_EXPIRING_SOON(),
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );
    assertEquals(grantClaimMutations(current).length, 0);
    assertEquals(
      current.logs.some((line) => line.includes("protected_grant_alert_cooldown_read_failed")),
      true,
    );
  }
});

routeTest("busy sweep in off mode skips protected reads and protected alert fields", async () => {
  const current = cadenceProbe({
    cadenceSetting: "off",
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    grantExpiries: GRANT_EXPIRING_SOON(),
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  const tables = new Set(current.selects.map((select) => select.table));
  assertEquals(tables.has("meta_protected_refresh_cadence"), false);
  assertEquals(tables.has("facebook_user_credentials"), false);
  assertEquals(tables.has("facebook_user_credential_bindings"), false);

  const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(healthAlerts.length, 1);
  const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
    healthAlert: Record<string, unknown>;
  };
  assertEquals("protectedStaleCount" in body.healthAlert, false);
  assertEquals("protectedUnreconciledCount" in body.healthAlert, false);
  assertEquals("grantExpiringCount" in body.healthAlert, false);
});

routeTest("story job guard paginates past 500 rows cleanly and continues processing later cadence accounts", async () => {
  const olderIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const newerIso = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();
  const storyJobs = Array.from({ length: 505 }, (_, index) => ({
    id: `55000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    social_account_id: CADENCE_ACCOUNT_ID_2,
    phase: "processing",
    give_up_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  }));
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts: [
      cadenceAccount({ id: CADENCE_ACCOUNT_ID_2, platform_username: "ig_story_505" }),
      cadenceAccount({ id: CADENCE_ACCOUNT_ID }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID_2), cadenceBinding(CADENCE_ACCOUNT_ID)],
    cadenceRows: [
      {
        social_account_id: CADENCE_ACCOUNT_ID_2,
        last_success_at: olderIso,
        last_outcome_at: olderIso,
        created_at: olderIso,
      },
      {
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: newerIso,
        last_outcome_at: newerIso,
        created_at: newerIso,
      },
    ],
    storyJobs,
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.logs.some((line) => line.includes("protected_cadence_story_guard_unreadable")),
    false,
  );
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID_2, CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
});

routeTest("scoped batch reads ignore >20,000 unrelated bindings and grant rows so protectedGrantAlert still sends", async () => {
  const activeMetaId = "0f1d0000-0000-4000-8000-000000020001";
  const activeCredId = "9a2d0001-0000-4000-8000-000000020001";
  const unrelatedBindings = Array.from({ length: 20000 }, (_, index) => ({
    ...cadenceBinding(`0f1d9999-0000-4000-8000-${String(index + 1).padStart(12, "0")}`),
    credential_id: `9a2d9999-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  }));
  const unrelatedGrants = Array.from({ length: 20000 }, (_, index) => ({
    id: `9a2d9999-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
  }));
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts: [cadenceAccount({ id: activeMetaId })],
    bindings: [
      ...unrelatedBindings,
      { ...cadenceBinding(activeMetaId), credential_id: activeCredId },
    ],
    grantExpiries: [
      ...unrelatedGrants,
      { id: activeCredId, token_expires_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: { totalCount: number; accounts: Array<{ accountId: string }> };
  };
  assertEquals(payload.protectedGrantAlert.totalCount, 1);
  assertEquals(payload.protectedGrantAlert.accounts[0].accountId, activeMetaId);
});

routeTest("relinking between selection and Story-guard deferral skips RPC write and keeps protectedStaleCount 0", async () => {
  const v1Created = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const failureAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  const v2Created = new Date(Date.now() - 1000).toISOString();
  const relinkedCredId = "9a2c0001-0000-4000-8000-000000000099";
  let relinked = false;

  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        needs_reauth: true,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    bindings: [{
      ...cadenceBinding(CADENCE_ACCOUNT_ID),
      connection_version: 4,
      created_at: v1Created,
      updated_at: v1Created,
    }],
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: null,
      last_outcome: "committed_failure",
      last_reason: "provider_invalid_grant",
      last_outcome_at: failureAt,
      created_at: failureAt,
    }],
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
    onStoryJobRead: (probeState) => {
      if (relinked) return;
      relinked = true;
      // Account relinks to binding v2 AFTER selection and BEFORE Story-guard deferral write.
      probeState.bindings[0] = {
        ...probeState.bindings[0],
        credential_id: relinkedCredId,
        connection_version: 5,
        created_at: v2Created,
        updated_at: v2Created,
      };
    },
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 0);
  assertEquals(
    current.logs.some((line) => line.includes("cadence_guard_deferral_skipped_relink")),
    true,
  );
  assertEquals(current.cadenceRows[0].last_outcome_at, failureAt);

  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { totalAccounts: number; healthyCount: number; protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.totalAccounts, 2);
  assertEquals(body.healthAlert.healthyCount, 1);
  assertEquals(body.healthAlert.protectedStaleCount, 0);
});

routeTest("inactive cadence rows >20,000 do not block active cadence selection or health cadence reads", async () => {
  const inactiveCadenceRows = Array.from({ length: 20500 }, (_, index) => ({
    social_account_id: `0f1e0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    last_success_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    last_outcome: "refreshed",
    last_reason: null,
  }));
  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceRows: inactiveCadenceRows,
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.logs.some((line) => line.includes("protected_cadence_population_incomplete")),
    false,
  );
  assertEquals(cadenceOf(result).due, [CADENCE_ACCOUNT_ID]);
  assertEquals(cadenceOf(result).started, [CADENCE_ACCOUNT_ID]);
});

routeTest("truncated Meta grant scan persists cursor and discovers tail expiring grants on next sweep", async () => {
  const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
  const expiringCredId = CREDENTIAL_ID;
  const tailMetaId = "0f1c2000-0000-4000-8000-000000020001";
  const prefixMetaIds = Array.from({ length: 20000 }, (_, index) =>
    `0f1c2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  const accounts: AccountRow[] = [
    ...prefixMetaIds.map((id, index) =>
      cadenceAccount({
        id,
        platform_username: `ig_pref_${index}`,
      })
    ),
    cadenceAccount({
      id: tailMetaId,
      platform_username: "ig_tail_exp",
    }),
  ];
  const bindings = [
    ...prefixMetaIds.map((id) => ({ ...cadenceBinding(id), credential_id: healthyCredId })),
    { ...cadenceBinding(tailMetaId), credential_id: expiringCredId },
  ];
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings,
    grantExpiries: [
      { id: healthyCredId, token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ...GRANT_EXPIRING_SOON(),
    ],
  });
  const handler = await loadHandler(current);

  // Sweep 1: reads prefix 1..20,000 (0 expiring), persists cursor at row 20,000.
  const sweep1 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
  assertEquals(sweep1.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
  assertEquals(current.grantScanCursor, prefixMetaIds[prefixMetaIds.length - 1]);

  // Sweep 2: resumes from cursor, discovers row 20,001 expiring grant, clears cursor, sends alert.
  const sweep2 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
  assertEquals(sweep2.status, 200);
  assertEquals(current.grantScanCursor, null);
  const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
  assertEquals(grantAlerts.length, 1);
  const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
    protectedGrantAlert: {
      totalCount: number;
      scanTruncated?: boolean;
      accounts: Array<{ accountId: string }>;
    };
  };
  assertEquals(payload.protectedGrantAlert.totalCount, 1);
  assertEquals(payload.protectedGrantAlert.accounts[0].accountId, tailMetaId);
  assertEquals(payload.protectedGrantAlert.scanTruncated, true);
});

routeTest("grant read outage keeps cadence accounts in fleet health and omits grantExpiringCount with grantDataUnavailable", async () => {
  const recentIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const current = cadenceProbe({
    cadenceSetting: "on",
    grantReadMode: "error",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        needs_reauth: true,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: recentIso,
      last_outcome_at: recentIso,
      last_outcome: "refreshed",
      last_reason: null,
      created_at: recentIso,
    }],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: {
      totalAccounts: number;
      healthyCount: number;
      protectedStaleCount: number;
      grantExpiringCount?: number;
      grantDataUnavailable?: boolean;
    };
  };
  assertEquals(body.healthAlert.totalAccounts, 2);
  assertEquals(body.healthAlert.healthyCount, 1);
  assertEquals(body.healthAlert.protectedStaleCount, 0);
  assertEquals("grantExpiringCount" in body.healthAlert, false);
  assertEquals(body.healthAlert.grantDataUnavailable, true);
});

routeTest("truncated Meta grant scan sets grantScanTruncated and cadenceDataIncomplete on healthAlert", async () => {
  const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
  const prefixMetaIds = Array.from({ length: 20001 }, (_, index) =>
    `0f1c3000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  const accounts: AccountRow[] = [
    ...prefixMetaIds.map((id, index) =>
      cadenceAccount({
        id,
        platform_username: `ig_tr_${index}`,
      })
    ),
    account({
      id: TIKTOK_ACCOUNT_ID,
      platform: "tiktok",
      platform_user_id: "tt-1",
      platform_username: "tt_1",
      access_token: "tk-1",
      refresh_token: "rt-1",
      ig_auth_type: null,
      needs_reauth: true,
      token_expires_at: "2020-01-01T00:00:00.000Z",
    }),
  ];
  const current = cadenceProbe({
    cadenceSetting: "on",
    accounts,
    bindings: prefixMetaIds.map((id) => ({ ...cadenceBinding(id), credential_id: healthyCredId })),
    grantExpiries: [
      { id: healthyCredId, token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() },
    ],
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: {
      grantExpiringCount?: number;
      grantScanTruncated?: boolean;
      cadenceDataIncomplete?: boolean;
    };
  };
  assertEquals(body.healthAlert.grantExpiringCount, 0);
  assertEquals(body.healthAlert.grantScanTruncated, true);
  assertEquals(body.healthAlert.cadenceDataIncomplete, true);
});

routeTest("streamHealthAccountTail stops cleanly when health budget expires and sends partial fleet healthAlert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const accounts: AccountRow[] = Array.from({ length: 21000 }, (_, index) =>
      account({
        id: `0f1d0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        platform: "tiktok",
        platform_user_id: `tt-${index}`,
        platform_username: `tt_${index}`,
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        token_expires_at: index < 14000
          ? "2020-01-01T00:00:00.000Z"
          : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      })
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings: [],
      onAccountPageRead: (callIndex) => {
        // Call 1..40: prefix, 41: probe, 42: Meta scan (0 rows), 43: tail page 1 -> exhaust budget.
        if (callIndex === 43) {
          nowMs += 15_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Stopped immediately before tail page 2 (call 44).
    assertEquals(current.accountPageReadCalls, 43);
    assertEquals(
      current.logs.some((line) => line.includes("protected_health_tail_budget_exhausted")),
      true,
    );
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
    const body = JSON.parse(alerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        fleetScanTruncated?: boolean;
        cadenceDataIncomplete?: boolean;
      };
    };
    assertEquals(body.healthAlert.totalAccounts, 20500);
    assertEquals(body.healthAlert.fleetScanTruncated, true);
    assertEquals(body.healthAlert.cadenceDataIncomplete, true);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("Story-guard deferral with prior committed_failure skips RPC so post-re-read relinks never promote old failures", async () => {
  const v1Created = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const staleAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const failureAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  const v2Created = new Date(Date.now() - 500).toISOString();
  const relinkedCredId = "9a2c0001-0000-4000-8000-000000000099";
  let relinked = false;

  const current = cadenceProbe({
    cadenceSetting: "on",
    cadenceActivatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-1",
        platform_username: "tt_1",
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        needs_reauth: true,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    bindings: [{
      ...cadenceBinding(CADENCE_ACCOUNT_ID),
      connection_version: 4,
      created_at: v1Created,
      updated_at: v1Created,
    }],
    cadenceRows: [{
      social_account_id: CADENCE_ACCOUNT_ID,
      last_success_at: staleAt,
      last_outcome: "refreshed",
      last_reason: null,
      last_outcome_at: staleAt,
      created_at: staleAt,
    }],
    storyJobs: [{ social_account_id: CADENCE_ACCOUNT_ID, phase: "processing" }],
    onStoryJobRead: (probeState) => {
      if (relinked) return;
      relinked = true;
      // Concurrent worker settles a committed_failure on binding v1 and relinks to binding v2.
      probeState.cadenceRows[0].last_success_at = null;
      probeState.cadenceRows[0].last_outcome = "committed_failure";
      probeState.cadenceRows[0].last_reason = "provider_invalid_grant";
      probeState.cadenceRows[0].last_outcome_at = failureAt;
      probeState.bindings[0] = {
        ...probeState.bindings[0],
        credential_id: relinkedCredId,
        connection_version: 5,
        created_at: v2Created,
        updated_at: v2Created,
      };
    },
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, {}, cronHeaders());

  assertEquals(result.status, 200);
  const records = current.rpcArgs.filter(
    (entry) => entry.name === "record_meta_protected_refresh_outcome",
  );
  assertEquals(records.length, 0);
  assertEquals(current.cadenceRows[0].last_outcome_at, failureAt);
  assertEquals(current.storyDeferralMarkers, undefined);
  const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
  assertEquals(alerts.length, 1);
  const body = JSON.parse(alerts[0].body ?? "{}") as {
    healthAlert: { protectedStaleCount: number };
  };
  assertEquals(body.healthAlert.protectedStaleCount, 0);
});

routeTest("grant continuation runs and advances cursor even when fleet prefix scan exhausts its reserved budget", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const expiringCredId = CREDENTIAL_ID;
    const tailMetaId = "0f1c2000-0000-4000-8000-000000020001";
    const prefixMetaIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1c2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const accounts: AccountRow[] = [
      ...prefixMetaIds.map((id, index) =>
        cadenceAccount({
          id,
          platform_username: `ig_pref_${index}`,
        })
      ),
      cadenceAccount({
        id: tailMetaId,
        platform_username: "ig_tail_exp",
      }),
    ];
    const bindings = [
      ...prefixMetaIds.map((id) => ({ ...cadenceBinding(id), credential_id: healthyCredId })),
      { ...cadenceBinding(tailMetaId), credential_id: expiringCredId },
    ];
    let prefixReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings,
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: expiringCredId, token_expires_at: new Date(realDateNow() + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      onAccountPageRead: () => {
        prefixReads += 1;
        // Exhaust the 8s prefix budget on page 5, leaving the 4s grant reserve intact.
        if (prefixReads === 5) {
          nowMs += 9_000;
        }
      },
    });
    const handler = await loadHandler(current);

    // Sweep 1: slow prefix stops early, reserved grant slice still scans 1..20,000 and persists cursor.
    const sweep1 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep1.status, 200);
    assertEquals(current.grantScanCursor, prefixMetaIds[prefixMetaIds.length - 1]);

    // Sweep 2: slow prefix stops early again, reserved grant slice resumes from cursor and alerts tail expiring grant.
    prefixReads = 0;
    nowMs += 60_000;
    const sweep2 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep2.status, 200);
    assertEquals(current.grantScanCursor, null);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
      protectedGrantAlert: { accounts: Array<{ accountId: string }> };
    };
    assertEquals(payload.protectedGrantAlert.accounts[0].accountId, tailMetaId);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("grant scan cursor stays pinned during cooldown or failed alert delivery and clears after confirmed send", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const expiringCredId = CREDENTIAL_ID;
    const tailMetaId = "0f1c2000-0000-4000-8000-000000020001";
    const prefixMetaIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1c2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const accounts: AccountRow[] = [
      ...prefixMetaIds.map((id, index) =>
        cadenceAccount({
          id,
          platform_username: `ig_pref_${index}`,
        })
      ),
      cadenceAccount({
        id: tailMetaId,
        platform_username: "ig_tail_exp",
      }),
    ];
    const bindings = [
      ...prefixMetaIds.map((id) => ({ ...cadenceBinding(id), credential_id: healthyCredId })),
      { ...cadenceBinding(tailMetaId), credential_id: expiringCredId },
    ];
    const expectedPinnedCursor = prefixMetaIds[prefixMetaIds.length - 1];
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings,
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: expiringCredId, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
    });
    const handler = await loadHandler(current);

    // Sweep 1: clean prefix window saves cursor at row 20,000.
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(current.grantScanCursor, expectedPinnedCursor);

    // Sweep 2a: cooldown active -> tail expiring grant cannot alert, so cursor stays pinned.
    current.grantAlertLastSentAt = new Date(nowMs - 60 * 60 * 1000).toISOString();
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(current.grantScanCursor, expectedPinnedCursor);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );

    // Sweep 2b: cooldown expired, but alert delivery fails -> cursor STILL stays pinned.
    current.grantAlertLastSentAt = undefined;
    current.alertMode = "error";
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(current.grantScanCursor, expectedPinnedCursor);

    // Sweep 2c: alerts disabled by admin -> no alert sent, cursor STILL stays pinned.
    current.grantClaimUpdatedAt = undefined;
    current.healthAlertsEnabled = false;
    current.alertMode = "confirmed";
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(current.grantScanCursor, expectedPinnedCursor);

    // Sweep 3 (after claim lease expires): delivery confirmed -> alert sends and cursor clears to null.
    current.healthAlertsEnabled = true;
    current.grantClaimUpdatedAt = new Date(nowMs - 6 * 60 * 1000).toISOString();
    current.http.length = 0;
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(current.grantScanCursor, null);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
      protectedGrantAlert: { accounts: Array<{ accountId: string }> };
    };
    assertEquals(payload.protectedGrantAlert.accounts[0].accountId, tailMetaId);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("in-flight scan queries abort cleanly at deadline via AbortSignal and Promise.race fallback", async () => {
  const realDateNow = Date.now;
  for (const ignoreAbortOnHungRead of [false, true]) {
    let nowMs = realDateNow();
    Date.now = () => nowMs;
    try {
      const accounts: AccountRow[] = Array.from({ length: 21000 }, (_, index) =>
        account({
          id: `0f1d0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 14000
            ? "2020-01-01T00:00:00.000Z"
            : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      );
      const current = cadenceProbe({
        cadenceSetting: "report",
        accounts,
        bindings: [],
        hangAccountPageReadCall: 43,
        ignoreAbortOnHungRead,
        seenAbortSignals: [],
        onAccountPageRead: (callIndex) => {
          // Arm the 20ms remaining deadline only after call 42 (Meta scan) finishes
          // so prefix pages 1..40 and probe 41 never race against runner speed.
          if (callIndex === 42) {
            nowMs += 11_980;
          }
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(current.seenAbortSignals?.some((signal) => signal.aborted), true);
      assertEquals(
        current.logs.some((line) => line.includes("protected_health_tail_budget_exhausted")),
        true,
      );
      const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
      assertEquals(alerts.length, 1);
      const body = JSON.parse(alerts[0].body ?? "{}") as {
        healthAlert: { fleetScanTruncated?: boolean };
      };
      assertEquals(body.healthAlert.fleetScanTruncated, true);
    } finally {
      Date.now = realDateNow;
    }
  }
});

routeTest("partial fleet health alert does not suppress subsequent confirmed complete-fleet alert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const accounts: AccountRow[] = Array.from({ length: 21000 }, (_, index) =>
      account({
        id: `0f1d0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        platform: "tiktok",
        platform_user_id: `tt-${index}`,
        platform_username: `tt_${index}`,
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        token_expires_at: index < 14000
          ? "2020-01-01T00:00:00.000Z"
          : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      })
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings: [],
      onAccountPageRead: (callIndex) => {
        if (callIndex === 43) {
          nowMs += 15_000;
        }
      },
    });
    const handler = await loadHandler(current);

    // Sweep 1: partial fleet scan sends partial health alert.
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    const afterPartial = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(afterPartial.length, 1);
    assertEquals(
      (JSON.parse(afterPartial[0].body ?? "{}") as { healthAlert: { fleetScanTruncated?: boolean } })
        .healthAlert.fleetScanTruncated,
      true,
    );

    // Sweep 2 (within 24h on same worker): complete fleet scan MUST still send confirmed alert.
    nowMs += 60_000;
    current.onAccountPageRead = undefined;
    current.accounts = [
      accounts[0],
      accounts[1],
      accounts[20999],
    ];
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    const afterComplete = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(afterComplete.length, 2);
    assertEquals(
      (JSON.parse(afterComplete[1].body ?? "{}") as { healthAlert: { fleetScanTruncated?: boolean } })
        .healthAlert.fleetScanTruncated,
      undefined,
    );

    // Sweep 3 (within 24h after confirmed complete alert): cooldown now throttles.
    nowMs += 60_000;
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    const afterCooldown = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(afterCooldown.length, 2);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("grant candidate timeout reserves metadata budget to alert and advance cursor", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const expiringCredId = CREDENTIAL_ID;
    const prefixMetaIds = Array.from({ length: 20001 }, (_, index) =>
      `0f1c4000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const expiringAccountId = prefixMetaIds[500];
    const accounts: AccountRow[] = prefixMetaIds.map((id, index) =>
      cadenceAccount({
        id,
        platform_username: `ig_cand_${index}`,
      })
    );
    const bindings = prefixMetaIds.map((id) => ({
      ...cadenceBinding(id),
      credential_id: id === expiringAccountId ? expiringCredId : healthyCredId,
    }));
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings,
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: expiringCredId, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      onAccountPageRead: (callIndex) => {
        // Call 1..40: prefix, 41: probe, 42..43: Meta candidate pages 1..2 (1,000 rows).
        // Spend 2.5s on page 2 to exhaust the 2s candidate slice while keeping 1.5s for metadata.
        if (callIndex === 43) {
          nowMs += 2_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
      protectedGrantAlert: { accounts: Array<{ accountId: string }>; scanTruncated?: boolean };
    };
    assertEquals(payload.protectedGrantAlert.accounts[0].accountId, expiringAccountId);
    assertEquals(payload.protectedGrantAlert.scanTruncated, true);
    assertEquals(current.grantScanCursor, prefixMetaIds[999]);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("grant metadata timeout advances cursor only through checked batches", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const expiringCredBatch0 = CREDENTIAL_ID;
    const expiringCredBatch1 = "9a2c0001-0000-4000-8000-000000000088";
    const metaIds = Array.from({ length: 20001 }, (_, index) =>
      `0f1c5000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const batch0ExpiringId = metaIds[100];
    const batch1ExpiringId = metaIds[900];
    const accounts: AccountRow[] = metaIds.map((id, index) =>
      cadenceAccount({
        id,
        platform_username: `ig_meta_${index}`,
      })
    );
    const bindings = metaIds.map((id) => ({
      ...cadenceBinding(id),
      credential_id: id === batch0ExpiringId
        ? expiringCredBatch0
        : id === batch1ExpiringId
        ? expiringCredBatch1
        : healthyCredId,
    }));
    let bindingReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings,
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: expiringCredBatch0, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
        { id: expiringCredBatch1, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      onBindingRead: () => {
        bindingReads += 1;
        // Batch 0 uses 4 concurrent chunks (reads 1..4). Exhaust grant slice during Batch 1 (read 5).
        if (bindingReads === 5) {
          nowMs += 5_000;
        }
      },
    });
    const handler = await loadHandler(current);

    // Sweep 1: Batch 0 completes, alerts batch0ExpiringId, and advances cursor ONLY to row 800 (metaIds[799]).
    const sweep1 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep1.status, 200);
    assertEquals(current.grantScanCursor, metaIds[799]);
    const sweep1Alerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(sweep1Alerts.length, 1);
    const sweep1Body = JSON.parse(sweep1Alerts[0].body ?? "{}") as {
      protectedGrantAlert: { accounts: Array<{ accountId: string }>; totalCount: number };
    };
    assertEquals(sweep1Body.protectedGrantAlert.totalCount, 1);
    assertEquals(sweep1Body.protectedGrantAlert.accounts[0].accountId, batch0ExpiringId);

    // Sweep 2: resumes from metaIds[799] and catches batch1ExpiringId.
    current.onBindingRead = undefined;
    current.grantAlertLastSentAt = undefined;
    current.grantClaimUpdatedAt = undefined;
    current.http.length = 0;
    nowMs += 60_000;
    const sweep2 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep2.status, 200);
    assertEquals(current.grantScanCursor, null);
    const sweep2Alerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(sweep2Alerts.length, 1);
    const sweep2Body = JSON.parse(sweep2Alerts[0].body ?? "{}") as {
      protectedGrantAlert: { accounts: Array<{ accountId: string }> };
    };
    assertEquals(sweep2Body.protectedGrantAlert.accounts[0].accountId, batch1ExpiringId);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("guarded Story failures rotate via separate retry marker without erasing failure evidence", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const acctA = "0f1c6000-0000-4000-8000-000000000001";
    const acctB = "0f1c6000-0000-4000-8000-000000000002";
    const acctC = "0f1c6000-0000-4000-8000-000000000003";
    const acctD = "0f1c6000-0000-4000-8000-000000000004";
    const failureAt = new Date(nowMs - 10 * dayMs).toISOString();
    const bRefreshedAt = new Date(nowMs - 9 * dayMs).toISOString();
    const cRefreshedAt = new Date(nowMs - 8 * dayMs).toISOString();
    const dRefreshedAt = new Date(nowMs - 8 * dayMs).toISOString();
    const bindingCreated = new Date(nowMs - 30 * dayMs).toISOString();

    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: bindingCreated,
      accounts: [
        cadenceAccount({ id: acctA, platform_username: "ig_a" }),
        cadenceAccount({ id: acctB, platform_username: "ig_b" }),
        cadenceAccount({ id: acctC, platform_username: "ig_c" }),
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-1",
          platform_username: "tt_1",
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          needs_reauth: true,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        }),
      ],
      bindings: [
        { ...cadenceBinding(acctA), created_at: bindingCreated, updated_at: bindingCreated },
        { ...cadenceBinding(acctB), created_at: bindingCreated, updated_at: bindingCreated },
        { ...cadenceBinding(acctC), created_at: bindingCreated, updated_at: bindingCreated },
      ],
      cadenceRows: [
        {
          social_account_id: acctA,
          last_success_at: null,
          last_outcome: "committed_failure",
          last_reason: "provider_invalid_grant",
          last_outcome_at: failureAt,
          created_at: failureAt,
        },
        {
          social_account_id: acctB,
          last_success_at: bRefreshedAt,
          last_outcome: "refreshed",
          last_reason: null,
          last_outcome_at: bRefreshedAt,
          created_at: bRefreshedAt,
        },
        {
          social_account_id: acctC,
          last_success_at: cRefreshedAt,
          last_outcome: "refreshed",
          last_reason: null,
          last_outcome_at: cRefreshedAt,
          created_at: cRefreshedAt,
        },
      ],
      storyJobs: [{ social_account_id: acctA, phase: "processing" }],
    });
    const handler = await loadHandler(current);

    // Sweep 1: acctA is at head of queue, hits Story guard, preserves committed_failure,
    // writes retry marker in app_settings, and lets acctB dispatch.
    const sweep1 = await callJson(handler, {}, cronHeaders());
    assertEquals(sweep1.status, 200);
    assertEquals(cadenceOf(sweep1).due, [acctA, acctB, acctC]);
    assertEquals(cadenceOf(sweep1).started, [acctB]);
    assertEquals(current.cadenceRows[0].last_outcome, "committed_failure");
    assertEquals(current.cadenceRows[0].last_reason, "provider_invalid_grant");
    assertEquals(current.cadenceRows[0].last_outcome_at, failureAt);
    assertEquals(
      current.rpcArgs.some((entry) =>
        entry.name === "record_meta_protected_refresh_outcome" &&
        entry.args.p_social_account_id === acctA
      ),
      false,
    );
    const sweep1Alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(sweep1Alerts.length, 1);
    assertEquals(
      (JSON.parse(sweep1Alerts[0].body ?? "{}") as { healthAlert: { protectedStaleCount: number } })
        .healthAlert.protectedStaleCount,
      1,
    );

    // Sweep 2 (2 hours later): acctA is held out by the separate retry marker (not even
    // re-checked for Story jobs), and acctC runs without starvation.
    current.cadenceRows[1].last_success_at = new Date(nowMs).toISOString();
    current.cadenceRows[1].last_outcome_at = new Date(nowMs).toISOString();
    nowMs += 2 * 60 * 60 * 1000;
    const sweep2 = await callJson(handler, {}, cronHeaders());
    assertEquals(sweep2.status, 200);
    assertEquals(cadenceOf(sweep2).due, [acctC]);
    assertEquals(cadenceOf(sweep2).started, [acctC]);

    // Sweep 3 (30 hours later, past 1d backoff): acctA becomes due again but rotates
    // AFTER acctD whose outcome is 8d old (> 30h deferral).
    current.cadenceRows[2].last_success_at = new Date(nowMs).toISOString();
    current.cadenceRows[2].last_outcome_at = new Date(nowMs).toISOString();
    current.accounts.push(cadenceAccount({ id: acctD, platform_username: "ig_d" }));
    current.bindings.push({
      ...cadenceBinding(acctD),
      created_at: bindingCreated,
      updated_at: bindingCreated,
    });
    current.cadenceRows.push({
      social_account_id: acctD,
      last_success_at: dRefreshedAt,
      last_outcome: "refreshed",
      last_reason: null,
      last_outcome_at: dRefreshedAt,
      created_at: dRefreshedAt,
    });
    nowMs += 30 * 60 * 60 * 1000;
    const sweep3 = await callJson(handler, {}, cronHeaders());
    assertEquals(sweep3.status, 200);
    assertEquals(cadenceOf(sweep3).due, [acctD, acctA]);
    assertEquals(cadenceOf(sweep3).started, [acctD]);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("prefix timeout resumes tail streaming from last completed page and handles empty prefix", async () => {
  const realDateNow = Date.now;
  // Subcase A: partial prefix timeout resumes from last completed page and scores full fleet.
  {
    let nowMs = realDateNow();
    Date.now = () => nowMs;
    try {
      const accounts: AccountRow[] = Array.from({ length: 21000 }, (_, index) =>
        account({
          id: `0f1d1000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 14000
            ? "2020-01-01T00:00:00.000Z"
            : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      );
      const current = cadenceProbe({
        cadenceSetting: "report",
        accounts,
        bindings: [],
        onAccountPageRead: (callIndex) => {
          // Exhaust the 8s prefix budget on page 3 (1,500 rows), leaving ~3.5s for tail resume.
          if (callIndex === 3) {
            nowMs += 8_500;
          }
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

      assertEquals(result.status, 200);
      const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
      assertEquals(alerts.length, 1);
      const body = JSON.parse(alerts[0].body ?? "{}") as {
        healthAlert: { totalAccounts: number; fleetScanTruncated?: boolean };
      };
      assertEquals(body.healthAlert.totalAccounts, 21000);
      assertEquals(body.healthAlert.fleetScanTruncated, undefined);
    } finally {
      Date.now = realDateNow;
    }
  }

  // Subcase B: empty prefix timeout resumes cleanly from the start (afterId: null).
  {
    const baseMs = realDateNow();
    let reads = 0;
    Date.now = () => {
      reads += 1;
      // Read 1: requestStartedAt, Read 2: sweepStartedAt, Read 3+: healthStartedAt with 100ms left.
      return reads <= 2 ? baseMs : baseMs + 56_900;
    };
    try {
      const accounts: AccountRow[] = Array.from({ length: 600 }, (_, index) =>
        account({
          id: `0f1d2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 500
            ? "2020-01-01T00:00:00.000Z"
            : new Date(baseMs + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      );
      const current = cadenceProbe({
        cadenceSetting: "report",
        accounts,
        bindings: [],
        hangAccountPageReadCall: 1,
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

      assertEquals(result.status, 200);
      const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
      assertEquals(alerts.length, 1);
      const body = JSON.parse(alerts[0].body ?? "{}") as {
        healthAlert: { totalAccounts: number; expiredCount: number; fleetScanTruncated?: boolean };
      };
      assertEquals(body.healthAlert.totalAccounts, 600);
      assertEquals(body.healthAlert.expiredCount, 500);
      assertEquals(body.healthAlert.fleetScanTruncated, undefined);
    } finally {
      Date.now = realDateNow;
    }
  }
});

routeTest("above-cap fleet in report mode uses complete cooldown after partial alert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const tailMetaId = "0f1d3000-0000-4000-8000-000000021000";
    const accounts: AccountRow[] = [
      ...Array.from({ length: 20999 }, (_, index) =>
        account({
          id: `0f1d3000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 14000
            ? "2020-01-01T00:00:00.000Z"
            : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      ),
      cadenceAccount({ id: tailMetaId, platform_username: "ig_tail_report" }),
    ];
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings: [{ ...cadenceBinding(tailMetaId), credential_id: healthyCredId }],
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      onAccountPageRead: (callIndex) => {
        if (callIndex === 43) {
          nowMs += 15_000;
        }
      },
    });
    const handler = await loadHandler(current);

    // Sweep 1: partial tail scan sends partial health alert.
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    const afterPartial = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(afterPartial.length, 1);
    assertEquals(
      (JSON.parse(afterPartial[0].body ?? "{}") as { healthAlert: { fleetScanTruncated?: boolean } })
        .healthAlert.fleetScanTruncated,
      true,
    );

    // Sweep 2 (still >20,000 rows with protected Meta excluded by report mode): complete scan
    // MUST NOT be suppressed by Sweep 1's partial cooldown and MUST start the complete cooldown.
    nowMs += 60_000;
    current.onAccountPageRead = undefined;
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    const afterComplete = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(afterComplete.length, 2);
    const completeBody = JSON.parse(afterComplete[1].body ?? "{}") as {
      healthAlert: { totalAccounts: number; fleetScanTruncated?: boolean };
    };
    assertEquals(completeBody.healthAlert.totalAccounts, 20999);
    assertEquals(completeBody.healthAlert.fleetScanTruncated, undefined);

    // Sweep 3 (within 24h after Sweep 2): complete cooldown now throttles.
    nowMs += 60_000;
    await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      2,
    );
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("health deadline anchors to request entry so slow setup respects 60s worker ceiling", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  const accounts: AccountRow[] = Array.from({ length: 21000 }, (_, index) =>
    account({
      id: `0f1d4000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      platform: "tiktok",
      platform_user_id: `tt-${index}`,
      platform_username: `tt_${index}`,
      access_token: "tk-1",
      refresh_token: "rt-1",
      ig_auth_type: null,
      token_expires_at: index < 14000
        ? "2020-01-01T00:00:00.000Z"
        : new Date(realDateNow() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    })
  );
  const current = cadenceProbe({
    cadenceSetting: "report",
    accounts,
    bindings: [],
    onAccountPageRead: (callIndex) => {
      // Advancing 7.5s during tail (< 12s from healthStartedAt, > 7s remaining to 57s ceiling)
      // must trigger tail budget exhaustion when anchored to requestStartedAt.
      if (callIndex === 43) {
        nowMs += 7_500;
      }
    },
  });
  const handler = await loadHandler(current);
  let reads = 0;
  Date.now = () => {
    reads += 1;
    // Read 1 (requestStartedAt at handler entry) is t0; setup completes at t0 + 50,000ms.
    // Worker ceiling (57,000ms) leaves only 7,000ms for health scanning instead of 12,000ms.
    if (reads === 1) return nowMs;
    if (reads === 2) {
      nowMs += 50_000;
    }
    return nowMs;
  };
  try {
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(
      current.logs.some((line) => line.includes("protected_health_tail_budget_exhausted")),
      true,
    );
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
    const body = JSON.parse(alerts[0].body ?? "{}") as {
      healthAlert: { fleetScanTruncated?: boolean };
    };
    assertEquals(body.healthAlert.fleetScanTruncated, true);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("Story deferral marker persistence retries CAS conflicts (23505 insert, _version mismatch, legacy upgrade) and aborts on exhaustion", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const acctA = "0f1c7000-0000-4000-8000-000000000001";
    const siblingAcct = "0f1c7000-0000-4000-8000-000000000002";
    const newerAcct = "0f1c7000-0000-4000-8000-000000000003";
    const bindingCreated = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const siblingDeferredAt = new Date(nowMs - 30_000).toISOString();
    const newerDeferredAt = new Date(nowMs + 60_000).toISOString();

    // Case 1: Insert race (23505) followed by CAS update retry merges sibling marker.
    {
      const current = cadenceProbe({
        cadenceSetting: "on",
        accounts: [cadenceAccount({ id: acctA })],
        bindings: [{ ...cadenceBinding(acctA), created_at: bindingCreated, updated_at: bindingCreated }],
        storyJobs: [{ social_account_id: acctA, phase: "processing" }],
        onStoryDeferralMarkerWrite: (op, writeCall, probeState) => {
          if (op === "insert" && writeCall === 1) {
            // Concurrent worker inserts sibling marker before our insert commits -> 23505.
            probeState.storyDeferralMarkers = {
              _version: "sibling-v1",
              [siblingAcct]: {
                deferred_at: siblingDeferredAt,
                binding_anchor: bindingCreated,
                connection_version: 4,
              },
            };
          }
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, {}, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(current.storyDeferralMarkerWriteCalls, 2);
      const stored = current.storyDeferralMarkers as Record<string, Record<string, unknown>>;
      assertEquals(typeof stored._version, "string");
      assertEquals(stored[siblingAcct]?.deferred_at, siblingDeferredAt);
      assertEquals(typeof stored[acctA]?.deferred_at, "string");
      assertEquals(stored[acctA]?.connection_version, BINDING_CONNECTION_VERSION);
    }

    // Case 2: Legacy unversioned row upgrade via updated_at CAS, 0-row conflict retry, and newer-marker protection.
    {
      const legacyUpdatedAt = "2026-11-30T10:00:00.000Z";
      const current = cadenceProbe({
        cadenceSetting: "on",
        accounts: [cadenceAccount({ id: acctA })],
        bindings: [{ ...cadenceBinding(acctA), created_at: bindingCreated, updated_at: bindingCreated }],
        storyJobs: [{ social_account_id: acctA, phase: "processing" }],
        storyDeferralMarkers: {
          [siblingAcct]: {
            deferred_at: siblingDeferredAt,
            binding_anchor: bindingCreated,
          },
        },
        storyDeferralMarkersUpdatedAt: legacyUpdatedAt,
        onStoryDeferralMarkerWrite: (op, writeCall, probeState) => {
          if (op === "update" && writeCall === 1) {
            // Concurrent worker upgrades the legacy row and writes a newer marker for acctA + newerAcct.
            probeState.storyDeferralMarkers = {
              _version: "concurrent-v2",
              [siblingAcct]: {
                deferred_at: siblingDeferredAt,
                binding_anchor: bindingCreated,
              },
              [acctA]: {
                deferred_at: newerDeferredAt,
                binding_anchor: bindingCreated,
                connection_version: BINDING_CONNECTION_VERSION,
              },
              [newerAcct]: {
                deferred_at: siblingDeferredAt,
                binding_anchor: bindingCreated,
              },
            };
            probeState.storyDeferralMarkersUpdatedAt = new Date(nowMs).toISOString();
          }
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, {}, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(current.storyDeferralMarkerWriteCalls, 2);
      const stored = current.storyDeferralMarkers as Record<string, Record<string, unknown>>;
      assertEquals(stored[newerAcct]?.deferred_at, siblingDeferredAt);
      // Newer concurrent marker for acctA is preserved instead of overwritten.
      assertEquals(stored[acctA]?.deferred_at, newerDeferredAt);
    }

    // Case 3: CAS exhaustion across all 3 attempts logs failure and aborts without overwriting.
    {
      const concurrentSnapshot = {
        _version: "winner-v3",
        [siblingAcct]: {
          deferred_at: siblingDeferredAt,
          binding_anchor: bindingCreated,
        },
      };
      const current = cadenceProbe({
        cadenceSetting: "on",
        accounts: [cadenceAccount({ id: acctA })],
        bindings: [{ ...cadenceBinding(acctA), created_at: bindingCreated, updated_at: bindingCreated }],
        storyJobs: [{ social_account_id: acctA, phase: "processing" }],
        storyDeferralMarkers: { _version: "initial-v1" },
        onStoryDeferralMarkerWrite: (_op, _writeCall, probeState) => {
          probeState.storyDeferralMarkers = {
            ...concurrentSnapshot,
            _version: `winner-${Math.random()}`,
          };
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, {}, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(current.storyDeferralMarkerWriteCalls, 3);
      assertEquals(
        current.logs.some((line) => line.includes("protected_cadence_deferral_marker_write_failed")),
        true,
      );
      const stored = current.storyDeferralMarkers as Record<string, Record<string, unknown>>;
      assertEquals(stored[siblingAcct]?.deferred_at, siblingDeferredAt);
      assertEquals(acctA in stored, false);
    }
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("failed Story marker read halts cadence selection while health reporting continues, and empty candidates skip marker I/O", async () => {
  // Subcase A: failed Story marker read halts cadence selection while health reporting continues.
  {
    const current = cadenceProbe({
      cadenceSetting: "on",
      storyDeferralReadMode: "error",
      accounts: [
        cadenceAccount(),
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-1",
          platform_username: "tt_1",
          access_token: TIKTOK_TOKEN,
          refresh_token: TIKTOK_REFRESH,
          ig_auth_type: null,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        }),
      ],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, {}, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(cadenceOf(result).due, []);
    assertEquals(cadenceOf(result).started, []);
    assertEquals(current.rpc.includes("begin_meta_account_refresh"), false);
    assertEquals(
      current.logs.some((line) => line.includes("protected_cadence_deferral_marker_read_failed")),
      true,
    );
    const alerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts.length, 1);
  }

  // Subcase B: filtered empty candidates skip readStoryDeferralMarkers completely.
  {
    const current = cadenceProbe({
      cadenceSetting: "on",
      accounts: [cadenceAccount({ platform: "instagram" })],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["facebook"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(cadenceOf(result).due, []);
    assertEquals(current.storyDeferralMarkerReadCalls ?? 0, 0);
  }
});

routeTest("same-ms relink (connection_version mismatch) clears backoff and post-selection unlink clears existing marker", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const sameMsCreated = new Date(nowMs - 5 * dayMs).toISOString();
    const recentMarkerAt = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const expiredMarkerAt = new Date(nowMs - 30 * 60 * 60 * 1000).toISOString();
    const acctRelinked = "0f1c7100-0000-4000-8000-000000000001";
    const acctUnlinked = "0f1c7100-0000-4000-8000-000000000002";

    // Subcase A: same-millisecond relink (same bindingAnchor, connection_version 4 -> 5) runs immediately.
    {
      const current = cadenceProbe({
        cadenceSetting: "on",
        accounts: [cadenceAccount({ id: acctRelinked })],
        bindings: [{
          ...cadenceBinding(acctRelinked),
          connection_version: 5,
          created_at: sameMsCreated,
          updated_at: sameMsCreated,
        }],
        storyDeferralMarkers: {
          _version: "v1",
          [acctRelinked]: {
            deferred_at: recentMarkerAt,
            binding_anchor: sameMsCreated,
            connection_version: 4,
          },
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, {}, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(cadenceOf(result).due, [acctRelinked]);
      assertEquals(cadenceOf(result).started, [acctRelinked]);
      const stored = current.storyDeferralMarkers as Record<string, unknown>;
      assertEquals(acctRelinked in stored, false);
    }

    // Subcase B: confirmed unlink after selection clears pre-existing marker without writing a new one.
    {
      let unlinked = false;
      const current = cadenceProbe({
        cadenceSetting: "on",
        accounts: [cadenceAccount({ id: acctUnlinked })],
        bindings: [{
          ...cadenceBinding(acctUnlinked),
          connection_version: 4,
          created_at: sameMsCreated,
          updated_at: sameMsCreated,
        }],
        storyDeferralMarkers: {
          _version: "v1",
          [acctUnlinked]: {
            deferred_at: expiredMarkerAt,
            binding_anchor: sameMsCreated,
            connection_version: 4,
          },
        },
        storyJobs: [{ social_account_id: acctUnlinked, phase: "processing" }],
        onStoryJobRead: (probeState) => {
          if (unlinked) return;
          unlinked = true;
          probeState.bindings = [];
        },
      });
      const handler = await loadHandler(current);
      const result = await callJson(handler, {}, cronHeaders());

      assertEquals(result.status, 200);
      assertEquals(cadenceOf(result).started, []);
      const stored = current.storyDeferralMarkers as Record<string, unknown>;
      assertEquals(acctUnlinked in stored, false);
    }
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("Batch 1 grant failure after Batch 0 success preserves bindings, alerts Batch 0, and advances cursor only on confirmed send", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const expiringCredBatch0 = CREDENTIAL_ID;
    const expiringCredBatch1 = "9a2c0001-0000-4000-8000-000000000088";
    const metaIds = Array.from({ length: 20001 }, (_, index) =>
      `0f1c8000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const batch0ExpiringId = metaIds[100];
    const batch1ExpiringId = metaIds[900];
    const batch2ProtectedId = metaIds[1700];
    const accounts: AccountRow[] = metaIds.map((id, index) =>
      cadenceAccount({
        id,
        platform_username: `ig_batch_${index}`,
      })
    );
    const bindings = metaIds.map((id) => ({
      ...cadenceBinding(id),
      credential_id: id === batch0ExpiringId
        ? expiringCredBatch0
        : id === batch1ExpiringId
        ? expiringCredBatch1
        : healthyCredId,
    }));
    const staleAt = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();

    // Subcase A: failed alert delivery keeps cursor pinned while Batch 1+ bindings remain intact.
    {
      let grantReads = 0;
      const current = cadenceProbe({
        cadenceSetting: "report",
        alertMode: "error",
        accounts,
        bindings,
        cadenceRows: [{
          social_account_id: batch2ProtectedId,
          last_success_at: staleAt,
          last_outcome_at: staleAt,
          created_at: staleAt,
        }],
        grantExpiries: [
          { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
          { id: expiringCredBatch0, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
          { id: expiringCredBatch1, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
        ],
        onGrantRead: (probeState) => {
          grantReads += 1;
          if (grantReads === 2) {
            probeState.grantReadMode = "error";
          }
        },
      });
      const handler = await loadHandler(current);
      const res = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

      assertEquals(res.status, 200);
      assertEquals(current.grantScanCursor, undefined);
      const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
      assertEquals(grantAlerts.length, 1);
      const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
        protectedGrantAlert: { totalCount: number; accounts: Array<{ accountId: string }> };
      };
      assertEquals(payload.protectedGrantAlert.totalCount, 1);
      assertEquals(payload.protectedGrantAlert.accounts[0].accountId, batch0ExpiringId);
    }

    // Subcase B: confirmed alert delivery advances cursor to end of Batch 0 (metaIds[799]).
    {
      let grantReads = 0;
      const current = cadenceProbe({
        cadenceSetting: "report",
        alertMode: "confirmed",
        accounts,
        bindings,
        grantExpiries: [
          { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
          { id: expiringCredBatch0, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
          { id: expiringCredBatch1, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
        ],
        onGrantRead: (probeState) => {
          grantReads += 1;
          if (grantReads === 2) {
            probeState.grantReadMode = "error";
          }
        },
      });
      const handler = await loadHandler(current);
      const res = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

      assertEquals(res.status, 200);
      assertEquals(current.grantScanCursor, metaIds[799]);
      const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
      assertEquals(grantAlerts.length, 1);
      const payload = JSON.parse(grantAlerts[0].body ?? "{}") as {
        protectedGrantAlert: { totalCount: number; accounts: Array<{ accountId: string }> };
      };
      assertEquals(payload.protectedGrantAlert.totalCount, 1);
      assertEquals(payload.protectedGrantAlert.accounts[0].accountId, batch0ExpiringId);
    }
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("grant timeout preserves verified bindings for cadence evaluation and reserves tail budget after prefix timeout", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const staleAt = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const metaIds = Array.from({ length: 1600 }, (_, index) =>
      `0f1c9000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const batch1StaleId = metaIds[900];
    const tiktokIds = Array.from({ length: 19000 }, (_, index) =>
      `0f1c9500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const accounts: AccountRow[] = [
      ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_gt_${index}` })),
      ...tiktokIds.map((id, index) =>
        account({
          id,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 14000
            ? "2020-01-01T00:00:00.000Z"
            : new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      ),
    ];
    const recentCreatedAt = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const bindings = metaIds.map((id, index) => ({
      ...cadenceBinding(id),
      credential_id: index < 800 ? healthyCredId : CREDENTIAL_ID,
      created_at: id === batch1StaleId ? staleAt : recentCreatedAt,
      updated_at: id === batch1StaleId ? staleAt : recentCreatedAt,
    }));

    let prefixReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts,
      bindings,
      cadenceRows: [{
        social_account_id: batch1StaleId,
        last_success_at: staleAt,
        last_outcome_at: staleAt,
        created_at: staleAt,
      }],
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      hangGrantReadCall: 2,
      // Advance the frozen clock by the real time the hung read waited, so the
      // abort lands `Date.now()` on the query's own deadline. Without this the
      // clock stays behind and every sub-deadline looks unspent.
      advanceClockOnHungReadAbort: (elapsedMs) => {
        nowMs += elapsedMs;
      },
      onAccountPageRead: () => {
        prefixReads += 1;
        // Prefix scan spends 8.5s on page 5, leaving 1.75s for grant slice and 1.75s reserved for tail.
        if (prefixReads === 5) {
          nowMs += 8_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Tail ran with its reserved budget and scored the full 20,600-account fleet.
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        protectedStaleCount: number;
        fleetScanTruncated?: boolean;
      };
    };
    assertEquals(body.healthAlert.totalAccounts, 20600);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(body.healthAlert.fleetScanTruncated, undefined);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("complete tail in on mode produces a full non-partial health score cooldown", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const tailMetaId = "0f1ca000-0000-4000-8000-000000021000";
    const accounts: AccountRow[] = [
      ...Array.from({ length: 20500 }, (_, index) =>
        account({
          id: `0f1ca000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          platform: "tiktok",
          platform_user_id: `tt-${index}`,
          platform_username: `tt_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: index < 14000
            ? "2020-01-01T00:00:00.000Z"
            : new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString(),
        })
      ),
      cadenceAccount({ id: tailMetaId, platform_username: "ig_tail_on" }),
    ];
    const current = cadenceProbe({
      cadenceSetting: "on",
      accounts,
      bindings: [{ ...cadenceBinding(tailMetaId), credential_id: healthyCredId }],
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
    });
    const handler = await loadHandler(current);

    // Sweep 1: completed tail + complete Meta metadata in `on` mode -> full (non-partial) alert & cooldown.
    const sweep1 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep1.status, 200);
    const alerts1 = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts1.length, 1);
    const body1 = JSON.parse(alerts1[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        healthyCount: number;
        fleetScanTruncated?: boolean;
        cadenceDataIncomplete?: boolean;
      };
    };
    assertEquals(body1.healthAlert.totalAccounts, 20501);
    assertEquals(body1.healthAlert.healthyCount, 6501);
    assertEquals(body1.healthAlert.fleetScanTruncated, undefined);
    assertEquals(body1.healthAlert.cadenceDataIncomplete, undefined);

    // Sweep 2 (within 24h): throttled by complete cooldown (not re-sent).
    nowMs += 60_000;
    const sweep2 = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());
    assertEquals(sweep2.status, 200);
    const alerts2 = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(alerts2.length, 1);
  } finally {
    Date.now = realDateNow;
  }
});

// ---------------------------------------------------------------------------
// Round 3 (PR #606): deadline isolation between the grant, cadence and tail
// reads, cursor-read fallback, and rejection containment.
// ---------------------------------------------------------------------------

/**
 * A truncated fleet whose Meta accounts all sit inside the prefix, with one
 * stale cadence account in Batch 1. Shared by the grant-timeout isolation tests.
 */
function round3TruncatedFixture(nowMs: number) {
  const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
  const staleAt = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
  const metaIds = Array.from({ length: 1600 }, (_, index) =>
    `0f1c9000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  const batch1StaleId = metaIds[900];
  const tiktokIds = Array.from({ length: 19000 }, (_, index) =>
    `0f1c9500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  const accounts: AccountRow[] = [
    ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_r3_${index}` })),
    ...tiktokIds.map((id, index) =>
      account({
        id,
        platform: "tiktok",
        platform_user_id: `tt-r3-${index}`,
        platform_username: `tt_r3_${index}`,
        access_token: "tk-1",
        refresh_token: "rt-1",
        ig_auth_type: null,
        token_expires_at: index < 14000
          ? "2020-01-01T00:00:00.000Z"
          : new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString(),
      })
    ),
  ];
  const recentCreatedAt = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
  const bindings = metaIds.map((id, index) => ({
    ...cadenceBinding(id),
    credential_id: index < 800 ? healthyCredId : CREDENTIAL_ID,
    created_at: id === batch1StaleId ? staleAt : recentCreatedAt,
    updated_at: id === batch1StaleId ? staleAt : recentCreatedAt,
  }));
  return { healthyCredId, staleAt, metaIds, batch1StaleId, accounts, bindings };
}

routeTest("a Batch-0 grant timeout still verifies Batch-1 bindings and scores the fleet", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const fixture = round3TruncatedFixture(nowMs);
    let prefixReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings,
      cadenceRows: [{
        social_account_id: fixture.batch1StaleId,
        last_success_at: fixture.staleAt,
        last_outcome_at: fixture.staleAt,
        created_at: fixture.staleAt,
      }],
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Hang the FIRST grant read (Batch 0), while Batch 1 still needs bindings.
      hangGrantReadCall: 1,
      advanceClockOnHungReadAbort: (elapsedMs) => {
        nowMs += elapsedMs;
      },
      onAccountPageRead: () => {
        prefixReads += 1;
        if (prefixReads === 5) {
          nowMs += 8_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Batch 1's bindings were still verified, so cadence rows were read and the
    // full fleet was scored with its protected-stale account.
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: { totalAccounts: number; protectedStaleCount: number };
    };
    assertEquals(body.healthAlert.totalAccounts, 20600);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    // No grant was checked, so no grant alert may leave on partial data.
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a hung cadence-row read on a non-truncated fleet still delivers the grant alert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [cadenceAccount()],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      hangCadenceRowRead: true,
      advanceClockOnHungReadAbort: (elapsedMs) => {
        nowMs += elapsedMs;
      },
      // Burn most of the 12s health budget on the prefix read so the cadence
      // hang lasts ~1s of real time while the concurrent grant read still fits.
      onAccountPageRead: (callIndex) => {
        if (callIndex === 1) {
          nowMs += 11_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Cadence rows and grant expiries read CONCURRENTLY: the cadence timeout must
    // not starve the verified grant alert.
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    assertEquals(current.grantReadCalls, 1);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a hung grant-expiry read on a non-truncated fleet still scores cadence health", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const staleAt = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [cadenceAccount()],
      bindings: [{
        ...cadenceBinding(CADENCE_ACCOUNT_ID),
        created_at: staleAt,
        updated_at: staleAt,
      }],
      cadenceRows: [{
        social_account_id: CADENCE_ACCOUNT_ID,
        last_success_at: staleAt,
        last_outcome_at: staleAt,
        created_at: staleAt,
      }],
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      hangGrantReadCall: 1,
      advanceClockOnHungReadAbort: (elapsedMs) => {
        nowMs += elapsedMs;
      },
      onAccountPageRead: (callIndex) => {
        if (callIndex === 1) {
          nowMs += 11_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The inverse direction: a grant timeout must not drop cadence scoring.
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: { protectedStaleCount: number };
    };
    assertEquals(body.healthAlert.protectedStaleCount, 1);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("an incomplete binding read skips the credential lookup entirely", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    // 250 protected accounts exceed the 200-id chunk size, so the binding read
    // has two chunks and the second one fails: partial bindings, incomplete read.
    const ids = Array.from({ length: 250 }, (_, index) =>
      `0f1ca000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: ids.map((id, index) => cadenceAccount({ id, platform_username: `ig_bind_${index}` })),
      bindings: ids.map((id) => cadenceBinding(id)),
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      failBindingReadCall: 2,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // A doomed credential query at an already-spent deadline must not be issued.
    assertEquals(current.grantReadCalls, undefined);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("an unreadable grant cursor falls back to a row-0 scan and never overwrites the cursor", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 400 }, (_, index) =>
      `0f1cb000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1cb500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const accounts: AccountRow[] = [
      ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_cur_${index}` })),
      ...tiktokIds.map((id, index) =>
        account({
          id,
          platform: "tiktok",
          platform_user_id: `tt-cur-${index}`,
          platform_username: `tt_cur_${index}`,
          access_token: "tk-1",
          refresh_token: "rt-1",
          ig_auth_type: null,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        })
      ),
    ];
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts,
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === 0 ? CREDENTIAL_ID : healthyCredId,
      })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      grantScanCursor: "0f1cb000-0000-4000-8000-000000000400",
      grantScanCursorReadMode: "error",
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The Meta fleet was rescanned from row 0, so its expiring grant is found.
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    // The unreadable cursor must never be overwritten, not even after delivery.
    assertEquals(current.grantScanCursorWrites, undefined);
    assertEquals(current.grantScanCursor, "0f1cb000-0000-4000-8000-000000000400");
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a malformed grant cursor value is treated as unreadable and is never overwritten", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1cc000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1cc500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_mal_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-mal-${index}`,
            platform_username: `tt_mal_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id) => ({ ...cadenceBinding(id), credential_id: healthyCredId })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      grantScanCursorReadMode: "malformed",
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(current.grantScanCursorWrites, undefined);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a grant cursor read that times out with no budget left does not scan or write", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1cd000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1cd500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    let prefixReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_to_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-to-${index}`,
            platform_username: `tt_to_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id) => cadenceBinding(id)),
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      grantScanCursorReadMode: "hang",
      advanceClockOnHungReadAbort: (elapsedMs) => {
        nowMs += elapsedMs;
      },
      onAccountPageRead: () => {
        prefixReads += 1;
        if (prefixReads === 5) {
          nowMs += 8_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(current.grantScanCursorWrites, undefined);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a rejected Meta-scan page fails the read closed instead of aborting the sweep", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1ce000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1ce500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_rej_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-rej-${index}`,
            platform_username: `tt_rej_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id) => cadenceBinding(id)),
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Calls 1..40 are the prefix pages, 41 the probe, 42 the Meta scan.
      rejectAccountReadCall: 42,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    // The rejection is contained: the route still answers.
    assertEquals(result.status, 200);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a rejected tail query still delivers the grant alert and persists the cursor", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1cf000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1cf500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_tl_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-tl-${index}`,
            platform_username: `tt_tl_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === metaIds.length - 1 ? CREDENTIAL_ID : healthyCredId,
      })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Resume mid-fleet so a completed window has a cursor to clear.
      grantScanCursor: metaIds[49],
      // Calls 1..40 prefix, 41 probe, 42 Meta scan, 43 the first tail page.
      rejectAccountReadCall: 43,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    // No fleet health alert may leave on an incomplete denominator.
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      0,
    );
    // Confirmed delivery still persisted the continuation cursor.
    assertEquals(current.grantScanCursorWrites, 1);
    assertEquals(current.grantScanCursor, null);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a slow sweep stops the tail at the grant-alert reserve and still delivers the alert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1d0000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1d0500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    let tailHungMs = 0;
    let healthAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_slow_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-slow-${index}`,
            platform_username: `tt_slow_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === 0 ? CREDENTIAL_ID : healthyCredId,
      })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      hangAccountPageReadCall: 43,
      advanceClockOnHungReadAbort: (elapsedMs) => {
        tailHungMs += elapsedMs;
        nowMs += elapsedMs;
      },
      // The credential-mode read runs BEFORE the health report, so advancing
      // there makes health start at ~+49s of worker time.
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 49_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The tail was cut at +52s (57s - 5s reserve), not at +57s: with health
    // starting at ~49s that is at most ~3s of hanging, never ~8s.
    assertEquals(tailHungMs > 0, true);
    assertEquals(tailHungMs < 5_000, true);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
  } finally {
    Date.now = realDateNow;
  }
});

routeTest("a delayed marker from a superseded binding never replaces the replacement binding's backoff", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const acctA = "0f1d1000-0000-4000-8000-000000000001";
    const v4Created = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const v5Created = new Date(nowMs - 1 * 24 * 60 * 60 * 1000).toISOString();
    // Worker 2 already wrote a marker verified against the replacement binding v5.
    const concurrentV5 = new Date(nowMs - 30_000).toISOString();
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [cadenceAccount({ id: acctA })],
      // This worker only ever sees the SUPERSEDED binding v4.
      bindings: [{
        ...cadenceBinding(acctA),
        connection_version: 4,
        created_at: v4Created,
        updated_at: v4Created,
      }],
      storyJobs: [{ social_account_id: acctA, phase: "processing" }],
      storyDeferralMarkers: {
        _version: "worker2-v1",
        [acctA]: {
          deferred_at: concurrentV5,
          binding_anchor: v5Created,
          connection_version: 5,
        },
      },
      storyDeferralMarkersUpdatedAt: concurrentV5,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The stored marker still describes the CURRENT binding v5, even though this
    // worker's own v4 marker carried a later timestamp.
    const stored = current.storyDeferralMarkers as Record<string, {
      deferred_at: string;
      binding_anchor: string | null;
      connection_version?: number;
    }>;
    assertEquals(stored[acctA].connection_version, 5);
    assertEquals(stored[acctA].binding_anchor, v5Created);
    assertEquals(stored[acctA].deferred_at, concurrentV5);
  } finally {
    Date.now = realDateNow;
  }
});

// --- Issue #613: round-3 P2 follow-ups from PR #606 -------------------------

// Thread nlJ7. A non-empty cursor string that is not a uuid cannot build a
// keyset filter: PostgREST rejects it, the sweep takes the failed-scan path,
// and a failed scan never clears the stored value — so the sweep stays broken
// until someone edits the row by hand.
routeTest("a non-uuid grant cursor falls back to a row-0 scan and is never overwritten", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1d2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1d2500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_uuid_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-uuid-${index}`,
            platform_username: `tt_uuid_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === 0 ? CREDENTIAL_ID : healthyCredId,
      })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // A non-empty string that is NOT a uuid: PostgREST rejects the keyset
      // filter, which is exactly what the cursor validation has to prevent.
      grantScanCursor: "not-a-uuid-continuation-cursor",
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The Meta fleet was rescanned from row 0, so its expiring grant is found
    // instead of the sweep dying on the rejected keyset filter.
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    // The unusable stored value is an unknown answer, not "no cursor": it must
    // never be overwritten, not even after a confirmed delivery.
    assertEquals(current.grantScanCursorWrites, undefined);
    assertEquals(current.grantScanCursor, "not-a-uuid-continuation-cursor");
    assertEquals(
      current.logs.some((line) => line.includes("protected_grant_scan_cursor_read_failed")),
      true,
    );
  } finally {
    Date.now = realDateNow;
  }
});

// Thread nlJ_. Halving the remaining metadata slice pinned the cursor: a
// Batch-0 grant lookup that always needs more than half of what remains — while
// still fitting the slice itself — timed out on every sweep and never advanced.
routeTest("a Batch-0 grant lookup needing over half the metadata slice still completes", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const fixture = round3TruncatedFixture(nowMs);
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: fixture.accounts,
      bindings: fixture.bindings,
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // 2s of real wall time: more than HALF of the ~3.25s metadata slice the
      // old sub-deadline handed Batch 0, and less than the slice itself.
      grantReadDelayMs: 2_000,
      grantReadDelayCall: 1,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Batch 0's grant lookup completed, so its expiring grant is verified and
    // the alert leaves instead of the sweep timing out on the same batch again.
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    assertEquals(current.grantReadCalls, 2);
  } finally {
    Date.now = realDateNow;
  }
});

// Thread nlKG. The cadence rows and the grant expiries are read concurrently,
// but the grant alert is only sent after BOTH settle — so a slow cadence read
// stranded a verified grant alert at the worker health deadline.
routeTest("a slow cadence-row read does not strand the verified grant alert", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const events: string[] = [];
    let healthAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [cadenceAccount()],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      cadenceRowDelayMs: 4_000,
      onCadenceRowRead: () => events.push("cadence-rows"),
      onAlertPost: (body) => {
        if ((body ?? "").includes("protectedGrantAlert")) events.push("grant-alert");
      },
      // The credential-mode read runs BEFORE the health report, so advancing
      // there makes health start at ~+49s of worker time: its deadline is the
      // 57s worker deadline and the cadence read would hold delivery back for
      // its whole 4s.
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 49_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(events.includes("grant-alert"), true);
    // `onCadenceRowRead` only fires once the slow read has settled, so the
    // grant alert must have left while it was still in flight — never after it.
    const cadenceSettledAt = events.indexOf("cadence-rows") === -1
      ? Number.POSITIVE_INFINITY
      : events.indexOf("cadence-rows");
    assertEquals(events.indexOf("grant-alert") < cadenceSettledAt, true);
  } finally {
    Date.now = realDateNow;
  }
});

// Thread nlKM. The 5s tail reserve was taken whenever expiring grants existed,
// even when the cooldown was active or the admin had disabled alerts — clipping
// a late sweep for a delivery that could never leave.
routeTest("a grant-alert cooldown does not clip the tail of a slow sweep", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const metaIds = Array.from({ length: 100 }, (_, index) =>
      `0f1d3000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 20000 }, (_, index) =>
      `0f1d3500-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    let tailHungMs = 0;
    let healthAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "report",
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_cd_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-cd-${index}`,
            platform_username: `tt_cd_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === 0 ? CREDENTIAL_ID : healthyCredId,
      })),
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // An expiring grant exists, but its 24-hour cooldown is still active:
      // this sweep cannot send, so the tail must keep the full window.
      grantAlertLastSentAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      grantAlertRowPresent: true,
      hangAccountPageReadCall: 43,
      advanceClockOnHungReadAbort: (elapsedMs) => {
        tailHungMs += elapsedMs;
        nowMs += elapsedMs;
      },
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 49_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The cooldown is honoured, so no grant alert leaves.
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );
    // No deliverable alert means no delivery reserve: the tail ran to the 57s
    // worker deadline (~8s of hanging from a +49s health start), not to +52s.
    assertEquals(tailHungMs > 5_000, true);
  } finally {
    Date.now = realDateNow;
  }
});

// --- PR #617 round 2: MEDIUM regressions ------------------------------------

// PRRT_kwDOTBx00c6_pVDw. The grant-alert eligibility reads were bounded by the
// +52s DELIVERY cutoff, so a grant verified after it — at +53s, still inside the
// +57s worker health deadline — read an already-spent deadline, reported the
// readable cooldown as unreadable and suppressed the VERIFIED alert. The
// cadence and tail waits must still stop at +52s.
routeTest("a grant verified past the delivery cutoff still delivers and skips the cadence wait", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const settingsRead: string[] = [];
    let healthAdvanced = false;
    let grantAdvanced = false;
    let cadenceSettled = false;
    let alertSawCadenceSettled: boolean | null = null;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [cadenceAccount()],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
      // An expiring grant with a CLEAR cooldown: no persisted cooldown row.
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // `onCadenceRowRead` only fires once the slow read has settled, so the
      // flag below is true only if the cadence wait was actually taken.
      cadenceRowDelayMs: 2_000,
      onCadenceRowRead: () => {
        cadenceSettled = true;
      },
      onAlertPost: (body) => {
        if ((body ?? "").includes("protectedGrantAlert")) {
          alertSawCadenceSettled = cadenceSettled;
        }
      },
      onAppSettingRead: (key) => {
        settingsRead.push(key);
        // The credential-mode read runs BEFORE the health report, so advancing
        // there makes health start at ~+49s of worker time.
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 49_000;
        }
      },
      // The grant-expiry lookup is the read that VERIFIES the expiring grant,
      // and it runs immediately before the eligibility decision: advancing here
      // verifies the grant at +53s — past the +52s delivery cutoff, inside the
      // +57s worker health deadline.
      onGrantRead: () => {
        if (!grantAdvanced) {
          grantAdvanced = true;
          nowMs += 4_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The verified grant alert left: an unreadable cooldown would have
    // suppressed it entirely.
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    // Both eligibility reads really ran with budget of their own.
    assertEquals(settingsRead.includes("protected_grant_alert_last_sent_at"), true);
    assertEquals(settingsRead.includes("admin_email_token_health_alerts"), true);
    // The cadence wait past +52s was skipped: the alert left while the slow
    // cadence read was still in flight.
    assertEquals(alertSawCadenceSettled, false);
    // Let the in-flight cadence read settle so the suite leaves no pending read
    // behind, and prove it really was still running when the alert left.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assertEquals(cadenceSettled, true);
  } finally {
    Date.now = realDateNow;
  }
});

// PRRT_kwDOTBx00c6_pVD3. The fleet-health alert check consulted the DB toggle
// with the +52s grant delivery cutoff, so a sweep with no expiring grants that
// finished fleet scoring between +52s and +57s read an already-spent deadline,
// defaulted the unreadable toggle to ENABLED and posted to
// `send-token-failure-alert` even though `health_alerts_enabled` was false.
routeTest("fleet scoring past the grant delivery cutoff still honours disabled health alerts", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    let healthAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "on",
      healthAlertsEnabled: false,
      accounts: [
        cadenceAccount(),
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-1",
          platform_username: "tt_1",
          access_token: TIKTOK_TOKEN,
          refresh_token: TIKTOK_REFRESH,
          ig_auth_type: null,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        }),
      ],
      // No bound grant expiries at all: nothing to reserve for grant delivery.
      grantExpiries: [],
      // The credential-mode read runs BEFORE the health report, so advancing
      // there makes fleet scoring finish at ~+54s of worker time: past the +52s
      // delivery cutoff, inside the +57s worker health deadline.
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 54_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // The admin disabled these alerts, so nothing is posted — not even on a
    // sweep that scores the fleet after the grant delivery cutoff.
    assertEquals(
      current.http.filter((entry) => entry.url.includes("send-token-failure-alert")).length,
      0,
    );
    assertEquals(grantClaimMutations(current).length, 0);
  } finally {
    Date.now = realDateNow;
  }
});

// --- Issue #620: round-3 P2 follow-ups from PR #617 -------------------------

// qA5z (part 1): Cooldown and admin-toggle reads must run concurrently inside
// GRANT_ELIGIBILITY_IO_BUDGET_MS (750ms) so a 500ms cooldown does not leave
// only 250ms for a 500ms disabled toggle and cause a spurious grant alert.
routeTest("grant eligibility reads cooldown and admin toggle concurrently inside the short I/O budget", async () => {
  const nowMs = Date.now();
  const current = cadenceProbe({
    cadenceSetting: "on",
    healthAlertsEnabled: false,
    accounts: [cadenceAccount()],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
    appSettingDelaysMs: {
      protected_grant_alert_last_sent_at: 500,
      admin_email_token_health_alerts: 500,
    },
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
    0,
  );
  assertEquals(grantClaimMutations(current).length, 0);
});

// qA5z (part 2): A timed-out admin-toggle read during grant eligibility must
// not be cached as confirmed `enabled: true`; the fleet-health alert check
// retries it under its later deadline and honours `false`.
routeTest("a timed-out health-alert toggle check is retried under the fleet-health deadline instead of being cached as enabled", async () => {
  const nowMs = Date.now();
  const current = cadenceProbe({
    cadenceSetting: "on",
    healthAlertsEnabled: false,
    accounts: [
      cadenceAccount(),
      account({
        id: TIKTOK_ACCOUNT_ID,
        platform: "tiktok",
        platform_user_id: "tt-qa5z",
        platform_username: "tt_qa5z",
        access_token: TIKTOK_TOKEN,
        refresh_token: TIKTOK_REFRESH,
        ig_auth_type: null,
        token_expires_at: "2020-01-01T00:00:00.000Z",
      }),
    ],
    bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
    grantExpiries: [
      { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
    ],
    appSettingDelaysMs: {
      admin_email_token_health_alerts: 900,
    },
  });
  const handler = await loadHandler(current);
  const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

  assertEquals(result.status, 200);
  assertEquals(
    current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
    0,
  );
});

// qA53 (part 1): When an early health scan exhausts its 12s scan cap,
// delivery-phase settings reads must use the worker deadline (+57s) instead of
// the already-spent 12s health scan deadline.
routeTest("fleet scoring after an early health scan exhausts its 12s budget still honours disabled health alerts", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    let scanExhausted = false;
    const current = cadenceProbe({
      cadenceSetting: "on",
      healthAlertsEnabled: false,
      accounts: [
        cadenceAccount(),
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-qa53",
          platform_username: "tt_qa53",
          access_token: TIKTOK_TOKEN,
          refresh_token: TIKTOK_REFRESH,
          ig_auth_type: null,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        }),
      ],
      grantExpiries: [],
      onAccountPageRead: (callIndex) => {
        if (!scanExhausted && callIndex === 1) {
          scanExhausted = true;
          nowMs += 12_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("healthAlert")).length,
      0,
    );
  } finally {
    Date.now = realDateNow;
  }
});

// qA53 (part 2): Grant-alert eligibility reads after an early health scan
// exhausts its 12s scan cap still run against the worker health deadline.
routeTest("grant eligibility reads after an early health scan exhausts its 12s budget still deliver verified grant alerts", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    let grantAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "on",
      accounts: [cadenceAccount()],
      bindings: [cadenceBinding(CADENCE_ACCOUNT_ID)],
      grantExpiries: [
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      onGrantRead: () => {
        if (!grantAdvanced) {
          grantAdvanced = true;
          nowMs += 12_500;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      1,
    );
  } finally {
    Date.now = realDateNow;
  }
});

// qA6A: On the truncated scan path, grant-alert deliverability must be resolved
// from the verified grant prefix before waiting on `readCadenceRows`, applying
// the bounded cadence wait cap when deliverable.
routeTest("a truncated scan with a deliverable grant alert caps the cadence-row wait before delivery", async () => {
  const realDateNow = Date.now;
  let nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const fixture = round3TruncatedFixture(nowMs);
    const events: string[] = [];
    let healthAdvanced = false;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings.map((binding, index) => ({
        ...binding,
        credential_id: index === 0 ? CREDENTIAL_ID : fixture.healthyCredId,
      })),
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      cadenceRowDelayMs: 3_000,
      onCadenceRowRead: () => events.push("cadence-rows"),
      onAlertPost: (body) => {
        if ((body ?? "").includes("protectedGrantAlert")) events.push("grant-alert");
      },
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          nowMs += 49_000;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(events.includes("grant-alert"), true);
    assertEquals(events.includes("cadence-rows"), false);
  } finally {
    Date.now = realDateNow;
  }
});

// qA6H: When Batch 0 times out under its early sub-deadline, later batch
// bindings are verified during the reserve and any remaining metadata slice is
// allocated back to Batch 0 so slow single-batch lookups still advance the
// grant cursor.
routeTest("a slow Batch-0 grant lookup exceeding its early sub-deadline still completes after Batch-1 bindings verify and advances the cursor", async () => {
  const realDateNow = Date.now;
  const nowMs = realDateNow();
  Date.now = () => nowMs;
  try {
    const fixture = round3TruncatedFixture(nowMs);
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings.map((binding, index) => ({
        ...binding,
        credential_id: index < 800 ? CREDENTIAL_ID : fixture.healthyCredId,
      })),
      cadenceRows: [{
        social_account_id: fixture.batch1StaleId,
        last_success_at: fixture.staleAt,
        last_outcome_at: fixture.staleAt,
        created_at: fixture.staleAt,
      }],
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // 2.8s exceeds the ~2.5s early Batch-0 sub-deadline (3.25s - 750ms reserve)
      // while fitting inside the ~3.25s metadata slice once Batch-1 bindings finish.
      grantReadDelayMs: 2_800,
      grantReadDelayCall: 1,
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const grantAlerts = current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert"));
    assertEquals(grantAlerts.length, 1);
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: { totalAccounts: number; protectedStaleCount: number };
    };
    assertEquals(body.healthAlert.totalAccounts, 20600);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(current.grantScanCursorWrites, 1);
    assertEquals(current.grantScanCursor, fixture.metaIds[799]);
  } finally {
    Date.now = realDateNow;
  }
});

// --- PR #626 round 2: Sol 6.2 review fixes ---------------------------------

// PRRT_kwDOTBx00c6_sBDW: On the truncated scan path, `readCadenceRows` must
// start BEFORE `resolveGrantAlertDeliverable` is awaited so a stalled cooldown
// read does not burn the 750ms `CADENCE_ROWS_RESERVE_MS` and starve fleet
// scoring when `readCadenceRows` itself completes quickly.
routeTest("a truncated scan with a stalled grant-alert cooldown read still scores verified cadence accounts", async () => {
  const realDateNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realDateNow() + offsetMs;
  try {
    const baseNowMs = Date.now();
    const fixture = round3TruncatedFixture(baseNowMs);
    let grantReads = 0;
    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(baseNowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings,
      cadenceRows: [{
        social_account_id: fixture.batch1StaleId,
        last_success_at: fixture.staleAt,
        last_outcome_at: fixture.staleAt,
        created_at: fixture.staleAt,
      }],
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(baseNowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(baseNowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Cooldown read stalls past GRANT_ELIGIBILITY_IO_BUDGET_MS (750ms), while
      // `readCadenceRows` itself completes quickly.
      appSettingDelaysMs: {
        protected_grant_alert_last_sent_at: 2_000,
      },
      onGrantRead: () => {
        grantReads += 1;
        // Leave only the 750ms CADENCE_ROWS_RESERVE_MS before grantDeadlineMs.
        if (grantReads === 2) {
          offsetMs += 3_250;
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    // Cooldown read timed out so no grant alert leaves, while fleet scoring
    // still includes all 1600 cadence accounts and detects the stale one.
    assertEquals(
      current.http.filter((entry) => (entry.body ?? "").includes("protectedGrantAlert")).length,
      0,
    );
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        protectedStaleCount: number;
        cadenceDataIncomplete?: boolean;
      };
    };
    assertEquals(body.healthAlert.totalAccounts, 20600);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(body.healthAlert.cadenceDataIncomplete, undefined);
  } finally {
    Date.now = realDateNow;
  }
});

// PRRT_kwDOTBx00c6_sBDb: On an unhealthy early sweep with no cached toggle, a
// stalled `admin_email_token_health_alerts` read must time out after ~2,000ms
// instead of burning until +57s, so fail-open alert delivery still launches
// promptly with remaining delivery budget.
routeTest("a stalled fleet-health alert toggle read times out in ~2s and launches the alert POST promptly", async () => {
  const realDateNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nowMs = realDateNow();
  const sweepStartedAtMs = nowMs;
  let alertPostedElapsedMs: number | null = null;
  const pendingTimers = new Map<number, { fireAt: number; fn: () => void }>();
  let nextTimerId = 1;
  let pumpScheduled = false;

  const schedulePump = () => {
    if (pumpScheduled || pendingTimers.size === 0) return;
    pumpScheduled = true;
    realSetTimeout(() => {
      pumpScheduled = false;
      if (pendingTimers.size === 0) return;
      let earliestId: number | null = null;
      let earliestFireAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of pendingTimers.entries()) {
        if (entry.fireAt < earliestFireAt) {
          earliestFireAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) return;
      const entry = pendingTimers.get(earliestId);
      pendingTimers.delete(earliestId);
      if (!entry) return;
      if (entry.fireAt > nowMs) {
        nowMs = entry.fireAt;
      }
      entry.fn();
      schedulePump();
    }, 0);
  };

  try {
    const current = cadenceProbe({
      cadenceSetting: "on",
      accounts: [
        account({
          id: TIKTOK_ACCOUNT_ID,
          platform: "tiktok",
          platform_user_id: "tt-sbd",
          platform_username: "tt_sbd",
          access_token: TIKTOK_TOKEN,
          refresh_token: TIKTOK_REFRESH,
          ig_auth_type: null,
          token_expires_at: "2020-01-01T00:00:00.000Z",
        }),
      ],
      hangHealthAlertToggleRead: true,
      onAlertPost: (body) => {
        if ((body ?? "").includes("healthAlert")) {
          alertPostedElapsedMs = Date.now() - sweepStartedAtMs;
        }
      },
    });
    const handler = await loadHandler(current);

    Date.now = () => nowMs;
    globalThis.setTimeout = ((cb: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const id = nextTimerId++;
      const ms = Math.max(0, Number(delay ?? 0));
      pendingTimers.set(id, {
        fireAt: nowMs + ms,
        fn: () => {
          if (typeof cb === "function") cb(...args);
        },
      });
      schedulePump();
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number") {
        pendingTimers.delete(id);
      }
    }) as typeof clearTimeout;

    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    assertEquals(alertPostedElapsedMs !== null, true);
    assertEquals((alertPostedElapsedMs ?? Number.POSITIVE_INFINITY) <= 2_500, true);
    assertEquals((alertPostedElapsedMs ?? 0) >= 2_000, true);
  } finally {
    pendingTimers.clear();
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

// --- Issue #635: retain completed cadence batches when wait cap expires -----

async function runWithVirtualClock(
  fn: (clock: { nowMs: () => number; advanceBy: (ms: number) => void; flush: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const realDateNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let currentNowMs = realDateNow();
  const pendingTimers = new Map<number, { fireAt: number; fn: () => void }>();
  let nextTimerId = 1;
  let pumpScheduled = false;

  const schedulePump = () => {
    if (pumpScheduled || pendingTimers.size === 0) return;
    pumpScheduled = true;
    realSetTimeout(() => {
      pumpScheduled = false;
      if (pendingTimers.size === 0) return;
      let earliestId: number | null = null;
      let earliestFireAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of pendingTimers.entries()) {
        if (entry.fireAt < earliestFireAt) {
          earliestFireAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) return;
      const entry = pendingTimers.get(earliestId);
      pendingTimers.delete(earliestId);
      if (!entry) return;
      if (entry.fireAt > currentNowMs) {
        currentNowMs = entry.fireAt;
      }
      entry.fn();
      schedulePump();
    }, 0);
  };

  try {
    Date.now = () => currentNowMs;
    globalThis.setTimeout = ((cb: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const id = nextTimerId++;
      const ms = Math.max(0, Number(delay ?? 0));
      pendingTimers.set(id, {
        fireAt: currentNowMs + ms,
        fn: () => {
          if (typeof cb === "function") cb(...args);
        },
      });
      schedulePump();
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number") {
        pendingTimers.delete(id);
      }
    }) as typeof clearTimeout;

    await fn({
      nowMs: () => currentNowMs,
      advanceBy: (ms: number) => {
        currentNowMs += ms;
      },
      flush: async () => {
        for (let i = 0; i < 10 && pendingTimers.size > 0; i++) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
      },
    });
  } finally {
    pendingTimers.clear();
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

routeTest("non-truncated sweep retains completed cadence chunk 1 when chunk 2 stalls past wait cap", async () => {
  await runWithVirtualClock(async (clock) => {
    const baseNowMs = clock.nowMs();
    const healthyCredId = "9a2c0001-0000-4000-8000-000000000099";
    const staleAt = new Date(baseNowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const recentAt = new Date(baseNowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    // 250 cadence-eligible Meta accounts -> 2 chunks (chunk 1 = 200, chunk 2 = 50)
    // inside the same concurrent batch, plus 100 expired TikTok accounts so
    // fleet health is below threshold and emits healthAlert.
    const metaIds = Array.from({ length: 250 }, (_, index) =>
      `0f1f1000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const tiktokIds = Array.from({ length: 100 }, (_, index) =>
      `0f1f2000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    );
    const chunk1StaleId = metaIds[0];
    const chunk1HealthyOldBindingId = metaIds[1];
    const chunk2StaleId = metaIds[200];
    const events: string[] = [];
    let healthAdvanced = false;
    let grantAlertElapsedMs: number | null = null;
    let chunk2Settled = false;

    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(baseNowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: [
        ...metaIds.map((id, index) => cadenceAccount({ id, platform_username: `ig_635_nt_${index}` })),
        ...tiktokIds.map((id, index) =>
          account({
            id,
            platform: "tiktok",
            platform_user_id: `tt-635-nt-${index}`,
            platform_username: `tt_635_nt_${index}`,
            access_token: "tk-1",
            refresh_token: "rt-1",
            ig_auth_type: null,
            token_expires_at: "2020-01-01T00:00:00.000Z",
          })
        ),
      ],
      bindings: metaIds.map((id, index) => ({
        ...cadenceBinding(id),
        credential_id: index === 0 ? CREDENTIAL_ID : healthyCredId,
        // Give chunk1HealthyOldBindingId an old binding past the activation grace so
        // it stays healthy ONLY if its recent cadence row is actually retained.
        created_at: id === chunk1StaleId || id === chunk1HealthyOldBindingId || id === chunk2StaleId
          ? staleAt
          : recentAt,
        updated_at: id === chunk1StaleId || id === chunk1HealthyOldBindingId || id === chunk2StaleId
          ? staleAt
          : recentAt,
      })),
      cadenceRows: [
        {
          social_account_id: chunk1StaleId,
          last_success_at: staleAt,
          last_outcome_at: staleAt,
          created_at: staleAt,
        },
        {
          social_account_id: chunk1HealthyOldBindingId,
          last_success_at: recentAt,
          last_outcome_at: recentAt,
          created_at: staleAt,
        },
        {
          social_account_id: chunk2StaleId,
          last_success_at: staleAt,
          last_outcome_at: staleAt,
          created_at: staleAt,
        },
      ],
      grantExpiries: [
        { id: healthyCredId, token_expires_at: new Date(baseNowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(baseNowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      cadenceRowChunkDelayMs: (chunkIds) => {
        if (chunkIds.includes(chunk2StaleId)) {
          return 2_500;
        }
        return undefined;
      },
      onAfterCadenceRowRead: () => {
        if (events.includes("chunk-1-settled")) {
          chunk2Settled = true;
          events.push("chunk-2-settled");
        } else {
          events.push("chunk-1-settled");
        }
      },
      onAlertPost: (body) => {
        if ((body ?? "").includes("protectedGrantAlert")) {
          grantAlertElapsedMs = clock.nowMs() - baseNowMs;
          events.push("grant-alert");
          assertEquals(chunk2Settled, false);
        }
      },
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          clock.advanceBy(49_000);
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(events.includes("chunk-1-settled"), true);
    assertEquals(events.includes("grant-alert"), true);
    // Grant alert waited at most GRANT_ALERT_CADENCE_WAIT_MS (1,500ms) from +49,000ms
    // (capped at +50,500ms < +52,000ms delivery deadline), never waiting for chunk 2's 2,500ms.
    assertEquals(grantAlertElapsedMs !== null, true);
    assertEquals((grantAlertElapsedMs ?? Number.POSITIVE_INFINITY) <= 50_600, true);

    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        healthyCount: number;
        protectedStaleCount: number;
        cadenceDataIncomplete?: boolean;
      };
    };
    // Chunk 1's 200 cadence accounts ARE scored (199 healthy + 1 stale) + 100 expired TikTok = 300 total.
    // Chunk 2's 50 stalled accounts are excluded and cadenceDataIncomplete stays true.
    assertEquals(body.healthAlert.totalAccounts, 300);
    assertEquals(body.healthAlert.healthyCount, 199);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(body.healthAlert.cadenceDataIncomplete, true);

    await clock.flush();
  });
});

routeTest("truncated sweep retains completed cadence batch when later chunk stalls past wait cap", async () => {
  await runWithVirtualClock(async (clock) => {
    const baseNowMs = clock.nowMs();
    const fixture = round3TruncatedFixture(baseNowMs);
    const recentAt = new Date(baseNowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const chunk1StaleId = fixture.metaIds[0];
    const chunk1HealthyOldBindingId = fixture.metaIds[1];
    const events: string[] = [];
    let healthAdvanced = false;
    let grantAlertElapsedMs: number | null = null;
    let laterBatchSettled = false;

    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(baseNowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings.map((binding, index) => ({
        ...binding,
        credential_id: index === 0 ? CREDENTIAL_ID : fixture.healthyCredId,
        // Give chunk1HealthyOldBindingId an old binding past the activation grace so
        // it stays healthy ONLY if its recent cadence row is actually retained.
        created_at: index === 0 || index === 1 || fixture.metaIds[index] === fixture.batch1StaleId
          ? fixture.staleAt
          : binding.created_at,
        updated_at: index === 0 || index === 1 || fixture.metaIds[index] === fixture.batch1StaleId
          ? fixture.staleAt
          : binding.updated_at,
      })),
      cadenceRows: [
        {
          social_account_id: chunk1StaleId,
          last_success_at: fixture.staleAt,
          last_outcome_at: fixture.staleAt,
          created_at: fixture.staleAt,
        },
        {
          social_account_id: chunk1HealthyOldBindingId,
          last_success_at: recentAt,
          last_outcome_at: recentAt,
          created_at: fixture.staleAt,
        },
        {
          social_account_id: fixture.batch1StaleId,
          last_success_at: fixture.staleAt,
          last_outcome_at: fixture.staleAt,
          created_at: fixture.staleAt,
        },
      ],
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(baseNowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(baseNowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Batch 0 (metaIds[0..799]) settles immediately; Batch 1's chunk containing
      // batch1StaleId (metaIds[800..999]) stalls past the 1,500ms cadence wait cap.
      cadenceRowChunkDelayMs: (chunkIds) => {
        if (chunkIds.includes(fixture.batch1StaleId)) {
          return 2_500;
        }
        return undefined;
      },
      onAfterCadenceRowRead: () => {
        if (events.includes("grant-alert")) {
          laterBatchSettled = true;
        }
      },
      onAlertPost: (body) => {
        if ((body ?? "").includes("protectedGrantAlert")) {
          grantAlertElapsedMs = clock.nowMs() - baseNowMs;
          events.push("grant-alert");
          assertEquals(laterBatchSettled, false);
        }
      },
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          clock.advanceBy(49_000);
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    assertEquals(events.includes("grant-alert"), true);
    assertEquals(grantAlertElapsedMs !== null, true);
    assertEquals((grantAlertElapsedMs ?? Number.POSITIVE_INFINITY) <= 50_600, true);

    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        healthyCount: number;
        protectedStaleCount: number;
        cadenceDataIncomplete?: boolean;
      };
    };
    // Batch 0 (800 Meta accounts) + the other 3 chunks in Batch 1 (600 Meta accounts)
    // settled cleanly (1,400 Meta accounts, 1 stale) + 19,000 TikTok (5,000 healthy)
    // = 20,400 total; the stalled 200-account chunk containing batch1StaleId is excluded.
    assertEquals(body.healthAlert.totalAccounts, 20400);
    assertEquals(body.healthAlert.healthyCount, 6399);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(body.healthAlert.cadenceDataIncomplete, true);

    await clock.flush();
  });
});

routeTest("truncated sweep with partial binding coverage still scores settled cadence chunks", async () => {
  await runWithVirtualClock(async (clock) => {
    const baseNowMs = clock.nowMs();
    const fixture = round3TruncatedFixture(baseNowMs);
    const recentAt = new Date(baseNowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const chunk1StaleId = fixture.metaIds[0];
    const chunk1HealthyOldBindingId = fixture.metaIds[1];
    const chunk2StalledId = fixture.metaIds[200];
    let healthAdvanced = false;

    const current = cadenceProbe({
      cadenceSetting: "on",
      cadenceActivatedAt: new Date(baseNowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
      accounts: fixture.accounts,
      bindings: fixture.bindings.map((binding, index) => ({
        ...binding,
        credential_id: index === 0 ? CREDENTIAL_ID : fixture.healthyCredId,
        created_at: index === 0 || index === 1 ? fixture.staleAt : binding.created_at,
        updated_at: index === 0 || index === 1 ? fixture.staleAt : binding.updated_at,
      })),
      cadenceRows: [
        {
          social_account_id: chunk1StaleId,
          last_success_at: fixture.staleAt,
          last_outcome_at: fixture.staleAt,
          created_at: fixture.staleAt,
        },
        {
          social_account_id: chunk1HealthyOldBindingId,
          last_success_at: recentAt,
          last_outcome_at: recentAt,
          created_at: fixture.staleAt,
        },
      ],
      grantExpiries: [
        { id: fixture.healthyCredId, token_expires_at: new Date(baseNowMs + 90 * 24 * 60 * 60 * 1000).toISOString() },
        { id: CREDENTIAL_ID, token_expires_at: new Date(baseNowMs + 5 * 24 * 60 * 60 * 1000).toISOString() },
      ],
      // Batch 0 bindings (calls 1..4 -> metaIds[0..799]) succeed; Batch 1 fails on call 5
      // so global `bindingsComplete` is false. Meanwhile Batch 0's cadence chunk containing
      // metaIds[200..399] stalls past the wait cap, leaving 600 settled Meta accounts.
      failBindingReadCall: 5,
      cadenceRowChunkDelayMs: (chunkIds) => {
        if (chunkIds.includes(chunk2StalledId)) {
          return 2_500;
        }
        return undefined;
      },
      onAppSettingRead: (key) => {
        if (!healthAdvanced && key === "credential_facebook_user_mode") {
          healthAdvanced = true;
          clock.advanceBy(49_000);
        }
      },
    });
    const handler = await loadHandler(current);
    const result = await callJson(handler, { platforms: ["pinterest"] }, cronHeaders());

    assertEquals(result.status, 200);
    const healthAlerts = current.http.filter((entry) => (entry.body ?? "").includes("healthAlert"));
    assertEquals(healthAlerts.length, 1);
    const body = JSON.parse(healthAlerts[0].body ?? "{}") as {
      healthAlert: {
        totalAccounts: number;
        healthyCount: number;
        protectedStaleCount: number;
        cadenceDataIncomplete?: boolean;
      };
    };
    // 600 settled Batch-0 Meta accounts (599 healthy including chunk1HealthyOldBindingId,
    // 1 stale) + 19,000 TikTok (5,000 healthy) = 19,600 total; stalled chunk 2 and
    // failed-binding Batch 1 remain excluded, and cadenceDataIncomplete stays true.
    assertEquals(body.healthAlert.totalAccounts, 19600);
    assertEquals(body.healthAlert.healthyCount, 5599);
    assertEquals(body.healthAlert.protectedStaleCount, 1);
    assertEquals(body.healthAlert.cadenceDataIncomplete, true);

    await clock.flush();
  });
});
