export interface RetryRequest {
  requestedAt: string;
  accountIds: string[];
  platforms: string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonEmptyStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.length > 0);
}

/** Only the marker belonging to this request may narrow targets or enable retry recovery. */
export function activeRetryRequest(post: {
  publish_requested_at?: string | null;
  metadata?: unknown;
}): RetryRequest | null {
  const marker = record(record(post.metadata)?.retry_request);
  if (!marker || typeof marker.requested_at !== "string" ||
    typeof post.publish_requested_at !== "string") return null;
  const requestedAt = Date.parse(marker.requested_at);
  if (!Number.isFinite(requestedAt) || requestedAt !== Date.parse(post.publish_requested_at) ||
    !nonEmptyStrings(marker.account_ids) || !nonEmptyStrings(marker.platforms)) return null;
  return { requestedAt: marker.requested_at, accountIds: marker.account_ids, platforms: marker.platforms };
}

/**
 * The retry targets of a claimed post.
 *
 * WHY THE CLAIM IS THE ONLY SOURCE
 * -------------------------------
 * The plan of section 4.4 e says the retry targets are taken from
 * `metadata.retry_request` ONLY when the snapshot's `retry_request_at` equals
 * its `publish_requested_at`. The stamp is the attempt identity, and the
 * marker is only the payload of that attempt. A marker that is not backed by
 * the stamp is a leftover of an earlier attempt, and following it would
 * publish to accounts that this attempt never admitted.
 *
 * WHY A CORRUPT MARKER REFUSES THE PUBLISH
 * -----------------------------------------
 * A queued retry that lost its metadata has no targets to publish to. The
 * publisher cannot fall back to "every account of the platform": that is a
 * wider publish than the one the customer asked for, and it is wider than the
 * one the database admitted. So the publisher refuses instead, before any
 * provider is touched (Appendix A r4805463416).
 */
export type SnapshotRetryRequest =
  | { kind: "not_a_retry" }
  | { kind: "targets"; request: RetryRequest }
  | { kind: "corrupt"; reason: string };

/**
 * The retry targets of a claim snapshot.
 *
 * The snapshot is the row as the database saw it, so a queued retry is one
 * whose `retry_request_at` carries an instant and equals the
 * `publish_requested_at` of the same instant.
 */
export function snapshotRetryRequest(snapshot: {
  retry_request_at?: string | null;
  publish_requested_at?: string | null;
  metadata?: unknown;
}): SnapshotRetryRequest {
  const retryAt = snapshot.retry_request_at;
  if (typeof retryAt !== "string" || retryAt.length === 0) return { kind: "not_a_retry" };

  const requestedAt = snapshot.publish_requested_at;
  if (typeof requestedAt !== "string" || requestedAt.length === 0) {
    return { kind: "corrupt", reason: "the queued retry carries no publish request" };
  }
  const retryInstant = Date.parse(retryAt);
  const requestInstant = Date.parse(requestedAt);
  if (!Number.isFinite(retryInstant) || !Number.isFinite(requestInstant) ||
    retryInstant !== requestInstant) {
    // The stamp of the attempt is not the request this post carries, so the
    // marker beside it belongs to another attempt.
    return { kind: "not_a_retry" };
  }

  const metadata = record(snapshot.metadata);
  if (!metadata) {
    return { kind: "corrupt", reason: "the queued retry carries no metadata document" };
  }
  const marker = record(metadata.retry_request);
  if (!marker || typeof marker.requested_at !== "string") {
    return { kind: "corrupt", reason: "the queued retry carries no retry marker" };
  }
  if (!Number.isFinite(Date.parse(marker.requested_at))) {
    return { kind: "corrupt", reason: "the queued retry carries no usable targets" };
  }
  if (!nonEmptyStrings(marker.account_ids) || !nonEmptyStrings(marker.platforms)) {
    return { kind: "corrupt", reason: "the queued retry carries no usable targets" };
  }
  return {
    kind: "targets",
    request: {
      requestedAt: marker.requested_at,
      accountIds: marker.account_ids,
      platforms: marker.platforms,
    },
  };
}
