/**
 * The Reel cover, on the wire.
 *
 * The cover is a property of the Reel, so it travels with the Reel container
 * only: the Story container and the Threads post publish the video as it is.
 * A post without a cover sends none, and a cover that cannot be fetched is
 * left out rather than failing the post.
 */

import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveReelCoverUrl } from "../_shared/instagramReelCover.ts";

const OWNER = "e1000000-0000-4000-8000-000000000001";
const ACCOUNT = "e2000000-0000-4000-8000-000000000001";
const POST = "e3000000-0000-4000-8000-000000000001";
const IG_USER = "992001";
const COVER = "https://cdn.example.com/cover.jpg";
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
    access_token: "fixture-provider-token",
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

Deno.test("the cover travels with the Reel container only", async (test) => {
  const previousFetch = globalThis.fetch;
  const containers: Record<string, unknown>[] = [];
  const threadsContainers: Record<string, string>[] = [];

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "graph.facebook.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        containers.push(body);
        return Response.json({ id: `container-${containers.length}` });
      }
      if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "published-media" });
      if (url.searchParams.get("fields")?.includes("status_code")) return Response.json({ status_code: "FINISHED" });
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/reel/fixture/" });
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
    const { postToInstagram, postToThreads } = await loadProcessPost();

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
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals(reel.cover_url, COVER);

      const story = containers.find((body) => body.media_type === "STORIES");
      assert(story, "The Story container must be created");
      assertEquals("cover_url" in story, false, "A Story never carries the Reel's cover");
    });

    await test.step("a cover takes the place of the frame", async () => {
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
      );

      const reel = containers.find((body) => body.media_type === "REELS");
      assert(reel, "The Reel container must be created");
      assertEquals(reel.thumb_offset, 2000);
      assertEquals("cover_url" in reel, false);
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
        );

        const reel = containers.find((body) => body.media_type === "REELS");
        assert(reel, "The Reel container must be created");
        assertEquals("cover_url" in reel, false, `A cover of ${String(cover)} is not sent`);
      }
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
