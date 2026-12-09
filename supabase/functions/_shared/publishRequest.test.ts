import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { activeRetryRequest, snapshotRetryRequest } from "./publishRequest.ts";

const requestedAt = "2026-11-06T11:00:00+00:00";
const marker = { requested_at: requestedAt, account_ids: ["account-1"], platforms: ["instagram"] };

Deno.test("retry targets match equivalent ISO spellings of the request instant", () => {
  assertEquals(activeRetryRequest({
    publish_requested_at: "2026-11-06T14:00:00.000+03:00",
    metadata: { retry_request: marker },
  }), { requestedAt, accountIds: ["account-1"], platforms: ["instagram"] });
});

Deno.test("a stale retry marker cannot target a later publish request", () => {
  assertEquals(activeRetryRequest({
    publish_requested_at: "2026-11-06T11:00:01Z", metadata: { retry_request: marker },
  }), null);
});

Deno.test("missing or malformed retry metadata does not activate retry mode", () => {
  for (const metadata of [undefined, null, [], "garbage", {}, { retry_request: null },
    { retry_request: "garbage" }, { retry_request: { ...marker, requested_at: "invalid" } }]) {
    assertEquals(activeRetryRequest({ publish_requested_at: requestedAt, metadata }), null);
  }
  for (const stamp of [undefined, null, "invalid"]) {
    assertEquals(activeRetryRequest({ publish_requested_at: stamp, metadata: { retry_request: marker } }), null);
  }
});

Deno.test("retry targets require non-empty arrays of non-empty strings", () => {
  for (const field of ["account_ids", "platforms"]) {
    for (const invalid of [undefined, [], "instagram", [1], [""], ["ok", null]]) {
      assertEquals(activeRetryRequest({
        publish_requested_at: requestedAt,
        metadata: { retry_request: { ...marker, [field]: invalid } },
      }), null);
    }
  }
});

// ── The retry targets of a claimed post (§4.4 e) ─────────────────────────────

Deno.test("a post that is not a queued retry carries no retry targets", () => {
  assertEquals(snapshotRetryRequest({
    retry_request_at: null,
    publish_requested_at: requestedAt,
    metadata: { retry_request: marker },
  }), { kind: "not_a_retry" });
});

Deno.test("a queued retry takes its targets from the marker beside its stamp", () => {
  assertEquals(snapshotRetryRequest({
    retry_request_at: requestedAt,
    publish_requested_at: requestedAt,
    metadata: { retry_request: marker },
  }), {
    kind: "targets",
    request: { requestedAt, accountIds: ["account-1"], platforms: ["instagram"] },
  });
});

Deno.test("a queued retry matches equivalent ISO spellings of its stamp", () => {
  assertEquals(snapshotRetryRequest({
    retry_request_at: "2026-11-06T11:00:00.000Z",
    publish_requested_at: "2026-11-06T14:00:00+03:00",
    metadata: { retry_request: marker },
  }).kind, "targets");
});

Deno.test("a marker of another attempt is not followed", () => {
  // The stamp of the attempt is not the request of the post, so the marker
  // beside it belongs to a different attempt and must not narrow the targets.
  assertEquals(snapshotRetryRequest({
    retry_request_at: "2026-11-06T10:00:00Z",
    publish_requested_at: requestedAt,
    metadata: { retry_request: marker },
  }), { kind: "not_a_retry" });
});

Deno.test("a queued retry that lost its metadata refuses the publish", () => {
  // The publisher cannot fall back to every account of the platform: that is a
  // wider publish than the one the database admitted (Appendix A r4805463416).
  for (const metadata of [undefined, null, "garbage", [], {}]) {
    const outcome = snapshotRetryRequest({
      retry_request_at: requestedAt,
      publish_requested_at: requestedAt,
      metadata,
    });
    assertEquals(outcome.kind, "corrupt");
  }
});

Deno.test("a queued retry whose marker has no usable targets refuses the publish", () => {
  for (const markerValue of [
    null,
    "garbage",
    { ...marker, account_ids: [] },
    { ...marker, platforms: [] },
    { ...marker, account_ids: [1] },
    { ...marker, requested_at: "invalid" },
  ]) {
    const outcome = snapshotRetryRequest({
      retry_request_at: requestedAt,
      publish_requested_at: requestedAt,
      metadata: { retry_request: markerValue },
    });
    assertEquals(outcome.kind, "corrupt");
  }
});

Deno.test("a queued retry without a publish request refuses the publish", () => {
  const outcome = snapshotRetryRequest({
    retry_request_at: requestedAt,
    publish_requested_at: null,
    metadata: { retry_request: marker },
  });
  assertEquals(outcome.kind, "corrupt");
});
