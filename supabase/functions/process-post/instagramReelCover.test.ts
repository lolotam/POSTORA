/**
 * The Reel cover, on the wire.
 *
 * The cover is a property of the Reel, so it travels with the Reel container
 * only: the Story container and the Threads post publish the video as it is.
 * A post without a cover sends none, a cover that Meta cannot fetch is left
 * out, and a cover Meta refuses never fails the Reel.
 */

import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isStoryOnlyInstagramPost,
  mediaKind,
  publishesAsReel,
  resolveReelCoverUrl,
} from "../_shared/instagramReelCover.ts";

const OWNER = "e1000000-0000-4000-8000-000000000001";
const ACCOUNT = "e2000000-0000-4000-8000-000000000001";
const POST = "e3000000-0000-4000-8000-000000000001";
const IG_USER = "992001";
const CDN_ORIGIN = "https://media-fixture.invalid";
const COVER = `${CDN_ORIGIN}/cover.jpg`;
const FOREIGN_COVER = "https://stranger.example/cover.jpg";
const REEL_VIDEO = "https://media.example.invalid/reel.mp4";

/** The entrypoint, loaded with its serve stubbed. */
async function loadProcessPost(): Promise<typeof import("./index.ts")> {
  const previousServe = Deno.serve;
  Deno.serve = ((_registered: (request: Request) => Response | Promise<Response>) => ({
    finished: Promise.resolve(),
    shutdown: () => Promise.resolve(),
  })) as typeof Deno.serve;
  try {
    return (await import("./index.ts?instagram-reel-cover")) as typeof import("./index.ts");
  } finally {
    Deno.serve = previousServe;
  }
}

function instagramAccount() {
  return {
    id: ACCOUNT,
    user_id: OWNER,
    platform: "instagram",
    platform_user_id: IG_USER,
    platform_username: "fixture",
    access_token: "test-token",
    refresh_token: null,
    account_metadata: {},
  };
}

function reelPost(metadata: Record<string, unknown>) {
  return {
    id: POST,
    user_id: OWNER,
    caption: "A reel",
    status: "pending",
    platforms: ["instagram"],
    created_at: new Date().toISOString(),
    media_file_ids: ["media-1"],
    metadata,
  };
}

const REEL_MEDIA_FILES = [{
  id: "media-1",
  user_id: OWNER,
  file_path: REEL_VIDEO,
  file_type: "video",
  storage_bucket: "openinary",
  mime_type: "video/mp4",
}];

/**
 * The service-role client the publisher uses.
 *
 * It answers the one read the cover policy makes (the configured CDN origin)
 * and the settlement write, and nothing else.
 */
function serviceClient() {
  return {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: table === "app_settings"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null,
            error: null,
          }),
        }),
      }),
      update: () => ({ eq: () => ({ select: () => ({ single: async () => ({ data: null, error: null }) }) }) }),
    }),
    rpc: async () => ({ data: { platform_post_id: "row-1" }, error: null }),
  } as never;
}

Deno.test("the cover is read from the metadata only when Meta can fetch it", () => {
  const cases: Array<[string, unknown, string | null]> = [
    ["a stored https URL", { instagram_cover_url: COVER }, COVER],
    ["a stored URL with spaces around it", { instagram_cover_url: `  ${COVER}  ` }, COVER],
    ["no cover at all", {}, null],
    ["no metadata", null, null],
    ["an empty cover", { instagram_cover_url: "" }, null],
    ["a cover that is not a string", { instagram_cover_url: 42 }, null],
    ["a cover that is not a URL", { instagram_cover_url: "not a url" }, null],
    ["a cover on plain http", { instagram_cover_url: "http://cdn.example.com/cover.jpg" }, null],
    ["a cover on another protocol", { instagram_cover_url: "ftp://cdn.example.com/cover.jpg" }, null],
    // A URL with credentials would put a secret in the request body.
    ["a cover with credentials", { instagram_cover_url: "https://user:secret@cdn.example.com/cover.jpg" }, null],
  ];

  for (const [label, metadata, expected] of cases) {
    assertEquals(resolveReelCoverUrl(metadata), expected, label);
  }
});

Deno.test("the worker and the browser agree on what is a Reel", () => {
  assertEquals(publishesAsReel(mediaKind({ file_type: "video" })), true);
  assertEquals(publishesAsReel(mediaKind({ file_type: "image" })), false);
  assertEquals(publishesAsReel(mediaKind({ mime_type: "video/mp4" })), true);
  assertEquals(publishesAsReel(mediaKind({ mime_type: "image/png" })), false);
  assertEquals(publishesAsReel(mediaKind(null)), false);
  assertEquals(isStoryOnlyInstagramPost(["story"]), true);
  assertEquals(isStoryOnlyInstagramPost(["story", "reel"]), false);
  assertEquals(isStoryOnlyInstagramPost([]), false);
});

Deno.test("the cover travels with the Reel container only", async (test) => {
  const previousFetch = globalThis.fetch;
  const containers: Record<string, unknown>[] = [];
  const containersById = new Map<string, Record<string, unknown>>();
  const threadsContainers: Record<string, string>[] = [];
  let refuseCoverOnce = false;
  // Meta can accept a container and refuse it while it processes it.
  let failProcessingWithCover = false;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        const id = `container-${containers.length + 1}`;
        containers.push(body);
        containersById.set(id, body);
        // Meta refuses the whole container when it cannot use the cover.
        if (body.cover_url && refuseCoverOnce) {
          refuseCoverOnce = false;
          return Response.json({ error: { code: 9007, message: "The cover image could not be fetched" } });
        }
        return Response.json({ id });
      }
      if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "published-media" });
      if (url.searchParams.get("fields")?.includes("status_code")) {
        const containerId = url.pathname.split("/").pop() ?? "";
        const created = containersById.get(containerId);
        if (failProcessingWithCover && created?.cover_url) {
          return Response.json({ status_code: "ERROR", status: "The cover image could not be fetched" });
        }
        return Response.json({ status_code: "FINISHED" });
      }
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/reel/fixture/", shortcode: "fixture" });
      }
      throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
    }

    if (url.hostname === "graph.threads.net") {
      if (url.pathname.endsWith("/threads") && request.method === "POST") {
        threadsContainers.push(Object.fromEntries(url.searchParams));
        return Response.json({ id: "threads-container" });
      }
      // The Threads run is stopped right after its container: the assertion is
      // about what that container carries.
      return Response.json({ error: { code: 100, message: "fixture stops the Threads run" } }, { status: 400 });
    }

    throw new Error(`Unexpected call ${request.method} ${url.hostname}`);
  };

  try {
    const { postToInstagram, postToInstagramBusinessLogin, postToThreads } = await loadProcessPost();

    await test.step("the Reel container carries the cover and the Story container does not", async () => {
      containers.length = 0;
      await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_share_to_story: true,
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals(reel.cover_url, COVER);

      const story = containers.find((body) => body.media_type === "STORIES");
      assert(story, "The Story container must be created");
      assertEquals("cover_url" in story, false, "A Story never carries the Reel's cover");
    });

    await test.step("a cover replaces the frame", async () => {
      containers.length = 0;
      await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_thumbnail_offset: 2000,
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals(reel.cover_url, COVER);
      assertEquals("thumb_offset" in reel, false, "A cover image replaces the chosen frame");
    });

    await test.step("a frame is still sent when there is no cover", async () => {
      containers.length = 0;
      await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_thumbnail_offset: 2000,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals(reel.thumb_offset, 2000);
      assertEquals("cover_url" in reel, false);
    });

    await test.step("a cover on a host of ours is the only one that is sent", async () => {
      containers.length = 0;
      await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_url: FOREIGN_COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals("cover_url" in reel, false, "A cover on a foreign host is left out");
    });

    await test.step("a post without a usable cover sends none and is still published", async () => {
      for (const cover of [null, "http://cdn.example.com/cover.jpg"]) {
        containers.length = 0;
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_url: cover,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
        );

        const reel = containers.find((body) => body.media_type === "REELS");
        assert(reel, "The Reel container must be created");
        assertEquals("cover_url" in reel, false, `A cover of ${String(cover)} is not sent`);
      }
    });

    await test.step("a refused cover does not fail the Reel (Page Login)", async () => {
      containers.length = 0;
      refuseCoverOnce = true;
      await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
      );

      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "The container is asked once more without the cover");
      assertEquals(reels[0].cover_url, COVER);
      assertEquals("cover_url" in reels[1], false, "The second attempt carries no cover");
    });

    await test.step("a refused cover does not fail the Reel (Business Login)", async () => {
      containers.length = 0;
      refuseCoverOnce = true;
      await postToInstagramBusinessLogin(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
        POST,
      );

      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "The container is asked once more without the cover");
      assertEquals(reels[0].cover_url, COVER);
      assertEquals("cover_url" in reels[1], false, "The second attempt carries no cover");
    });

    await test.step("a rejected cover and a rejected collaborator are both recovered from", async () => {
      containers.length = 0;
      // The cover is refused first, the collaborator on the retry.
      let attempt = 0;
      const previousFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com" && url.pathname.endsWith("/media") && request.method === "POST") {
          const body = await request.json() as Record<string, unknown>;
          containers.push(body);
          attempt += 1;
          if (attempt === 1) {
            return Response.json({ error: { code: 9007, message: "The cover image could not be fetched" } });
          }
          if (body.collaborators) {
            return Response.json({ error: { code: 210, message: "The collaborator is not visible" } });
          }
          return Response.json({ id: `container-${containers.length}` });
        }
        return previousFetch(input, init);
      };
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_collaborator: "doctor_one",
            instagram_cover_thumbnail_offset: 2000,
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
        );
      } finally {
        globalThis.fetch = previousFetch;
      }

      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 3, "The cover and the collaborator are each dropped once");
      assertEquals(reels[0].cover_url, COVER);
      assertEquals("cover_url" in reels[1], false, "The cover is dropped first");
      assertEquals("collaborators" in reels[2], false, "The collaborator is dropped on the retry");
      assertEquals(reels[2].thumb_offset, 2000, "The chosen frame is not lost with the cover");
    });

    await test.step("a cover Meta refuses while processing the container does not fail the Reel (Page Login)", async () => {
      containers.length = 0;
      failProcessingWithCover = true;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_thumbnail_offset: 2000,
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
        );
      } finally {
        failProcessingWithCover = false;
      }

      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "The container is asked once more without the cover");
      assertEquals(reels[0].cover_url, COVER);
      assertEquals("cover_url" in reels[1], false, "The second attempt carries no cover");
      assertEquals(reels[1].thumb_offset, 2000, "The chosen frame is not lost with the cover");
    });

    await test.step("a cover Meta refuses while processing the container does not fail the Reel (Business Login)", async () => {
      containers.length = 0;
      failProcessingWithCover = true;
      try {
        await postToInstagramBusinessLogin(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_thumbnail_offset: 2000,
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          POST,
        );
      } finally {
        failProcessingWithCover = false;
      }

      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "The container is asked once more without the cover");
      assertEquals(reels[0].cover_url, COVER);
      assertEquals("cover_url" in reels[1], false, "The second attempt carries no cover");
      assertEquals(reels[1].thumb_offset, 2000, "The chosen frame is not lost with the cover");
    });

    await test.step("the Threads post never carries the cover", async () => {
      threadsContainers.length = 0;
      try {
        await postToThreads(
          {
            ...instagramAccount(),
            platform: "threads",
            platform_user_id: "778899",
          } as never,
          reelPost({
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
        );
      } catch {
        // The fixture stops the Threads run after its container, which is the
        // part this step is about.
      }

      const threads = threadsContainers[0];
      assert(threads, "The Threads container must be created");
      assertEquals("cover_url" in threads, false, "A Threads post never carries the Reel's cover");
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("a deferred Reel whose container Meta refused is replaced once without the cover", async (test) => {
  const previousFetch = globalThis.fetch;
  const containers: Record<string, unknown>[] = [];
  const checkpoints: Array<{ containerId: string; coverRetried?: boolean; publishRequested?: boolean; attempts: number }> = [];
  const statusAnswers = new Map<string, Array<Record<string, unknown>>>();
  // The container a previous run created and deferred: ids continue from it.
  let seededContainers = 0;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        const id = `container-${seededContainers + containers.length + 1}`;
        containers.push(body);
        return Response.json({ id });
      }
      if (url.pathname.endsWith("/media_publish") && request.method === "POST") {
        return Response.json({ id: "published-media" });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        const containerId = url.pathname.split("/").pop() ?? "";
        const next = statusAnswers.get(containerId)?.shift();
        return Response.json(next ?? { status_code: "FINISHED" });
      }
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/reel/fixture/", shortcode: "fixture" });
      }
      throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
    }
    throw new Error(`Unexpected call ${request.method} ${url.hostname}`);
  };

  try {
    const { postToInstagram } = await loadProcessPost();

    const deferredTiming = (containerId: string, deferral: Record<string, unknown> = {}) => ({
      resume: {
        platformPostId: "row-1",
        deferral: {
          kind: "ig_reel",
          container_id: containerId,
          attempts: 1,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          next_check_at: new Date(Date.now()).toISOString(),
          // The follow-ups are already owned by an earlier run: this run only settles the reel.
          followups_started_at: new Date(Date.now() - 30_000).toISOString(),
          ...deferral,
        },
        checkpointContainer: async (next: { container_id: string; cover_retried?: boolean; publish_requested?: boolean; attempts: number }) => {
          checkpoints.push({
            containerId: String(next.container_id),
            coverRetried: next.cover_retried,
            publishRequested: next.publish_requested,
            attempts: next.attempts,
          });
        },
        unrecordedStory: null,
      },
      deadlineMs: Number.POSITIVE_INFINITY,
    });

    await test.step("a confirmed ERROR replaces the container once, checkpointed before it is published", async () => {
      containers.length = 0;
      checkpoints.length = 0;
      seededContainers = 1;
      statusAnswers.set("container-1", [{ status_code: "ERROR", status: "The cover image could not be fetched" }]);

      const result = await postToInstagram(
        instagramAccount() as never,
        reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_thumbnail_offset: 2000,
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never,
        [REEL_VIDEO],
        REEL_MEDIA_FILES as never,
        serviceClient(),
        deferredTiming("container-1") as never,
      );

      assertEquals(containers.length, 1, "A resumed run only creates the replacement");
      const replacement = containers[0];
      assertEquals("cover_url" in replacement, false, "The replacement carries no cover");
      assertEquals(replacement.thumb_offset, 2000, "The chosen frame is not lost with the cover");
      assertEquals(checkpoints.length, 1, "The replacement is checkpointed once");
      assertEquals(checkpoints[0].containerId, "container-2");
      assertEquals(checkpoints[0].coverRetried, true, "The replacement is marked so it is never replaced again");
      assertEquals(checkpoints[0].publishRequested, undefined);
      assertEquals(checkpoints[0].attempts, 2);
      assertEquals((result as { publicationSubtype?: string }).publicationSubtype, "reel");
    });

    await test.step("a deferral that already had a publish attempt is never replaced", async () => {
      containers.length = 0;
      checkpoints.length = 0;
      seededContainers = 1;
      statusAnswers.set("container-1", [{ status_code: "ERROR", status: "The cover image could not be fetched" }]);

      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          deferredTiming("container-1", { publish_requested: true }) as never,
        );
      } catch (error) {
        threw = error;
      }
      assert(threw, "The reel fails instead of replacing a container that may have been published");
      assertEquals(containers.length, 0, "No replacement container is created");
      assertEquals(checkpoints.length, 0, "Nothing is checkpointed");
    });

    await test.step("a deferral whose cover was already dropped is never replaced twice", async () => {
      containers.length = 0;
      checkpoints.length = 0;
      seededContainers = 1;
      statusAnswers.set("container-1", [{ status_code: "ERROR", status: "The cover image could not be fetched" }]);

      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_thumbnail_offset: 2000,
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          deferredTiming("container-1", { cover_retried: true }) as never,
        );
      } catch (error) {
        threw = error;
      }
      assert(threw, "The reel fails instead of a second replacement");
      assertEquals(containers.length, 0, "No second replacement is created");
      assertEquals(checkpoints.length, 0, "Nothing is checkpointed");
    });

    await test.step("a deferral whose replacement itself defers keeps the live story on the row", async () => {
      containers.length = 0;
      checkpoints.length = 0;
      seededContainers = 0;
      // The Story is published first (its container, then the reel's), its receipt
      // cannot be recorded, and the replacement reel container stays processing.
      statusAnswers.set("container-2", [{ status_code: "ERROR", status: "The cover image could not be fetched" }]);
      // The replacement stays processing until the wait's deadline runs out.
      statusAnswers.set("container-3", [
        { status_code: "IN_PROGRESS" },
        { status_code: "IN_PROGRESS" },
        { status_code: "IN_PROGRESS" },
        { status_code: "IN_PROGRESS" },
      ]);
      const failingRecordStory = () => Promise.resolve("fixture refused the story row");

      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel", "story"],
            instagram_cover_thumbnail_offset: 2000,
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          {
            resume: null,
            // Covers the Story's finished-buffer and the reel's first check, and
            // runs out while the replacement is still processing.
            deadlineMs: Date.now() + 9_000,
          } as never,
          failingRecordStory as never,
        );
      } catch (error) {
        threw = error;
      }
      assert(threw instanceof Error, "The deferral is thrown for the reconciler");
      assertEquals((threw as { name?: string }).name, "ContainerStillProcessing", "The replacement is deferred, not failed");
      assertEquals(
        (threw as { unrecordedStory?: { id: string; url: string } | null }).unrecordedStory,
        { id: "published-media", url: "https://www.instagram.com/reel/fixture/" },
        "The live story travels on the replacement's deferral",
      );
      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "The cover was dropped and the replacement asked for once");
      assertEquals("cover_url" in reels[1], false);
    });

    await test.step("a coverless container answer without an id fails cleanly", async () => {
      containers.length = 0;
      checkpoints.length = 0;
      const previousFetch = globalThis.fetch;
      let mediaCalls = 0;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com" && url.pathname.endsWith("/media") && request.method === "POST") {
          const body = await request.json() as Record<string, unknown>;
          mediaCalls += 1;
          if (body.cover_url) {
            return Response.json({ error: { code: 9007, message: "The cover image could not be fetched" } });
          }
          // Meta answered with neither an error nor an id.
          return Response.json({});
        }
        return previousFetch(input, init);
      };
      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({
            instagram_post_type: ["reel"],
            instagram_cover_url: COVER,
            selected_account_ids: [ACCOUNT],
          }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
        );
      } catch (error) {
        threw = error;
      } finally {
        globalThis.fetch = previousFetch;
      }
      assert(threw instanceof Error, "An answer with no id is an error");
      assertEquals(
        (threw as Error).message.includes("Meta returned no id"),
        true,
        `The failure names the missing id, not a poll of "undefined": ${threw instanceof Error ? threw.message : String(threw)}`,
      );
      assertEquals(mediaCalls, 2, "The refusal and the coverless retry are the only create calls");
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});
