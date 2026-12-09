import { describe, expect, it } from 'vitest';
import {
  formatPostQuotaBulkMessage,
  formatPostQuotaHint,
  formatPostQuotaMessage,
  formatQuotaDate,
  formatQuotaMonth,
  isKnownTimezone,
  quotaDayLooksFull,
  type Translate,
} from './postQuotaMessage';
import { POST_QUOTA_COPY } from './postQuotaCopy';
import {
  parsePostQuotaPayload,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
  type PostQuota,
} from '../domain/postQuota';

/**
 * The translator of the test: the English copy of section 4.14.
 *
 * It answers like i18next does: the copy of the key when the bundle has it,
 * the default of the call site otherwise. The keys of the slice carry their
 * namespace, so the copy is looked up without it.
 */
const COPY: Record<string, string> = {
  postQuotaDaily: POST_QUOTA_COPY.postQuotaDaily,
  postQuotaDailyOverride: POST_QUOTA_COPY.postQuotaDailyOverride,
  postQuotaDailyBulk: POST_QUOTA_COPY.postQuotaDailyBulk,
  postQuotaMonthly: POST_QUOTA_COPY.postQuotaMonthly,
  postQuotaMonthlyOverride: POST_QUOTA_COPY.postQuotaMonthlyOverride,
  tiktokDailyCap: POST_QUOTA_COPY.tiktokDailyCap,
  postQuotaNoTimezone: POST_QUOTA_COPY.postQuotaNoTimezone,
  postScheduleInPast: POST_QUOTA_COPY.postScheduleInPast,
  postTransitionNotAllowed: POST_QUOTA_COPY.postTransitionNotAllowed,
  postRetryPending: POST_QUOTA_COPY.postRetryPending,
  postQuotaHintFull: POST_QUOTA_COPY.postQuotaHintFull,
  "toast.postQuotaReached": POST_QUOTA_COPY.toastPostQuotaReached,
};

const t = ((key: string, fallback?: string) => {
  const name = key.startsWith("post:") ? key.slice("post:".length) : key;
  return COPY[name] ?? fallback ?? key;
}) as unknown as Translate;

function quota(overrides: Partial<Record<string, unknown>> = {}): PostQuota {
  return parsePostQuotaPayload({
    allowed: false,
    mode: 'reservation',
    scope: 'daily',
    unlimited: false,
    plan_slug: 'pro',
    plan_name: 'Pro',
    limit_source: 'plan',
    timezone: 'Asia/Kuwait',
    requested: 1,
    daily: { limit: 30, used: 30, day: '2026-12-04', resets_at: '2026-12-04T21:00:00Z' },
    monthly: { limit: 900, used: 412, month: '2026-12', resets_at: '2026-12-31T21:00:00Z' },
    tiktok: [],
    ...overrides,
  }) as PostQuota;
}

describe('formatPostQuotaMessage', () => {
  it('names the plan, the limit, the count and the day the server sent', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_DAILY_EXCEEDED,
      message: null,
      quota: quota(),
    });
    expect(message).toContain('Pro');
    expect(message).toContain('30');
    expect(message).toContain('2026');
    expect(message).toContain('December');
  });

  it('says "your account" when the limit came from the account, not from a plan', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_DAILY_EXCEEDED,
      message: null,
      quota: quota({ limit_source: 'override' }),
    });
    expect(message).toContain('your account allows');
    expect(message).not.toContain('your Pro plan');
  });

  it('says "your account" when the server named no plan at all', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_DAILY_EXCEEDED,
      message: null,
      quota: quota({ plan_slug: '', plan_name: '' }),
    });
    expect(message).toContain('your account allows');
    expect(message).not.toContain('  plan');
  });

  it('names the month and the reset of the monthly refusal', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_MONTHLY_EXCEEDED,
      message: null,
      quota: quota({ scope: 'monthly' }),
    });
    expect(message).toContain('900');
    expect(message).toContain('412');
    expect(message).toContain('December');
  });

  it('names the handle of the TikTok account', () => {
    const message = formatPostQuotaMessage(t, {
      code: TIKTOK_DAILY_CAP_EXCEEDED,
      message: null,
      quota: parsePostQuotaPayload({
        allowed: false,
        scope: 'tiktok_daily',
        account_handle: 'mybrand',
        limit: 10,
        used: 10,
        day: '2026-12-04',
        timezone: 'Asia/Kuwait',
        tiktok: [],
      }) as PostQuota,
    });
    expect(message).toContain('@mybrand');
    expect(message).toContain('10');
  });

  it('gives every refusal its own sentence', () => {
    expect(formatPostQuotaMessage(t, { code: POST_SCHEDULE_IN_PAST, message: null, quota: null }))
      .toBe('That time has already passed. Choose a later time.');
    expect(formatPostQuotaMessage(t, { code: POST_RETRY_PENDING, message: null, quota: null }))
      .toBe('This post is being retried. You can change it once the retry has finished.');
    expect(formatPostQuotaMessage(t, { code: POST_TRANSITION_NOT_ALLOWED, message: null, quota: null }))
      .toBe('This post can no longer be changed.');
  });

  it('falls back to the message of the server when it sent one', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_DAILY_EXCEEDED,
      message: 'The day of 2026-12-04 is full.',
      quota: null,
    });
    expect(message).toContain('The day of 2026-12-04 is full.');
  });
});

describe('the timezone of the days (test 58)', () => {
  it('keeps the day the database returned', () => {
    // The day is a day in the zone of the account. Re-deriving it from a
    // timestamp in the zone of the browser would move it.
    expect(formatQuotaDate('2026-12-04', 'Asia/Kuwait')).toContain('4');
    expect(formatQuotaDate('2026-12-04', 'Asia/Kuwait')).toContain('December');
  });

  it('falls back to UTC and says so when the zone is unknown', () => {
    const message = formatPostQuotaMessage(t, {
      code: POST_QUOTA_DAILY_EXCEEDED,
      message: null,
      quota: quota({ timezone: 'Not/AZone' }),
    });
    expect(message).toContain('UTC');
    expect(message).toContain('Set your timezone in Settings.');
  });

  it('knows which zones the runtime accepts', () => {
    expect(isKnownTimezone('Asia/Kuwait')).toBe(true);
    expect(isKnownTimezone('UTC')).toBe(true);
    expect(isKnownTimezone('Not/AZone')).toBe(false);
    expect(isKnownTimezone(null)).toBe(false);
  });

  it('names the month the database returned', () => {
    expect(formatQuotaMonth('2026-12')).toBe('December');
    expect(formatQuotaMonth('2026-12', 'ar')).toContain('ديسمبر');
    expect(formatQuotaMonth(null)).toBe('');
    expect(formatQuotaMonth('not-a-month')).toBe('not-a-month');
  });
});

describe('the hint of a day', () => {
  it('is a notice, and it says that the server decides', () => {
    const hint = formatPostQuotaHint(t);
    expect(hint).toContain('You can still submit');
    expect(hint).toContain('the server decides');
  });

  it('knows when a day looks full and never when it does not', () => {
    expect(quotaDayLooksFull(quota())).toBe(true);
    expect(quotaDayLooksFull(quota({ daily: { limit: 30, used: 12, day: '2026-12-04' } }))).toBe(false);
    expect(quotaDayLooksFull(null)).toBe(false);
    // A day the server did not count is never full.
    expect(quotaDayLooksFull(quota({ daily: { used: 30, day: '2026-12-04' } }))).toBe(false);
  });
});

describe('formatPostQuotaBulkMessage', () => {
  it('names the requested count, the room and the limit', () => {
    const message = formatPostQuotaBulkMessage(t, quota({ daily: { limit: 30, used: 25, day: '2026-12-04' } }), 10);
    expect(message).toContain('10');
    expect(message).toContain('5');
    expect(message).toContain('30');
  });
});
