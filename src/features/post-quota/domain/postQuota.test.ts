import { describe, expect, it } from 'vitest';
import {
  parsePostQuotaError,
  parsePostQuotaPayload,
  parsePostQuotaResponse,
  postQuotaRefusalCode,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
} from '../domain/postQuota';

const DETAIL = {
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
};

describe('parsePostQuotaPayload', () => {
  it('reads the quota the database sent', () => {
    const quota = parsePostQuotaPayload(DETAIL);
    expect(quota?.daily?.day).toBe('2026-12-04');
    expect(quota?.daily?.limit).toBe(30);
    expect(quota?.daily?.used).toBe(30);
    expect(quota?.monthly?.month).toBe('2026-12');
    expect(quota?.plan_name).toBe('Pro');
    expect(quota?.timezone).toBe('Asia/Kuwait');
  });

  it('leaves every field empty when the shape is wrong', () => {
    const quota = parsePostQuotaPayload({ daily: 'not a bucket', tiktok: 'not a list' });
    expect(quota?.daily).toBeNull();
    expect(quota?.monthly).toBeNull();
    expect(quota?.tiktok).toEqual([]);
    expect(quota?.limit_source).toBeNull();
    expect(quota?.scope).toBeNull();
  });

  it('answers nothing for a payload that is not an object', () => {
    expect(parsePostQuotaPayload(null)).toBeNull();
    expect(parsePostQuotaPayload('nope')).toBeNull();
  });
});

describe('parsePostQuotaError', () => {
  it('reads the daily refusal out of the details', () => {
    const parsed = parsePostQuotaError({
      message: 'POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached for 2026-12-04.',
      details: JSON.stringify(DETAIL),
    });
    expect(parsed?.code).toBe(POST_QUOTA_DAILY_EXCEEDED);
    expect(parsed?.message).toBe('Daily post limit reached for 2026-12-04.');
    expect(parsed?.quota?.daily?.day).toBe('2026-12-04');
  });

  it('reads a message that is the code on its own', () => {
    // A PostgREST error carries the message of the raised error, and that
    // message may be the code itself with no text behind a colon.
    const parsed = parsePostQuotaError({
      code: '23514',
      message: 'POST_QUOTA_DAILY_EXCEEDED',
      details: JSON.stringify(DETAIL),
    });
    expect(parsed?.code).toBe(POST_QUOTA_DAILY_EXCEEDED);
    // The code is not a sentence of its own, so no sentence is shown for it.
    expect(parsed?.message).toBeNull();
    expect(parsed?.quota?.daily?.limit).toBe(30);
  });

  it('reads the monthly refusal by its own code', () => {
    const parsed = parsePostQuotaError({
      message: 'POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached.',
      details: JSON.stringify({ ...DETAIL, scope: 'monthly' }),
    });
    expect(parsed?.code).toBe(POST_QUOTA_MONTHLY_EXCEEDED);
  });

  it('reads the TikTok cap and the handle of the account', () => {
    const parsed = parsePostQuotaError({
      message: 'TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @mybrand.',
      details: JSON.stringify({
        allowed: false,
        scope: 'tiktok_daily',
        account_handle: 'mybrand',
        limit: 10,
        used: 10,
        day: '2026-12-04',
        tiktok: [],
      }),
    });
    expect(parsed?.code).toBe(TIKTOK_DAILY_CAP_EXCEEDED);
    expect(parsed?.quota?.account_handle).toBe('mybrand');
  });

  it('reads a past schedule and a queued retry', () => {
    expect(parsePostQuotaError({ message: 'POST_SCHEDULE_IN_PAST: choose a later time.' })?.code)
      .toBe(POST_SCHEDULE_IN_PAST);
    expect(parsePostQuotaError({ message: 'POST_RETRY_PENDING: being retried.' })?.code)
      .toBe(POST_RETRY_PENDING);
  });

  it('still understands the legacy sentences', () => {
    expect(parsePostQuotaError({ message: 'Daily post limit reached. Upgrade.' })?.code)
      .toBe(POST_QUOTA_DAILY_EXCEEDED);
    expect(parsePostQuotaError({ message: 'Monthly post limit reached. Upgrade.' })?.code)
      .toBe(POST_QUOTA_MONTHLY_EXCEEDED);
  });

  it('answers nothing for a fault that names no refusal', () => {
    expect(parsePostQuotaError({ message: 'connection reset by peer' })).toBeNull();
    expect(parsePostQuotaError(null)).toBeNull();
    expect(parsePostQuotaError('Daily post limit reached')).toBeNull();
  });
});

describe('parsePostQuotaResponse', () => {
  it('reads the route-level codes as the refusals they name', () => {
    expect(parsePostQuotaResponse({ code: 'POST_QUOTA_EXCEEDED', error: 'full' })?.code)
      .toBe(POST_QUOTA_DAILY_EXCEEDED);
    expect(parsePostQuotaResponse({ code: 'SCHEDULED_AT_IN_PAST', error: 'past' })?.code)
      .toBe(POST_SCHEDULE_IN_PAST);
    expect(parsePostQuotaResponse({ code: 'TIKTOK_DAILY_CAP_EXCEEDED', error: 'cap' })?.code)
      .toBe(TIKTOK_DAILY_CAP_EXCEEDED);
  });

  it('carries the quota the route sent', () => {
    const parsed = parsePostQuotaResponse({
      code: 'POST_QUOTA_EXCEEDED',
      error: 'full',
      quota: DETAIL,
    });
    expect(parsed?.quota?.daily?.day).toBe('2026-12-04');
  });

  it('reads the generic code with the window the quota names', () => {
    // One code names the day, the month or the TikTok cap of one account
    // without saying which. The quota beside it says which, and the refusal
    // is read as the limit the customer actually reached.
    const monthly = parsePostQuotaResponse({
      code: 'POST_QUOTA_EXCEEDED',
      error: 'full',
      quota: { ...DETAIL, scope: 'monthly' },
    });
    expect(monthly?.code).toBe(POST_QUOTA_MONTHLY_EXCEEDED);

    const cap = parsePostQuotaResponse({
      code: 'POST_QUOTA_EXCEEDED',
      error: 'full',
      quota: { ...DETAIL, scope: 'tiktok_daily' },
    });
    expect(cap?.code).toBe(TIKTOK_DAILY_CAP_EXCEEDED);

    const daily = parsePostQuotaResponse({
      code: 'POST_QUOTA_EXCEEDED',
      error: 'full',
      quota: { ...DETAIL, scope: 'daily' },
    });
    expect(daily?.code).toBe(POST_QUOTA_DAILY_EXCEEDED);
  });

  it('reads the exact code of the contract without asking the quota', () => {
    expect(parsePostQuotaResponse({ code: 'POST_QUOTA_DAILY_EXCEEDED', error: 'full' })?.code)
      .toBe(POST_QUOTA_DAILY_EXCEEDED);
    expect(parsePostQuotaResponse({ code: 'POST_QUOTA_MONTHLY_EXCEEDED', error: 'full' })?.code)
      .toBe(POST_QUOTA_MONTHLY_EXCEEDED);
    expect(parsePostQuotaResponse({ code: 'TIKTOK_DAILY_CAP_EXCEEDED', error: 'cap' })?.code)
      .toBe(TIKTOK_DAILY_CAP_EXCEEDED);
  });

  it('reads a post that may no longer change state', () => {
    expect(parsePostQuotaResponse({ code: 'POST_TRANSITION_NOT_ALLOWED', error: 'closed' })?.code)
      .toBe(POST_TRANSITION_NOT_ALLOWED);
  });

  it('answers nothing for a body with no code', () => {
    expect(parsePostQuotaResponse({ error: 'something' })).toBeNull();
    expect(parsePostQuotaResponse(null)).toBeNull();
  });
});

describe('postQuotaRefusalCode', () => {
  it('names the window the database refused on', () => {
    // The scope is what the server counted against, so a refusal of the
    // month is read as the month and not as the day.
    const quota = parsePostQuotaPayload({ ...DETAIL, scope: 'monthly' });
    expect(postQuotaRefusalCode(quota!)).toBe(POST_QUOTA_MONTHLY_EXCEEDED);

    const cap = parsePostQuotaPayload({ ...DETAIL, scope: 'tiktok_daily' });
    expect(postQuotaRefusalCode(cap!)).toBe(TIKTOK_DAILY_CAP_EXCEEDED);

    const day = parsePostQuotaPayload(DETAIL);
    expect(postQuotaRefusalCode(day!)).toBe(POST_QUOTA_DAILY_EXCEEDED);
  });
});
