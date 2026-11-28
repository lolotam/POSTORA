import { parseMetaUsagePercent } from "../_shared/metaUsage.ts";
import { CollectionProviderRefused, CollectionVisitPaused } from "./collectionProvider.ts";
import type { AnalyticsWorkerDeadline } from "./deadline.ts";
import { AnalyticsWorkerStopped } from "./deadline.ts";
import { OwnedAnalyticsStore, type AnalyticsClaim, type OwnedAnalyticsPlatform } from "./store.ts";

/** App usage survives account and credential rotation; admission and collection share one bucket per app. */
export async function platformBucketKey(platform: OwnedAnalyticsPlatform, appId: string): Promise<string> {
  // Conservatively share business usage/backoff in this bucket too, rather than bypass an app limit.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`owned_analytics:app:${platform}:${appId}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function collectionBucketKey(job: AnalyticsClaim, appId: string): Promise<string> {
  return platformBucketKey(job.platform, appId);
}

export class CollectionThrottle {
  /** `visitReserveMs` is the time a collection visit must keep for its own writes; admission has its own 30s transport budget and passes 0. */
  constructor(private readonly store: OwnedAnalyticsStore, private readonly bucket: string, private readonly deadline: AnalyticsWorkerDeadline,
    private readonly visitReserveMs = 25_000) {}

  async beforeRequest(): Promise<void> {
    if (this.deadline.remainingMs < this.visitReserveMs) throw new CollectionVisitPaused();
    const current = await this.store.throttle(this.bucket);
    if (current?.throttled_until && Date.parse(current.throttled_until) > Date.now()) {
      throw new CollectionProviderRefused("rate_limited", current.throttled_until);
    }
  }

  async afterResponse(status: number, headers: Headers): Promise<void> {
    const usage = Math.ceil(parseMetaUsagePercent(headers));
    if (!usage && status !== 429) return;
    const rawRetry = headers.get("retry-after");
    const retry = rawRetry && /^\d{1,7}$/.test(rawRetry) ? Date.now() + Number(rawRetry) * 1000 : Date.parse(rawRetry ?? "");
    const requested = Number.isFinite(retry) && retry > Date.now() ? retry : Date.now() + 15 * 60_000;
    // A provider-supplied instant is untrusted: never park the shared app bucket beyond one day.
    const until = status === 429 || usage >= 80 ? new Date(Math.min(requested, Date.now() + 86_000_000)).toISOString() : null;
    await this.store.recordThrottle(this.bucket, usage, until);
  }

  async refuse(retryAt: string | null): Promise<string> {
    const existing = await this.store.throttle(this.bucket);
    const usage = Math.min(100, Math.max(0, Math.ceil(existing?.usage_percent ?? 0)));
    await this.store.recordThrottle(this.bucket, usage, retryAt ?? new Date(Date.now() + 15 * 60_000).toISOString());
    const current = await this.store.throttle(this.bucket);
    if (!current?.throttled_until) throw new AnalyticsWorkerStopped("invalid_contract");
    return current.throttled_until;
  }
}
