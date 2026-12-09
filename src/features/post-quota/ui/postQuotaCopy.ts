/**
 * The English copy of the post quota.
 *
 * English is NOT shipped as a bundle: every call site passes its English copy
 * as the default of the translation, so this file is the single place where
 * that copy lives. The Arabic bundle carries the same keys in Arabic.
 *
 * The placeholders are the ones i18next interpolates. They are filled with
 * what the DATABASE sent: a limit, a count, a day, a month, a handle. Nothing
 * here computes a number.
 */
export const POST_QUOTA_COPY = {
  postQuotaDaily:
    "Daily limit reached: your {{plan}} plan allows {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day or upgrade.",
  postQuotaDailyOverride:
    "Daily limit reached: your account allows {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day.",
  postQuotaDailyBulk:
    "{{requested}} posts selected, but {{day}} has room for {{room}} more (limit {{limit}}).",
  postQuotaMonthly:
    "Monthly limit reached: your {{plan}} plan allows {{limit}} posts per month and {{used}} are already reserved for {{month}}. It resets on {{resetsAt}}.",
  postQuotaMonthlyOverride:
    "Monthly limit reached: your account allows {{limit}} posts per month and {{used}} are already reserved for {{month}}. It resets on {{resetsAt}}.",
  tiktokDailyCap:
    "TikTok daily limit reached: @{{handle}} can take {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day or another TikTok account.",
  postQuotaNoTimezone: "Days are counted in UTC. Set your timezone in Settings.",
  postScheduleInPast: "That time has already passed. Choose a later time.",
  postTransitionNotAllowed: "This post can no longer be changed.",
  postRetryPending:
    "This post is being retried. You can change it once the retry has finished.",
  postQuotaHintFull:
    "This day looks full. You can still submit; the server decides.",
  toastPostQuotaReached: "You've reached your posting limit.",
} as const;
