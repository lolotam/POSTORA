import { Sentry } from "@/lib/sentry";

// Fixed diagnostic codes only. The sink groups by them; nothing variable
// besides the server-verified row id may join the record — no caption,
// photographer, URL, fingerprint, account detail or raw error.
const RECOVERED_SUBMISSION_REFUSED_EVENT = "composer.recovered_submission_refused";

export type RecoveredSubmissionRefusalReason =
  | "attribution_required"
  | "repair_read_failed"
  | "repair_conflict"
  | "repair_write_failed";

/**
 * Records one refusal of a recovered, not-yet-accepted submission.
 *
 * Recovery can restore a row an older client committed without the server's
 * acceptance stamp; when its restored copy fails the current credit rules the
 * submit refuses without enqueueing. That refusal is diagnostic — the row and
 * its recovery identity stay untouched — so the composer records it once in
 * the structured log before telling the owner. An explicit same-row repair
 * records its own fixed reasons through the same event.
 */
export function logRecoveredSubmissionRefused(
  postId: string,
  reason: RecoveredSubmissionRefusalReason = "attribution_required",
): void {
  try {
    Sentry.logger.warn(RECOVERED_SUBMISSION_REFUSED_EVENT, {
      reason,
      post_id: postId,
    });
  } catch {
    // A broken log sink must not change the refusal: the toast and the
    // recovery identity stay exactly as they are.
  }
}
