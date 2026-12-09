/**
 * How a route answers a refusal of the quota contract.
 *
 * The refusals of section 4.9 are the same facts everywhere, so they are
 * answered the same way everywhere: the same status, the same code, and the
 * same quota object. A route that answered a refusal with its own shape would
 * make the caller read a different contract per route, and the caller is a
 * program.
 *
 * The one thing a route may change is the AUDIENCE. The partner API answers a
 * partner that holds an API key, and a partner key holder must not learn the
 * plan of the customer behind it, the counts, the timezone or a handle. So
 * the partner route uses the generic message and drops the quota object,
 * while the routes the customer calls themselves carry the quota.
 *
 * The STATUS is the one thing a route may change for the same refusal. The
 * create and reschedule routes answer a limit that was reached with 429
 * ("too many, come back later"), while `enqueue-post-publish` answers the
 * same refusal with 409, because the request it was given was in conflict
 * with the state of the account at that moment and not a request that may be
 * repeated unchanged. The codes and the quota object are the same in both.
 */

import {
  parsePostQuotaDbError,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
  type ParsedPostQuotaError,
  type PostQuota,
} from "./postQuotaContract.ts";

/** The refusal, as a route answers it. */
export interface QuotaRefusalAnswer {
  status: number;
  code: string;
  message: string;
  quota: PostQuota | null;
}

/**
 * The route-level code of a refusal.
 *
 * The daily and the monthly refusal share one code, because they are one fact
 * to the caller: the post may not be created. The TikTok cap, the past
 * schedule and the queued retry are different facts and keep their own.
 */
export function quotaRefusalCode(code: ParsedPostQuotaError["code"]): string {
  switch (code) {
    case POST_SCHEDULE_IN_PAST:
      return "SCHEDULED_AT_IN_PAST";
    case POST_RETRY_PENDING:
      return "POST_RETRY_PENDING";
    case TIKTOK_DAILY_CAP_EXCEEDED:
      return "TIKTOK_DAILY_CAP_EXCEEDED";
    case POST_TRANSITION_NOT_ALLOWED:
      // A post that may no longer change state is NOT a limit that was
      // reached: it keeps its own code, so a caller can tell "try again
      // later" from "this post is closed".
      return "POST_TRANSITION_NOT_ALLOWED";
    default:
      return "POST_QUOTA_EXCEEDED";
  }
}

/** The status of a refusal. */
export function quotaRefusalStatus(code: ParsedPostQuotaError["code"]): number {
  switch (code) {
    case POST_SCHEDULE_IN_PAST:
      return 400;
    case POST_RETRY_PENDING:
      return 409;
    case POST_TRANSITION_NOT_ALLOWED:
      // 409 and not 429: the limit was not reached, the request conflicts
      // with the state of the post, and repeating it will not help.
      return 409;
    default:
      return 429;
  }
}

/**
 * The answer of a refusal, for a route the customer calls.
 *
 * The message is the one the database wrote, and the quota object is the one
 * the database sent. Neither is composed here: a route that invented a limit
 * would be a route that lies about the customer's own plan.
 */
export function quotaRefusalAnswer(refusal: ParsedPostQuotaError): QuotaRefusalAnswer {
  return {
    status: quotaRefusalStatus(refusal.code),
    code: quotaRefusalCode(refusal.code),
    message: refusal.message ?? "The post was refused.",
    quota: refusal.quota,
  };
}

/**
 * The answer of a refusal, for a route that holds an API key.
 *
 * The message is GENERIC and the quota object is DROPPED. A partner key
 * holder learns that the post was refused and nothing else: not the plan, not
 * the counts, not the timezone, not a handle. The plan of the customer behind
 * the key is not the partner's business.
 */
export function genericQuotaRefusalAnswer(refusal: ParsedPostQuotaError): QuotaRefusalAnswer {
  return {
    status: quotaRefusalStatus(refusal.code),
    code: quotaRefusalCode(refusal.code),
    message: genericQuotaMessage(refusal.code),
    quota: null,
  };
}

/**
 * The message a partner sees.
 *
 * It names the refusal and what to do about it, and it says nothing about the
 * account behind it.
 */
export function genericQuotaMessage(code: ParsedPostQuotaError["code"]): string {
  switch (code) {
    case POST_SCHEDULE_IN_PAST:
      return "The scheduled time must be in the future.";
    case POST_RETRY_PENDING:
      return "This post is already being retried. Wait for it to finish before changing it.";
    case TIKTOK_DAILY_CAP_EXCEEDED:
      return "The daily limit of one of the TikTok accounts was reached for that day.";
    case POST_TRANSITION_NOT_ALLOWED:
      return "This post can no longer be changed.";
    default:
      // The refusal does NOT say what happened to the post: the same limit
      // refuses a create ("the post was not created") and a reschedule or a
      // publish of a post that already exists ("the post was not published").
      // The sentence names the limit and stays neutral about the post.
      return "The daily or monthly posting limit was reached.";
  }
}

/**
 * Reads a refusal out of an error, for a route that answers refusals.
 *
 * A refusal the parser does not recognise is NOT a refusal: the caller keeps
 * its own handling for a fault it does not recognise, which is what an
 * unexpected database error is.
 */
export function readQuotaRefusal(error: unknown): ParsedPostQuotaError | null {
  return parsePostQuotaDbError(error);
}
