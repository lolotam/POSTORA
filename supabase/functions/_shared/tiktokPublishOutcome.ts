/**
 * Reconciles a TikTok Content Posting outcome onto platform_posts.
 *
 * Webhooks and the status reader both call this. Terminal writes go through
 * partner_settle_platform_post so posts.status and partner webhooks stay in
 * one place. A failed read throws; it is never reported as "unmatched".
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";

export type TikTokOutcome =
  | { kind: "published"; providerPostId: string | null }
  | { kind: "failed"; reason: string };

export type ApplyOutcomeResult =
  | "applied"
  | "already_terminal"
  | "unmatched"
  | "ambiguous"
  /**
   * The row is already terminal and the stored winner CONTRADICTS this
   * evidence. Nothing changes and the evidence stays unapplied: an operator
   * decides, and a replay must never paper over a contradiction.
   */
  | "conflict";

/**
 * How many saved events one replay reads.
 *
 * The replay is bounded so a backlog can never turn one webhook delivery, or
 * one recovery pass, into unbounded work. Everything beyond the bound stays
 * unapplied and is replayed by the next delivery or the next pass.
 */
export const MAX_EVENTS_PER_REPLAY = 50;

/**
 * TikTok's status endpoint reports `publicaly_available_post_id` (sic) as an array of ids.
 * Read raw, the array reached a text column and a URL template; every raw caller takes it here.
 */
export function firstPublicPostId(raw: unknown): string | null {
  const first = Array.isArray(raw) ? raw[0] : null;
  return typeof first === "string" && first.length > 0 ? first : null;
}

type AccountRow = {
  platform_user_id: string | null;
  platform_username: string | null;
  account_metadata: Record<string, unknown> | null;
};

type PlatformPostMatch = {
  id: string;
  post_id: string;
  social_account_id: string;
  status: string;
  platform_post_id: string | null;
  platform_post_url: string | null;
  response_data?: unknown;
  social_accounts: AccountRow | AccountRow[] | null;
};

function accountOf(row: PlatformPostMatch): AccountRow | null {
  const joined = row.social_accounts;
  if (Array.isArray(joined)) return joined[0] ?? null;
  return joined;
}

function publicHandle(account: AccountRow): string {
  const fromMetadata = account.account_metadata?.tiktok_username;
  const raw = typeof fromMetadata === "string" && fromMetadata.length > 0
    ? fromMetadata
    : (account.platform_username ?? "");
  return raw.startsWith("@") ? raw.slice(1) : raw;
}

function providerPostUrl(providerPostId: string | null, handle: string): string | null {
  if (!providerPostId) return null;
  return `https://www.tiktok.com/@${handle}/video/${providerPostId}`;
}

function contradicts(status: string, outcome: TikTokOutcome): boolean {
  return (status === "success" && outcome.kind === "failed") ||
    (status === "failed" && outcome.kind === "published");
}

/**
 * A settled row still needs TikTok's post id when it has no URL, or when it was settled
 * with the publish_id standing in for the post id -- process-post's own poll does that
 * and builds the URL itself, so a non-null URL is no proof the id is right (#246).
 */
function lacksProviderPostId(row: PlatformPostMatch, publishId: string): boolean {
  return row.platform_post_url === null || row.platform_post_id === publishId;
}

async function fillPublishedPost(
  admin: SupabaseClient,
  row: PlatformPostMatch,
  publishId: string,
  published: { providerPostId: string; url: string },
): Promise<void> {
  const update = admin
    .from("platform_posts")
    .update({
      platform_post_id: published.providerPostId,
      platform_post_url: published.url,
    })
    .eq("id", row.id);
  // Compare-and-set on the state that was read, so a concurrent correction is not overwritten.
  const { error } = row.platform_post_url === null
    ? await update.is("platform_post_url", null)
    : await update.eq("platform_post_id", publishId);
  if (error) throw new Error("tiktok_outcome_url_update_failed");
}

async function settleRow(
  admin: SupabaseClient,
  row: PlatformPostMatch,
  outcome: TikTokOutcome,
  url: string | null,
): Promise<"applied" | "already_terminal"> {
  const providerPostId = outcome.kind === "published" ? outcome.providerPostId : null;
  const { data, error } = await admin.rpc("partner_settle_platform_post", {
    p_platform_post_id: row.id,
    p_post_id: row.post_id,
    p_social_account_id: row.social_account_id,
    p_platform: "tiktok",
    p_status: outcome.kind === "published" ? "success" : "failed",
    p_provider_post_id: providerPostId,
    p_provider_post_url: outcome.kind === "published" ? url : null,
    p_error_message: outcome.kind === "failed"
      ? `TikTok publish failed: ${outcome.reason}`
      : null,
    p_response_data: null,
  });
  if (error) throw new Error("tiktok_outcome_settle_failed");

  const reason = typeof data === "object" && data !== null && "reason" in data
    ? (data as { reason?: unknown }).reason
    : null;
  if (reason === "already terminal") return "already_terminal";
  return "applied";
}

/** Whether the row carries a durable attempt recorded by migration 20261216120000. */
function carriesAttempt(row: PlatformPostMatch): boolean {
  const responseData = row.response_data;
  if (typeof responseData !== "object" || responseData === null || Array.isArray(responseData)) return false;
  const attempt = (responseData as Record<string, unknown>).tiktok_attempt;
  return typeof attempt === "object" && attempt !== null && !Array.isArray(attempt);
}

function attemptDocument(row: PlatformPostMatch): Record<string, unknown> | null {
  const responseData = row.response_data;
  if (typeof responseData !== "object" || responseData === null || Array.isArray(responseData)) return null;
  const attempt = (responseData as Record<string, unknown>).tiktok_attempt;
  if (typeof attempt !== "object" || attempt === null || Array.isArray(attempt)) return null;
  return attempt as Record<string, unknown>;
}

/**
 * The identity a row's evidence is matched against.
 *
 * A durable attempt froze the TikTok identity it was admitted with. After the
 * account is re-bound to another identity the ORIGINAL open id is still the
 * one the publish id belongs to, so a saved event of that attempt matches the
 * frozen identity and only that historical result - never the freshly bound
 * one. A legacy row keeps matching the account's current identity.
 */
function identityOf(row: PlatformPostMatch, account: AccountRow): string | null {
  const frozen = attemptDocument(row)?.account_platform_user_id;
  if (typeof frozen === "string" && frozen.length > 0) return frozen;
  return account.platform_user_id;
}

/** The public handle a URL is built from: the frozen one of an attempt row. */
function handleOf(row: PlatformPostMatch, account: AccountRow): string {
  const frozen = attemptDocument(row)?.account_platform_username;
  if (typeof frozen === "string" && frozen.length > 0) {
    return frozen.startsWith("@") ? frozen.slice(1) : frozen;
  }
  return publicHandle(account);
}

/**
 * Settles a durable attempt through the SQL of migration 20261216120000.
 *
 * The database holds the parent lock, validates the exact target, answers with
 * the stored winner of an already-terminal row, enriches a stored success with
 * a later public id, and refuses to revive a cancelled or replaced parent.
 * None of that is decided here.
 */
async function settleAttemptRow(
  admin: SupabaseClient,
  row: PlatformPostMatch,
  input: { publishId: string; outcome: TikTokOutcome },
  url: string | null,
): Promise<ApplyOutcomeResult> {
  const providerPostId = input.outcome.kind === "published" ? input.outcome.providerPostId : null;
  const { data, error } = await admin.rpc("settle_tiktok_publish_attempt", {
    p_platform_post_id: row.id,
    p_publish_id: input.publishId,
    p_social_account_id: row.social_account_id,
    p_status: input.outcome.kind === "published" ? "success" : "failed",
    p_provider_post_id: providerPostId,
    p_provider_post_url: input.outcome.kind === "published" ? url : null,
    p_error_message: input.outcome.kind === "failed"
      ? `TikTok publish failed: ${input.outcome.reason}`
      : null,
    p_response_data: null,
  });
  if (error) throw new Error("tiktok_outcome_settle_failed");

  const answer = (data ?? {}) as { settled?: unknown; reason?: unknown; status?: unknown };
  if (answer.settled === true) return "applied";
  if (answer.reason === "already_terminal" || answer.reason === "already terminal") {
    // THE STORED WINNER IS READ BACK, NOT RE-DERIVED. A saved event that
    // contradicts it changes nothing and stays unapplied.
    const stored = typeof answer.status === "string" ? answer.status : null;
    if (stored !== null && contradicts(stored, input.outcome)) {
      console.error(JSON.stringify({
        event: "tiktok_outcome_conflict",
        publish_id: input.publishId,
        status: stored,
        outcome: input.outcome.kind,
      }));
      return "conflict";
    }
    return "already_terminal";
  }
  console.error(JSON.stringify({
    event: "tiktok_outcome_settle_refused",
    publish_id: input.publishId,
  }));
  return "unmatched";
}

/** A row this call may act on, with the account it belongs to. */
type OwnedRow = { row: PlatformPostMatch; account: AccountRow };

/**
 * The rows this call may act on.
 *
 * A row of another account, or of another open id, is reported and dropped —
 * it is never settled through a mismatch.
 */
function ownedRows(
  rows: PlatformPostMatch[],
  input: { publishId: string; userOpenId: string | null; accountId?: string | null },
): OwnedRow[] {
  const owned: OwnedRow[] = [];
  for (const row of rows) {
    const account = accountOf(row);
    if (!account) continue;
    if (input.accountId && row.social_account_id !== input.accountId) {
      console.error(JSON.stringify({
        event: "tiktok_account_mismatch",
        publish_id: input.publishId,
      }));
      continue;
    }
    if (input.userOpenId !== null && input.userOpenId !== identityOf(row, account)) {
      console.error(JSON.stringify({
        event: "tiktok_openid_mismatch",
        publish_id: input.publishId,
      }));
      continue;
    }
    owned.push({ row, account });
  }
  return owned;
}

/** One limited attempt receipt, as the settlement reads it. */
type ReceiptRow = {
  post_id: string;
  publish_id: string;
  outcome: string;
};

/**
 * Whether the stored winner of a receipt agrees with the evidence.
 *
 * Only agreeing proof reads as `already_terminal`. A receipt that says the
 * attempt succeeded and an event that says it failed - or the other way round -
 * is a contradiction nobody may paper over, and the event stays unapplied.
 */
function receiptWinnerAgrees(stored: unknown, outcome: TikTokOutcome): boolean {
  return (outcome.kind === "published" && stored === "success") ||
    (outcome.kind === "failed" && stored === "failed");
}

/** Whether the close of the parent was refused for a reason a later pass can resolve. */
function parentCloseRetryable(parent: unknown): boolean {
  if (typeof parent !== "object" || parent === null) return false;
  return (parent as { retryable?: unknown }).retryable === true;
}

/**
 * Settles the limited attempt receipt of a publish whose result row is gone.
 *
 * The receipt carries no token, no content and no identity - only the publish
 * id, a one-way fingerprint scoped to its post, the attempt identity and the
 * outcome. The SQL compares the fingerprint with the identity the EVENT
 * carries, so a late signed webhook still matches the identity the attempt was
 * admitted with, and an event of another identity is refused without being
 * marked applied. It makes no provider call.
 *
 * The same call closes the parent the evidence would otherwise strand. A close
 * that a state change can resolve keeps the evidence unapplied, so the next
 * pass tries again; a contradiction never marks the event applied.
 */
async function settleReceipt(
  admin: SupabaseClient,
  input: { publishId: string; userOpenId: string | null; outcome: TikTokOutcome },
): Promise<ApplyOutcomeResult> {
  if (input.userOpenId === null || input.userOpenId.length === 0) return "unmatched";

  const { data, error } = await admin
    .from("tiktok_publish_attempt_receipts")
    .select("post_id, publish_id, outcome")
    .eq("publish_id", input.publishId);
  if (error) throw new Error("tiktok_outcome_receipt_read_failed");

  const receipts = (data ?? []) as ReceiptRow[];
  if (receipts.length === 0) return "unmatched";
  if (receipts.length > 1) {
    console.error(JSON.stringify({
      event: "tiktok_outcome_ambiguous",
      publish_id: input.publishId,
      rows: receipts.length,
    }));
    return "ambiguous";
  }

  const { data: settled, error: settleError } = await admin.rpc("settle_tiktok_attempt_receipt", {
    p_post_id: receipts[0].post_id,
    p_publish_id: input.publishId,
    p_platform_user_id: input.userOpenId,
    p_status: input.outcome.kind === "published" ? "success" : "failed",
  });
  if (settleError) throw new Error("tiktok_outcome_receipt_settle_failed");

  const answer = (settled ?? {}) as {
    settled?: unknown;
    reason?: unknown;
    outcome?: unknown;
    parent?: unknown;
  };

  if (parentCloseRetryable(answer.parent)) {
    // The receipt is settled, but the parent it belongs to is still waiting on
    // something a later pass can resolve. The evidence stays unapplied.
    console.error(JSON.stringify({
      event: "tiktok_outcome_receipt_parent_blocked",
      publish_id: input.publishId,
    }));
    return "unmatched";
  }

  if (answer.settled === true) return "applied";

  if (answer.reason === "already_terminal") {
    if (!receiptWinnerAgrees(answer.outcome, input.outcome)) {
      console.error(JSON.stringify({
        event: "tiktok_outcome_conflict",
        publish_id: input.publishId,
        status: typeof answer.outcome === "string" ? answer.outcome : null,
        outcome: input.outcome.kind,
      }));
      return "conflict";
    }
    return "already_terminal";
  }

  if (answer.reason === "ambiguous") return "ambiguous";

  // A fingerprint mismatch is a mismatch: the evidence stays unapplied.
  console.error(JSON.stringify({
    event: "tiktok_outcome_receipt_refused",
    publish_id: input.publishId,
    reason: typeof answer.reason === "string" ? answer.reason : "unknown",
  }));
  return "unmatched";
}

async function readPublishRows(admin: SupabaseClient, publishId: string): Promise<PlatformPostMatch[]> {
  const { data, error } = await admin
    .from("platform_posts")
    .select(
      "id, post_id, social_account_id, status, platform_post_id, platform_post_url, response_data, social_accounts!inner(platform_user_id, platform_username, account_metadata)",
    )
    .eq("platform", "tiktok")
    .eq("response_data->>tiktok_publish_id", publishId);
  if (error) throw new Error("tiktok_outcome_read_failed");
  return (data ?? []) as PlatformPostMatch[];
}

type PublishEvidence = {
  publishId: string;
  userOpenId: string | null;
  accountId?: string | null;
  outcome: TikTokOutcome;
};

// Legacy settlement returns only "already terminal" if another writer won.
// Recheck the original target before acknowledging or enriching its event.
async function legacyWinner(
  admin: SupabaseClient,
  input: PublishEvidence,
  original: PlatformPostMatch,
): Promise<PlatformPostMatch | "ambiguous" | "unmatched"> {
  const matches = ownedRows(await readPublishRows(admin, input.publishId), input);
  const winner = matches.length === 1 ? matches[0].row : null;
  if (
    winner && winner.id === original.id && winner.post_id === original.post_id &&
    winner.social_account_id === original.social_account_id &&
    accountOf(winner)?.platform_user_id === accountOf(original)?.platform_user_id &&
    !carriesAttempt(winner) && (winner.status === "success" || winner.status === "failed")
  ) return winner;

  console.error(JSON.stringify({
    event: "tiktok_legacy_winner_unverified",
    platform_post_id: original.id,
    matches: matches.length,
  }));
  return matches.length > 1 ? "ambiguous" : "unmatched";
}

export async function applyTikTokPublishOutcome(
  admin: SupabaseClient,
  input: PublishEvidence,
): Promise<ApplyOutcomeResult> {
  const rows = await readPublishRows(admin, input.publishId);

  // The live row is gone with the account it belonged to. The limited attempt
  // receipt still answers for it: the same publish id, matched against the
  // FROZEN fingerprint of the identity the event carries - never against
  // whatever identity a reconnected account holds now.
  if (rows.length === 0) {
    return await settleReceipt(admin, input);
  }

  // Exactly one target, or none. Two owned rows carrying the same publish id
  // is an ambiguity this function refuses to resolve: nothing is settled and
  // the evidence stays unapplied, so it can be replayed once an operator has
  // looked at it.
  const owned = ownedRows(rows, input);
  if (owned.length === 0) return "unmatched";
  if (owned.length > 1) {
    console.error(JSON.stringify({
      event: "tiktok_outcome_ambiguous",
      publish_id: input.publishId,
      rows: owned.length,
    }));
    return "ambiguous";
  }

  let row = owned[0].row;
  const handle = handleOf(row, owned[0].account);
  const providerPostId = input.outcome.kind === "published"
    ? input.outcome.providerPostId
    : null;
  const url = providerPostUrl(providerPostId, handle);

  if (carriesAttempt(row)) return settleAttemptRow(admin, row, input, url);

  if (row.status === "pending") {
    const settled = await settleRow(admin, row, input.outcome, url);
    if (settled === "applied") return "applied";
    const winner = await legacyWinner(admin, input, row);
    if (typeof winner === "string") return winner;
    row = winner;
  }

  if (
    row.status === "success" &&
    input.outcome.kind === "published" &&
    providerPostId &&
    url &&
    lacksProviderPostId(row, input.publishId)
  ) {
    await fillPublishedPost(admin, row, input.publishId, { providerPostId, url });
    return "already_terminal";
  }

  if (contradicts(row.status, input.outcome)) {
    console.error(JSON.stringify({
      event: "tiktok_outcome_conflict",
      publish_id: input.publishId,
      status: row.status,
      outcome: input.outcome.kind,
    }));
    return "conflict";
  }
  return "already_terminal";
}

type WebhookEventRow = {
  id: number;
  event: string;
  user_openid: string | null;
  provider_post_id: string | null;
  reason: string | null;
};

function terminalOutcome(row: WebhookEventRow): TikTokOutcome | null {
  if (row.event === "post.publish.complete") {
    return { kind: "published", providerPostId: null };
  }
  if (row.event === "post.publish.publicly_available") {
    return { kind: "published", providerPostId: row.provider_post_id };
  }
  if (row.event === "post.publish.failed") {
    const reason = typeof row.reason === "string" && row.reason.length > 0
      ? row.reason
      : "unknown";
    return { kind: "failed", reason };
  }
  return null;
}

/**
 * The bounded replay, with the number of events it actually applied.
 *
 * `applied` counts the events whose `applied_at` this call wrote, so a caller
 * can report real work instead of a row count.
 */
/**
 * The events this module can act on.
 *
 * The replay is bounded, and the bound has to apply to the rows that CAN be
 * applied: a backlog of events this module ignores (inbox deliveries, future
 * event types) would otherwise fill the page and hide a terminal event behind
 * them. The filter is therefore part of the query, before the limit.
 */
export const ACTIONABLE_EVENTS = [
  "post.publish.complete",
  "post.publish.publicly_available",
  "post.publish.failed",
] as const;

export async function replayPendingWebhookEvents(
  admin: SupabaseClient,
  publishId: string,
): Promise<{ outcome: ApplyOutcomeResult | "none"; applied: number }> {
  const { data, error } = await admin
    .from("tiktok_webhook_events")
    .select("id, event, user_openid, provider_post_id, reason, create_time")
    .eq("publish_id", publishId)
    .is("applied_at", null)
    .in("event", ACTIONABLE_EVENTS as unknown as string[])
    .order("create_time", { ascending: true })
    .limit(MAX_EVENTS_PER_REPLAY);
  if (error) throw new Error("tiktok_webhook_events_read_failed");

  const rows = (data ?? []) as WebhookEventRow[];
  if (rows.length === 0) return { outcome: "none", applied: 0 };

  let last: ApplyOutcomeResult | null = null;
  let applied = 0;
  for (const row of rows) {
    const outcome = terminalOutcome(row);
    if (!outcome) continue;
    const userOpenId = typeof row.user_openid === "string" ? row.user_openid : null;
    last = await applyTikTokPublishOutcome(admin, {
      publishId,
      userOpenId,
      outcome,
    });
    if (last === "applied" || last === "already_terminal") {
      const { error: markError } = await admin
        .from("tiktok_webhook_events")
        .update({ applied_at: new Date().toISOString() })
        .eq("id", row.id);
      if (markError) throw new Error("tiktok_webhook_events_mark_failed");
      applied += 1;
      continue;
    }
    // An ambiguous match or a contradiction ends the replay: nothing after it
    // may be applied over a state nobody has resolved, and every event that
    // was not applied stays unapplied so it can be replayed later.
    if (last === "ambiguous" || last === "conflict") break;
  }

  return { outcome: last ?? "none", applied };
}

export async function applyPendingWebhookEvents(
  admin: SupabaseClient,
  publishId: string,
): Promise<ApplyOutcomeResult | "none"> {
  return (await replayPendingWebhookEvents(admin, publishId)).outcome;
}
