/**
 * The protected Page reconciliation cadence.
 *
 * WHY THIS EXISTS
 *
 *   A protected Facebook Page or Page-linked Instagram account is refreshed by
 *   the Page reconciliation. On success that writer stores an EXPLICIT NULL
 *   `token_expires_at`, because a Page token derived from a User grant has no
 *   expiry of its own.
 *
 *   The scheduled sweep selects accounts with a NON-NULL expiry, and
 *   `tokenNeedsRefresh` answers "not due" for a null expiry on every platform.
 *   So a reconciled protected account was never selected again, and it was
 *   also filtered out of the health population. Nothing refreshed it and
 *   nothing watched it.
 *
 *   This module is the decision layer for the SECOND selection that closes
 *   that gap. It is pure: no Supabase client, no `fetch`, no clock of its own.
 *   The caller owns the reads, the writes and the clock.
 *
 * WHAT IT DOES NOT OWN
 *
 *   `tokenNeedsRefresh` is NOT changed. A null expiry keeps meaning "not due
 *   by expiry" for every platform. The cadence is a separate selection with a
 *   separate clock, appended AFTER the expiry-driven list.
 *
 *   Protected accounts that DO have a known expiry are deliberately left to
 *   the existing 7-day rule. The capability backfill (PR #540) depends on
 *   that path, and this module must not bring its first protected refresh
 *   forward.
 *
 * THE CLOCK
 *
 *   The clock is the last SUCCESSFUL reconciliation, not
 *   `last_refresh_attempt_at`. The attempt marker is stamped when the capture
 *   begins, so it also moves when the attempt then defers; a clock based on it
 *   would treat an account that keeps deferring as freshly handled for a whole
 *   interval. The successful-reconciliation time lives in the cadence table
 *   and is read by the caller.
 *
 * SECRETS
 *
 *   Nothing here reads, returns or logs a token. The settings, the selection
 *   and the health classification work on identifiers, timestamps and flags.
 */

/** The one setting that drives the whole feature. */
export const PROTECTED_CADENCE_SETTING_KEY = "protected_page_refresh_cadence";

/**
 * The three stages of the rollout.
 *
 *   - `off`    the merged code is inert. Nothing is selected, nothing is
 *              recorded, the response is unchanged.
 *   - `report` the cadence and the health classification are computed and
 *              reported. No capture is begun and no account is reconciled.
 *   - `on`     due accounts are reconciled, one batch per run, and the health
 *              population includes the protected accounts.
 */
export type ProtectedCadenceMode = "off" | "report" | "on";

export interface ProtectedCadenceSettings {
  mode: ProtectedCadenceMode;
  /** Days between two reconciliations of the same account. */
  intervalDays: number;
  /** How many cadence accounts one run may start. */
  maxPerRun: number;
  /**
   * When the rollout was switched `on`, as the operator stamped it into the
   * setting document. Null when the document carries no stamp.
   *
   * The stamp is the anchor of the NO-ROW grace period: a protected account
   * the cadence has never reached counts as healthy only until the grace is
   * over, so an account the cadence cannot reach cannot be healthy forever.
   */
  activatedAt: number | null;
}

export const PROTECTED_CADENCE_DEFAULT_INTERVAL_DAYS = 7;
export const PROTECTED_CADENCE_MIN_INTERVAL_DAYS = 1;
export const PROTECTED_CADENCE_MAX_INTERVAL_DAYS = 30;
export const PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN = 1;
export const PROTECTED_CADENCE_MAX_MAX_PER_RUN = 3;

/**
 * How long an account waits after its last recorded outcome before it may
 * take a cadence slot again.
 *
 * The success clock decides WHEN an account is due. This is the ROTATION
 * clock: an account that was attempted recently waits, so an account whose
 * reconciliation keeps deferring cannot hold the single slot on every run
 * and starve the accounts behind it.
 *
 * It is shorter than the interval, so a successful account is never held
 * back by it.
 */
export const PROTECTED_CADENCE_RETRY_BACKOFF_DAYS = 1;

/**
 * How far ahead a bound User grant expiry is reported to the admin.
 *
 * A grant inside this window, or already past it, is counted in
 * `grantExpiringCount`. The account is NOT latched: an expired Facebook User
 * grant is reported, and the owner reconnects when they choose to.
 */
export const PROTECTED_CADENCE_GRANT_WARNING_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The stored setting document. Every key is known; an unknown one is invalid. */
const SETTING_KEYS = [
  "version",
  "mode",
  "interval_days",
  "max_per_run",
  "activated_at",
] as const;

const CADENCE_MODES: readonly ProtectedCadenceMode[] = ["off", "report", "on"];

/** The reasons the cadence table accepts. */
const REASON_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;

export interface ProtectedCadenceParseResult {
  settings: ProtectedCadenceSettings;
  /**
   * False when the stored document is not exactly the accepted shape. The
   * settings are still returned, and they read as `off`: an unreadable or
   * mistyped setting never enables anything.
   */
  valid: boolean;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Parses the stored setting document.
 *
 * The parse is STRICT. An absent setting, a non-object, an unknown key, a
 * wrong type, an unknown mode, an `interval_days` outside 1..30 or a
 * `max_per_run` outside 1..3 all read as `off`. A setting that cannot be
 * understood must never widen what the sweep does.
 */
export function parseProtectedCadenceSettings(raw: unknown): ProtectedCadenceParseResult {
  const fallback: ProtectedCadenceSettings = {
    mode: "off",
    intervalDays: PROTECTED_CADENCE_DEFAULT_INTERVAL_DAYS,
    maxPerRun: PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN,
    activatedAt: null,
  };

  if (raw === null || raw === undefined) return { settings: fallback, valid: false };
  if (!isPlainRecord(raw)) return { settings: fallback, valid: false };

  for (const key of Object.keys(raw)) {
    if (!(SETTING_KEYS as readonly string[]).includes(key)) {
      return { settings: fallback, valid: false };
    }
  }

  if (raw.version !== 1) return { settings: fallback, valid: false };

  const mode = raw.mode;
  if (typeof mode !== "string" || !CADENCE_MODES.includes(mode as ProtectedCadenceMode)) {
    return { settings: fallback, valid: false };
  }

  if (
    !isIntegerInRange(
      raw.interval_days,
      PROTECTED_CADENCE_MIN_INTERVAL_DAYS,
      PROTECTED_CADENCE_MAX_INTERVAL_DAYS,
    )
  ) {
    return { settings: fallback, valid: false };
  }

  if (
    !isIntegerInRange(
      raw.max_per_run,
      PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN,
      PROTECTED_CADENCE_MAX_MAX_PER_RUN,
    )
  ) {
    return { settings: fallback, valid: false };
  }

  // The switch-on stamp. OPTIONAL: a document without one is the migration's
  // default shape, and its no-row accounts keep the unconditional pass. A
  // stamp that is present but unreadable makes the whole document invalid —
  // a mistyped timestamp must never widen what the sweep does.
  let activatedAt: number | null = null;
  const rawActivatedAt = raw.activated_at;
  if (rawActivatedAt !== undefined) {
    if (typeof rawActivatedAt !== "string") return { settings: fallback, valid: false };
    const parsedAt = Date.parse(rawActivatedAt);
    if (!Number.isFinite(parsedAt)) return { settings: fallback, valid: false };
    activatedAt = parsedAt;
  }

  return {
    settings: {
      mode: mode as ProtectedCadenceMode,
      intervalDays: raw.interval_days,
      maxPerRun: raw.max_per_run,
      activatedAt,
    },
    valid: true,
  };
}

/** The account columns the cadence decisions need. Never a token. */
export interface CadenceAccountView {
  id: string;
  user_id: string;
  platform: string;
  token_expires_at: string | null;
  is_active: boolean;
  needs_reauth: boolean;
}

/** One row of the cadence bookkeeping table. */
export interface CadenceRowView {
  social_account_id: string;
  /** The last SUCCESSFUL reconciliation. Null when there was never one. */
  last_success_at: string | null;
  /** When the last outcome was recorded. The rotation key. */
  last_outcome_at: string | null;
  /** When the row was created. The first recorded attempt. */
  created_at: string | null;
  /** The last recorded outcome kind, when the read carried it. */
  last_outcome?: string | null;
  /** The last recorded outcome reason, when the read carried it. */
  last_reason?: string | null;
}

/**
 * The reason a Story-guard deferral is recorded with.
 *
 * The guard deferral exists to rotate the queue, not to record an attempt:
 * the same constant is what the writer stamps and what the health block
 * recognises.
 */
export const PROTECTED_CADENCE_STORY_DEFERRAL_REASON = "story_job_in_flight";

/**
 * `app_settings` key holding per-account Story-guard retry markers when the
 * unfenced cadence RPC must be skipped to preserve failure or pre-relink
 * evidence. Keeps queue rotation separate from attempt evidence.
 */
export const PROTECTED_CADENCE_STORY_DEFERRAL_MARKERS_KEY =
  "protected_cadence_story_deferral_markers";

const MAX_STORY_DEFERRAL_MARKERS = 1000;

export interface StoryDeferralMarker {
  deferredAt: string;
  bindingAnchor: string | null;
  connectionVersion?: number | null;
}

export interface StoryDeferralBindingIdentity {
  bindingAnchor: string | null;
  connectionVersion?: number | null;
}

/** Parses stored Story-guard retry markers, ignoring malformed entries. */
export function parseStoryDeferralMarkers(raw: unknown): Map<string, StoryDeferralMarker> {
  const markers = new Map<string, StoryDeferralMarker>();
  if (!isPlainRecord(raw)) return markers;
  for (const [accountId, entry] of Object.entries(raw)) {
    if (!accountId || accountId === "_version" || !isPlainRecord(entry)) continue;
    const deferredAt = entry.deferred_at;
    if (typeof deferredAt !== "string" || parseTimestamp(deferredAt) === null) continue;
    const rawAnchor = entry.binding_anchor;
    if (rawAnchor !== undefined && rawAnchor !== null && typeof rawAnchor !== "string") continue;
    const rawVersion = entry.connection_version;
    if (
      rawVersion !== undefined &&
      rawVersion !== null &&
      (typeof rawVersion !== "number" || !Number.isSafeInteger(rawVersion))
    ) {
      continue;
    }
    markers.set(accountId, {
      deferredAt,
      bindingAnchor: typeof rawAnchor === "string" && rawAnchor.length > 0 ? rawAnchor : null,
      connectionVersion: typeof rawVersion === "number" ? rawVersion : null,
    });
  }
  return markers;
}

/**
 * Whether two markers are the SAME stored marker.
 *
 * `connectionVersion` is compared through `?? null` so a legacy marker written
 * before the fence version existed still matches an explicit `null`.
 */
export function storyDeferralMarkersMatch(
  left: StoryDeferralMarker | undefined,
  right: StoryDeferralMarker | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.deferredAt === right.deferredAt &&
    left.bindingAnchor === right.bindingAnchor &&
    (left.connectionVersion ?? null) === (right.connectionVersion ?? null)
  );
}

/** Whether two markers were stamped against the same binding identity. */
function sameStoryDeferralBinding(
  left: StoryDeferralMarker,
  right: StoryDeferralMarker,
): boolean {
  return (
    left.bindingAnchor === right.bindingAnchor &&
    (left.connectionVersion ?? null) === (right.connectionVersion ?? null)
  );
}

/**
 * Orders two markers that belong to DIFFERENT bindings.
 *
 * `connection_version` is backed by the monotonic high-water fence, so when
 * both markers carry one the HIGHER version is the current binding in BOTH
 * directions: a marker stamped against a superseded binding loses even when its
 * worker's clock ran ahead and its `deferredAt` is later. Legacy markers with
 * no version fall back to `bindingAnchor` ordering. `null` means the order
 * cannot be established at all.
 */
function compareStoryDeferralBindingOrder(
  candidate: StoryDeferralMarker,
  existing: StoryDeferralMarker,
): -1 | 1 | null {
  if (
    typeof candidate.connectionVersion === "number" &&
    typeof existing.connectionVersion === "number" &&
    candidate.connectionVersion !== existing.connectionVersion
  ) {
    return candidate.connectionVersion < existing.connectionVersion ? -1 : 1;
  }
  const candidateAnchorMs = parseTimestamp(candidate.bindingAnchor);
  const existingAnchorMs = parseTimestamp(existing.bindingAnchor);
  if (
    candidateAnchorMs !== null &&
    existingAnchorMs !== null &&
    candidateAnchorMs !== existingAnchorMs
  ) {
    return candidateAnchorMs < existingAnchorMs ? -1 : 1;
  }
  return null;
}

/**
 * Merges this worker's pending Story-guard markers into the latest stored
 * document, preserving concurrent writers' work.
 *
 * A worker can read a binding, be overtaken by a relink plus another worker's
 * marker, and only then stamp its own marker — so timestamp order alone would
 * let a marker verified against a SUPERSEDED binding overwrite the replacement
 * binding's valid backoff. Binding identity decides first; timestamps only
 * break ties inside one binding.
 */
export function mergeStoryDeferralMarkers(input: {
  latestMarkers: ReadonlyMap<string, StoryDeferralMarker>;
  pendingUpdates: ReadonlyMap<string, StoryDeferralMarker>;
  clearedAccountIds: ReadonlySet<string>;
  selectionMarkers: ReadonlyMap<string, StoryDeferralMarker>;
}): Map<string, StoryDeferralMarker> {
  const merged = new Map(input.latestMarkers);
  for (const accountId of input.clearedAccountIds) {
    if (
      storyDeferralMarkersMatch(
        input.selectionMarkers.get(accountId),
        merged.get(accountId),
      )
    ) {
      merged.delete(accountId);
    }
  }
  for (const [accountId, marker] of input.pendingUpdates.entries()) {
    const existing = merged.get(accountId);
    if (!existing) {
      merged.set(accountId, marker);
      continue;
    }
    if (sameStoryDeferralBinding(existing, marker)) {
      const existingMs = Date.parse(existing.deferredAt);
      const nextMs = Date.parse(marker.deferredAt);
      if (Number.isFinite(existingMs) && Number.isFinite(nextMs) && existingMs > nextMs) {
        continue;
      }
      merged.set(accountId, marker);
      continue;
    }
    const order = compareStoryDeferralBindingOrder(marker, existing);
    if (order !== null) {
      if (order < 0) continue;
      merged.set(accountId, marker);
      continue;
    }
    // Indeterminate binding order: keep a marker that appeared AFTER this
    // worker's selection snapshot, so a concurrent writer's backoff is never
    // clobbered by a blind overwrite.
    if (!storyDeferralMarkersMatch(input.selectionMarkers.get(accountId), existing)) {
      continue;
    }
    merged.set(accountId, marker);
  }
  return merged;
}

/**
 * Serializes Story-guard retry markers with bounded retention and size so the
 * `app_settings` document cannot grow without bound.
 */
export function serializeStoryDeferralMarkers(
  markers: ReadonlyMap<string, StoryDeferralMarker>,
  nowMs: number,
  retentionDays: number,
): Record<
  string,
  { deferred_at: string; binding_anchor: string | null; connection_version?: number }
> {
  const maxAgeMs = Math.max(1, retentionDays) * DAY_MS;
  const fresh: Array<{ accountId: string; marker: StoryDeferralMarker; deferredMs: number }> = [];
  for (const [accountId, marker] of markers.entries()) {
    const deferredMs = parseTimestamp(marker.deferredAt);
    if (deferredMs === null || nowMs - deferredMs > maxAgeMs) continue;
    fresh.push({ accountId, marker, deferredMs });
  }
  fresh.sort((left, right) => right.deferredMs - left.deferredMs);
  const out: Record<
    string,
    { deferred_at: string; binding_anchor: string | null; connection_version?: number }
  > = {};
  for (const entry of fresh.slice(0, MAX_STORY_DEFERRAL_MARKERS)) {
    out[entry.accountId] = {
      deferred_at: entry.marker.deferredAt,
      binding_anchor: entry.marker.bindingAnchor,
      ...(typeof entry.marker.connectionVersion === "number"
        ? { connection_version: entry.marker.connectionVersion }
        : {}),
    };
  }
  return out;
}

/**
 * Resolves effective Story-guard retry timestamps scoped to each account's
 * current live Page binding (matching `binding_anchor`, plus
 * `connection_version` when present on the marker) so relinking or unlinking
 * immediately clears stale backoff.
 */
export function storyDeferralRetryTimestamps(
  markers: ReadonlyMap<string, StoryDeferralMarker>,
  bindings: ReadonlyMap<string, string | null | StoryDeferralBindingIdentity>,
): Map<string, string> {
  const retryAt = new Map<string, string>();
  for (const [accountId, marker] of markers.entries()) {
    if (!bindings.has(accountId)) continue;
    const bindingEntry = bindings.get(accountId);
    const hasIdentityObject =
      typeof bindingEntry === "object" && bindingEntry !== null;
    const currentAnchor = hasIdentityObject
      ? bindingEntry.bindingAnchor
      : (bindingEntry ?? null);
    if (marker.bindingAnchor !== currentAnchor) continue;
    if (marker.connectionVersion !== undefined && marker.connectionVersion !== null) {
      if (hasIdentityObject && bindingEntry.connectionVersion !== undefined) {
        if (marker.connectionVersion !== bindingEntry.connectionVersion) continue;
      }
    }
    const anchorMs = parseTimestamp(currentAnchor);
    const deferredMs = parseTimestamp(marker.deferredAt);
    if (anchorMs !== null && deferredMs !== null && deferredMs < anchorMs) continue;
    retryAt.set(accountId, marker.deferredAt);
  }
  return retryAt;
}

/**
 * Whether the row records ONLY a Story-guard deferral.
 *
 * A row that has never held a successful reconciliation and whose last
 * outcome is exactly the Story guard keeps its activation grace: the
 * account was skipped because a live job is protected, not because the
 * cadence gave up on it.
 */
export function isStoryGuardOnlyRow(
  row: Pick<CadenceRowView, "last_success_at" | "last_outcome" | "last_reason"> | undefined,
): boolean {
  if (!row) return false;
  return row.last_success_at === null &&
    row.last_outcome === "deferred" &&
    row.last_reason === PROTECTED_CADENCE_STORY_DEFERRAL_REASON;
}

/**
 * Whether the account belongs to the cadence selection.
 *
 * Every condition is required:
 *
 *   - the account runs protected. A legacy Meta account is not selected, so
 *     the legacy refresh path keeps owning it;
 *   - the platform is Facebook or Instagram. No other platform has a Page
 *     reconciliation;
 *   - the account is active and not `needs_reauth`;
 *   - the token expiry is NULL. An account with a KNOWN expiry stays on the
 *     existing 7-day rule.
 */
export function isCadenceCandidate(
  account: CadenceAccountView,
  isProtected: boolean,
): boolean {
  if (!isProtected) return false;
  if (account.platform !== "facebook" && account.platform !== "instagram") return false;
  if (account.is_active !== true) return false;
  if (account.needs_reauth === true) return false;
  return account.token_expires_at === null;
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxTimestamp(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/**
 * Whether the account is due.
 *
 * An account with no row is due: it has never been reconciled under the
 * cadence. An account whose recorded success is null is due as well: it was
 * attempted and never succeeded, so it has to stay due.
 *
 * The retry backoff is a second gate on top: an account that was attempted
 * or Story-deferred recently waits, so a permanently deferring account cannot
 * hold the single cadence slot on every run.
 */
export function isCadenceAccountDue(input: {
  lastSuccessAt: string | null;
  hasRow: boolean;
  lastOutcomeAt: string | null;
  storyDeferredAt?: string | null;
  intervalDays: number;
  nowMs: number;
}): boolean {
  const effectiveOutcomeMs = maxTimestamp(
    parseTimestamp(input.lastOutcomeAt),
    parseTimestamp(input.storyDeferredAt),
  );
  if (
    effectiveOutcomeMs !== null &&
    input.nowMs - effectiveOutcomeMs < PROTECTED_CADENCE_RETRY_BACKOFF_DAYS * DAY_MS
  ) {
    return false;
  }

  if (!input.hasRow) return true;

  const lastSuccessMs = parseTimestamp(input.lastSuccessAt);
  if (lastSuccessMs === null) return true;
  return input.nowMs - lastSuccessMs > input.intervalDays * DAY_MS;
}

/**
 * The due accounts, in the order they are worked through.
 *
 * Never recorded first, then the OLDEST LAST OUTCOME (or Story retry marker).
 * The rotation key is the last outcome/deferral, not the last success: an
 * account whose reconciliation keeps deferring has a recent outcome or retry
 * marker, so it goes to the back of the queue and the accounts behind it get
 * their turn.
 *
 * The order matters: the sweep starts at most `maxPerRun` of them per run,
 * so a stable order is what keeps the tail from starving.
 *
 * An account whose bound User grant has ALREADY EXPIRED is not in the list
 * at all. Nothing renews that grant, only the owner can, so a reconciliation
 * could only defer again. Such an account is reported instead of taking a
 * slot.
 */
export function dueCadenceAccounts(input: {
  accounts: readonly CadenceAccountView[];
  rows: readonly CadenceRowView[];
  grantExpiries: ReadonlyMap<string, string | null>;
  storyDeferralMarkers?: ReadonlyMap<string, string>;
  intervalDays: number;
  nowMs: number;
  isProtected: (account: CadenceAccountView) => boolean;
}): CadenceAccountView[] {
  const rowsByAccount = new Map<string, CadenceRowView>();
  for (const row of input.rows) {
    if (!rowsByAccount.has(row.social_account_id)) {
      rowsByAccount.set(row.social_account_id, row);
    }
  }

  const due = input.accounts.filter((account) => {
    if (!isCadenceCandidate(account, input.isProtected(account))) return false;

    const grantExpiryMs = parseTimestamp(input.grantExpiries.get(account.id) ?? null);
    if (grantExpiryMs !== null && grantExpiryMs <= input.nowMs) return false;

    const row = rowsByAccount.get(account.id);
    return isCadenceAccountDue({
      lastSuccessAt: row?.last_success_at ?? null,
      hasRow: row !== undefined,
      lastOutcomeAt: row?.last_outcome_at ?? null,
      storyDeferredAt: input.storyDeferralMarkers?.get(account.id) ?? null,
      intervalDays: input.intervalDays,
      nowMs: input.nowMs,
    });
  });

  return due.sort((left, right) => {
    const leftRow = rowsByAccount.get(left.id);
    const rightRow = rowsByAccount.get(right.id);
    const leftMs = maxTimestamp(
      parseTimestamp(leftRow?.last_outcome_at ?? null),
      parseTimestamp(input.storyDeferralMarkers?.get(left.id) ?? null),
    );
    const rightMs = maxTimestamp(
      parseTimestamp(rightRow?.last_outcome_at ?? null),
      parseTimestamp(input.storyDeferralMarkers?.get(right.id) ?? null),
    );
    const leftRecorded = leftRow !== undefined || leftMs !== null;
    const rightRecorded = rightRow !== undefined || rightMs !== null;
    if (leftRecorded !== rightRecorded) return leftRecorded ? 1 : -1;

    if (leftMs === null && rightMs === null) return 0;
    if (leftMs === null) return -1;
    if (rightMs === null) return 1;
    if (leftMs === rightMs) return 0;
    return leftMs < rightMs ? -1 : 1;
  });
}

/**
 * The accounts this run may start.
 *
 * The cap is applied AFTER the guards, so an account that is skipped for a
 * reason that is not its own fault does not consume the run's slot.
 */
export function capCadenceSelection<T extends CadenceAccountView>(
  eligible: readonly T[],
  maxPerRun: number,
): T[] {
  const limit = Math.max(0, Math.trunc(maxPerRun));
  return eligible.slice(0, limit);
}

/**
 * Scopes a cadence bookkeeping row to the current Page binding.
 *
 * A row whose recorded evidence predates the binding's anchor timestamp
 * (`created_at` / `updated_at`) belongs to an earlier linkage and must not
 * carry over after relinking.
 *
 * NOTE (Story-guard deferral safety): `record_meta_protected_refresh_outcome`
 * (see migration `20261201120000_meta_protected_refresh_cadence.sql`) does not
 * accept a binding-version fence and intentionally preserves `c.last_outcome`
 * when `p_is_guard_deferral = true`, while advancing `last_outcome_at =
 * clock_timestamp()`. Consequently, no binding-scoped neutral guard backoff can
 * be written safely through that RPC over a pre-relink row or across a
 * concurrent relink — callers MUST skip any unfenced Story-guard RPC write
 * whenever the binding changed after selection or the cadence row predates the
 * current binding.
 */
export function scopeCadenceRowToBinding(
  row: CadenceRowView | undefined,
  bindingCreatedAt: string | null | undefined,
): CadenceRowView | undefined {
  if (!row) return undefined;
  const bindingMs = parseTimestamp(bindingCreatedAt);
  if (bindingMs === null) return row;

  const evidenceMs = parseTimestamp(row.last_outcome_at) ?? parseTimestamp(row.created_at);
  if (evidenceMs !== null && evidenceMs < bindingMs) return undefined;

  const successMs = parseTimestamp(row.last_success_at);
  const preRelinkSuccess = successMs !== null && successMs < bindingMs;
  if (row.last_outcome === "refreshed" && (preRelinkSuccess || successMs === null)) {
    return {
      ...row,
      last_success_at: null,
      last_outcome: "deferred",
      last_reason: PROTECTED_CADENCE_STORY_DEFERRAL_REASON,
    };
  }
  if (preRelinkSuccess) {
    return { ...row, last_success_at: null };
  }
  return row;
}

/**
 * The age of the oldest recorded success among the due accounts, in whole
 * days.
 *
 * An account that has never been reconciled successfully is measured from the
 * moment its bookkeeping row was created (clamped to the current binding
 * anchor if the row was created before a relink); an account with no row at
 * all is measured from the later of the switch-on stamp and its binding's
 * creation time, so never-reconciled accounts are not invisible in the metric.
 */
export function oldestDueDays(input: {
  due: readonly CadenceAccountView[];
  rows: readonly CadenceRowView[];
  nowMs: number;
  activatedAtMs?: number | null;
  bindingCreatedAt?: ReadonlyMap<string, string | null>;
}): number {
  const rowsByAccount = new Map<string, CadenceRowView>();
  for (const row of input.rows) rowsByAccount.set(row.social_account_id, row);

  let oldest = 0;
  for (const account of input.due) {
    const row = rowsByAccount.get(account.id);
    const linkedMs = parseTimestamp(input.bindingCreatedAt?.get(account.id) ?? null);
    const activatedMs = input.activatedAtMs ?? null;
    const currentAnchorMs = activatedMs !== null && linkedMs !== null
      ? Math.max(activatedMs, linkedMs)
      : (activatedMs ?? linkedMs);

    let ageFrom = parseTimestamp(row?.last_success_at ?? null);
    if (ageFrom === null) {
      if (row) {
        const rowCreatedMs = parseTimestamp(row.created_at ?? null);
        if (rowCreatedMs !== null) {
          ageFrom = linkedMs !== null && rowCreatedMs < linkedMs
            ? currentAnchorMs
            : rowCreatedMs;
        }
      } else {
        ageFrom = currentAnchorMs;
      }
    }
    if (ageFrom === null) continue;
    const ageDays = Math.floor((input.nowMs - ageFrom) / DAY_MS);
    if (ageDays > oldest) oldest = ageDays;
  }
  return oldest;
}

export interface HealthClassification {
  /** The account counts as healthy in the health population. */
  healthy: boolean;
  /** The account counts as expired in the health population. */
  expired: boolean;
  /** The account carries the reconnect flag. */
  needsReauth: boolean;
  /**
   * A protected account with an unknown expiry that has no recent evidence of
   * a successful reconciliation.
   */
  protectedStale: boolean;
}

/**
 * Classifies one account for the health population.
 *
 * A KNOWN expiry is the existing rule, protected or not: not `needs_reauth`
 * and the expiry is in the future. A protected account with a KNOWN expiry
 * that has passed is expired like any other account, so it lands in the
 * expiry totals instead of lowering the health score without a reason.
 *
 * An UNKNOWN expiry is the protected exception:
 *
 *   - protected, NULL expiry: not `needs_reauth`, and the cadence table holds
 *     a successful reconciliation from within twice the interval.
 *
 *     An account with NO cadence row has never been reconciled under the
 *     cadence. It is not counted as expired, and a null expiry alone never
 *     trips the health alert. It counts as healthy only UNTIL the grace is
 *     over: the caller anchors the grace on the LATER of the switch-on stamp
 *     and the moment the account became cadence-eligible, and twice the
 *     interval after that an account the cadence still has not reconciled is
 *     stale. A NULL anchor (no stamp, or the account is not cadence-eligible)
 *     keeps the unconditional pass. Once the cadence reconciles the account,
 *     the recorded success takes over: a row without a successful
 *     reconciliation, or one whose success is older than twice the interval,
 *     is stale — a row that records ONLY a Story-guard deferral keeps the
 *     same bounded grace, because a guard deferral is not an attempt and
 *     the writer never lets it overwrite a settled one.
 *
 *   - every other account: the existing rule, unchanged.
 */
export function classifyAccountHealth(input: {
  tokenExpiresAt: string | null;
  needsReauth: boolean;
  isProtected: boolean;
  hasCadenceRow: boolean;
  lastSuccessAt: string | null;
  intervalDays: number;
  nowMs: number;
  /**
   * Whether the cadence is responsible for reconciling this account (null
   * expiry with an owner-matched Page binding). A protected account with a
   * null expiry that the cadence cannot reconcile (e.g. direct Instagram
   * or an unbound/cross-owner account) is classified as stale rather than
   * staying healthy forever.
   */
  cadenceEligible?: boolean;
  /**
   * The per-account anchor of the no-row grace: the later of the switch-on
   * stamp and the moment the account became cadence-eligible. Null when the
   * account gets no grace at all.
   */
  graceAnchorMs?: number | null;
  /** The row records only a Story-guard deferral, no attempt. */
  storyGuardOnly?: boolean;
}): HealthClassification {
  const needsReauth = input.needsReauth === true;
  const expiryMs = parseTimestamp(input.tokenExpiresAt);

  if (expiryMs !== null || !input.isProtected) {
    const hasExpiry = expiryMs !== null;
    return {
      healthy: !needsReauth && hasExpiry && (expiryMs as number) > input.nowMs,
      expired: !needsReauth && (!hasExpiry || (expiryMs as number) <= input.nowMs),
      needsReauth,
      protectedStale: false,
    };
  }

  if (needsReauth) {
    return { healthy: false, expired: false, needsReauth, protectedStale: false };
  }

  if (input.cadenceEligible === false) {
    return { healthy: false, expired: false, needsReauth, protectedStale: true };
  }

  if (!input.hasCadenceRow) {
    // The no-row grace. The anchor is the later of the switch-on stamp and
    // the moment the account became cadence-eligible; an account that is
    // still unreconciled twice the interval later has had its chance and is
    // reported stale. A NULL anchor keeps the unconditional pass: a
    // pre-stamp document, or an account the cadence is never responsible
    // for.
    const graceAnchorMs = input.graceAnchorMs ?? null;
    const graceOver = graceAnchorMs !== null &&
      input.nowMs > graceAnchorMs + input.intervalDays * 2 * DAY_MS;
    return { healthy: !graceOver, expired: false, needsReauth, protectedStale: graceOver };
  }

  if (input.storyGuardOnly) {
    // The row's attempt evidence says the only recorded outcome is the
    // Story guard. It is still not an attempt, so it is judged by the SAME
    // bounded grace as a no-row account: healthy inside the grace, stale
    // once the anchor is twice the interval past. A guard deferral can
    // never keep an account healthy forever, and it can never overwrite a
    // settled attempt (the writer guards the evidence fields).
    const graceAnchorMs = input.graceAnchorMs ?? null;
    const graceOver = graceAnchorMs !== null &&
      input.nowMs > graceAnchorMs + input.intervalDays * 2 * DAY_MS;
    return { healthy: !graceOver, expired: false, needsReauth, protectedStale: graceOver };
  }

  const lastSuccessMs = parseTimestamp(input.lastSuccessAt);
  const fresh = lastSuccessMs !== null &&
    input.nowMs - lastSuccessMs <= input.intervalDays * 2 * DAY_MS;

  return {
    healthy: fresh,
    expired: false,
    needsReauth,
    protectedStale: !fresh,
  };
}

/**
 * Whether a bound User grant has to be reported to the admin.
 *
 * A grant that has already expired, or that expires inside the warning
 * window, needs a reconnect that only the owner can perform. The account is
 * reported; it is never latched.
 */
export function isGrantExpiring(input: {
  grantExpiresAt: string | null;
  nowMs: number;
}): boolean {
  const expiryMs = parseTimestamp(input.grantExpiresAt);
  if (expiryMs === null) return false;
  return expiryMs <= input.nowMs + PROTECTED_CADENCE_GRANT_WARNING_DAYS * DAY_MS;
}

/** The outcomes the cadence table accepts. */
export const PROTECTED_CADENCE_OUTCOMES = [
  "refreshed",
  "committed_failure",
  "deferred",
  "local_failure",
  "indeterminate",
  "unsupported",
] as const;

export type ProtectedCadenceOutcome = (typeof PROTECTED_CADENCE_OUTCOMES)[number];

/**
 * The shape of one protected account outcome, as the cadence needs it.
 *
 * It is deliberately narrower than the reconciliation outcome: only the kind
 * and the stable reason cross this boundary.
 */
export interface CadenceOutcomeInput {
  kind: ProtectedCadenceOutcome;
  /** The stable reason of a deferral, a local failure or an indeterminate. */
  reason?: string | null;
  /** The committed failure category. */
  category?: string | null;
}

/**
 * Maps one protected account outcome onto the recorded outcome.
 *
 * The reason is sanitized to the shape the table accepts. A reason that does
 * not fit is dropped rather than refused: the outcome is still worth
 * recording, and a malformed reason must never fail the write.
 */
export function cadenceOutcomeRecord(input: CadenceOutcomeInput): {
  outcome: ProtectedCadenceOutcome;
  reason: string | null;
} {
  const rawReason = input.kind === "committed_failure"
    ? input.category ?? null
    : input.reason ?? null;
  return {
    outcome: input.kind,
    reason: sanitizeCadenceReason(rawReason),
  };
}

/** Keeps only a reason the cadence table accepts. */
export function sanitizeCadenceReason(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return REASON_PATTERN.test(trimmed) ? trimmed : null;
}
