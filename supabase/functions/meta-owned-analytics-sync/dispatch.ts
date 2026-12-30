import { admitOwnedAnalyticsAccount, type AdmissionResult } from "./admission.ts";
import { AnalyticsWorkerDeadline, AnalyticsWorkerStopped } from "./deadline.ts";
import { AdmissionProviderUnavailable, type AdmissionApp } from "./permissionProvider.ts";
import { OwnedAnalyticsStore, type OwnedAnalyticsPlatform } from "./store.ts";

export type DispatchCounts = { visited: number; queued: number; refused: number };
export type DispatchResult = { status: "complete" | "partial" | "disabled" | "unavailable"; counts: DispatchCounts; reason: string | null; storageUncertain?: true };
type DispatchInput = { platform: OwnedAnalyticsPlatform | "all"; store: OwnedAnalyticsStore; deadline: AnalyticsWorkerDeadline;
  app: (platform: OwnedAnalyticsPlatform) => AdmissionApp | null; fetch?: typeof fetch; resume?: boolean };

function isTargetRefusal(error: unknown): error is AnalyticsWorkerStopped {
  return error instanceof AnalyticsWorkerStopped && error.reason === "admission_refused"
    && ["MAH02", "MAH03", "MAH04"].includes(error.sqlstate ?? "");
}

/** A stale ticket (MAH04) concerns only the platform that owns it; null lets the caller stop that platform alone. */
async function commitUnlessTicketChanged(store: OwnedAnalyticsStore, ...args: Parameters<OwnedAnalyticsStore["commitDispatch"]>) {
  try { return await store.commitDispatch(...args); } catch (error) {
    if (isTargetRefusal(error) && error.sqlstate === "MAH04") return null;
    throw error;
  }
}

/** Ranking is only a hint; actual tickets and commits repeat current SQL checks. */
async function dispatchOrder(input: DispatchInput): Promise<{ platforms: OwnedAnalyticsPlatform[]; disabled: number; completed: number; refused: boolean }> {
  if (input.platform !== "all") return { platforms: [input.platform], disabled: 0, completed: 0, refused: false };
  const hints: { platform: OwnedAnalyticsPlatform; round: number; servedAt: number; complete: boolean; refused: boolean }[] = [];
  let disabled = 0;
  for (const platform of ["facebook", "threads"] as const) {
    const next = await input.store.nextDispatch(platform, false);
    if (next.state === "disabled") { disabled++; continue; }
    const round = next.state === "target" ? next.ticket.round : next.state === "complete" ? next.round + 1 : 1;
    hints.push({ platform, round, servedAt: next.state === "not_started" ? -Infinity : Date.parse(next.served_at),
      complete: next.state === "complete", refused: next.state === "complete" && next.refused_count > 0 });
  }
  hints.sort((left, right) => left.round - right.round || left.servedAt - right.servedAt || left.platform.localeCompare(right.platform));
  // Reopening a finished round must wait until its peer finishes the current one.
  // Once all enabled platforms finish, a later invocation may start a new round.
  const skipped = hints.some((hint) => !hint.complete) ? hints.filter((hint) => hint.complete) : [];
  return { platforms: hints.filter((hint) => !skipped.includes(hint)).map((hint) => hint.platform), disabled,
    completed: skipped.length, refused: skipped.some((hint) => hint.refused) };
}

/** A completed enumeration is not a completed measurement job. */
export async function dispatchOwnedAnalyticsDaily(input: DispatchInput): Promise<DispatchResult> {
  const counts: DispatchCounts = { visited: 0, queued: 0, refused: 0 };
  try {
    const ordered = await dispatchOrder(input);
    let completed = ordered.disabled + ordered.completed;
    let disabled = ordered.disabled;
    let refusedEarlier = ordered.refused;
    let partialReason: string | null = null;
    for (const platform of ordered.platforms) {
      let start = !input.resume;
      const limit = input.resume ? 5 : 50;
      const reserve = input.resume ? 5_000 : 15_000;
      while (counts.visited < limit && input.deadline.remainingMs > reserve) {
        const next = await input.store.nextDispatch(platform, start);
        start = false;
        if (next.state === "disabled") { completed++; disabled++; break; }
        if (next.state === "complete") { completed++; refusedEarlier ||= next.refused_count > 0; break; }
        if (next.state === "not_started") {
          if (input.resume) { completed++; break; }
          partialReason ??= "dispatch_changed";
          break;
        }
        counts.visited++;
        let receipt = await commitUnlessTicketChanged(input.store, next.ticket, "enqueue");
        if (receipt === null) {
          partialReason ??= "dispatch_changed";
          break;
        }
        if (receipt.state === "needs_admission") {
          const app = input.app(platform);
          if (!app) throw new AnalyticsWorkerStopped("configuration_unavailable");
          let admitted: AdmissionResult;
          try {
            admitted = await admitOwnedAnalyticsAccount({ platform, accountId: next.ticket.account_id, app,
              store: input.store, deadline: input.deadline, fetch: input.fetch,
              ...(next.ticket.platform === "facebook" ? { ownerId: next.ticket.owner_id } : {}) });
          } catch (error) {
            if (error instanceof AdmissionProviderUnavailable) {
              let failed: Awaited<ReturnType<OwnedAnalyticsStore["recordAdmissionFailure"]>>;
              try {
                failed = await input.store.recordAdmissionFailure(next.ticket, error.reason, crypto.randomUUID());
              } catch (recordError) {
                // A stale ticket (MAH04) concerns only the platform that owns it; an uncertain write still stops the run.
                if (isTargetRefusal(recordError) && recordError.sqlstate === "MAH04") {
                  partialReason ??= "dispatch_changed";
                  break;
                }
                throw recordError;
              }
              if (failed.state === "advanced") {
                counts[failed.outcome]++;
                refusedEarlier ||= failed.refused_count > 0;
                if (failed.outcome === "refused" && platform !== "facebook") {
                  partialReason ??= "admission_unavailable";
                  break;
                }
                if (failed.complete) { completed++; break; }
                continue;
              }
              // A pending failure counter only schedules a retry of this ticket; an all-platform run still serves its peer.
              if (failed.state === "pending" && input.platform === "all") {
                partialReason ??= "admission_unavailable";
                break;
              }
              throw error;
            }
            if (!isTargetRefusal(error)) throw error;
            if (error.sqlstate === "MAH04") {
              partialReason ??= "dispatch_changed";
              break;
            }
            admitted = { status: "refused", reason: "admission_refused" };
          }
          if (admitted.status === "refused" && admitted.reason === "rate_limited") {
            partialReason ??= "rate_limited";
            break;
          }
          // A refused commit is not an admission result and is never retried.
          receipt = await commitUnlessTicketChanged(input.store, next.ticket, admitted.status === "complete" ? "enqueue" : "refused",
            admitted.status === "complete" ? null : admitted.reason);
          if (receipt === null) {
            partialReason ??= "dispatch_changed";
            break;
          }
        }
        if (receipt.state === "needs_admission") {
          partialReason ??= "admission_changed";
          break;
        }
        counts[receipt.outcome]++;
        refusedEarlier ||= receipt.refused_count > 0;
        if (receipt.complete) { completed++; break; }
      }
      if (counts.visited >= limit || input.deadline.remainingMs <= reserve) break;
    }
    const total = input.platform === "all" ? 2 : 1;
    return { status: disabled === total ? "disabled" : completed === total && !refusedEarlier && !partialReason ? "complete" : "partial", counts, reason: partialReason };
  } catch (error) {
    if (isTargetRefusal(error)) return { status: "partial", counts, reason: "dispatch_changed" };
    return { status: "unavailable", counts, reason: error instanceof AnalyticsWorkerStopped
      ? error.reason === "admission_refused" ? "invalid_contract" : error.reason : "storage_unavailable",
      ...(input.resume && error instanceof AnalyticsWorkerStopped && error.boundary === "storage" ? { storageUncertain: true as const } : {}) };
  }
}
