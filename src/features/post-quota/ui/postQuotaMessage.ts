import { useMemo } from 'react';
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  parsePostQuotaPayload,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_SCHEDULE_IN_PAST,
  POST_RETRY_PENDING,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
  type PostQuota,
  type PostQuotaError,
} from '../domain/postQuota';
import { POST_QUOTA_COPY } from './postQuotaCopy';

/**
 * The message a customer reads.
 *
 * The numbers and the names in the message are the ones the DATABASE sent.
 * Nothing here computes a limit, a count or a day: the message names what
 * the server said, so the customer never sees a number the server did not
 * count.
 *
 * The keys carry their namespace (`post:key`), because the quota is talked
 * about from pages whose own namespace is something else. A qualified key
 * resolves in the bundle that owns the copy wherever it is read from.
 */

/** The translation function of the app. */
export type Translate = TFunction;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Fills the placeholders of a sentence.
 *
 * The placeholders are filled here and not by the translator, so the message
 * reads the same whichever translator handed the sentence over: a translator
 * that does not interpolate would otherwise show a customer the raw
 * "{{limit}}" of a sentence.
 */
function fill(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce(
    (text, [token, value]) => text.replace(new RegExp(`\\{\\{${token}\\}\\}`, "g"), value),
    template,
  );
}

/**
 * The zone the days are counted in.
 *
 * The zone is the one the database used. It is never re-derived from the
 * browser: the browser's zone is the zone of the screen, and the days are
 * counted in the zone of the account.
 */
function quotaTimezone(quota: PostQuota | null): string | null {
  const zone = quota?.timezone;
  return typeof zone === 'string' && zone.length > 0 ? zone : null;
}

/**
 * Whether the runtime knows the zone.
 *
 * `Intl` accepts every zone it was built with and rejects the others with a
 * RangeError. A zone the runtime does not know is a zone the message cannot
 * date a day in, so the day is shown in UTC and SAYS so.
 */
export function isKnownTimezone(zone: string | null): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A date, formatted in the zone of the account.
 *
 * The day is formatted from the DAY the database returned, not from a
 * timestamp: the day is a day in the zone of the account, and turning it
 * into an instant in the zone of the browser would move it.
 *
 * A zone the runtime rejects falls back to UTC, and the label says UTC, so
 * the customer is never shown a day in a zone nobody named.
 */
export function formatQuotaDate(
  value: string | null,
  zone: string | null,
  locale?: string,
): string {
  if (!value) return "";
  const known = isKnownTimezone(zone);
  const effective = known ? zone as string : "UTC";
  // A bare day ("2026-12-04") is read as that day at midnight UTC, and then
  // shown in the zone of the account. A day at midnight UTC is the PREVIOUS
  // day in a zone behind UTC, so a bare day is formatted as a date-only
  // value instead: the day the server named is the day shown.
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (dateOnly) {
    const parts = value.split("-").map((part) => Number.parseInt(part, 10));
    const month = parts[1] ?? 1;
    const day = parts[2] ?? 1;
    const year = parts[0] ?? 1970;
    const monthName = new Intl.DateTimeFormat(locale ?? "en-US", {
      month: "long",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(year, month - 1, day)));
    const dayNumber = new Intl.DateTimeFormat(locale ?? "en-US", {
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(year, month - 1, day)));
    return `${dayNumber} ${monthName} ${year}`;
  }
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return value;
  return new Intl.DateTimeFormat(locale ?? "en-US", {
    dateStyle: "medium",
    timeZone: effective,
  }).format(instant);
}

/**
 * A month, named.
 *
 * The month the database returned is a month of the account ("2026-12"), and
 * a month has no zone: it is the same month everywhere. It is shown at the
 * first of the month in UTC, so the name is the name of that month.
 */
export function formatQuotaMonth(value: string | null, locale?: string): string {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return value;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  if (!Number.isFinite(year) || month < 1 || month > 12) return value;
  return new Intl.DateTimeFormat(locale ?? "en-US", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

/**
 * The day of an instant, in the zone of the account.
 *
 * The answer is the day the database counts a post on: "2026-12-04". Two
 * instants of the same day in that zone have the same key, and an instant of
 * the next day in that zone does not.
 */
export function quotaDayKey(value: string, zone: string | null): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return value.slice(0, 10);
  const effective = isKnownTimezone(zone) ? zone as string : "UTC";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: effective,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(instant);
  } catch {
    return value.slice(0, 10);
  }
}

/**
 * The message of a refusal.
 *
 * Every refusal gets its own key, so the customer reads a sentence about the
 * thing that actually happened and not a generic "something went wrong".
 */
export function formatPostQuotaMessage(
  t: Translate,
  error: PostQuotaError,
  locale?: string,
): string {
  const quota = error.quota;
  switch (error.code) {
    case POST_QUOTA_DAILY_EXCEEDED: {
      const daily = quota?.daily;
      // A refusal with no quota object carries no numbers to show. The
      // message of the server is then the whole answer: an empty sentence
      // with blanks in it would be worse than the server's own words.
      if (!daily) return serverMessage(t, error);
      const timezone = quotaTimezone(quota);
      const plan = quota?.plan_name ?? quota?.plan_slug ?? "";
      const values = {
        limit: String(daily.limit ?? ""),
        used: String(daily.used ?? ""),
        day: formatQuotaDate(daily.day, timezone, locale),
      };
      // The days are counted in the zone of the account. An account with no
      // zone of its own is counted in UTC, and the database says so in
      // `timezone_source`; a zone the runtime rejects is UTC as well. Either
      // way the customer is told that the days are counted in UTC.
      const showUtcNote = quota?.timezone_source === "default" || !isKnownTimezone(timezone);
      // A limit that came from the account rather than from the plan says
      // "your account", not "your plan": the customer of an account on a
      // shared plan does not have a plan. A limit with no plan named at all
      // is an account limit too.
      const base = quota?.limit_source === "override" || !plan
        ? fill(t("post:postQuotaDailyOverride", POST_QUOTA_COPY.postQuotaDailyOverride), values)
        : fill(t("post:postQuotaDaily", POST_QUOTA_COPY.postQuotaDaily), { ...values, plan });
      return withTimezoneNote(t, base, !showUtcNote);
    }
    case POST_QUOTA_MONTHLY_EXCEEDED: {
      const monthly = quota?.monthly;
      if (!monthly) return serverMessage(t, error);
      const timezone = quotaTimezone(quota);
      const plan = quota?.plan_name ?? quota?.plan_slug ?? "";
      const values = {
        limit: String(monthly.limit ?? ""),
        used: String(monthly.used ?? ""),
        month: formatQuotaMonth(monthly.month, locale),
        resetsAt: formatQuotaDate(monthly.resets_at, timezone, locale),
      };
      // The months are counted in the zone of the account: an account with no
      // zone of its own is counted in UTC, and a zone the runtime rejects is
      // UTC as well.
      const showUtcNote = quota?.timezone_source === "default" || !isKnownTimezone(timezone);
      const base = quota?.limit_source === "override" || !plan
        ? fill(t("post:postQuotaMonthlyOverride", POST_QUOTA_COPY.postQuotaMonthlyOverride), values)
        : fill(t("post:postQuotaMonthly", POST_QUOTA_COPY.postQuotaMonthly), { ...values, plan });
      return withTimezoneNote(t, base, !showUtcNote);
    }
    case TIKTOK_DAILY_CAP_EXCEEDED: {
      const timezone = quotaTimezone(quota);
      const handle = quota?.account_handle
        ?? quota?.tiktok.find((account) => account.account_handle)?.account_handle
        ?? "";
      const limit = quota?.limit ?? quota?.tiktok[0]?.limit ?? null;
      const used = quota?.used ?? quota?.tiktok[0]?.used ?? null;
      const day = quota?.day ?? quota?.tiktok[0]?.day ?? null;
      if (!handle && limit === null && used === null) return serverMessage(t, error);
      return fill(t("post:tiktokDailyCap", POST_QUOTA_COPY.tiktokDailyCap), {
        handle,
        limit: String(limit ?? ""),
        used: String(used ?? ""),
        day: formatQuotaDate(day, timezone, locale),
      });
    }
    case POST_SCHEDULE_IN_PAST:
      return t("post:postScheduleInPast", POST_QUOTA_COPY.postScheduleInPast);
    case POST_RETRY_PENDING:
      return t("post:postRetryPending", POST_QUOTA_COPY.postRetryPending);
    case POST_TRANSITION_NOT_ALLOWED:
      return t("post:postTransitionNotAllowed", POST_QUOTA_COPY.postTransitionNotAllowed);
    default:
      return serverMessage(t, error);
  }
}

/**
 * The message of the server, when the server sent one.
 *
 * A refusal of the database carries a sentence of its own. The fallback of
 * the app is the sentence of the limit, for the refusals that carry no
 * numbers to show.
 */
function serverMessage(t: Translate, error: PostQuotaError): string {
  return error.message
    ?? t("post:toast.postQuotaReached", POST_QUOTA_COPY.toastPostQuotaReached);
}

/**
 * The sentence of a day the runtime cannot date.
 *
 * The customer must know that the day is shown in UTC, or the day of the
 * message is a day in a zone nobody named.
 */
function withTimezoneNote(t: Translate, message: string, zoneKnown: boolean): string {
  if (zoneKnown) return message;
  return `${message} ${t("post:postQuotaNoTimezone", POST_QUOTA_COPY.postQuotaNoTimezone)}`;
}

/**
 * The notice of a day that looks full.
 *
 * It is a NOTICE and not a gate: the customer may still submit, and the
 * server decides. The wording says so, because a notice that reads like a
 * refusal is a refusal the customer cannot act on.
 */
export function formatPostQuotaHint(t: Translate): string {
  return t("post:postQuotaHintFull", POST_QUOTA_COPY.postQuotaHintFull);
}

/**
 * The notice of a bulk request that does not fit the day.
 *
 * The numbers are the ones the server sent: the day has room for what the
 * server says it has room for.
 */
export function formatPostQuotaBulkMessage(
  t: Translate,
  quota: PostQuota | null,
  requested: number,
  locale?: string,
): string {
  const daily = quota?.daily;
  const limit = daily?.limit;
  const used = daily?.used;
  // An unlimited plan has no limit to reach, and the database sends -1 for
  // it. An admin on a finite plan is unlimited too, and the database sends
  // the plan's limit beside `unlimited: true`. Neither has a finite room, so
  // the room is unknown and the limit is shown as the server sent it.
  const unlimited = quota?.unlimited === true || (typeof limit === "number" && limit < 0);
  const room = !unlimited && typeof limit === "number" && typeof used === "number"
    ? Math.max(0, limit - used)
    : null;
  return fill(t("post:postQuotaDailyBulk", POST_QUOTA_COPY.postQuotaDailyBulk), {
    requested: String(requested),
    room: String(room ?? ""),
    limit: String(limit ?? ""),
    day: formatQuotaDate(daily?.day ?? null, quotaTimezone(quota), locale),
  });
}

/**
 * Whether a day looks full.
 *
 * "Looks full" means the day has no room left in what the server counted.
 * It is a NOTICE, never a gate: the submit button is never disabled by it,
 * because the server may count a day the browser cannot see.
 */
export function quotaDayLooksFull(quota: PostQuota | null): boolean {
  const daily = quota?.daily;
  if (!daily) return false;
  // An unlimited plan has no limit to reach: the database sends -1 for it.
  // An admin on a finite plan is unlimited too, and the database sends the
  // plan's limit beside `unlimited: true`. Neither day is ever full.
  if (quota?.unlimited === true) return false;
  if (typeof daily.limit !== "number" || daily.limit < 0) return false;
  if (typeof daily.used !== "number") return false;
  return daily.used >= daily.limit;
}

/**
 * The quota copy of the app, in the language of the app.
 *
 * The hook owns the namespace and the locale of the copy, so a page that
 * talks about a quota from another namespace still reads the Arabic of the
 * quota and still dates its days in the language of the reader.
 */
export interface PostQuotaMessages {
  formatMessage: (error: PostQuotaError) => string;
  formatHint: () => string;
  formatBulk: (quota: PostQuota | null, requested: number) => string;
}

/**
 * The sentence of a refused BULK move of posts.
 *
 * A bulk move of many posts is refused as a whole, so the customer reads a
 * sentence about the bulk: how many posts were selected and how much room
 * the day has left. Every other refusal (a single post, the month, the TikTok
 * cap) keeps the sentence of a single post.
 */
export function bulkRescheduleRefusalMessage(
  refusal: PostQuotaError,
  messages: Pick<PostQuotaMessages, "formatMessage" | "formatBulk">,
  selectedCount: number,
): string {
  if (refusal.code === POST_QUOTA_DAILY_EXCEEDED && refusal.quota?.daily) {
    // The server counts the posts the request tried to move; the selection is
    // the fallback when the refusal carries no count of its own.
    const requested = refusal.quota.requested
      ?? (selectedCount > 1 ? selectedCount : 1);
    return messages.formatBulk(refusal.quota, requested);
  }
  return messages.formatMessage(refusal);
}

export function usePostQuotaMessages(): PostQuotaMessages {
  const { t, i18n } = useTranslation("post");
  // A translator that carries no instance of i18next (a test double) has no
  // language to read, and the copy is then dated in the default locale.
  const locale = i18n?.language;
  // The formatters keep their identity for as long as the language does, so a
  // caller that holds one in a callback dependency does not rebuild that
  // callback on every render.
  return useMemo(
    () => ({
      formatMessage: (error: PostQuotaError) => formatPostQuotaMessage(t, error, locale),
      formatHint: () => formatPostQuotaHint(t),
      formatBulk: (quota: PostQuota | null, requested: number) =>
        formatPostQuotaBulkMessage(t, quota, requested, locale),
    }),
    [t, locale],
  );
}
