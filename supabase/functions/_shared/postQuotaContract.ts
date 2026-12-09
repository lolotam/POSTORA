/**
 * The post-quota error contract.
 *
 * WHY A SHARED PARSER AND NOT A SHARED LIMIT
 * -----------------------------------------
 * The plan of section 4.9 puts every limit, every count and every decision in
 * Postgres. The database refuses the write; this module only reads what the
 * refusal says and turns it into the fields the routes answer with.
 *
 * So there is NO limit number in this file, no counting, no comparison, and no
 * decision of any kind. A route that wants to know whether a post may be
 * published asks the database. This module answers one question only: what did
 * the database say when it refused?
 *
 * The refusal arrives as a Postgres error whose `details` carry the jsonb of
 * section 4.9. Older builds of the database raised a plain message instead,
 * so the parser also understands the legacy sentences.
 */

/** The refusals of section 4.9, in the vocabulary of the plan. */
export const POST_QUOTA_DAILY_EXCEEDED = "POST_QUOTA_DAILY_EXCEEDED";
export const POST_QUOTA_MONTHLY_EXCEEDED = "POST_QUOTA_MONTHLY_EXCEEDED";
export const TIKTOK_DAILY_CAP_EXCEEDED = "TIKTOK_DAILY_CAP_EXCEEDED";
export const POST_SCHEDULE_IN_PAST = "POST_SCHEDULE_IN_PAST";
export const POST_RETRY_PENDING = "POST_RETRY_PENDING";
export const POST_TRANSITION_NOT_ALLOWED = "POST_TRANSITION_NOT_ALLOWED";

/** Every code this module can report. */
export type PostQuotaCode =
  | typeof POST_QUOTA_DAILY_EXCEEDED
  | typeof POST_QUOTA_MONTHLY_EXCEEDED
  | typeof TIKTOK_DAILY_CAP_EXCEEDED
  | typeof POST_SCHEDULE_IN_PAST
  | typeof POST_RETRY_PENDING
  | typeof POST_TRANSITION_NOT_ALLOWED;

/** The daily bucket, as the database reports it. */
export interface PostQuotaDailyBucket {
  limit: number | null;
  used: number | null;
  /** The day as the database returned it. Never re-derived from a timestamp. */
  day: string | null;
  resets_at: string | null;
}

/** The monthly bucket, as the database reports it. */
export interface PostQuotaMonthlyBucket {
  limit: number | null;
  used: number | null;
  /** The month as the database returned it, `YYYY-MM`. */
  month: string | null;
  resets_at: string | null;
}

/** One TikTok account, as the database reports it. */
export interface PostQuotaTiktokAccount {
  account_id: string | null;
  account_handle: string | null;
  limit: number | null;
  used: number | null;
  day: string | null;
}

/**
 * The quota object of section 4.9.
 *
 * Every field is optional because the object is read from whatever the
 * database sent. A field that was not sent is absent, not guessed.
 */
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
   * a daily or monthly refusal.
   */
  account_id: string | null;
  account_handle: string | null;
  limit: number | null;
  used: number | null;
  day: string | null;
  resets_at: string | null;
}

/** A refusal the database raised, read into its parts. */
export interface ParsedPostQuotaError {
  code: PostQuotaCode;
  /** The message the database raised, without the code prefix. */
  message: string | null;
  /** The quota object of the refusal, when the database sent one. */
  quota: PostQuota | null;
}

/**
 * The shape of a Postgres error as the Supabase client hands it over.
 *
 * `details` carries the jsonb of section 4.9 on a modern database. `message`
 * carries the raised sentence. `hint` is not read: a hint is advice, not a
 * refusal.
 */
interface DatabaseErrorLike {
  message?: unknown;
  details?: unknown;
  code?: unknown;
  error?: unknown;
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

function booleanOrFalse(value: unknown): boolean {
  return value === true;
}

function readBucket(value: unknown): PostQuotaDailyBucket | PostQuotaMonthlyBucket | null {
  const bucket = record(value);
  if (!bucket) return null;
  return {
    limit: numberOrNull(bucket.limit),
    used: numberOrNull(bucket.used),
    day: stringOrNull(bucket.day),
    month: stringOrNull(bucket.month),
    resets_at: stringOrNull(bucket.resets_at),
  } as PostQuotaDailyBucket & PostQuotaMonthlyBucket;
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
 * Reads the quota object of section 4.9 out of a jsonb document.
 *
 * The document is read field by field. A field that is missing, of the wrong
 * type, or empty stays empty; nothing is derived, rounded or defaulted from
 * another field, because a number this module invented would be a number the
 * customer never saw.
 */
export function parsePostQuotaPayload(value: unknown): PostQuota | null {
  const payload = record(value);
  if (!payload) return null;
  const scope = payload.scope;
  return {
    allowed: booleanOrFalse(payload.allowed),
    mode: stringOrNull(payload.mode),
    scope: scope === "daily" || scope === "monthly" || scope === "tiktok_daily" ? scope : null,
    unlimited: booleanOrFalse(payload.unlimited),
    plan_slug: stringOrNull(payload.plan_slug),
    plan_name: stringOrNull(payload.plan_name),
    limit_source: payload.limit_source === "override" || payload.limit_source === "plan" ||
        payload.limit_source === "fallback"
      ? payload.limit_source
      : null,
    timezone: stringOrNull(payload.timezone),
    timezone_source: stringOrNull(payload.timezone_source),
    requested: numberOrNull(payload.requested),
    daily: readBucket(payload.daily) as PostQuotaDailyBucket | null,
    monthly: readBucket(payload.monthly) as PostQuotaMonthlyBucket | null,
    tiktok: readTiktok(payload.tiktok),
    account_id: stringOrNull(payload.account_id),
    account_handle: stringOrNull(payload.account_handle),
    limit: numberOrNull(payload.limit),
    used: numberOrNull(payload.used),
    day: stringOrNull(payload.day),
    resets_at: stringOrNull(payload.resets_at),
  };
}

/**
 * The code of a refusal, read from the sentence the database raised.
 *
 * The sentence of section 4.9 is `<CODE>: <text>`. The code is therefore the
 * text in front of the first colon, when that text is one of the codes. A
 * sentence with no colon is the code itself.
 */
function codeOfMessage(message: string): PostQuotaCode | null {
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
 * that named the limit in words. A refusal that arrives in that shape is still
 * a refusal, and it is still one of the two daily or monthly limits, so it is
 * reported with the code of the section 4.9 that replaced it.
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
 * Reads a refusal out of a database error.
 *
 * The error may carry the jsonb of section 4.9 in `details`, the raised
 * sentence in `message`, or both. A refusal that carries neither is not a
 * refusal this module can name, and it answers `null` so the caller keeps its
 * own handling for a fault it does not recognise.
 */
export function parsePostQuotaDbError(error: unknown): ParsedPostQuotaError | null {
  if (!error) return null;

  const asRecord = record(error);
  if (!asRecord) return null;

  const details = readDetails(asRecord.details);
  const message = typeof asRecord.message === "string"
    ? asRecord.message
    : typeof asRecord.error === "string"
    ? asRecord.error
    : "";

  // The code may sit in the message of the error or in the message the
  // database raised inside the detail. Both are read.
  const candidates = [
    message,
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

  const quota = parsePostQuotaPayload(details);

  return {
    code,
    message: messageWithoutCode(source, code),
    quota,
  };
}

/**
 * The fields a route answers a refusal with.
 *
 * Every route that answers a refusal uses these fields, so the code, the
 * message and the quota object are the same everywhere. The `quota` field is
 * absent when the database sent no quota object, and never carries a
 * placeholder.
 */
export function postQuotaResponseFields(
  quota: PostQuota | null,
  override?: { code?: PostQuotaCode; message?: string | null },
): { code: PostQuotaCode; message: string | null; quota?: PostQuota } {
  const fields: { code: PostQuotaCode; message: string | null; quota?: PostQuota } = {
    code: override?.code ?? POST_QUOTA_DAILY_EXCEEDED,
    message: override?.message ?? null,
  };
  if (quota) fields.quota = quota;
  return fields;
}
