import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { isReelVideo, renameVideoTrackMetadata } from "./reelVideo.ts";

const baseVideoRow = {
  file_type: "video",
  mime_type: "video/mp4",
  current_object_version: 3,
  storage_bucket: "cloudinary",
  cloudinary_public_id: "media/reel-public-id",
  file_path: "https://res.cloudinary.com/fixture-cloud/video/upload/v1/media/reel-public-id.mp4",
};

Deno.test("rename carries matching true or false track evidence to the next object version", () => {
  for (const confirmed of [true, false]) {
    const metadata = {
      original_filename: "reel.mp4",
      kind: "video",
      video_track_confirmed: confirmed,
      video_track_version: 2,
    };
    const renamed = renameVideoTrackMetadata(metadata, 2, 3);
    assertEquals(renamed, {
      original_filename: "reel.mp4",
      kind: "video",
      video_track_confirmed: confirmed,
      video_track_version: 3,
    });
    // The stored input must not be mutated in place.
    assertEquals(metadata.video_track_version, 2);
    assertEquals(isReelVideo({ ...baseVideoRow, metadata: renamed }, "library"), confirmed);
    // Old version is stale for the renamed object.
    assertEquals(isReelVideo({ ...baseVideoRow, current_object_version: 2, metadata: renamed }, "library"), false);
  }
});

Deno.test("rename keeps stale or malformed evidence ineligible instead of turning it into a legacy row", () => {
  const malformed: Array<{ name: string; metadata: Record<string, unknown>; currentVersion: unknown }> = [
    {
      name: "stale confirmed version",
      metadata: { video_track_confirmed: true, video_track_version: 1 },
      currentVersion: 2,
    },
    {
      name: "stale negative version",
      metadata: { video_track_confirmed: false, video_track_version: 1 },
      currentVersion: 2,
    },
    {
      name: "null current version",
      metadata: { video_track_confirmed: true, video_track_version: 1 },
      currentVersion: null,
    },
    {
      name: "non-boolean confirmation",
      metadata: { video_track_confirmed: "yes", video_track_version: 2 },
      currentVersion: 2,
    },
    {
      name: "missing confirmation",
      metadata: { video_track_version: 2 },
      currentVersion: 2,
    },
    {
      name: "non-integer version",
      metadata: { video_track_confirmed: true, video_track_version: 2.5 },
      currentVersion: 2.5,
    },
    {
      name: "missing version",
      metadata: { video_track_confirmed: true },
      currentVersion: 2,
    },
  ];
  for (const scenario of malformed) {
    const renamed = renameVideoTrackMetadata(scenario.metadata, scenario.currentVersion, 3);
    assertEquals(renamed, { video_track_confirmed: null }, scenario.name);
    assertEquals("video_track_version" in (renamed as Record<string, unknown>), false, scenario.name);
    assertEquals(
      isReelVideo({ ...baseVideoRow, current_object_version: 3, metadata: renamed }, "library"),
      false,
      scenario.name,
    );
  }
});

Deno.test("rename leaves legacy rows without evidence untouched", () => {
  const legacyMetadata = { original_filename: "old.mp4", kind: "video", width: 720 };
  assertEquals(renameVideoTrackMetadata(legacyMetadata, 2, 3), undefined);
  assertEquals(renameVideoTrackMetadata({ kind: "video" }, 1, 2), undefined);
  assertEquals(renameVideoTrackMetadata(null, 1, 2), undefined);
  assertEquals(renameVideoTrackMetadata(undefined, 1, 2), undefined);
  assertEquals(renameVideoTrackMetadata(["video_track_confirmed"], 1, 2), undefined);
  // A legacy row without evidence stays eligible for library use.
  assertEquals(isReelVideo({ ...baseVideoRow, metadata: legacyMetadata }, "library"), true);
});

/** Spreads provider identity fields without triggering a fresh-literal excess property error. */
function withFields<T extends object>(base: T, extra: Record<string, unknown>): T & Record<string, unknown> {
  return { ...base, ...extra };
}

Deno.test("positive track evidence counts only on server-managed provider objects", () => {
  const evidenced = { video_track_confirmed: true, video_track_version: 3 };
  const cloudinaryRow = { ...baseVideoRow, metadata: evidenced };
  // A cloudinary object carries positive proof.
  assertEquals(isReelVideo(cloudinaryRow, "library"), true);
  // An openinary delivery object carries positive proof.
  assertEquals(
    isReelVideo(withFields(cloudinaryRow, {
      storage_bucket: "openinary",
      cloudinary_public_id: null,
      file_path: "https://openinary-fixture.invalid/t/postora.cloud/media/reel.mp4",
    }), "library"),
    true,
  );

  // A user-writable or missing storage bucket never carries positive proof, for any source.
  for (const bucket of ["media", "supabase", "partner-media", null, undefined, ""]) {
    for (const source of ["library", "url", "verified-bytes"] as const) {
      assertEquals(
        isReelVideo(withFields(cloudinaryRow, { storage_bucket: bucket }), source),
        false,
        `bucket ${String(bucket)} source ${source}`,
      );
    }
  }
});

Deno.test("keyless legacy library rows stay eligible on user-writable buckets", () => {
  const legacy = {
    file_type: "video",
    mime_type: "video/mp4",
    current_object_version: 3,
    storage_bucket: "media",
    cloudinary_public_id: null,
    file_path: "https://fixture.invalid/legacy.mp4",
    metadata: { original_filename: "old.mp4", kind: "video" },
  };
  assertEquals(isReelVideo(legacy, "library"), true);
  // A fresh URL is never proven by keyless metadata.
  assertEquals(isReelVideo(legacy, "url"), false);
});
