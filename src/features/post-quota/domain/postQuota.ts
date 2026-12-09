/**
 * The post quota, as the browser reads it.
 *
 * WHY THERE ARE NO LIMITS IN THIS FILE
 * -----------------------------------
 * The limits live in the database, and the database decides. This file reads
 * what the database answered and nothing else: there is no limit number, no
 * counting and no comparison here, and a number this file invented would be a
 * number the customer never saw.
 *
 * So the browser has two jobs and no third:
 *
 *   1. Show a HINT about the capacity of a day, so the customer can see a
 *      full day before they upload a video to it. The hint is not a gate.
 *   2. Show the REFUSAL of a write, with the reason the database gave.
 *
 * The browser never refuses a write. Only the server does.
 */

/** The daily bucket, as the database reported it. */
export interface PostQuotaDailyBucket {
  limit: number | null;
  used: number | null;
  /** The day as the database returned it. Never re-derived from a timestamp. */
  day: string | null;
  resets_at: string | null;
}

/** The monthly bucket, as the database reported it. */
export interface PostQuotaMonthlyBucket {
  limit: number | null;
  used: number | null;
  /** The month as the database returned it, `YYYY-MM`. */
  month: string | null;
  resets_at: string | null;
}

/** One TikTok account, as the database reported it. */
export interface PostQuotaTiktokAccount {
  account_id: string | null;
  account_handle: string | null;
  limit: number | null;
  used: number | null;
  day: string | null;
}

/** The quota of a day and a month, as the database reported it. */
export interface PostQuota {
  allowed: boolean;
  mode: string | null;
  scope: "daily" | "monthly" | "tiktok_daily" | null;
  unlimited: boolean;
  plan_slug: string | null;
  plan_name: string | null;
  limit_source: "override" | "plan" | "fallback" | null;
  timezone: string | null;
  timezone_source: string | null;
  requested: number | null;
  daily: PostQuotaDailyBucket | null;
  monthly: PostQuotaMonthlyBucket | null;
  tiktok: PostQuotaTiktokAccount[];
  /**
   * The TikTok fields of a cap refusal, which the database reports at the top
   * level of the quota object rather than inside a bucket. They are absent on
   * a daily or a monthly refusal.
   */
  account_id: string | null;
  account_handle: string | null;
  limit: number | null;
  used: number | null;
  day: string | null;
  resets_at: string | null;
}

/** The refusals of the contract, in the vocabulary of the plan. */
export const POST_QUOTA_DAILY_EXCEEDED = "POST_QUOTA_DAILY_EXCEEDED";
export const POST_QUOTA_MONTHLY_EXCEEDED = "POST_QUOTA_MONTHLY_EXCEEDED";
export const TIKTOK_DAILY_CAP_EXCEEDED = "TIKTOK_DAILY_CAP_EXCEEDED";
export const POST_SCHEDULE_IN_PAST = "POST_SCHEDULE_IN_PAST";
export const POST_RETRY_PENDING = "POST_RETRY_PENDING";
export const POST_TRANSITION_NOT_ALLOWED = "POST_TRANSITION_NOT_ALLOWED";

export type PostQuotaCode =
  | typeof POST_QUOTA_DAILY_EXCEEDED
  | typeof POST_QUOTA_MONTHLY_EXCEEDED
  | typeof TIKTOK_DAILY_CAP_EXCEEDED
  | typeof POST_SCHEDULE_IN_PAST
  | typeof POST_RETRY_PENDING
  | typeof POST_TRANSITION_NOT_ALLOWED;

/** A refusal the browser reads. */
export interface PostQuotaError {
  code: PostQuotaCode;
  /** The message the database wrote, without the code prefix. */
  message: string | null;
  /** The quota of the refusal, when the database sent one. */
  quota: PostQuota | null;
}

/**
 * The live usage of one account, as the admin screens read it.
 *
 * The counts are the ones the DATABASE counts on the publish day in the zone
 * of the account, because that is the number a limit is measured against.
 */
export interface AdminPostQuotaUsage {
  userId: string;
  /** The posts already reserved for today, as the database counts them. */
  dailyUsed: number | null;
  /** The posts already reserved for this month, as the database counts them. */
  monthlyUsed: number | null;
}

/**
 * The outcome of the admin usage read.
 *
 * A read that FAILED is not a read that found nothing, and the two are
 * different facts: "these accounts posted nothing" and "nobody read
 * anything" must never look the same on a screen. A failed read carries no
 * rows, because no number was read at all.
 */
export type AdminPostQuotaUsageResult =
  | { ok: true; rows: AdminPostQuotaUsage[] }
  | { ok: false; rows: [] };

/**
 * The refusal a quota answers with.
 *
 * The scope of the quota is the window the database refused on: the day, the
 * month, or the TikTok cap of one account. The code names that window, so a
 * refusal is read as the limit the customer reached and not as the limit of
 * another one.
 */
export function postQuotaRefusalCode(quota: PostQuota): PostQuotaCode {
  if (quota.scope === "monthly") return POST_QUOTA_MONTHLY_EXCEEDED;
  if (quota.scope === "tiktok_daily") return TIKTOK_DAILY_CAP_EXCEEDED;
  return POST_QUOTA_DAILY_EXCEEDED;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readDaily(value: unknown): PostQuotaDailyBucket | null {
  const bucket = record(value);
  if (!bucket) return null;
  return {
    limit: numberOrNull(bucket.limit),
    used: numberOrNull(bucket.used),
    day: stringOrNull(bucket.day),
    resets_at: stringOrNull(bucket.resets_at),
  };
}

function readMonthly(value: unknown): PostQuotaMonthlyBucket | null {
  const bucket = record(value);
  if (!bucket) return null;
  return {
    limit: numberOrNull(bucket.limit),
    used: numberOrNull(bucket.used),
    month: stringOrNull(bucket.month),
    resets_at: stringOrNull(bucket.resets_at),
  };
}

function readTiktok(value: unknown): PostQuotaTiktokAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: PostQuotaTiktokAccount[] = [];
  for (const entry of value) {
    const row = record(entry);
    if (!row) continue;
    accounts.push({
      account_id: stringOrNull(row.account_id),
      account_handle: stringOrNull(row.account_handle),
      limit: numberOrNull(row.limit),
      used: numberOrNull(row.used),
      day: stringOrNull(row.day),
    });
  }
  return accounts;
}

/**
 * The quota object, read out of the jsonb the database sent.
 *
 * Every field is read as it came. A field that was not sent stays empty, and
 * nothing is derived from another field: a number this file composed would
 * be a number the customer never saw.
 */
export function parsePostQuotaPayload(value: unknown): PostQuota | null {
  const payload = record(value);
  if (!payload) return null;
  const scope = payload.scope;
  return {
    allowed: payload.allowed === true,
    mode: stringOrNull(payload.mode),
    scope: scope === "daily" || scope === "monthly" || scope === "tiktok_daily" ? scope : null,
    unlimited: payload.unlimited === true,
    plan_slug: stringOrNull(payload.plan_slug),
    plan_name: stringOrNull(payload.plan_name),
    limit_source: payload.limit_source === "override" || payload.limit_source === "plan" ||
        payload.limit_source === "fallback"
      ? payload.limit_source
      : null,
    timezone: stringOrNull(payload.timezone),
    timezone_source: stringOrNull(payload.timezone_source),
    requested: numberOrNull(payload.requested),
    daily: readDaily(payload.daily),
    monthly: readMonthly(payload.monthly),
    tiktok: readTiktok(payload.tiktok),
    account_id: stringOrNull(payload.account_id),
    account_handle: stringOrNull(payload.account_handle),
    limit: numberOrNull(payload.limit),
    used: numberOrNull(payload.used),
    day: stringOrNull(payload.day),
    resets_at: stringOrNull(payload.resets_at),
  };
}

/** The code of a refusal, read from the sentence the database raised. */
function codeOfMessage(message: string): PostQuotaCode | null {
  // The sentence is either the code on its own, or the code and its text
  // behind a colon. A sentence with no colon is the code itself.
  const separator = message.indexOf(":");
  const head = (separator === -1 ? message : message.slice(0, separator)).trim();
  switch (head) {
    case POST_QUOTA_DAILY_EXCEEDED:
    case POST_QUOTA_MONTHLY_EXCEEDED:
    case TIKTOK_DAILY_CAP_EXCEEDED:
    case POST_SCHEDULE_IN_PAST:
    case POST_RETRY_PENDING:
    case POST_TRANSITION_NOT_ALLOWED:
      return head;
    default:
      return null;
  }
}

/**
 * The legacy sentences.
 *
 * Before the jsonb detail existed, the database refused with a plain sentence
 * that named the limit in words. A refusal in that shape is still a refusal.
 */
function legacyCodeOfMessage(message: string): PostQuotaCode | null {
  const lower = message.toLowerCase();
  if (lower.includes("daily post limit")) return POST_QUOTA_DAILY_EXCEEDED;
  if (lower.includes("monthly post limit")) return POST_QUOTA_MONTHLY_EXCEEDED;
  if (lower.includes("tiktok daily limit")) return TIKTOK_DAILY_CAP_EXCEEDED;
  return null;
}

/** The text of the refusal, with the code prefix removed. */
function messageWithoutCode(message: string, code: PostQuotaCode): string | null {
  const trimmed = message.trim();
  // The sentence IS the code: there is no text of its own to show.
  if (trimmed.toUpperCase() === code) return null;
  const prefix = `${code}:`;
  if (trimmed.toUpperCase().startsWith(prefix)) {
    const rest = trimmed.slice(prefix.length).trim();
    return rest.length > 0 ? rest : null;
  }
  return trimmed.length > 0 ? trimmed : null;
}

/** The jsonb of the detail, when the detail carries one. */
function readDetails(details: unknown): Record<string, unknown> | null {
  if (typeof details !== "string") return record(details);
  const trimmed = details.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return record(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

/**
 * A refusal, read out of what a failed write answered.
 *
 * The browser sees the refusal in three shapes: the error of a PostgREST
 * write, the body of an answer from an edge function, and the error of a
 * fetch. All three are read here, so a caller does not have to know which one
 * it is holding.
 *
 * An answer that names no refusal is NOT a refusal: the caller keeps its own
 * handling for a fault it does not recognise.
 */
export function parsePostQuotaError(error: unknown): PostQuotaError | null {
  if (!error) return null;
  const asRecord = record(error);
  if (!asRecord) return null;

  const details = readDetails(asRecord.details);
  const candidates = [
    typeof asRecord.message === "string" ? asRecord.message : "",
    typeof asRecord.error === "string" ? asRecord.error : "",
    typeof details?.message === "string" ? details.message : "",
    typeof details?.error === "string" ? details.error : "",
  ].filter((entry) => entry.length > 0);

  let code: PostQuotaCode | null = null;
  let source = "";
  for (const candidate of candidates) {
    code = codeOfMessage(candidate) ?? legacyCodeOfMessage(candidate);
    if (code) {
      source = candidate;
      break;
    }
  }
  if (!code) return null;

  return {
    code,
    message: messageWithoutCode(source, code),
    quota: parsePostQuotaPayload(details ?? asRecord.quota),
  };
}

/**
 * The refusal of an answer that carries a typed code.
 *
 * The edge functions answer a refusal with the code of the refusal in the
 * body, and the quota object beside it. A body with no code is not a refusal.
 */
export function parsePostQuotaResponse(body: unknown): PostQuotaError | null {
  const payload = record(body);
  if (!payload) return null;
  const code = stringOrNull(payload.code);
  if (!code) return null;
  const known: PostQuotaCode[] = [
    POST_QUOTA_DAILY_EXCEEDED,
    POST_QUOTA_MONTHLY_EXCEEDED,
    TIKTOK_DAILY_CAP_EXCEEDED,
    POST_SCHEDULE_IN_PAST,
    POST_RETRY_PENDING,
    POST_TRANSITION_NOT_ALLOWED,
  ];
  // The route-level codes are the route's vocabulary; they name the same
  // refusals as the database codes and are read as such.
  const mapped: Record<string, PostQuotaCode> = {
    SCHEDULED_AT_IN_PAST: POST_SCHEDULE_IN_PAST,
  };
  const quota = parsePostQuotaPayload(payload.quota);
  // The generic quota code names the day, the month or the TikTok cap of one
  // account without saying which. The quota object beside it names the
  // window, so the refusal is read as the limit the customer actually
  // reached and not as the limit of another one.
  const resolved = code === "POST_QUOTA_EXCEEDED"
    ? quota
      ? postQuotaRefusalCode(quota)
      : POST_QUOTA_DAILY_EXCEEDED
    : known.includes(code as PostQuotaCode)
    ? code as PostQuotaCode
    : mapped[code];
  if (!resolved) return null;
  const message = typeof payload.error === "string"
    ? payload.error
    : typeof payload.message === "string"
    ? payload.message
    : null;
  return {
    code: resolved,
    message,
    quota,
  };
}
