/**
 * The post quota of the browser.
 *
 * The slice is DISPLAY ONLY. It shows the capacity of a day before the
 * customer uploads to it, and it shows the refusal of a write with the reason
 * the server gave. It never blocks a submit and it never counts anything:
 * the limits and the counting live in the database.
 *
 * ARCHITECTURE sections 3 and 4: the domain knows the rules of the data, the
 * infrastructure owns the RPC, and the UI knows how to say it.
 */
export {
  parsePostQuotaError,
  parsePostQuotaPayload,
  parsePostQuotaResponse,
  postQuotaRefusalCode,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_SCHEDULE_IN_PAST,
  POST_RETRY_PENDING,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
  type AdminPostQuotaUsage,
  type AdminPostQuotaUsageResult,
  type PostQuota,
  type PostQuotaCode,
  type PostQuotaDailyBucket,
  type PostQuotaError,
  type PostQuotaMonthlyBucket,
  type PostQuotaTiktokAccount,
} from './domain/postQuota';

export {
  fetchAdminPostQuotaUsage,
  fetchPostQuotaStatus,
} from './infrastructure/postQuotaGateway';

export {
  bulkRescheduleRefusalMessage,
  formatPostQuotaBulkMessage,
  formatPostQuotaHint,
  formatPostQuotaMessage,
  quotaDayLooksFull,
  quotaDayKey,
  usePostQuotaMessages,
  type PostQuotaMessages,
  type Translate,
} from './ui/postQuotaMessage';

export { adminPostUsage } from './ui/postQuotaUsage';
