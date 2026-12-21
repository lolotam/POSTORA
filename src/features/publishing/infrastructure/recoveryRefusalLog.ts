import { Sentry } from "@/lib/sentry";

// Fixed diagnostic codes only. The sink groups by them; nothing variable
// besides the server-verified row id may join the record — no caption,
// photographer, URL, fingerprint, account detail or raw error.
const RECOVERED_SUBMISSION_REFUSED_EVENT = "composer.recovered_submission_refused";
const RECOVERED_SUBMISSION_REFUSED_REASON = "attribution_required";

/**
 * Records one refusal of a recovered, not-yet-accepted submission.
 *
 * Recovery can restore a row an older client committed without the server's
 * acceptance stamp; when its restored copy fails the current credit rules the
 * submit refuses without enqueueing. That refusal is diagnostic — the row and
 * its recovery identity stay untouched — so the composer records it once in
 * the structured log before telling the owner.
 */
export function logRecoveredSubmissionRefused(postId: string): void {
  try {
    Sentry.logger.warn(RECOVERED_SUBMISSION_REFUSED_EVENT, {
      reason: RECOVERED_SUBMISSION_REFUSED_REASON,
      post_id: postId,
    });
  } catch {
    // A broken log sink must not change the refusal: the toast and the
    // recovery identity stay exactly as they are.
  }
}
