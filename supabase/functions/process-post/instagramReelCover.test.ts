/**
 * The Reel cover, on the wire.
 *
 * The cover is a property of the Reel, so it travels with the Reel container
 * only: the Story container and the Threads post publish the video as it is.
 * A post without a cover sends none, a cover that Meta cannot fetch is left
 * out, and a cover Meta refuses never fails the Reel.
 */

import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isStoryOnlyInstagramPost,
  mediaKind,
  publishesAsReel,
  resolveReelCoverUrl,
} from "../_shared/instagramReelCover.ts";
import { isTerminalContainerFailure } from "../_shared/metaContainerStatus.ts";
import {
  ContainerStillProcessing,
  FIRST_RUN_POLL_BUDGET_MS,
  GIVE_UP_LEASE_MS,
  pollDeadline,
  RECORD_RESERVE_MS,
  STORY_RECOVERY_GRACE_MS,
  WORKER_LIFETIME_MS,
} from "./deferredPublish.ts";
import { type ClaimedRow, resumePayload, runReconcile } from "../reconcile-deferred-publishes/run.ts";
import { createReconcilePorts } from "../reconcile-deferred-publishes/deps.ts";
import {
  CANDIDATE_LESS_RETRY_GIVE_UP_MS,
  CANDIDATE_LESS_RETRY_KEY,
} from "../_shared/candidateLessNotification.ts";

const OWNER = "e1000000-0000-4000-8000-000000000001";
const ACCOUNT = "e2000000-0000-4000-8000-000000000001";
const POST = "e3000000-0000-4000-8000-000000000001";
const IG_USER = "992001";
const CDN_ORIGIN = "https://media-fixture.invalid";
const COVER = `${CDN_ORIGIN}/cover.jpg`;
const FOREIGN_COVER = "https://stranger.example/cover.jpg";
const REEL_VIDEO = "https://media.example.invalid/reel.mp4";

function platformPostListResponse(
  req: Request,
  rows: unknown[],
  totalMatchingRowsForPost = rows.length,
): Response {
  if (!req.headers.get("prefer")?.includes("count=exact")) {
    return Response.json(rows);
  }
  const contentRange = rows.length === 0
    ? `*/${totalMatchingRowsForPost}`
    : `0-${rows.length - 1}/${totalMatchingRowsForPost}`;
  return Response.json(rows, { headers: { "Content-Range": contentRange } });
}

type LoadedProcessPost = {
  mod: typeof import("./index.ts");
  handler: (request: Request) => Response | Promise<Response>;
};

const loadedProcessPostCache = new Map<string, LoadedProcessPost>();

/** The entrypoint, loaded with its serve stubbed. Static specifiers avoid --allow-read in CI. */
async function loadProcessPost(
  tag:
    | "main"
    | "deadline"
    | "deferral"
    | "story-resume"
    | "publish-terminal"
    | "publish-terminal-resume"
    | "business-login-resume"
    | "followup-cas"
    | "round3-regressions"
    | "issue-623"
    | "pr634-round2" = "main",
): Promise<LoadedProcessPost> {
  const cached = loadedProcessPostCache.get(tag);
  if (cached) return cached;

  const previousServe = Deno.serve;
  let registeredRouteHandler: ((request: Request) => Response | Promise<Response>) | null = null;
  Deno.serve = ((registered: (request: Request) => Response | Promise<Response>) => {
    registeredRouteHandler = registered;
    return {
      finished: Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };
  }) as typeof Deno.serve;
  try {
    let mod: typeof import("./index.ts");
    switch (tag) {
      case "deadline":
        mod = (await import("./index.ts?instagram-reel-cover-deadline")) as typeof import("./index.ts");
        break;
      case "deferral":
        mod = (await import("./index.ts?instagram-reel-cover-deferral")) as typeof import("./index.ts");
        break;
      case "story-resume":
        mod = (await import("./index.ts?instagram-reel-cover-story-resume")) as typeof import("./index.ts");
        break;
      case "publish-terminal":
        mod = (await import("./index.ts?instagram-reel-cover-publish-terminal")) as typeof import("./index.ts");
        break;
      case "publish-terminal-resume":
        mod = (await import("./index.ts?instagram-reel-cover-publish-terminal-resume")) as typeof import("./index.ts");
        break;
      case "business-login-resume":
        mod = (await import("./index.ts?instagram-reel-cover-business-login-resume")) as typeof import("./index.ts");
        break;
      case "followup-cas":
        mod = (await import("./index.ts?instagram-reel-cover-followup-cas")) as typeof import("./index.ts");
        break;
      case "round3-regressions":
        mod = (await import("./index.ts?instagram-reel-cover-round3-regressions")) as typeof import("./index.ts");
        break;
      case "issue-623":
        mod = (await import("./index.ts?instagram-reel-cover-issue-623")) as typeof import("./index.ts");
        break;
      case "pr634-round2":
        mod = (await import("./index.ts?instagram-reel-cover-pr634-round2")) as typeof import("./index.ts");
        break;
      default:
        mod = (await import("./index.ts?instagram-reel-cover")) as typeof import("./index.ts");
        break;
    }
    assert(registeredRouteHandler, "process-post route handler must be registered");
    const loaded = { mod, handler: registeredRouteHandler };
    loadedProcessPostCache.set(tag, loaded);
    return loaded;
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
function serviceClient(
  onRpc?: (fn: string, args: Record<string, unknown>) => void,
) {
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
    rpc: async (fn: string, args: Record<string, unknown>) => {
      onRpc?.(fn, args);
      return { data: { platform_post_id: "row-1" }, error: null };
    },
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
  type CreateFailure = { error: Record<string, unknown>; status?: number } | { nonJsonStatus: number; body?: string } | { throwError: Error };
  // Meta answers the next container creations with these errors, in order, then recovers.
  let failNextCreates: CreateFailure[] = [];
  // Meta can accept a container and refuse it while it processes it.
  let failProcessingWithCover = false;
  // Status endpoint answer override (for testing status-request errors vs container ERROR).
  let statusResponseOverride: (() => Response) | null = null;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        const id = `container-${containers.length + 1}`;
        containers.push(body);
        containersById.set(id, body);
        const scripted = failNextCreates.shift();
        if (scripted) {
          if ("throwError" in scripted) throw scripted.throwError;
          if ("nonJsonStatus" in scripted) {
            return new Response(scripted.body ?? "<html>503</html>", { status: scripted.nonJsonStatus });
          }
          return Response.json({ error: scripted.error }, { status: scripted.status ?? 200 });
        }
        // Meta refuses the whole container when it cannot use the cover.
        if (body.cover_url && refuseCoverOnce) {
          refuseCoverOnce = false;
          return Response.json({ error: { code: 9007, message: "The cover image could not be fetched" } });
        }
        return Response.json({ id });
      }
      if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "published-media" });
      if (url.searchParams.get("fields")?.includes("is_eligible_for_location_tag")) {
        return Response.json({ name: "Test Place", is_eligible_for_location_tag: true, location: { latitude: 30, longitude: 31 } });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        if (statusResponseOverride) return statusResponseOverride();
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
    const { mod: { postToInstagram, postToInstagramBusinessLogin, postToThreads } } = await loadProcessPost();
    const resetContainers = () => {
      containers.length = 0;
      containersById.clear();
    };

    await test.step("the Reel container carries the cover and the Story container does not", async () => {
      resetContainers();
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
      resetContainers();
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
      resetContainers();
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
      resetContainers();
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
        resetContainers();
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
      resetContainers();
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
      resetContainers();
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

    // A failure that says nothing about the request's fields is no evidence that the cover was
    // refused: the cover stays on every attempt and no coverless container is ever made. A rate
    // limit and an auth error are rethrown at once; a transient failure is asked again once.
    const failuresThatKeepTheCover: Array<{
      label: string;
      replies: CreateFailure[];
      recovers: boolean;
      containersCreated: number;
    }> = [
      { label: "a rate limit (code 4)", replies: [{ error: { code: 4, message: "Application request limit reached" } }], recovers: false, containersCreated: 1 },
      { label: "an auth error (code 190)", replies: [{ error: { type: "OAuthException", code: 190, message: "The session is invalid" } }], recovers: false, containersCreated: 1 },
      { label: "a permission error (code 200)", replies: [{ error: { type: "OAuthException", code: 200, message: "Permissions error" } }], recovers: false, containersCreated: 1 },
      { label: "a transient error (code 2) that clears on the retry", replies: [{ error: { code: 2, message: "Service temporarily unavailable" } }], recovers: true, containersCreated: 2 },
      { label: "a transient error (code 1) that does not clear", replies: [{ error: { code: 1, message: "Unknown error" } }, { error: { code: 1, message: "Unknown error" } }], recovers: false, containersCreated: 2 },
      // Meta answers a 5xx with whatever code it likes: the status, not the code, decides.
      { label: "a server error (HTTP 500 with code 100)", replies: [{ status: 500, error: { code: 100, message: "Invalid parameter" } }, { status: 500, error: { code: 100, message: "Invalid parameter" } }], recovers: false, containersCreated: 2 },
      // Unclassified 429/503 JSON bodies, non-JSON 503 HTML, and Request timed out all enter the transient retry without dropping the cover.
      { label: "an HTTP 429 with an unclassified JSON body that clears on retry", replies: [{ status: 429, error: { message: "Too many requests" } }], recovers: true, containersCreated: 2 },
      { label: "a non-JSON HTTP 503 that clears on retry", replies: [{ nonJsonStatus: 503 }], recovers: true, containersCreated: 2 },
      { label: "a create timeout that clears on retry", replies: [{ throwError: new Error("Request timed out") }], recovers: true, containersCreated: 2 },
      { label: "a create timeout that does not clear", replies: [{ throwError: new Error("Request timed out") }, { throwError: new Error("Request timed out") }], recovers: false, containersCreated: 2 },
      { label: "a non-JSON HTTP 401 auth failure", replies: [{ nonJsonStatus: 401, body: "Unauthorized" }], recovers: false, containersCreated: 1 },
      { label: "a non-JSON HTTP 403 auth failure", replies: [{ nonJsonStatus: 403, body: "Forbidden" }], recovers: false, containersCreated: 1 },
    ];
    for (const { label, replies, recovers, containersCreated } of failuresThatKeepTheCover) {
      for (const login of ["Page Login", "Business Login"] as const) {
        await test.step(`${label} keeps the cover on every attempt (${login})`, async () => {
          resetContainers();
          failNextCreates = [...replies];
          try {
            const args = [
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO],
              REEL_MEDIA_FILES as never,
              serviceClient(),
            ] as [never, never, string[], never, ReturnType<typeof serviceClient>];
            const publish = () =>
              login === "Page Login" ? postToInstagram(...args) : postToInstagramBusinessLogin(...args, POST);
            // The create error is the Reel's own failure, reported as it came.
            if (recovers) await publish();
            else await assertRejects(publish);
          } finally {
            failNextCreates = [];
          }

          const reels = containers.filter((body) => body.media_type === "REELS");
          assertEquals(reels.length, containersCreated);
          for (const reel of reels) assertEquals(reel.cover_url, COVER, "Every attempt carries the cover");
        });
      }
    }

    // A retry the worker would cut off mid-request could leave a container nothing records, so a
    // transient failure with too little time left is rethrown without a second container.
    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`a transient error near the deadline creates no second container (${login})`, async () => {
        resetContainers();
        failNextCreates = [{ error: { code: 2, message: "Service temporarily unavailable" } }];
        const nearDeadline = { resume: null, deadlineMs: Date.now() + 5000 };
        const account = instagramAccount() as never;
        const post = reelPost({
          instagram_post_type: ["reel"],
          instagram_cover_url: COVER,
          selected_account_ids: [ACCOUNT],
        }) as never;
        try {
          await assertRejects(() =>
            login === "Page Login"
              ? postToInstagram(account, post, [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), nearDeadline)
              : postToInstagramBusinessLogin(account, post, [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST, nearDeadline)
          );
        } finally {
          failNextCreates = [];
        }

        const reels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(reels.length, 1, "The retry is skipped, so no second container is asked for");
        assertEquals(reels[0].cover_url, COVER);
      });
    }

    await test.step("a rejected cover and a rejected collaborator are both recovered from", async () => {
      resetContainers();
      // The cover is refused first, the collaborator on the retry.
      let attempt = 0;
      const previousFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com" && url.pathname.endsWith("/media") && request.method === "POST") {
          const body = await request.json() as Record<string, unknown>;
          const id = `container-${containers.length + 1}`;
          containers.push(body);
          containersById.set(id, body);
          attempt += 1;
          if (attempt === 1) {
            return Response.json({ error: { code: 9007, message: "The cover image could not be fetched" } });
          }
          if (body.collaborators) {
            return Response.json({ error: { code: 210, message: "The collaborator is not visible" } });
          }
          return Response.json({ id });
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
      resetContainers();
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
      resetContainers();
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

    // ---- #552 follow-up regressions ----------------------------------------------------

    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`a failed status request does not trigger a coverless recreate (${login})`, async () => {
        resetContainers();
        statusResponseOverride = () =>
          Response.json({ error: { code: 190, message: "Session expired" } }, { status: 400 });
        try {
          const run = () => login === "Page Login"
            ? postToInstagram(
              instagramAccount() as never,
              reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(),
            )
            : postToInstagramBusinessLogin(
              instagramAccount() as never,
              reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST,
            );
          await assertRejects(run);
        } finally {
          statusResponseOverride = null;
        }
        const reels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(reels.length, 1, "No coverless container is created after a status-API error");
      });
    }

    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`processing failure replacement drops a rejected collaborator (${login})`, async () => {
        resetContainers();
        const previousTestFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if ((url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") && url.pathname.endsWith("/media") && request.method === "POST") {
            const body = await request.json() as Record<string, unknown>;
            const id = `container-${containers.length + 1}`;
            containers.push(body);
            containersById.set(id, body);
            // First create (with cover + collaborator) is accepted, then fails processing.
            // Coverless replacement rejects the collaborator, then succeeds without collaborator.
            if (!body.cover_url && body.collaborators) {
              return Response.json({ error: { code: 210, message: "User not visible" } });
            }
            return Response.json({ id });
          }
          return previousTestFetch(input, init);
        };
        failProcessingWithCover = true;
        try {
          const run = () => login === "Page Login"
            ? postToInstagram(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_collaborator: "doctor_one",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(),
            )
            : postToInstagramBusinessLogin(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_collaborator: "doctor_one",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST,
            );
          const res = await run() as { subResults?: Array<{ status: string }> };
          if (login === "Business Login") assertEquals(res.subResults?.[0]?.status, "success");
        } finally {
          failProcessingWithCover = false;
          globalThis.fetch = previousTestFetch;
        }
        const reels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(reels.length, 3, "Initial covered create, coverless create rejecting collaborator, then coverless + collaboratorless");
        assertEquals(reels[0].cover_url, COVER);
        assertEquals("cover_url" in reels[1], false);
        assertEquals(reels[1].collaborators, ["doctor_one"]);
        assertEquals("cover_url" in reels[2], false);
        assertEquals("collaborators" in reels[2], false);
      });
    }

    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`transient/auth errors are classified before location and collaborator fallbacks (${login})`, async () => {
        resetContainers();
        failNextCreates = [
          { error: { code: 210, is_transient: true, message: "User not visible" } },
          { error: { code: 210, is_transient: true, message: "User not visible" } },
        ];
        try {
          const run = () => login === "Page Login"
            ? postToInstagram(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_collaborator: "doctor_one",
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(),
            )
            : postToInstagramBusinessLogin(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_collaborator: "doctor_one",
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST,
            );
          await assertRejects(run);
        } finally {
          failNextCreates = [];
        }
        const reels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(reels.length, 2, "Transient failure retried once without dropping collaborator or cover");
        assertEquals(reels[0].collaborators, ["doctor_one"]);
        assertEquals(reels[1].collaborators, ["doctor_one"]);
        assertEquals(reels[1].location_id, "loc-1");
        assertEquals(reels[1].cover_url, COVER);

        // Location fallback is also skipped when Meta returns a transient or auth error mentioning location.
        resetContainers();
        failNextCreates = [
          { error: { code: 190, message: "location permission revoked" } },
        ];
        try {
          const run = () => login === "Page Login"
            ? postToInstagram(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(),
            )
            : postToInstagramBusinessLogin(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST,
            );
          await assertRejects(run);
        } finally {
          failNextCreates = [];
        }
        const locReels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(locReels.length, 1, "Auth error mentioning location must not strip location_id and retry");
        assertEquals(locReels[0].location_id, "loc-1");
      });
    }

    await test.step("createDeadlineMs allows a transient retry even when the 35s polling cutoff is tight", async () => {
      resetContainers();
      failNextCreates = [{ error: { code: 2, message: "Service temporarily unavailable" } }];
      const { mod: { postToInstagram: freshPostToInstagram } } = await loadProcessPost("deadline");
      const timing = {
        resume: null,
        deadlineMs: Date.now() + 500,
        createDeadlineMs: Date.now() + 60_000,
      };
      try {
        await assertRejects(
          () => freshPostToInstagram(
            instagramAccount() as never,
            reelPost({
              instagram_post_type: ["reel"],
              instagram_cover_url: COVER,
              selected_account_ids: [ACCOUNT],
            }) as never,
            [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), timing,
          ),
          ContainerStillProcessing,
        );
      } finally {
        failNextCreates = [];
      }
      const reels = containers.filter((body) => body.media_type === "REELS");
      assertEquals(reels.length, 2, "Transient retry ran under createDeadlineMs even when polling deadline was tight");
      assertEquals(reels[1].cover_url, COVER);
    });

    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`deferred coverless replacement carries carriedCover=false while covered deferral carries carriedCover=true (${login})`, async () => {
        const { mod: { postToInstagram: freshPostToInstagram, postToInstagramBusinessLogin: freshPostToInstagramBL } } = await loadProcessPost("deferral");
        const runFresh = (timing: { resume: null; deadlineMs: number; createDeadlineMs: number }) =>
          login === "Page Login"
            ? freshPostToInstagram(
              instagramAccount() as never,
              reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), timing,
            )
            : freshPostToInstagramBL(
              instagramAccount() as never,
              reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST, timing,
            );

        resetContainers();
        statusResponseOverride = () => Response.json({ status_code: "IN_PROGRESS" });
        try {
          const err = await assertRejects(
            () => runFresh({ resume: null, deadlineMs: Date.now() + 2_000, createDeadlineMs: Date.now() + 60_000 }),
            ContainerStillProcessing,
          ) as ContainerStillProcessing;
          assertEquals(err.carriedCover, true);
        } finally {
          statusResponseOverride = null;
        }

        // Now cover fails processing -> coverless replacement is created -> coverless replacement is still IN_PROGRESS and defers.
        resetContainers();
        let statusCall = 0;
        statusResponseOverride = () => {
          statusCall += 1;
          return statusCall === 1
            ? Response.json({ status_code: "ERROR", status: "The cover image could not be fetched" })
            : Response.json({ status_code: "IN_PROGRESS" });
        };
        try {
          const err = await assertRejects(
            () => runFresh({ resume: null, deadlineMs: Date.now() + 2_000, createDeadlineMs: Date.now() + 60_000 }),
            ContainerStillProcessing,
          ) as ContainerStillProcessing;
          assertEquals(err.carriedCover, false);
        } finally {
          statusResponseOverride = null;
        }
      });
    }

    for (const login of ["Page Login", "Business Login"] as const) {
      await test.step(`location and coverless fallbacks skip cleanly when createDeadlineMs budget is exhausted (${login})`, async () => {
        resetContainers();
        const previousTestFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if ((url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") && url.pathname.endsWith("/media") && request.method === "POST") {
            const body = await request.json() as Record<string, unknown>;
            const id = `container-${containers.length + 1}`;
            containers.push(body);
            containersById.set(id, body);
            return Response.json({ error: { code: 100, message: "Invalid location parameter" } });
          }
          return previousTestFetch(input, init);
        };
        try {
          const run = () => login === "Page Login"
            ? postToInstagram(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(),
              // Enough budget for the first POST, below MIN_CREATE_RETRY_BUDGET_MS for fallback POSTs.
              { resume: null, deadlineMs: Date.now() + 500, createDeadlineMs: Date.now() + 500 },
            )
            : postToInstagramBusinessLogin(
              instagramAccount() as never,
              reelPost({
                instagram_post_type: ["reel"],
                instagram_location_id: "loc-1",
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              }) as never,
              [REEL_VIDEO], REEL_MEDIA_FILES as never, serviceClient(), POST,
              { resume: null, deadlineMs: Date.now() + 500, createDeadlineMs: Date.now() + 500 },
            );
          await assertRejects(run);
        } finally {
          globalThis.fetch = previousTestFetch;
        }
        const reels = containers.filter((body) => body.media_type === "REELS");
        assertEquals(reels.length, 1, "Location fallback POST must be skipped when createDeadlineMs lacks budget");
        assertEquals(reels[0].location_id, "loc-1");
      });
    }

    await test.step("postIgContainerCreate aborts cleanly when headers arrive immediately but the body stalls past timeout", async () => {
      const { mod: { postIgContainerCreate } } = await loadProcessPost();
      const previousTestFetch = globalThis.fetch;
      let bodyAborted = false;
      globalThis.fetch = async (_input, init) => {
        const signal = init?.signal;
        const stream = new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => {
              bodyAborted = true;
              try {
                controller.error(new DOMException("Aborted", "AbortError"));
              } catch {
                // Controller may already be closed.
              }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
      };
      try {
        await assertRejects(
          () => postIgContainerCreate("https://graph.facebook.com/v18.0/123/media", { media_type: "REELS" }, undefined, {
            deadlineMs: Date.now() + 5000,
            requestTimeoutMs: 50,
          }),
          Error,
          "Request timed out",
        );
        assertEquals(bodyAborted, true, "Timeout controller must stay alive past headers and abort stalled body reads");
      } finally {
        globalThis.fetch = previousTestFetch;
      }
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});


Deno.test("a deferred Reel's terminal failure keeps Meta's reason, with the cover hint only when a cover was carried", async (test) => {
  const previousFetch = globalThis.fetch;
  const containers: Record<string, unknown>[] = [];
  let statusAnswer: Record<string, unknown> = { status_code: "ERROR", status: "The cover image could not be fetched" };

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        containers.push(await request.json() as Record<string, unknown>);
        return Response.json({ id: `container-${containers.length}` });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        return Response.json(statusAnswer);
      }
      throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
    }
    throw new Error(`Unexpected call ${request.method} ${url.hostname}`);
  };

  try {
    const { mod: { postToInstagram } } = await loadProcessPost();

    const deferredTiming = {
      resume: {
        platformPostId: "row-1",
        deferral: {
          kind: "ig_reel",
          container_id: "container-1",
          attempts: 1,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          next_check_at: new Date(Date.now()).toISOString(),
          // The follow-ups are already owned by an earlier run: this run only settles the reel.
          followups_started_at: new Date(Date.now() - 30_000).toISOString(),
        },
        unrecordedStory: null,
      },
      deadlineMs: Number.POSITIVE_INFINITY,
    };

    const reelOutcome = async (metadata: Record<string, unknown>): Promise<unknown> => {
      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({ instagram_post_type: ["reel"], selected_account_ids: [ACCOUNT], ...metadata }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          deferredTiming as never,
        );
      } catch (error) {
        threw = error;
      }
      return threw;
    };

    await test.step("an ERROR keeps Meta's sanitized reason and hints at the cover only when one was carried", async () => {
      containers.length = 0;
      statusAnswer = { status_code: "ERROR", status: "The cover image could not be fetched" };
      const threw = await reelOutcome({ instagram_cover_url: COVER }) as Error;
      assert(threw instanceof Error, "A terminal failure after deferral fails the post");
      assertEquals(
        threw.message,
        "Instagram rejected the Reel after processing (ERROR: The cover image could not be fetched). If the post has a cover image, retry without a cover.",
        "The reason is kept and the cover is only a hint",
      );
      assertEquals(containers.length, 0, "No coverless container is created on a resumed run");
    });

    await test.step("an EXPIRED container keeps its marker", async () => {
      containers.length = 0;
      statusAnswer = { status_code: "EXPIRED" };
      const threw = await reelOutcome({ instagram_cover_url: COVER }) as Error;
      assert(threw instanceof Error, "An expired deferred container fails the post");
      assertEquals(
        threw.message,
        "Instagram rejected the Reel after processing (EXPIRED). If the post has a cover image, retry without a cover.",
        "The EXPIRED marker is kept",
      );
      assertEquals(containers.length, 0);
    });

    await test.step("a deferred container created without a cover suppresses the cover hint even when metadata has a cover", async () => {
      containers.length = 0;
      statusAnswer = { status_code: "ERROR", status: "The video could not be processed" };
      let threw: unknown = null;
      try {
        await postToInstagram(
          instagramAccount() as never,
          reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
          [REEL_VIDEO],
          REEL_MEDIA_FILES as never,
          serviceClient(),
          {
            ...deferredTiming,
            resume: {
              ...deferredTiming.resume,
              deferral: { ...deferredTiming.resume.deferral, carried_cover: false },
            },
          } as never,
        );
      } catch (error) {
        threw = error;
      }
      assert(threw instanceof Error);
      assertEquals(
        threw.message,
        "Instagram could not process the media (ERROR: The video could not be processed)",
        "Coverless deferred container keeps Meta's reason with no cover hint",
      );
      assertEquals(containers.length, 0, "Must never recreate a container on a resumed run");
    });

    await test.step("a status-API failure on a resumed run does not emit the cover hint", async () => {
      containers.length = 0;
      statusAnswer = { error: { code: 190, message: "Session expired" } };
      const threw = await reelOutcome({ instagram_cover_url: COVER }) as Error;
      assert(threw instanceof Error);
      assertEquals(
        threw.message,
        "Instagram could not process the media (Meta API error (code 190): Session expired)",
        "Status-request failure is not treated as a terminal container error",
      );
      assertEquals(containers.length, 0);
    });

    await test.step("a terminal failure without a cover is reported as Meta said it", async () => {
      containers.length = 0;
      statusAnswer = { status_code: "ERROR", status: "The video could not be processed" };
      const threw = await reelOutcome({}) as Error;
      assert(threw instanceof Error, "A terminal failure after deferral fails the post");
      assertEquals(
        threw.message,
        "Instagram could not process the media (ERROR: The video could not be processed)",
        "Without a cover the failure is not reattributed",
      );
      assertEquals(containers.length, 0);
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("a terminal Reel failure on Page Login resume never strands a carried live Story receipt", async (test) => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SERVICE = "fixture-service";
  const previousEnv = {
    url: Deno.env.get("SUPABASE_URL"),
    anon: Deno.env.get("SUPABASE_ANON_KEY"),
    service: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
  };
  const previousFetch = globalThis.fetch;
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);

  const settlements: Array<Record<string, unknown>> = [];
  const systemLogs: Array<Record<string, unknown>> = [];
  let statusPolls = 0;
  let giveUpAt = new Date(Date.now() + 10 * 60_000).toISOString();
  let settleError: string | null = null;
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000099";
  const makeResumeRow = (nextGiveUpAt: string) => ({
    id: RESUME_ROW_ID,
    post_id: POST,
    social_account_id: ACCOUNT,
    platform: "instagram",
    status: "pending",
    response_data: {
      deferred: {
        kind: "ig_reel",
        container_id: "container-1",
        attempts: 1,
        first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
        give_up_at: nextGiveUpAt,
        next_check_at: new Date().toISOString(),
        carried_cover: true,
      },
      unrecorded_story: { id: "story-live-1", url: "https://www.instagram.com/stories/fixture/" },
      account_username: "fixture",
      account_metadata: {},
    } as Record<string, unknown>,
  });
  let resumeRow = makeResumeRow(giveUpAt);

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
      statusPolls += 1;
      return Response.json({ status_code: "ERROR", status: "The video could not be processed" });
    }
    if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "platform_posts") {
      if (request.method === "PATCH") {
        if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
        const body = await request.json() as { response_data?: Record<string, unknown> };
        if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
        return Response.json([resumeRow]);
      }
      if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
        return Response.json(resumeRow);
      }
      return Response.json([]);
    }
    if (table === "posts") {
      if (request.method === "PATCH") return Response.json([{ id: POST }]);
      return Response.json({
        id: POST,
        user_id: OWNER,
        caption: "A reel",
        status: "processing",
        platforms: ["instagram"],
        created_at: new Date().toISOString(),
        media_file_ids: ["media-1"],
        metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
      });
    }
    if (table === "social_accounts") {
      return Response.json([instagramAccount()]);
    }
    if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
        ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
        : null);
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (table === "rpc/prepare_instagram_story") return Response.json(true);
    if (table === "rpc/record_published_story") {
      return Response.json({ message: "db write unavailable" }, { status: 500 });
    }
    if (table === "rpc/partner_settle_platform_post") {
      if (settleError) return Response.json({ message: settleError }, { status: 500 });
      settlements.push(await request.json() as Record<string, unknown>);
      return Response.json({ platform_post_id: "pp-reel-1", recorded: true });
    }
    if (table === "system_logs") {
      systemLogs.push(await request.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
    return Response.json([]);
  };

  try {
    const { handler: routeHandler } = await loadProcessPost("story-resume");

    const invokeResume = () =>
      routeHandler(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: "00000000-0000-4000-8000-000000000099" }),
      }));

    await test.step("within the grace window, returns 503 and leaves the pending row for reconciliation", async () => {
      settlements.length = 0;
      systemLogs.length = 0;
      statusPolls = 0;
      giveUpAt = new Date(Date.now() + 10 * 60_000).toISOString();
      resumeRow = makeResumeRow(giveUpAt);
      const response = await invokeResume();
      assertEquals(response.status, 503);
      assertEquals(statusPolls, 1, "must poll the deferred Reel container before terminal failure");
      assertEquals(settlements.length, 0, "Pending reel row is NOT settled failed while the live story is unrecorded");
      assertEquals(systemLogs.length, 1);
    });

    await test.step("once the grace window expires, records the live Story on the reel's row", async () => {
      settlements.length = 0;
      systemLogs.length = 0;
      settleError = null;
      giveUpAt = new Date(Date.now() - STORY_RECOVERY_GRACE_MS - 60_000).toISOString();
      resumeRow = makeResumeRow(giveUpAt);
      const response = await invokeResume();
      assertEquals(response.status, 200);
      assertEquals(settlements.length, 1);
      assertEquals(settlements[0].p_status, "success");
      assertEquals(settlements[0].p_provider_post_id, "story-live-1");
      assertEquals((settlements[0].p_response_data as Record<string, unknown>)?.story_recorded_on_reel_row, true);
    });

    await test.step("logs an operational event before returning 503 when settling the carried Story row fails", async () => {
      settlements.length = 0;
      systemLogs.length = 0;
      settleError = "settlement db unavailable";
      giveUpAt = new Date(Date.now() - STORY_RECOVERY_GRACE_MS - 60_000).toISOString();
      resumeRow = makeResumeRow(giveUpAt);
      try {
        const response = await invokeResume();
        assertEquals(response.status, 503);
        assertEquals(systemLogs.length, 1, "Must write an operational log row before returning 503");
        const meta = systemLogs[0].metadata as Record<string, unknown>;
        assertEquals(meta.event, "deferred_row_settle_failed");
        assertEquals(meta.post_id, POST);
        assertEquals(meta.platform_post_id, "00000000-0000-4000-8000-000000000099");
        assertEquals(meta.error, "settlement db unavailable");
      } finally {
        settleError = null;
      }
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv.url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", previousEnv.url);
    if (previousEnv.anon === undefined) Deno.env.delete("SUPABASE_ANON_KEY");
    else Deno.env.set("SUPABASE_ANON_KEY", previousEnv.anon);
    if (previousEnv.service === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", previousEnv.service);
  }
});

Deno.test("resumed Reel crossing give_up_at while polling IN_PROGRESS preserves carried live Story", async () => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SVC = "fixture-service";
  const previousEnv = {
    url: Deno.env.get("SUPABASE_URL"),
    anon: Deno.env.get("SUPABASE_ANON_KEY"),
    service: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
  };
  const previousFetch = globalThis.fetch;
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", "anon");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SVC);

  const settlements: Array<Record<string, unknown>> = [];
  const systemLogs: Array<Record<string, unknown>> = [];
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000101";
  let fakeNow = Date.now();
  let statusPolls = 0;
  const giveUpAtIso = new Date(fakeNow + 5_000).toISOString();

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
      statusPolls += 1;
      // Deterministically advance the injected clock past give_up_at while polling IN_PROGRESS.
      fakeNow += 10_000;
      return Response.json({ status_code: "IN_PROGRESS" });
    }
    if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "platform_posts") {
      if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
        return Response.json({
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          response_data: {
            deferred: {
              kind: "ig_reel",
              container_id: "container-1",
              attempts: 1,
              first_deferred_at: new Date(fakeNow - 30 * 60_000).toISOString(),
              give_up_at: giveUpAtIso,
              next_check_at: new Date(fakeNow).toISOString(),
              carried_cover: true,
            },
            unrecorded_story: { id: "story-live-poll-1", url: "https://www.instagram.com/stories/fixture/" },
            account_username: "fixture",
            account_metadata: {},
          },
        });
      }
      return Response.json([]);
    }
    if (table === "posts") {
      return Response.json({
        id: POST,
        user_id: OWNER,
        caption: "A reel",
        status: "processing",
        platforms: ["instagram"],
        created_at: new Date(fakeNow).toISOString(),
        media_file_ids: ["media-1"],
        metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
      });
    }
    if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
    if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
        ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
        : null);
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (table === "rpc/prepare_instagram_story") return Response.json(true);
    if (table === "rpc/record_published_story") return Response.json({ message: "db unavailable" }, { status: 500 });
    if (table === "rpc/partner_settle_platform_post") {
      settlements.push(await request.json() as Record<string, unknown>);
      return Response.json({ platform_post_id: "pp-reel-1", recorded: true });
    }
    if (table === "system_logs") {
      systemLogs.push(await request.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
    return Response.json([]);
  };

  try {
    const { mod: { handleProcessPostRequest } } = await loadProcessPost("story-resume");
    const response = await handleProcessPostRequest(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }),
      { now: () => fakeNow },
    );
    assertEquals(response.status, 503);
    assertEquals(statusPolls >= 1, true, "status-poll mock must be called before give_up_at is crossed");
    assertEquals(settlements.length, 0, "Pending Reel must NOT be settled failed when give_up_at crosses during IN_PROGRESS poll");
    assertEquals(systemLogs.length, 1);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv.url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", previousEnv.url);
    if (previousEnv.anon === undefined) Deno.env.delete("SUPABASE_ANON_KEY");
    else Deno.env.set("SUPABASE_ANON_KEY", previousEnv.anon);
    if (previousEnv.service === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", previousEnv.service);
  }
});

Deno.test("terminal Reel failure message survives 503 Story-recovery retries past give_up_at", async (test) => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SVC = "fixture-service";
  const previousEnv = {
    url: Deno.env.get("SUPABASE_URL"),
    anon: Deno.env.get("SUPABASE_ANON_KEY"),
    service: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
  };
  const previousFetch = globalThis.fetch;
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", "anon");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SVC);

  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000102";
  const EXPECTED_TERMINAL =
    "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";
  const settlements: Array<Record<string, unknown>> = [];
  let storyWriteShouldFail = true;
  let statusReply: () => Response = () =>
    Response.json({ status_code: "ERROR", status: "The video could not be processed" });
  let mutateRowOnStatusPoll: (() => void) | null = null;
  let patchCount = 0;
  let resumeRow: {
    id: string;
    post_id: string;
    social_account_id: string;
    platform: string;
    status: string;
    response_data: Record<string, unknown>;
  } = {
    id: RESUME_ROW_ID,
    post_id: POST,
    social_account_id: ACCOUNT,
    platform: "instagram",
    status: "pending",
    response_data: {
      deferred: {
        kind: "ig_reel",
        container_id: "container-1",
        attempts: 1,
        first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
        give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        next_check_at: new Date().toISOString(),
        carried_cover: true,
      },
      unrecorded_story: { id: "story-live-preserve-1", url: "https://www.instagram.com/stories/fixture/" },
      account_username: "fixture",
      account_metadata: {},
    },
  };

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
      mutateRowOnStatusPoll?.();
      return statusReply();
    }
    if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "platform_posts") {
      if (request.method === "PATCH" && url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
        patchCount += 1;
        const body = await request.json() as { response_data?: Record<string, unknown> };
        if (body.response_data && resumeRow.status === "pending") {
          resumeRow = { ...resumeRow, response_data: body.response_data };
        }
        return Response.json([resumeRow]);
      }
      if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
        return Response.json(resumeRow);
      }
      return Response.json([]);
    }
    if (table === "posts") {
      if (request.method === "PATCH") return Response.json([{ id: POST }]);
      return Response.json({
        id: POST,
        user_id: OWNER,
        caption: "A reel",
        status: "processing",
        platforms: ["instagram"],
        created_at: new Date().toISOString(),
        media_file_ids: ["media-1"],
        metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
      });
    }
    if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
    if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
        ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
        : null);
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (table === "rpc/prepare_instagram_story") return Response.json(true);
    if (table === "rpc/record_published_story") {
      if (storyWriteShouldFail) return Response.json({ message: "db write unavailable" }, { status: 500 });
      return Response.json({ platform_post_id: "pp-story-1" });
    }
    if (table === "rpc/partner_settle_platform_post") {
      const payload = await request.json() as Record<string, unknown>;
      settlements.push(payload);
      resumeRow = { ...resumeRow, status: String(payload.p_status ?? "failed") };
      return Response.json({ platform_post_id: RESUME_ROW_ID, recorded: true });
    }
    if (table === "system_logs") return new Response(null, { status: 201 });
    if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
    return Response.json([]);
  };

  try {
    const { handler: routeHandler } = await loadProcessPost("story-resume");
    const invokeResume = () =>
      routeHandler(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));

    await test.step("Run 1 persists terminal_error_message before returning 503 on Story failure without clobbering newer pending metadata", async () => {
      storyWriteShouldFail = true;
      settlements.length = 0;
      patchCount = 0;
      const newerNextCheckAt = new Date(Date.now() + 60_000).toISOString();
      // Simulate concurrent non-ownership pending metadata updates landing in DB after the initial resume read.
      mutateRowOnStatusPoll = () => {
        mutateRowOnStatusPoll = null;
        resumeRow = {
          ...resumeRow,
          response_data: {
            ...resumeRow.response_data,
            deferred: {
              ...(resumeRow.response_data.deferred as Record<string, unknown>),
              next_check_at: newerNextCheckAt,
            },
            stories: [{ id: "story-receipt-1", status: "recorded" }],
          },
        };
      };
      const response = await invokeResume();
      assertEquals(response.status, 503);
      assertEquals(settlements.length, 0);
      assertEquals(patchCount, 1);
      const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
      assertEquals(savedDeferred.terminal_error_message, EXPECTED_TERMINAL);
      assertEquals(savedDeferred.attempts, 1);
      assertEquals(savedDeferred.next_check_at, newerNextCheckAt);
      assertEquals(resumeRow.response_data.stories, [{ id: "story-receipt-1", status: "recorded" }]);
    });

    const patchedResponseData = structuredClone(resumeRow.response_data);

    await test.step("Run 1b unconfirmed status-request error (HTTP 401) must NOT overwrite confirmed terminal_error_message", async () => {
      storyWriteShouldFail = true;
      settlements.length = 0;
      patchCount = 0;
      statusReply = () => Response.json({ error: { code: 190, message: "Session expired" } }, { status: 401 });
      try {
        const response = await invokeResume();
        assertEquals(response.status, 503);
        assertEquals(settlements.length, 0);
        assertEquals(patchCount, 0, "unconfirmed status-request error must not patch terminal_error_message");
        const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
        assertEquals(savedDeferred.terminal_error_message, EXPECTED_TERMINAL);
      } finally {
        statusReply = () => Response.json({ status_code: "ERROR", status: "The video could not be processed" });
      }
    });

    await test.step("Run 2 past give_up_at where Story recovery succeeds preserves retry-without-cover error", async () => {
      storyWriteShouldFail = false;
      settlements.length = 0;
      resumeRow = {
        ...resumeRow,
        status: "pending",
        response_data: {
          ...patchedResponseData,
          deferred: {
            ...(patchedResponseData.deferred as Record<string, unknown>),
            give_up_at: new Date(Date.now() - 60_000).toISOString(),
          },
        },
      };
      const response = await invokeResume();
      assertEquals(response.status, 200);
      assertEquals(settlements.length, 1);
      assertEquals(settlements[0].p_status, "failed");
      assertEquals(settlements[0].p_error_message, EXPECTED_TERMINAL);
    });

    await test.step("Run 3 past grace window where Story recovery exhausts preserves retry-without-cover error", async () => {
      storyWriteShouldFail = true;
      settlements.length = 0;
      resumeRow = {
        ...resumeRow,
        status: "pending",
        response_data: {
          ...patchedResponseData,
          deferred: {
            ...(patchedResponseData.deferred as Record<string, unknown>),
            give_up_at: new Date(Date.now() - STORY_RECOVERY_GRACE_MS - 60_000).toISOString(),
          },
        },
      };
      const response = await invokeResume();
      assertEquals(response.status, 200);
      assertEquals(settlements.length, 1);
      assertEquals(settlements[0].p_status, "success");
      assertEquals(settlements[0].p_provider_post_id, "story-live-preserve-1");
      assert(
        String(settlements[0].p_error_message).includes(EXPECTED_TERMINAL),
        "Settled row must preserve the retry-without-cover terminal message",
      );
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv.url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", previousEnv.url);
    if (previousEnv.anon === undefined) Deno.env.delete("SUPABASE_ANON_KEY");
    else Deno.env.set("SUPABASE_ANON_KEY", previousEnv.anon);
    if (previousEnv.service === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", previousEnv.service);
  }
});

Deno.test("resolveCreateDeadlineMs gives interactive runs a valid create budget on a warm isolate", async () => {
  const { mod: { resolveCreateDeadlineMs } } = await loadProcessPost();
  const now = Date.now();
  const oldWorkerStart = now - WORKER_LIFETIME_MS - 10_000;
  const deadline = resolveCreateDeadlineMs(
    { resume: null, deadlineMs: pollDeadline(now, false), startedAtMs: now },
    oldWorkerStart,
    now,
  );
  assertEquals(deadline, now + FIRST_RUN_POLL_BUDGET_MS);
  assertEquals(deadline > now, true);
});

Deno.test("image and carousel collaborator fallback requires request classification", async (test) => {
  const previousFetch = globalThis.fetch;
  const IMG_1 = `${CDN_ORIGIN}/img1.jpg`;
  const IMG_2 = `${CDN_ORIGIN}/img2.jpg`;
  const IMG_FILES_SINGLE = [{ id: "m1", user_id: OWNER, file_path: IMG_1, file_type: "image", storage_bucket: "openinary", mime_type: "image/jpeg" }];
  const IMG_FILES_CAROUSEL = [
    ...IMG_FILES_SINGLE,
    { id: "m2", user_id: OWNER, file_path: IMG_2, file_type: "image", storage_bucket: "openinary", mime_type: "image/jpeg" },
  ];

  let parentCalls: Array<Record<string, unknown>> = [];
  let nextParentReply: { status: number; body: Record<string, unknown> } = { status: 200, body: { id: "c-ok" } };
  let parentReplyUsed = false;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") {
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        if (body.is_carousel_item) {
          return Response.json({ id: `child-${Math.random()}` });
        }
        parentCalls.push(body);
        if (!parentReplyUsed) {
          parentReplyUsed = true;
          return Response.json(nextParentReply.body, { status: nextParentReply.status });
        }
        return Response.json({ id: "parent-ok" });
      }
      if (url.pathname.endsWith("/media_publish") && request.method === "POST") {
        return Response.json({ id: "pub-1" });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        return Response.json({ status_code: "FINISHED" });
      }
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/p/abc/", shortcode: "abc" });
      }
    }
    throw new Error(`Unexpected fetch ${request.method} ${request.url}`);
  };

  try {
    const { mod: { postToInstagram, postToInstagramBusinessLogin } } = await loadProcessPost();
    const runMedia = (login: "Page Login" | "Business Login", kind: "image" | "carousel") => {
      const urls = kind === "image" ? [IMG_1] : [IMG_1, IMG_2];
      const files = kind === "image" ? IMG_FILES_SINGLE : IMG_FILES_CAROUSEL;
      const post = reelPost({
        instagram_post_type: ["feed"],
        instagram_collaborator: "doctor_one",
        selected_account_ids: [ACCOUNT],
      });
      const acct = { ...instagramAccount(), access_token: "tok" };
      return login === "Page Login"
        ? postToInstagram(acct as never, post as never, urls, files as never, serviceClient())
        : postToInstagramBusinessLogin(acct as never, post as never, urls, files as never, serviceClient(), POST);
    };

    for (const login of ["Page Login", "Business Login"] as const) {
      for (const kind of ["image", "carousel"] as const) {
        await test.step(`${login} ${kind} strips collaborator on HTTP 403 + code 210`, async () => {
          parentCalls = [];
          parentReplyUsed = false;
          nextParentReply = { status: 403, body: { error: { code: 210, message: "User not visible" } } };
          const res = await runMedia(login, kind);
          if (login === "Business Login") {
            assertEquals((res as { subResults?: Array<{ status: string }> }).subResults?.[0]?.status, "success");
          }
          assertEquals(parentCalls.length, 2);
          assertEquals(parentCalls[0].collaborators, ["doctor_one"]);
          assertEquals("collaborators" in parentCalls[1], false);
        });

        await test.step(`${login} ${kind} refuses to strip collaborator on HTTP 503 transient`, async () => {
          parentCalls = [];
          parentReplyUsed = false;
          nextParentReply = { status: 503, body: { error: { code: 210, message: "User not visible" } } };
          await assertRejects(() => runMedia(login, kind));
          assertEquals(parentCalls.length, 1);
          assertEquals(parentCalls[0].collaborators, ["doctor_one"]);
        });

        await test.step(`${login} ${kind} refuses to strip collaborator on HTTP 403 auth failure`, async () => {
          parentCalls = [];
          parentReplyUsed = false;
          nextParentReply = { status: 403, body: { error: { message: "User not visible" } } };
          await assertRejects(() => runMedia(login, kind));
          assertEquals(parentCalls.length, 1);
          assertEquals(parentCalls[0].collaborators, ["doctor_one"]);
        });

        await test.step(`${login} ${kind} refuses to strip collaborator on HTTP 401 with code 100 not visible`, async () => {
          parentCalls = [];
          parentReplyUsed = false;
          nextParentReply = { status: 401, body: { error: { code: 100, message: "User not visible" } } };
          await assertRejects(() => runMedia(login, kind));
          assertEquals(parentCalls.length, 1);
          assertEquals(parentCalls[0].collaborators, ["doctor_one"]);
        });
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

// ---- #602 follow-up regressions ----------------------------------------------------

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepJsonEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepJsonEqual(aObj[k], bObj[k]));
  }
  return false;
}

function formatPgJsonbText(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => formatPgJsonbText(item)).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}: ${formatPgJsonbText(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return "null";
}

function resolveJsonPathValue(root: unknown, pathSegments: string[]): unknown {
  let current = root;
  for (const seg of pathSegments) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function matchesPlatformPostsFilters(
  row: { id: string; status: string; response_data: Record<string, unknown> },
  searchParams: URLSearchParams,
): boolean {
  for (const [key, filter] of searchParams.entries()) {
    if (key === "select") continue;
    const isNullFilter = filter === "is.null";
    const isEqFilter = filter.startsWith("eq.");
    if (!isNullFilter && !isEqFilter) continue;
    const expected = isNullFilter ? null : filter.slice(3);

    if (key === "id") {
      if (isNullFilter || row.id !== expected) return false;
      continue;
    }
    if (key === "status") {
      if (isNullFilter || row.status !== expected) return false;
      continue;
    }
    if (key === "response_data") {
      if (isNullFilter) {
        if (row.response_data !== undefined && row.response_data !== null) return false;
      } else {
        if (row.response_data === undefined || row.response_data === null) return false;
        try {
          if (!deepJsonEqual(row.response_data, JSON.parse(expected!))) return false;
        } catch {
          return false;
        }
      }
      continue;
    }
    if (!key.startsWith("response_data->")) continue;

    const rest = key.slice("response_data->".length);
    const textIdx = rest.lastIndexOf("->>");
    if (textIdx !== -1) {
      const prefix = rest.slice(0, textIdx);
      const textKey = rest.slice(textIdx + 3);
      const val = resolveJsonPathValue(row.response_data, [...prefix.split("->"), textKey]);
      if (isNullFilter) {
        if (val !== undefined && val !== null) return false;
      } else {
        if (val === undefined || val === null) return false;
        const actualText = typeof val === "object" ? formatPgJsonbText(val) : String(val);
        if (actualText !== expected) return false;
      }
      continue;
    }

    const val = resolveJsonPathValue(row.response_data, rest.split("->"));
    if (isNullFilter) {
      if (val !== undefined) return false;
    } else {
      if (val === undefined) return false;
      try {
        if (!deepJsonEqual(val, JSON.parse(expected!))) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function withStoryResumeEnv(
  origin: string,
  serviceKey: string,
  fn: () => Promise<void>,
): Promise<void> {
  const previousEnv = {
    url: Deno.env.get("SUPABASE_URL"),
    anon: Deno.env.get("SUPABASE_ANON_KEY"),
    service: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
  };
  const previousFetch = globalThis.fetch;
  Deno.env.set("SUPABASE_URL", origin);
  Deno.env.set("SUPABASE_ANON_KEY", "anon");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", serviceKey);
  try {
    await fn();
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv.url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", previousEnv.url);
    if (previousEnv.anon === undefined) Deno.env.delete("SUPABASE_ANON_KEY");
    else Deno.env.set("SUPABASE_ANON_KEY", previousEnv.anon);
    if (previousEnv.service === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", previousEnv.service);
  }
}

Deno.test("terminal checkpoint preserves concurrent followups_started_at claim between re-read and PATCH (issue #602)", async () => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000601";
  const CONCURRENT_FOLLOWUP_AT = "2026-12-04T05:00:00.000Z";
  const EXPECTED_TERMINAL =
    "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    let patchCount = 0;
    let resumeRow: {
      id: string;
      post_id: string;
      social_account_id: string;
      platform: string;
      status: string;
      response_data: Record<string, unknown>;
    } = {
      id: RESUME_ROW_ID,
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "instagram",
      status: "pending",
      response_data: {
        deferred: {
          kind: "ig_reel",
          container_id: "container-1",
          attempts: 1,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          next_check_at: new Date().toISOString(),
          carried_cover: true,
        },
        unrecorded_story: { id: "story-live-601", url: "https://www.instagram.com/stories/fixture/" },
        account_username: "fixture",
        account_metadata: {},
      },
    };

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
        return Response.json({ status_code: "ERROR", status: "The video could not be processed" });
      }
      if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "platform_posts") {
        if (request.method === "PATCH") {
          patchCount += 1;
          // Mutate followups_started_at concurrently AFTER persistTerminalErrorOnPendingRow's
          // re-read and BEFORE this PATCH executes in Postgres.
          if (patchCount === 1) {
            resumeRow = {
              ...resumeRow,
              response_data: {
                ...resumeRow.response_data,
                deferred: {
                  ...(resumeRow.response_data.deferred as Record<string, unknown>),
                  followups_started_at: CONCURRENT_FOLLOWUP_AT,
                },
              },
            };
          }
          if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) {
            return Response.json([]);
          }
          const body = await request.json() as { response_data?: Record<string, unknown> };
          if (body.response_data) {
            resumeRow = { ...resumeRow, response_data: body.response_data };
          }
          return Response.json([resumeRow]);
        }
        if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
          return Response.json(resumeRow);
        }
        return Response.json([]);
      }
      if (table === "posts") {
        if (request.method === "PATCH") return Response.json([{ id: POST }]);
        return Response.json({
          id: POST,
          user_id: OWNER,
          caption: "A reel",
          status: "processing",
          platforms: ["instagram"],
          created_at: new Date().toISOString(),
          media_file_ids: ["media-1"],
          metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
        });
      }
      if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
      if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
      if (table === "media_file_providers") return Response.json([]);
      if (table === "app_settings") {
        return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
          : null);
      }
      if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
      if (table === "rpc/prepare_instagram_story") return Response.json(true);
      if (table === "rpc/record_published_story") return Response.json({ message: "db write unavailable" }, { status: 500 });
      if (table === "system_logs") return new Response(null, { status: 201 });
      if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
      return Response.json([]);
    };

    const { handler: routeHandler } = await loadProcessPost("story-resume");
    const response = await routeHandler(new Request(`${ORIGIN}/functions/v1/process-post`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
      body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
    }));

    assertEquals(response.status, 503);
    assertEquals(patchCount, 2, "First PATCH must fail CAS on followups_started_at, then retry safely after re-read");
    const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
    assertEquals(savedDeferred.followups_started_at, CONCURRENT_FOLLOWUP_AT, "Concurrent follow-up claim must never be erased");
    assertEquals(savedDeferred.terminal_error_message, EXPECTED_TERMINAL, "Confirmed terminal error must still be persisted");
  });
});

Deno.test("successful Story recovery before give_up_at preserves saved terminal_error_message on HTTP 401 poll (issue #602)", async () => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000602";
  const EXPECTED_TERMINAL =
    "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const settlements: Array<Record<string, unknown>> = [];
    let storyRecorded = false;
    let resumeRow = {
      id: RESUME_ROW_ID,
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "instagram",
      status: "pending",
      response_data: {
        deferred: {
          kind: "ig_reel",
          container_id: "container-1",
          attempts: 2,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          next_check_at: new Date().toISOString(),
          carried_cover: true,
          terminal_error_message: EXPECTED_TERMINAL,
        },
        unrecorded_story: { id: "story-live-602", url: "https://www.instagram.com/stories/fixture/" },
        account_username: "fixture",
        account_metadata: {},
      } as Record<string, unknown>,
    };

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
        return Response.json({ error: { code: 190, message: "Session expired" } }, { status: 401 });
      }
      if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "platform_posts") {
        if (request.method === "PATCH") {
          if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
          const body = await request.json() as { response_data?: Record<string, unknown> };
          if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
          return Response.json([resumeRow]);
        }
        if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
        return Response.json([]);
      }
      if (table === "posts") {
        if (request.method === "PATCH") return Response.json([{ id: POST }]);
        return Response.json({
          id: POST,
          user_id: OWNER,
          caption: "A reel",
          status: "processing",
          platforms: ["instagram"],
          created_at: new Date().toISOString(),
          media_file_ids: ["media-1"],
          metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
        });
      }
      if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
      if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
      if (table === "media_file_providers") return Response.json([]);
      if (table === "app_settings") {
        return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
          : null);
      }
      if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
      if (table === "rpc/prepare_instagram_story") return Response.json(true);
      if (table === "rpc/record_published_story") {
        storyRecorded = true;
        return Response.json({ platform_post_id: "pp-story-602" });
      }
      if (table === "rpc/partner_settle_platform_post") {
        settlements.push(await request.json() as Record<string, unknown>);
        return Response.json({ platform_post_id: RESUME_ROW_ID, recorded: true });
      }
      if (table === "system_logs") return new Response(null, { status: 201 });
      if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
      return Response.json([]);
    };

    const { handler: routeHandler } = await loadProcessPost("story-resume");
    const response = await routeHandler(new Request(`${ORIGIN}/functions/v1/process-post`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
      body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
    }));

    assertEquals(response.status, 200);
    assertEquals(storyRecorded, true, "Carried Story must be recorded on resume");
    assertEquals(settlements.length, 1);
    assertEquals(settlements[0].p_status, "failed");
    assertEquals(
      settlements[0].p_error_message,
      EXPECTED_TERMINAL,
      "Reel settlement must preserve saved terminal_error_message instead of the unconfirmed 401 error",
    );
    const settledData = (settlements[0].p_response_data as Record<string, unknown> | undefined) ?? {};
    assertEquals("unrecorded_story" in settledData, false, "Recorded Story must be removed from carried data");
  });
});

Deno.test("publish-time terminal container failures format cover hint for resumed Reels on Page Login and Business Login (issue #602)", async (test) => {
  const previousFetch = globalThis.fetch;
  let statusCalls = 0;
  let followUpStatusAnswer: Record<string, unknown> = { status_code: "ERROR", status: "The video could not be processed" };

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") {
      if (url.pathname.endsWith("/media_publish")) {
        throw new Error("Request timed out");
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        statusCalls += 1;
        // Poll 1 sees FINISHED so execution proceeds to media_publish; Poll 2 (publish follow-up) sees ERROR/EXPIRED.
        return Response.json(statusCalls === 1 ? { status_code: "FINISHED" } : followUpStatusAnswer);
      }
      throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
    }
    throw new Error(`Unexpected call ${request.method} ${url.hostname}`);
  };

  try {
    // Load a fresh module isolate so WORKER_STARTED_AT_MS has not aged past the publish reserve
    // after earlier tests in this file sleep through FINISHED_BUFFER_MS.
    const { mod: { postToInstagram, postToInstagramBusinessLogin } } = await loadProcessPost("publish-terminal");
    const baseTiming = (kind: "ig_reel" | "ig_business_reel", carriedCover: boolean) => ({
      resume: {
        platformPostId: "row-1",
        deferral: {
          kind,
          container_id: "container-1",
          attempts: 1,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          next_check_at: new Date().toISOString(),
          followups_started_at: new Date(Date.now() - 30_000).toISOString(),
          carried_cover: carriedCover,
        },
        unrecordedStory: null,
      },
      deadlineMs: Number.POSITIVE_INFINITY,
    });

    const cases = [
      {
        label: "ERROR with carried cover",
        answer: { status_code: "ERROR", status: "The video could not be processed" },
        carriedCover: true,
        expected: "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.",
      },
      {
        label: "EXPIRED with carried cover",
        answer: { status_code: "EXPIRED" },
        carriedCover: true,
        expected: "Instagram rejected the Reel after processing (EXPIRED). If the post has a cover image, retry without a cover.",
      },
      {
        label: "ERROR without carried cover",
        answer: { status_code: "ERROR", status: "The video could not be processed" },
        carriedCover: false,
        expected: "Instagram could not process the media (ERROR: The video could not be processed)",
      },
    ];

    for (const c of cases) {
      await test.step(`Page Login: ${c.label}`, async () => {
        statusCalls = 0;
        followUpStatusAnswer = c.answer;
        let threw: unknown = null;
        try {
          await postToInstagram(
            instagramAccount() as never,
            reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
            [REEL_VIDEO],
            REEL_MEDIA_FILES as never,
            serviceClient(),
            baseTiming("ig_reel", c.carriedCover) as never,
          );
        } catch (error) {
          threw = error;
        }
        assertEquals(isTerminalContainerFailure(threw), true, "TerminalContainerFailureError must be preserved");
        assertEquals((threw as Error).message, c.expected);
      });

      await test.step(`Business Login: ${c.label}`, async () => {
        statusCalls = 0;
        followUpStatusAnswer = c.answer;
        const settledCalls: Array<Record<string, unknown>> = [];
        const recordingClient = serviceClient((_fn, args) => settledCalls.push(args));

        let threw: unknown = null;
        try {
          await postToInstagramBusinessLogin(
            instagramAccount() as never,
            reelPost({ instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] }) as never,
            [REEL_VIDEO],
            REEL_MEDIA_FILES as never,
            recordingClient,
            POST,
            baseTiming("ig_business_reel", c.carriedCover) as never,
          );
        } catch (error) {
          threw = error;
        }
        assertEquals(isTerminalContainerFailure(threw), true, "TerminalContainerFailureError must propagate");
        assertEquals((threw as Error).message, c.expected);
        assertEquals(settledCalls.length, 0, "Resumed adapter failure must not settle locally");
      });
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("Page Login publish-time terminal failure persists cover-hinted error when carried Story recording fails (issue #602)", async () => {
  const ORIGIN = "https://reel-story-resume-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000603";
  const EXPECTED_TERMINAL =
    "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    let statusCalls = 0;
    let resumeRow = {
      id: RESUME_ROW_ID,
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "instagram",
      status: "pending",
      response_data: {
        deferred: {
          kind: "ig_reel",
          container_id: "container-1",
          attempts: 1,
          first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
          give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          next_check_at: new Date().toISOString(),
          carried_cover: true,
        },
        unrecorded_story: { id: "story-live-603", url: "https://www.instagram.com/stories/fixture/" },
        account_username: "fixture",
        account_metadata: {},
      },
    };

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "graph.facebook.com") {
        if (url.pathname.endsWith("/media_publish")) {
          throw new Error("Request timed out");
        }
        if (url.searchParams.get("fields")?.includes("status_code")) {
          statusCalls += 1;
          return Response.json(
            statusCalls === 1
              ? { status_code: "FINISHED" }
              : { status_code: "ERROR", status: "The video could not be processed" },
          );
        }
      }
      if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "platform_posts") {
        if (request.method === "PATCH") {
          if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
          const body = await request.json() as { response_data?: typeof resumeRow.response_data };
          if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
          return Response.json([resumeRow]);
        }
        if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
        return Response.json([]);
      }
      if (table === "posts") {
        if (request.method === "PATCH") return Response.json([{ id: POST }]);
        return Response.json({
          id: POST,
          user_id: OWNER,
          caption: "A reel",
          status: "processing",
          platforms: ["instagram"],
          created_at: new Date().toISOString(),
          media_file_ids: ["media-1"],
          metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
        });
      }
      if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
      if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
      if (table === "media_file_providers") return Response.json([]);
      if (table === "app_settings") {
        return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
          : null);
      }
      if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
      if (table === "rpc/prepare_instagram_story") return Response.json(true);
      if (table === "rpc/record_published_story") return Response.json({ message: "db write unavailable" }, { status: 500 });
      if (table === "system_logs") return new Response(null, { status: 201 });
      if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
      return Response.json([]);
    };

    const { handler: routeHandler } = await loadProcessPost("publish-terminal-resume");
    const response = await routeHandler(new Request(`${ORIGIN}/functions/v1/process-post`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
      body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
    }));

    assertEquals(response.status, 503);
    const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
    assertEquals(savedDeferred.terminal_error_message, EXPECTED_TERMINAL);
  });
});

Deno.test("Business Login resumed Reel terminal error propagates through handleProcessPostRequest (issue #602)", async (test) => {
  const ORIGIN = "https://bl-reel-resume-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000604";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const { mod: { handleProcessPostRequest } } = await loadProcessPost("business-login-resume");

    const invokeBusinessLoginResume = async (opts: {
      deferral: Record<string, unknown>;
      unrecordedStory?: { id: string; url: string } | null;
      statusResponses: Array<{ status?: number; body: Record<string, unknown> }>;
      publishBehavior?: "timeout" | "success";
      settleError?: string | null;
      storyWriteShouldFail?: boolean;
      metadata?: Record<string, unknown>;
      nowMs?: number;
    }) => {
      const settlements: Array<Record<string, unknown>> = [];
      const systemLogs: Array<Record<string, unknown>> = [];
      let storyRecorded = false;
      let statusIdx = 0;
      let resumeRow: {
        id: string;
        post_id: string;
        social_account_id: string;
        platform: string;
        status: string;
        response_data: Record<string, unknown>;
      } = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        response_data: {
          deferred: opts.deferral,
          ...(opts.unrecordedStory ? { unrecorded_story: opts.unrecordedStory } : {}),
          account_username: "fixture",
          account_metadata: { account_type: "business_login" },
        },
      };

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.instagram.com") {
          if (url.pathname.endsWith("/media_publish")) {
            if (opts.publishBehavior === "timeout") throw new Error("Request timed out");
            return Response.json({ id: "bl-published-1" });
          }
          if (url.searchParams.get("fields")?.includes("status_code")) {
            const next = opts.statusResponses[Math.min(statusIdx, opts.statusResponses.length - 1)];
            statusIdx += 1;
            return Response.json(next.body, { status: next.status ?? 200 });
          }
          throw new Error(`Unexpected IG BL Graph call ${request.method} ${url.pathname}`);
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);

        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
            return Response.json([resumeRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
          return Response.json([]);
        }
        if (table === "posts") {
          if (request.method === "PATCH") return Response.json([{ id: POST }]);
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A reel",
            status: "processing",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["media-1"],
            metadata: opts.metadata ?? { instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
          });
        }
        if (table === "social_accounts") {
          return Response.json([{
            ...instagramAccount(),
            access_token: "tok",
            ig_auth_type: "business_login",
            account_metadata: { account_type: "business_login" },
          }]);
        }
        if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/record_published_story") {
          if (opts.storyWriteShouldFail) return Response.json({ message: "db write unavailable" }, { status: 500 });
          storyRecorded = true;
          return Response.json({ platform_post_id: "pp-story-bl" });
        }
        if (table === "rpc/partner_settle_platform_post") {
          if (opts.settleError) return Response.json({ message: opts.settleError }, { status: 500 });
          const payload = await request.json() as Record<string, unknown>;
          settlements.push(payload);
          resumeRow = { ...resumeRow, status: String(payload.p_status ?? "failed") };
          return Response.json({ platform_post_id: RESUME_ROW_ID, recorded: true });
        }
        if (table === "system_logs") {
          systemLogs.push(await request.json() as Record<string, unknown>);
          return new Response(null, { status: 201 });
        }
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const response = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
        }),
        opts.nowMs !== undefined ? { now: () => opts.nowMs! } : undefined,
      );
      return { response, settlements, systemLogs, getRow: () => resumeRow, storyRecorded };
    };

    const baseDeferral = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: "ig_business_reel",
      container_id: "container-bl-1",
      attempts: 1,
      first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
      give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      next_check_at: new Date().toISOString(),
      ...overrides,
    });

    const EXPECTED_HINTED =
      "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";
    const EXPECTED_UNHINTED =
      "Instagram could not process the media (ERROR: The video could not be processed)";

    await test.step("(a) polling terminal failure and publish-verification terminal failure both settle via partner_settle_platform_post", async () => {
      const pollFailure = await invokeBusinessLoginResume({
        deferral: baseDeferral({ carried_cover: true }),
        statusResponses: [{ body: { status_code: "ERROR", status: "The video could not be processed" } }],
      });
      assertEquals(pollFailure.response.status, 200);
      assertEquals(pollFailure.settlements.length, 1);
      assertEquals(pollFailure.settlements[0].p_status, "failed");
      assertEquals(pollFailure.settlements[0].p_error_message, EXPECTED_HINTED);

      const publishFailure = await invokeBusinessLoginResume({
        deferral: baseDeferral({ carried_cover: true }),
        statusResponses: [
          { body: { status_code: "FINISHED" } },
          { body: { status_code: "ERROR", status: "The video could not be processed" } },
        ],
        publishBehavior: "timeout",
      });
      assertEquals(publishFailure.response.status, 200);
      assertEquals(publishFailure.settlements.length, 1);
      assertEquals(publishFailure.settlements[0].p_status, "failed");
      assertEquals(publishFailure.settlements[0].p_error_message, EXPECTED_HINTED);
    });

    await test.step("(b) DB settlement failure returns 503 with operational log instead of silently succeeding", async () => {
      const failedSettle = await invokeBusinessLoginResume({
        deferral: baseDeferral({ carried_cover: true }),
        statusResponses: [{ body: { status_code: "ERROR", status: "The video could not be processed" } }],
        settleError: "settlement db unavailable",
      });
      assertEquals(failedSettle.response.status, 503);
      assertEquals(failedSettle.settlements.length, 0);
      assertEquals(
        failedSettle.systemLogs.some((entry) =>
          (entry.metadata as Record<string, unknown> | undefined)?.event === "deferred_row_settle_failed"
        ),
        true,
      );
    });

    await test.step("(c) recovers carried unrecorded_story after login mode switched to business_login before settling", async () => {
      const carriedStory = { id: "story-live-bl-1", url: "https://www.instagram.com/stories/fixture/" };
      const metadata = { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] };

      const withinGrace = await invokeBusinessLoginResume({
        deferral: baseDeferral({ kind: "ig_reel", carried_cover: true }),
        unrecordedStory: carriedStory,
        statusResponses: [{ body: { status_code: "ERROR", status: "The video could not be processed" } }],
        storyWriteShouldFail: true,
        metadata,
      });
      assertEquals(withinGrace.response.status, 503);
      assertEquals(withinGrace.settlements.length, 0);
      assertEquals(
        (withinGrace.getRow().response_data.deferred as Record<string, unknown>).terminal_error_message,
        EXPECTED_HINTED,
      );

      const pastGiveUp = await invokeBusinessLoginResume({
        deferral: baseDeferral({
          kind: "ig_reel",
          carried_cover: true,
          give_up_at: new Date(Date.now() - 60_000).toISOString(),
          terminal_error_message: EXPECTED_HINTED,
        }),
        unrecordedStory: carriedStory,
        statusResponses: [{ body: { status_code: "ERROR", status: "The video could not be processed" } }],
        storyWriteShouldFail: false,
        metadata,
      });
      assertEquals(pastGiveUp.response.status, 200);
      assertEquals(pastGiveUp.storyRecorded, true, "Carried Story must be recorded when give_up_at settles");
      assertEquals(pastGiveUp.settlements.length, 1);
      assertEquals(pastGiveUp.settlements[0].p_status, "failed");
      assertEquals(pastGiveUp.settlements[0].p_error_message, EXPECTED_HINTED);

      const pastGrace = await invokeBusinessLoginResume({
        deferral: baseDeferral({
          kind: "ig_reel",
          carried_cover: true,
          give_up_at: new Date(Date.now() - STORY_RECOVERY_GRACE_MS - 60_000).toISOString(),
          terminal_error_message: EXPECTED_HINTED,
        }),
        unrecordedStory: carriedStory,
        statusResponses: [{ body: { status_code: "ERROR", status: "The video could not be processed" } }],
        storyWriteShouldFail: true,
        metadata,
      });
      assertEquals(pastGrace.response.status, 200);
      assertEquals(pastGrace.settlements.length, 1);
      assertEquals(pastGrace.settlements[0].p_status, "success");
      assertEquals(pastGrace.settlements[0].p_provider_post_id, carriedStory.id);
      assertEquals((pastGrace.settlements[0].p_response_data as Record<string, unknown>)?.story_recorded_on_reel_row, true);
      assertEquals(
        String(pastGrace.settlements[0].p_error_message).startsWith(EXPECTED_HINTED),
        true,
      );
    });

    await test.step("(d) saved terminal_error_message takes precedence over a subsequent transient/auth error", async () => {
      const authErrorRes = await invokeBusinessLoginResume({
        deferral: baseDeferral({ carried_cover: true, terminal_error_message: EXPECTED_HINTED }),
        statusResponses: [{ status: 401, body: { error: { code: 190, message: "Session expired" } } }],
      });
      assertEquals(authErrorRes.response.status, 200);
      assertEquals(authErrorRes.settlements.length, 1);
      assertEquals(authErrorRes.settlements[0].p_status, "failed");
      assertEquals(authErrorRes.settlements[0].p_error_message, EXPECTED_HINTED);

      const serverErrorRes = await invokeBusinessLoginResume({
        deferral: baseDeferral({ carried_cover: true, terminal_error_message: EXPECTED_HINTED }),
        statusResponses: [{ status: 500, body: { error: { message: "Internal error" } } }],
      });
      assertEquals(serverErrorRes.response.status, 200);
      assertEquals(serverErrorRes.settlements.length, 0);
      assertEquals(
        (serverErrorRes.getRow().response_data.deferred as Record<string, unknown>).terminal_error_message,
        EXPECTED_HINTED,
      );
    });

    await test.step("(e) publish-verification honors carried_cover true, false (even with cover metadata), and undefined", async () => {
      const coverCases: Array<{ carriedCover: boolean | undefined; expected: string }> = [
        { carriedCover: true, expected: EXPECTED_HINTED },
        { carriedCover: false, expected: EXPECTED_UNHINTED },
        { carriedCover: undefined, expected: EXPECTED_HINTED },
      ];
      for (const c of coverCases) {
        const deferral = baseDeferral();
        if (c.carriedCover !== undefined) deferral.carried_cover = c.carriedCover;
        const res = await invokeBusinessLoginResume({
          deferral,
          statusResponses: [
            { body: { status_code: "FINISHED" } },
            { body: { status_code: "ERROR", status: "The video could not be processed" } },
          ],
          publishBehavior: "timeout",
          metadata: { instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
        });
        assertEquals(res.response.status, 200);
        assertEquals(res.settlements.length, 1);
        assertEquals(res.settlements[0].p_error_message, c.expected);
      }
    });
  });
});

Deno.test("bidirectional CAS races between markFollowUpsStarted and persistTerminalErrorOnPendingRow preserve unrecorded_story and ownership (issue #602)", async (test) => {
  const ORIGIN = "https://followup-cas-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000605";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const { mod: { handleProcessPostRequest } } = await loadProcessPost("followup-cas");

    await test.step("markFollowUpsStarted retries CAS when terminal_error_message and unrecorded_story mutate between read and PATCH", async () => {
      const CONCURRENT_TERMINAL = "Instagram rejected the Reel after processing (ERROR: transient).";
      let patchCount = 0;
      let commentCalls = 0;
      const settlements: Array<Record<string, unknown>> = [];
      let resumeRow: {
        id: string;
        post_id: string;
        social_account_id: string;
        platform: string;
        status: string;
        response_data: Record<string, unknown>;
      } = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        response_data: {
          deferred: {
            kind: "ig_reel",
            container_id: "container-1",
            attempts: 1,
            claimed_until: "2027-01-01T00:05:00.000Z",
            first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
            give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
            next_check_at: new Date().toISOString(),
          },
          unrecorded_story: { id: "story-live-race-1", url: "https://www.instagram.com/stories/fixture/" },
          account_username: "fixture",
          account_metadata: {},
        },
      };

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com") {
          if (url.searchParams.get("fields")?.includes("status_code")) return Response.json({ status_code: "FINISHED" });
          if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "published-media-cas" });
          if (url.pathname.endsWith("/comments")) {
            commentCalls += 1;
            return Response.json({ id: "comment-1" });
          }
          if (url.searchParams.get("fields")?.includes("permalink")) {
            return Response.json({ permalink: "https://www.instagram.com/reel/cas/" });
          }
          throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            patchCount += 1;
            if (patchCount === 1) {
              resumeRow = {
                ...resumeRow,
                response_data: {
                  ...resumeRow.response_data,
                  deferred: {
                    ...(resumeRow.response_data.deferred as Record<string, unknown>),
                    terminal_error_message: CONCURRENT_TERMINAL,
                  },
                  unrecorded_story: { id: "story-live-race-2", url: "https://www.instagram.com/stories/fixture-2/" },
                },
              };
            }
            if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
            return Response.json([resumeRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
          return Response.json([]);
        }
        if (table === "posts") {
          if (request.method === "PATCH") return Response.json([{ id: POST }]);
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A reel",
            status: "processing",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["media-1"],
            metadata: {
              instagram_post_type: ["reel", "story"],
              instagram_first_comment: "First!",
              selected_account_ids: [ACCOUNT],
            },
          });
        }
        if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
        if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/record_published_story") return Response.json({ message: "db write unavailable" }, { status: 500 });
        if (table === "rpc/partner_settle_platform_post") {
          settlements.push(await request.json() as Record<string, unknown>);
          return Response.json({ platform_post_id: RESUME_ROW_ID, recorded: true });
        }
        if (table === "system_logs") return new Response(null, { status: 201 });
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const response = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));

      assertEquals(response.status, 200);
      assertEquals(patchCount, 2, "First PATCH must fail CAS on terminal_error_message/unrecorded_story, then succeed on re-read");
      assertEquals(commentCalls, 1, "Follow-up comment must execute once CAS claim succeeds");
      const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
      assertEquals(typeof savedDeferred.followups_started_at, "string");
      assertEquals(savedDeferred.terminal_error_message, CONCURRENT_TERMINAL);
      assertEquals(resumeRow.response_data.unrecorded_story, {
        id: "story-live-race-2",
        url: "https://www.instagram.com/stories/fixture-2/",
      });
    });

    await test.step("markFollowUpsStarted aborts and skips follow-ups when lease ownership changes before PATCH", async () => {
      let patchCount = 0;
      let commentCalls = 0;
      const newerLease = "2027-01-01T00:09:00.000Z";
      let resumeRow: {
        id: string;
        post_id: string;
        social_account_id: string;
        platform: string;
        status: string;
        response_data: Record<string, unknown>;
      } = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        response_data: {
          deferred: {
            kind: "ig_reel",
            container_id: "container-1",
            attempts: 1,
            claimed_until: "2027-01-01T00:05:00.000Z",
            first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
            give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
            next_check_at: new Date().toISOString(),
          },
          account_username: "fixture",
          account_metadata: {},
        },
      };

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com") {
          if (url.searchParams.get("fields")?.includes("status_code")) return Response.json({ status_code: "FINISHED" });
          if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "published-media-cas-2" });
          if (url.pathname.endsWith("/comments")) {
            commentCalls += 1;
            return Response.json({ id: "comment-unexpected" });
          }
          if (url.searchParams.get("fields")?.includes("permalink")) {
            return Response.json({ permalink: "https://www.instagram.com/reel/cas-2/" });
          }
          throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            patchCount += 1;
            if (patchCount === 1) {
              resumeRow = {
                ...resumeRow,
                response_data: {
                  ...resumeRow.response_data,
                  deferred: {
                    ...(resumeRow.response_data.deferred as Record<string, unknown>),
                    claimed_until: newerLease,
                  },
                },
              };
            }
            if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data as typeof resumeRow.response_data };
            return Response.json([resumeRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
          return Response.json([]);
        }
        if (table === "posts") {
          if (request.method === "PATCH") return Response.json([{ id: POST }]);
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A reel",
            status: "processing",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["media-1"],
            metadata: {
              instagram_post_type: ["reel"],
              instagram_first_comment: "First!",
              selected_account_ids: [ACCOUNT],
            },
          });
        }
        if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
        if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/partner_settle_platform_post") return Response.json({ platform_post_id: RESUME_ROW_ID, recorded: true });
        if (table === "system_logs") return new Response(null, { status: 201 });
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const response = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));

      assertEquals(response.status, 200);
      assertEquals(patchCount, 1, "Must fail CAS once and abort on re-read without patching stale lease");
      assertEquals(commentCalls, 0, "Follow-up comment must be skipped when ownership was lost");
      assertEquals("followups_started_at" in (resumeRow.response_data.deferred as Record<string, unknown>), false);
    });

    await test.step("persistTerminalErrorOnPendingRow retries CAS when unrecorded_story mutates and aborts when container_id changes", async () => {
      const EXPECTED_TERMINAL =
        "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";
      let patchCount = 0;
      let mode: "story_mutates" | "container_replaced" = "story_mutates";
      let resumeRow: {
        id: string;
        post_id: string;
        social_account_id: string;
        platform: string;
        status: string;
        response_data: Record<string, unknown>;
      } = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        response_data: {
          deferred: {
            kind: "ig_reel",
            container_id: "container-1",
            attempts: 1,
            first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
            give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
            next_check_at: new Date().toISOString(),
            carried_cover: true,
          },
          unrecorded_story: { id: "story-live-a", url: "https://www.instagram.com/stories/fixture/" },
          account_username: "fixture",
          account_metadata: {},
        },
      };

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
          if (mode === "container_replaced") {
            resumeRow = {
              ...resumeRow,
              response_data: {
                ...resumeRow.response_data,
                deferred: {
                  ...(resumeRow.response_data.deferred as Record<string, unknown>),
                  container_id: "container-replacement",
                },
              },
            };
          }
          return Response.json({ status_code: "ERROR", status: "The video could not be processed" });
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            patchCount += 1;
            if (mode === "story_mutates" && patchCount === 1) {
              resumeRow = {
                ...resumeRow,
                response_data: {
                  ...resumeRow.response_data,
                  unrecorded_story: { id: "story-live-b", url: "https://www.instagram.com/stories/fixture-b/" },
                },
              };
            }
            if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
            return Response.json([resumeRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
          return Response.json([]);
        }
        if (table === "posts") {
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A reel",
            status: "processing",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["media-1"],
            metadata: { instagram_post_type: ["reel", "story"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
          });
        }
        if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
        if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/record_published_story") return Response.json({ message: "db write unavailable" }, { status: 500 });
        if (table === "system_logs") return new Response(null, { status: 201 });
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const res1 = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));
      assertEquals(res1.status, 503);
      assertEquals(patchCount, 2, "First PATCH must fail CAS on unrecorded_story.id, then retry on re-read");
      assertEquals(
        (resumeRow.response_data.deferred as Record<string, unknown>).terminal_error_message,
        EXPECTED_TERMINAL,
      );
      assertEquals(resumeRow.response_data.unrecorded_story, {
        id: "story-live-b",
        url: "https://www.instagram.com/stories/fixture-b/",
      });

      mode = "container_replaced";
      patchCount = 0;
      delete (resumeRow.response_data.deferred as Record<string, unknown>).terminal_error_message;
      const res2 = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));
      assertEquals(res2.status, 503);
      assertEquals(patchCount, 0, "Must abort before patching when container_id no longer matches expectedContainerId");
      assertEquals("terminal_error_message" in (resumeRow.response_data.deferred as Record<string, unknown>), false);
    });
  });
});

Deno.test("round-3 resume settlement, terminal persistence, and login-switch regressions (issue #602)", async (test) => {
  const ORIGIN = "https://round3-resume-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000609";
  const EXPECTED_HINTED =
    "Instagram rejected the Reel after processing (ERROR: The video could not be processed). If the post has a cover image, retry without a cover.";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const { mod: { handleProcessPostRequest } } = await loadProcessPost("round3-regressions");

    await test.step("give_up_at crossing after newer checkpoint aligns HTTP, DB, and finishDeferredPost fallback messages", async () => {
      const previousResolveDns = Deno.resolveDns;
      Deno.resolveDns = ((_query: string, recordType: Deno.RecordType) =>
        Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []) as Promise<never>) as typeof Deno.resolveDns;
      try {
        const nowMs = Date.now();
        const NEWER_CHECKPOINT_MSG = "Instagram rejected the Reel after processing (ERROR: concurrent checkpoint). If the post has a cover image, retry without a cover.";
        let currentNowMs = nowMs - 5_000;
        let patchCount = 0;
        const settlements: Array<Record<string, unknown>> = [];
        const webhooks: Array<Record<string, unknown>> = [];
        let resumeRow: {
          id: string;
          post_id: string;
          social_account_id: string;
          platform: string;
          status: string;
          error_message: string | null;
          platform_post_url: string | null;
          response_data: Record<string, unknown>;
        } = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          error_message: null,
          platform_post_url: null,
          response_data: {
            deferred: {
              kind: "ig_reel",
              container_id: "container-giveup-align",
              attempts: 4,
              first_deferred_at: new Date(nowMs - 30 * 60_000).toISOString(),
              give_up_at: new Date(nowMs).toISOString(),
              next_check_at: new Date(nowMs - 60_000).toISOString(),
              claimed_until: new Date(nowMs + 120_000).toISOString(),
              carried_cover: true,
            },
            account_username: "fixture",
            account_metadata: {},
          },
        };

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.origin === "https://webhook.fixture.invalid") {
            webhooks.push(await request.json() as Record<string, unknown>);
            return new Response("ok", { status: 200 });
          }
          if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
            // Cross give_up_at during the poll and write a concurrent terminal_error_message checkpoint.
            currentNowMs = nowMs + 1_000;
            return Response.json({ status_code: "IN_PROGRESS" });
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (request.method === "PATCH") {
              patchCount += 1;
              if (patchCount === 1) {
                resumeRow = {
                  ...resumeRow,
                  response_data: {
                    ...resumeRow.response_data,
                    deferred: {
                      ...(resumeRow.response_data.deferred as Record<string, unknown>),
                      terminal_error_message: NEWER_CHECKPOINT_MSG,
                    },
                  },
                };
              }
              if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
              const body = await request.json() as { response_data?: Record<string, unknown> };
              if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
              return Response.json([resumeRow]);
            }
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            // Force finishDeferredPost into degraded fallback so it forwards `thisRun.results`.
            return Response.json({ message: "platform_posts list unavailable" }, { status: 500 });
          }
          if (table === "posts") {
            if (request.method === "PATCH") return Response.json([{ id: POST }]);
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A reel",
              status: resumeRow.status === "pending" ? "processing" : "failed",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: ["media-1"],
              metadata: {
                instagram_post_type: ["reel"],
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
                webhook_url: "https://webhook.fixture.invalid/hook",
              },
            });
          }
          if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
          if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/partner_settle_platform_post") {
            const payload = await request.json() as Record<string, unknown>;
            settlements.push(payload);
            resumeRow = {
              ...resumeRow,
              status: String(payload.p_status ?? "failed"),
              error_message: String(payload.p_error_message ?? ""),
            };
            return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const response = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }),
          { now: () => currentNowMs },
        );

        assertEquals(response.status, 200);
        const body = await response.json() as { platform_results: Array<{ platform: string; status: string; error_message?: string }> };
        assertEquals(settlements.length, 1);
        assertEquals(settlements[0].p_error_message, NEWER_CHECKPOINT_MSG);
        assertEquals(body.platform_results, [{ platform: "instagram", status: "failed", error_message: NEWER_CHECKPOINT_MSG }]);
        for (let i = 0; i < 30 && webhooks.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assertEquals(webhooks.length, 1);
        const webhookData = webhooks[0].data as { platform_results_list: Array<{ error_message?: string }> };
        assertEquals(webhookData.platform_results_list[0].error_message, NEWER_CHECKPOINT_MSG);
      } finally {
        Deno.resolveDns = previousResolveDns;
      }
    });

    await test.step("already terminal (settled: false) reads and returns stored outcome on both give-up and abandon", async () => {
      for (const pathKind of ["post_poll_giveup", "pre_poll_abandon"] as const) {
        const nowMs = Date.now();
        const STORED_SUCCESS_URL = "https://www.instagram.com/reel/already-won/";
        let resumeRow = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          error_message: null as string | null,
          platform_post_url: null as string | null,
          response_data: {
            deferred: {
              kind: "ig_reel",
              container_id: "container-already-terminal",
              attempts: 4,
              first_deferred_at: new Date(nowMs - 31 * 60_000).toISOString(),
              give_up_at: pathKind === "pre_poll_abandon"
                ? new Date(nowMs - 60_000).toISOString()
                : new Date(nowMs + 1_000).toISOString(),
              next_check_at: new Date(nowMs - 60_000).toISOString(),
              claimed_until: new Date(nowMs + 120_000).toISOString(),
            },
            account_username: "fixture",
            account_metadata: {},
          } as Record<string, unknown>,
        };
        let currentNowMs = nowMs;

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
            currentNowMs = nowMs + 2_000;
            return Response.json({ status_code: "IN_PROGRESS" });
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (request.method === "PATCH") {
              if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
              const body = await request.json() as { response_data?: Record<string, unknown> };
              if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
              return Response.json([resumeRow]);
            }
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([resumeRow]);
          }
          if (table === "posts") {
            if (request.method === "PATCH") return Response.json([{ id: POST }]);
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A reel",
              status: resumeRow.status === "pending" ? "processing" : "completed",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: ["media-1"],
              metadata: { instagram_post_type: ["reel"], selected_account_ids: [ACCOUNT] },
            });
          }
          if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
          if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/partner_settle_platform_post") {
            // Concurrent worker already settled this row as success before our RPC ran.
            resumeRow = {
              ...resumeRow,
              status: "success",
              platform_post_url: STORED_SUCCESS_URL,
              error_message: null,
            };
            return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const response = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }),
          { now: () => currentNowMs },
        );
        assertEquals(response.status, 200);
        const body = await response.json() as Record<string, unknown>;
        if (pathKind === "pre_poll_abandon") {
          assertEquals(body.status, "success");
          assertEquals(body.reason, "already settled");
        } else {
          assertEquals(body.status, "completed");
          assertEquals(body.platform_results, [
            { platform: "instagram", status: "success", platform_post_url: STORED_SUCCESS_URL },
          ]);
        }
      }
    });

    await test.step("confirmed terminal ERROR + failed settlement or missing ID -> subsequent 401 reuses stored message and cover hint on Page Login and Business Login", async () => {
      for (const loginMode of ["page_login", "business_login"] as const) {
        for (const settleFailureMode of ["rpc_error", "missing_id"] as const) {
          let phase: "terminal_error" | "subsequent_401" = "terminal_error";
          const settlements: Array<Record<string, unknown>> = [];
          let resumeRow = {
            id: RESUME_ROW_ID,
            post_id: POST,
            social_account_id: ACCOUNT,
            platform: "instagram",
            status: "pending",
            response_data: {
              deferred: {
                kind: loginMode === "business_login" ? "ig_business_reel" : "ig_reel",
                container_id: "container-err-401",
                attempts: 1,
                first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
                give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
                next_check_at: new Date().toISOString(),
                carried_cover: true,
              },
              account_username: "fixture",
              account_metadata: loginMode === "business_login" ? { account_type: "business_login" } : {},
            } as Record<string, unknown>,
          };

          globalThis.fetch = async (input, init) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (url.hostname === "graph.facebook.com" || url.hostname === "graph.instagram.com") {
              if (url.searchParams.get("fields")?.includes("status_code")) {
                return phase === "terminal_error"
                  ? Response.json({ status_code: "ERROR", status: "The video could not be processed" })
                  : Response.json({ error: { code: 190, message: "Session expired" } }, { status: 401 });
              }
              throw new Error(`Unexpected Graph call ${request.method} ${url.pathname}`);
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (request.method === "PATCH") {
                if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                const body = await request.json() as { response_data?: Record<string, unknown> };
                if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                return Response.json([resumeRow]);
              }
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
              return Response.json([]);
            }
            if (table === "posts") {
              if (request.method === "PATCH") return Response.json([{ id: POST }]);
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "A reel",
                status: "processing",
                platforms: ["instagram"],
                created_at: new Date().toISOString(),
                media_file_ids: ["media-1"],
                metadata: { instagram_post_type: ["reel"], instagram_cover_url: COVER, selected_account_ids: [ACCOUNT] },
              });
            }
            if (table === "social_accounts") {
              return Response.json([{
                ...instagramAccount(),
                access_token: "tok",
                ...(loginMode === "business_login" ? { ig_auth_type: "business_login", account_metadata: { account_type: "business_login" } } : {}),
              }]);
            }
            if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
            if (table === "media_file_providers") return Response.json([]);
            if (table === "app_settings") {
              return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                : null);
            }
            if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
            if (table === "rpc/prepare_instagram_story") return Response.json(true);
            if (table === "rpc/partner_settle_platform_post") {
              if (phase === "terminal_error") {
                return settleFailureMode === "rpc_error"
                  ? Response.json({ message: "settle failed" }, { status: 500 })
                  : Response.json({ recorded: true });
              }
              const payload = await request.json() as Record<string, unknown>;
              settlements.push(payload);
              resumeRow = { ...resumeRow, status: String(payload.p_status ?? "failed") };
              return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
            }
            if (table === "system_logs") return new Response(null, { status: 201 });
            if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          const firstRes = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }));
          assertEquals(firstRes.status, 503);
          assertEquals(
            (resumeRow.response_data.deferred as Record<string, unknown>).terminal_error_message,
            EXPECTED_HINTED,
          );

          phase = "subsequent_401";
          const secondRes = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }));
          assertEquals(secondRes.status, 200);
          assertEquals(settlements.length, 1);
          assertEquals(settlements[0].p_error_message, EXPECTED_HINTED);
        }
      }
    });

    await test.step("login-switch runs record_published_story before resumed Business Login Reel/Carousel publish, retains carry on failure, and routes Carousel errors through shared resume handler", async () => {
      const carriedStory = { id: "story-switch-1", url: "https://www.instagram.com/stories/fixture/" };

      // (1) Recovery success before Reel & Carousel publish
      for (const mediaKindMode of ["reel", "carousel"] as const) {
        const callOrder: string[] = [];
        const settlements: Array<Record<string, unknown>> = [];
        let resumeRow = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          response_data: {
            deferred: {
              kind: mediaKindMode === "reel" ? "ig_reel" : "ig_carousel",
              container_id: `container-switch-${mediaKindMode}`,
              attempts: 1,
              first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
              give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
              next_check_at: new Date().toISOString(),
              ...(mediaKindMode === "reel" ? { carried_cover: false } : {}),
            },
            unrecorded_story: carriedStory,
            account_username: "fixture",
            account_metadata: {},
          } as Record<string, unknown>,
        };

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.hostname === "graph.instagram.com") {
            if (url.searchParams.get("fields")?.includes("status_code")) {
              callOrder.push("bl_poll");
              return Response.json({ status_code: "FINISHED" });
            }
            if (url.pathname.endsWith("/media_publish")) {
              callOrder.push("bl_publish");
              return Response.json({ id: `bl-pub-${mediaKindMode}` });
            }
            if (url.searchParams.get("fields")?.includes("permalink")) {
              return Response.json({ permalink: `https://www.instagram.com/p/${mediaKindMode}/` });
            }
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([resumeRow]);
          }
          if (table === "posts") {
            if (request.method === "PATCH") return Response.json([{ id: POST }]);
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A post",
              status: "processing",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: mediaKindMode === "reel" ? ["media-1"] : ["img-1", "img-2"],
              metadata: mediaKindMode === "reel"
                ? { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] }
                : { instagram_post_type: ["feed", "story"], selected_account_ids: [ACCOUNT] },
            });
          }
          if (table === "social_accounts") {
            return Response.json([{
              ...instagramAccount(),
              access_token: "tok",
              ig_auth_type: "business_login",
              account_metadata: { account_type: "business_login" },
            }]);
          }
          if (table === "media_files") {
            return Response.json(
              mediaKindMode === "reel"
                ? [{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]
                : [
                  { id: "img-1", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
                  { id: "img-2", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
                ],
            );
          }
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/record_published_story") {
            callOrder.push("record_published_story");
            return Response.json({ platform_post_id: "pp-story-recovered" });
          }
          if (table === "rpc/partner_settle_platform_post") {
            const payload = await request.json() as Record<string, unknown>;
            settlements.push(payload);
            resumeRow = { ...resumeRow, status: "success" };
            return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const res = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
        }));
        assertEquals(res.status, 200);
        assertEquals(callOrder[0], "record_published_story");
        assertEquals(callOrder.includes("bl_poll"), true);
        assertEquals(settlements.length, 1);
        assertEquals("unrecorded_story" in (settlements[0].p_response_data as Record<string, unknown>), false);
      }

      // (2) Story-record failure + publish success retains carry, warning, and operational log
      for (const mediaKindMode of ["reel", "carousel"] as const) {
        const settlements: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        let resumeRow = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          response_data: {
            deferred: {
              kind: mediaKindMode === "reel" ? "ig_reel" : "ig_carousel",
              container_id: `container-switch-fail-${mediaKindMode}`,
              attempts: 1,
              first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
              give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
              next_check_at: new Date().toISOString(),
            },
            unrecorded_story: carriedStory,
            account_username: "fixture",
            account_metadata: {},
          } as Record<string, unknown>,
        };

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.hostname === "graph.instagram.com") {
            if (url.searchParams.get("fields")?.includes("status_code")) return Response.json({ status_code: "FINISHED" });
            if (url.pathname.endsWith("/media_publish")) return Response.json({ id: `bl-live-${mediaKindMode}` });
            if (url.searchParams.get("fields")?.includes("permalink")) {
              return Response.json({ permalink: `https://www.instagram.com/p/${mediaKindMode}-live/` });
            }
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([resumeRow]);
          }
          if (table === "posts") {
            if (request.method === "PATCH") return Response.json([{ id: POST }]);
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A post",
              status: "processing",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: mediaKindMode === "reel" ? ["media-1"] : ["img-1", "img-2"],
              metadata: mediaKindMode === "reel"
                ? { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] }
                : { instagram_post_type: ["feed", "story"], selected_account_ids: [ACCOUNT] },
            });
          }
          if (table === "social_accounts") {
            return Response.json([{
              ...instagramAccount(),
              access_token: "tok",
              ig_auth_type: "business_login",
              account_metadata: { account_type: "business_login" },
            }]);
          }
          if (table === "media_files") {
            return Response.json(
              mediaKindMode === "reel"
                ? [{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]
                : [
                  { id: "img-1", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
                  { id: "img-2", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
                ],
            );
          }
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/record_published_story") return Response.json({ message: "db write unavailable" }, { status: 500 });
          if (table === "rpc/partner_settle_platform_post") {
            const payload = await request.json() as Record<string, unknown>;
            settlements.push(payload);
            resumeRow = { ...resumeRow, status: "success" };
            return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
          }
          if (table === "system_logs") {
            systemLogs.push(await request.json() as Record<string, unknown>);
            return new Response(null, { status: 201 });
          }
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const res = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
        }));
        assertEquals(res.status, 200);
        assertEquals(settlements.length, 1);
        const settledData = settlements[0].p_response_data as Record<string, unknown>;
        assertEquals(settledData.unrecorded_story, carriedStory);
        assertEquals(
          (settledData.warnings as string[]).includes("The Instagram Story was published but could not be recorded."),
          true,
        );
        assertEquals(
          systemLogs.some((entry) => (entry.metadata as Record<string, unknown> | undefined)?.story_id === carriedStory.id),
          true,
        );
      }

      // (3) Resumed Business Login Carousel failure routes through shared resume error handler (absent carried_cover)
      let carouselPhase: "terminal_with_story_err" | "subsequent_401" = "terminal_with_story_err";
      const carouselSettlements: Array<Record<string, unknown>> = [];
      let carouselRow = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        response_data: {
          deferred: {
            kind: "ig_carousel",
            container_id: "container-bl-carousel-err",
            attempts: 1,
            first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
            give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
            next_check_at: new Date().toISOString(),
          },
          unrecorded_story: carriedStory,
          account_username: "fixture",
          account_metadata: { account_type: "business_login" },
        } as Record<string, unknown>,
      };

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.instagram.com" && url.searchParams.get("fields")?.includes("status_code")) {
          return carouselPhase === "terminal_with_story_err"
            ? Response.json({ status_code: "ERROR", status: "Carousel child expired" })
            : Response.json({ error: { code: 190, message: "Session expired" } }, { status: 401 });
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            if (!matchesPlatformPostsFilters(carouselRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) carouselRow = { ...carouselRow, response_data: body.response_data };
            return Response.json([carouselRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(carouselRow);
          return Response.json([]);
        }
        if (table === "posts") {
          if (request.method === "PATCH") return Response.json([{ id: POST }]);
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A carousel",
            status: "processing",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["img-1", "img-2"],
            metadata: { instagram_post_type: ["feed", "story"], selected_account_ids: [ACCOUNT] },
          });
        }
        if (table === "social_accounts") {
          return Response.json([{
            ...instagramAccount(),
            access_token: "tok",
            ig_auth_type: "business_login",
            account_metadata: { account_type: "business_login" },
          }]);
        }
        if (table === "media_files") {
          return Response.json([
            { id: "img-1", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
            { id: "img-2", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
          ]);
        }
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/record_published_story") {
          return carouselPhase === "terminal_with_story_err"
            ? Response.json({ message: "db write unavailable" }, { status: 500 })
            : Response.json({ platform_post_id: "pp-story-bl-carousel" });
        }
        if (table === "rpc/partner_settle_platform_post") {
          const payload = await request.json() as Record<string, unknown>;
          carouselSettlements.push(payload);
          carouselRow = { ...carouselRow, status: String(payload.p_status ?? "failed") };
          return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
        }
        if (table === "system_logs") return new Response(null, { status: 201 });
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const carouselErrRes1 = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));
      assertEquals(carouselErrRes1.status, 503);
      assertEquals(carouselSettlements.length, 0);
      assertEquals(
        (carouselRow.response_data.deferred as Record<string, unknown>).terminal_error_message,
        "Instagram could not process the media (ERROR: Carousel child expired)",
      );

      carouselPhase = "subsequent_401";
      const carouselErrRes2 = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
      }));
      assertEquals(carouselErrRes2.status, 200);
      assertEquals(carouselSettlements.length, 1);
      assertEquals(
        carouselSettlements[0].p_error_message,
        "Instagram could not process the media (ERROR: Carousel child expired)",
      );
      assertEquals(carouselSettlements[0].p_response_data, null);
      assertEquals("unrecorded_story" in carouselRow.response_data, false);
    });
  });
});

Deno.test("issue #623 follow-ups: transient terminal reads, legacy terminal resume, BL failure fencing, lease-scoped checkpoints, and BL alreadyTerminal", async (test) => {
  const ORIGIN = "https://issue-623-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000623";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const { mod: { handleProcessPostRequest } } = await loadProcessPost("issue-623");

    await test.step("rKHc: settled:false retries transient stored-row read errors and recovers stored outcome", async () => {
      const nowMs = Date.now();
      const STORED_URL = "https://www.instagram.com/reel/recovered-read/";
      let readAttemptsAfterSettle = 0;
      let settledCalled = false;
      let resumeRow = {
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        platform_post_url: null as string | null,
        error_message: null as string | null,
        response_data: {
          deferred: {
            kind: "ig_reel",
            container_id: "container-rkhc-read",
            attempts: 1,
            first_deferred_at: new Date(nowMs - 31 * 60_000).toISOString(),
            give_up_at: new Date(nowMs + 1_000).toISOString(),
            next_check_at: new Date(nowMs - 60_000).toISOString(),
            claimed_until: new Date(nowMs + 120_000).toISOString(),
          },
          account_username: "fixture",
          account_metadata: {},
        } as Record<string, unknown>,
      };
      let currentNowMs = nowMs;

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
          currentNowMs = nowMs + 2_000;
          return Response.json({ status_code: "IN_PROGRESS" });
        }
        if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
        const table = url.pathname.replace("/rest/v1/", "");
        if (table === "platform_posts") {
          if (request.method === "PATCH") {
            if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
            const body = await request.json() as { response_data?: Record<string, unknown> };
            if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
            return Response.json([resumeRow]);
          }
          if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
            if (settledCalled && readAttemptsAfterSettle < 2) {
              readAttemptsAfterSettle += 1;
              return Response.json({ message: "transient read timeout" }, { status: 500 });
            }
            return Response.json(resumeRow);
          }
          return Response.json([resumeRow]);
        }
        if (table === "posts") {
          if (request.method === "PATCH") return Response.json([{ id: POST }]);
          return Response.json({
            id: POST,
            user_id: OWNER,
            caption: "A reel",
            status: resumeRow.status === "pending" ? "processing" : "completed",
            platforms: ["instagram"],
            created_at: new Date().toISOString(),
            media_file_ids: ["media-1"],
            metadata: { instagram_post_type: ["reel"], selected_account_ids: [ACCOUNT] },
          });
        }
        if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
        if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
        if (table === "media_file_providers") return Response.json([]);
        if (table === "app_settings") {
          return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
            ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
            : null);
        }
        if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
        if (table === "rpc/prepare_instagram_story") return Response.json(true);
        if (table === "rpc/partner_settle_platform_post") {
          settledCalled = true;
          resumeRow = {
            ...resumeRow,
            status: "success",
            platform_post_url: STORED_URL,
            error_message: null,
          };
          return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
        }
        if (table === "system_logs") return new Response(null, { status: 201 });
        if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
        return Response.json([]);
      };

      const res = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
        }),
        { now: () => currentNowMs },
      );

      assertEquals(res.status, 200);
      assertEquals(readAttemptsAfterSettle, 2);
      const body = await res.json() as { status: string; platform_results: Array<{ platform: string; status: string; platform_post_url?: string }> };
      assertEquals(body.status, "completed");
      assertEquals(body.platform_results, [
        { platform: "instagram", status: "success", platform_post_url: STORED_URL },
      ]);
    });

    await test.step("rKHc: already-terminal legacy resume routes into finishDeferredPost once without missing notifications", async () => {
      const previousResolveDns = Deno.resolveDns;
      Deno.resolveDns = ((_query: string, recordType: Deno.RecordType) =>
        Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []) as Promise<never>) as typeof Deno.resolveDns;
      try {
        for (const hasDeferredPayload of [true, false] as const) {
          const webhooks: Array<Record<string, unknown>> = [];
          const postState: { status: string; metadata: Record<string, unknown> } = {
            status: "completed",
            metadata: {
              instagram_post_type: ["reel"],
              selected_account_ids: [ACCOUNT],
              webhook_url: "https://webhook.fixture.invalid/rkhc",
            },
          };
          const terminalRow = {
            id: RESUME_ROW_ID,
            post_id: POST,
            social_account_id: ACCOUNT,
            platform: "instagram",
            status: "success",
            platform_post_url: "https://www.instagram.com/reel/terminal-legacy/",
            error_message: null,
            response_data: hasDeferredPayload
              ? {
                deferred: {
                  kind: "ig_reel",
                  container_id: "c-legacy-done",
                  attempts: 2,
                  first_deferred_at: new Date(Date.now() - 120_000).toISOString(),
                  give_up_at: new Date(Date.now() + 600_000).toISOString(),
                  next_check_at: new Date().toISOString(),
                },
              }
              : { ig_post_subtype: "reel" },
          };

          globalThis.fetch = async (input, init) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await request.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(terminalRow);
              return platformPostListResponse(request, [terminalRow]);
            }
            if (table === "posts") {
              if (request.method === "PATCH") {
                const body = await request.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notification_sent") === "is.null" &&
                    postState.metadata.final_notification_sent != null) {
                  return Response.json([]);
                }
                if (body.metadata) postState.metadata = body.metadata;
                return Response.json([{ id: POST }]);
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Already settled reel",
                status: postState.status,
                platforms: ["instagram"],
                created_at: new Date().toISOString(),
                media_file_ids: ["media-1"],
                metadata: postState.metadata,
              });
            }
            if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
            if (table === "system_logs") return new Response(null, { status: 201 });
            if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          const firstRes = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }));
          assertEquals(firstRes.status, 200);
          const firstBody = await firstRes.json() as { status: string; reason: string; post_status: string; notified: boolean };
          assertEquals(firstBody, {
            success: true,
            status: "skipped",
            reason: "Deferred row is already terminal",
            post_status: "completed",
            notified: true,
          } as unknown as typeof firstBody);
          for (let i = 0; i < 30 && webhooks.length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assertEquals(webhooks.length, 1);

          const repeatRes = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }));
          assertEquals(repeatRes.status, 200);
          const repeatBody = await repeatRes.json() as { notified: boolean; post_status: string };
          assertEquals(repeatBody.post_status, "completed");
          assertEquals(repeatBody.notified, false);
          assertEquals(webhooks.length, 1);
        }
      } finally {
        Deno.resolveDns = previousResolveDns;
      }
    });

    await test.step("rKHd: Business Login failure settlement fences against live row and strips only confirmed Story carry", async () => {
      const initialStory = { id: "story-bl-1", url: "https://www.instagram.com/stories/fixture/1/" };
      const concurrentStory = { id: "story-bl-2", url: "https://www.instagram.com/stories/fixture/2/" };

      for (const scenario of ["story_replaced", "ownership_lost", "metadata_preserved"] as const) {
        const settlements: Array<Record<string, unknown>> = [];
        let patchCount = 0;
        let mutatedOnPoll = false;
        const leaseA = new Date(Date.now() + 60_000).toISOString();
        const leaseB = new Date(Date.now() + 180_000).toISOString();
        let resumeRow = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          response_data: {
            deferred: {
              kind: "ig_reel",
              container_id: "container-bl-rkhd",
              attempts: 1,
              claimed_until: leaseA,
              first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
              give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
              next_check_at: new Date().toISOString(),
              carried_cover: false,
            },
            unrecorded_story: initialStory,
            account_username: "fixture",
            account_metadata: {},
          } as Record<string, unknown>,
        };

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.hostname === "graph.instagram.com" && url.searchParams.get("fields")?.includes("status_code")) {
            if (!mutatedOnPoll) {
              mutatedOnPoll = true;
              const deferredCopy = { ...(resumeRow.response_data.deferred as Record<string, unknown>) };
              if (scenario === "story_replaced") {
                resumeRow = { ...resumeRow, response_data: { ...resumeRow.response_data, unrecorded_story: concurrentStory } };
              } else if (scenario === "ownership_lost") {
                deferredCopy.claimed_until = leaseB;
                deferredCopy.attempts = 2;
                resumeRow = { ...resumeRow, response_data: { ...resumeRow.response_data, deferred: deferredCopy } };
              } else {
                deferredCopy.terminal_error_message = "Earlier confirmed BL error";
                resumeRow = {
                  ...resumeRow,
                  response_data: { ...resumeRow.response_data, deferred: deferredCopy, live_audit: "preserve-me" },
                };
              }
            }
            return scenario === "metadata_preserved"
              ? Response.json({ error: { code: 190, message: "Session expired" } }, { status: 401 })
              : Response.json({ status_code: "ERROR", status: "The video could not be processed" });
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (request.method === "PATCH") {
              patchCount += 1;
              if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
              const body = await request.json() as { response_data?: Record<string, unknown> };
              if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
              return Response.json([resumeRow]);
            }
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([]);
          }
          if (table === "posts") {
            if (request.method === "PATCH") return Response.json([{ id: POST }]);
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A BL reel",
              status: "processing",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: ["media-1"],
              metadata: { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] },
            });
          }
          if (table === "social_accounts") {
            return Response.json([{
              ...instagramAccount(),
              access_token: "tok",
              ig_auth_type: "business_login",
              account_metadata: { account_type: "business_login" },
            }]);
          }
          if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/record_published_story") {
            if (scenario === "story_replaced" && mutatedOnPoll) {
              return Response.json({ message: "story-2 write failed" }, { status: 500 });
            }
            return Response.json({ platform_post_id: "pp-story-bl-1" });
          }
          if (table === "rpc/partner_settle_platform_post") {
            const payload = await request.json() as Record<string, unknown>;
            settlements.push(payload);
            resumeRow = { ...resumeRow, status: String(payload.p_status ?? "failed") };
            return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const res = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
        }));

        if (scenario === "story_replaced") {
          assertEquals(res.status, 503);
          assertEquals(settlements.length, 0);
          assertEquals(resumeRow.response_data.unrecorded_story, concurrentStory);
          assertEquals(
            (resumeRow.response_data.deferred as Record<string, unknown>).terminal_error_message,
            "Instagram could not process the media (ERROR: The video could not be processed)",
          );
        } else if (scenario === "ownership_lost") {
          assertEquals(res.status, 503);
          assertEquals(settlements.length, 0);
          assertEquals(patchCount, 0);
          assertEquals((resumeRow.response_data.deferred as Record<string, unknown>).claimed_until, leaseB);
          assertEquals((resumeRow.response_data.deferred as Record<string, unknown>).attempts, 2);
        } else {
          assertEquals(res.status, 200);
          assertEquals(settlements.length, 1);
          assertEquals(settlements[0].p_error_message, "Earlier confirmed BL error");
          assertEquals(settlements[0].p_response_data, null);
          assertEquals("unrecorded_story" in resumeRow.response_data, false);
          assertEquals(resumeRow.response_data.live_audit, "preserve-me");
        }
      }
    });

    await test.step("rKHg: persistTerminalErrorOnPendingRow stops when lease or attempt counter changes", async () => {
      const NEWER_CHECKPOINT = "Newer confirmed checkpoint";
      const lease1 = new Date(Date.now() + 60_000).toISOString();
      const lease2 = new Date(Date.now() + 180_000).toISOString();

      for (const pathMode of ["settle_failed_4064", "story_within_grace_580", "story_past_grace_settle_fail_614"] as const) {
        let patchCallsAfterTakeover = 0;
        let patchCallsBeforeSettle = 0;
        let polledContainer = false;
        let takeoverApplied = false;
        const pastGrace = pathMode === "story_past_grace_settle_fail_614";
        let currentNowMs = Date.now();
        let resumeRow = {
          id: RESUME_ROW_ID,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "pending",
          response_data: {
            deferred: {
              kind: "ig_reel",
              container_id: "container-rkhg",
              attempts: 1,
              claimed_until: lease1,
              first_deferred_at: new Date(currentNowMs - 40 * 60_000).toISOString(),
              give_up_at: pastGrace
                ? new Date(currentNowMs + 1_000).toISOString()
                : new Date(currentNowMs + 10 * 60_000).toISOString(),
              next_check_at: new Date(currentNowMs).toISOString(),
              carried_cover: true,
            },
            ...(pathMode !== "settle_failed_4064"
              ? { unrecorded_story: { id: "story-rkhg-1", url: "https://www.instagram.com/stories/fixture/" } }
              : {}),
            account_username: "fixture",
            account_metadata: {},
          } as Record<string, unknown>,
        };

        const applyNewerCheckpointTakeover = () => {
          takeoverApplied = true;
          resumeRow = {
            ...resumeRow,
            response_data: {
              ...resumeRow.response_data,
              deferred: {
                ...(resumeRow.response_data.deferred as Record<string, unknown>),
                attempts: 2,
                claimed_until: lease2,
                terminal_error_message: NEWER_CHECKPOINT,
              },
            },
          };
        };

        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
            polledContainer = true;
            if (pastGrace) {
              currentNowMs += STORY_RECOVERY_GRACE_MS + 60_000;
            }
            return Response.json({ status_code: "ERROR", status: "The video could not be processed" });
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (request.method === "PATCH") {
              if (!takeoverApplied) patchCallsBeforeSettle += 1;
              if (takeoverApplied) patchCallsAfterTakeover += 1;
              if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
              const body = await request.json() as { response_data?: Record<string, unknown> };
              if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
              return Response.json([resumeRow]);
            }
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([]);
          }
          if (table === "posts") {
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A reel",
              status: "processing",
              platforms: ["instagram"],
              created_at: new Date().toISOString(),
              media_file_ids: ["media-1"],
              metadata: {
                instagram_post_type: pathMode === "settle_failed_4064" ? ["reel"] : ["reel", "story"],
                instagram_cover_url: COVER,
                selected_account_ids: [ACCOUNT],
              },
            });
          }
          if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
          if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/record_published_story") {
            if (pathMode === "story_within_grace_580") applyNewerCheckpointTakeover();
            return Response.json({ message: "db write unavailable" }, { status: 500 });
          }
          if (table === "rpc/partner_settle_platform_post") {
            applyNewerCheckpointTakeover();
            return Response.json({ message: "settle failed" }, { status: 500 });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }),
          { now: () => currentNowMs },
        );

        assertEquals(res.status, 503);
        assertEquals(polledContainer, true, `${pathMode}: must poll Meta container`);
        if (pastGrace) {
          assertEquals(patchCallsBeforeSettle, 1, "story_past_grace_settle_fail_614: Story path must renew lease via PATCH before settlement RPC");
        }
        assertEquals(patchCallsAfterTakeover, 0, `${pathMode}: must abort before PATCH when lease/attempts changed`);
        const savedDeferred = resumeRow.response_data.deferred as Record<string, unknown>;
        assertEquals(savedDeferred.terminal_error_message, NEWER_CHECKPOINT);
        assertEquals(savedDeferred.attempts, 2);
        assertEquals(savedDeferred.claimed_until, lease2);
      }
    });

    await test.step("rKHl: Business Login alreadyTerminal reports stored outcome and skips background enrichment", async () => {
      for (const mediaKindMode of ["reel", "carousel"] as const) {
        for (const storedStatus of ["success", "failed"] as const) {
          const enrichmentCalls: string[] = [];
          let platformPostPatchCount = 0;
          const storedUrl = storedStatus === "success" ? `https://www.instagram.com/p/winner-${mediaKindMode}/` : null;
          const storedErr = storedStatus === "failed" ? `Winner failed ${mediaKindMode}` : null;
          let resumeRow = {
            id: RESUME_ROW_ID,
            post_id: POST,
            social_account_id: ACCOUNT,
            platform: "instagram",
            status: "pending",
            platform_post_url: null as string | null,
            error_message: null as string | null,
            response_data: {
              deferred: {
                kind: mediaKindMode === "reel" ? "ig_business_reel" : "ig_carousel",
                container_id: `container-rkhl-${mediaKindMode}`,
                attempts: 1,
                first_deferred_at: new Date(Date.now() - 60_000).toISOString(),
                give_up_at: new Date(Date.now() + 10 * 60_000).toISOString(),
                next_check_at: new Date().toISOString(),
              },
              account_username: "fixture",
              account_metadata: { account_type: "business_login" },
            } as Record<string, unknown>,
          };

          const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
          const waitUntilPromises: Promise<unknown>[] = [];
          (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
            waitUntil: (p: Promise<unknown>) => {
              waitUntilPromises.push(p);
            },
          };

          try {
            globalThis.fetch = async (input, init) => {
              const request = new Request(input, init);
              const url = new URL(request.url);
              if (url.hostname === "graph.instagram.com") {
                if (url.searchParams.get("fields")?.includes("status_code")) {
                  return Response.json({ status_code: "FINISHED" });
                }
                if (url.pathname.endsWith("/media_publish")) {
                  return Response.json({ id: `bl-loser-${mediaKindMode}` });
                }
                if (url.searchParams.get("fields")?.includes("permalink") || url.pathname.endsWith("/comments") || url.searchParams.has("comment_enabled")) {
                  enrichmentCalls.push(`${request.method} ${url.pathname}${url.search}`);
                  return Response.json({ id: "unexpected-enrich", permalink: "https://www.instagram.com/p/loser-clobber/" });
                }
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected external fetch ${request.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (request.method === "PATCH") {
                  platformPostPatchCount += 1;
                  return Response.json([resumeRow]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
                return Response.json([resumeRow]);
              }
              if (table === "posts") {
                if (request.method === "PATCH") return Response.json([{ id: POST }]);
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "A BL post",
                  status: resumeRow.status === "pending"
                    ? "processing"
                    : (storedStatus === "success" ? "completed" : "failed"),
                  platforms: ["instagram"],
                  created_at: new Date().toISOString(),
                  media_file_ids: mediaKindMode === "reel" ? ["media-1"] : ["img-1", "img-2"],
                  metadata: {
                    instagram_post_type: mediaKindMode === "reel" ? ["reel"] : ["feed"],
                    instagram_first_comment: "First!",
                    instagram_disable_comments: true,
                    selected_account_ids: [ACCOUNT],
                  },
                });
              }
              if (table === "social_accounts") {
                return Response.json([{
                  ...instagramAccount(),
                  access_token: "tok",
                  ig_auth_type: "business_login",
                  account_metadata: { account_type: "business_login" },
                }]);
              }
              if (table === "media_files") {
                return Response.json(
                  mediaKindMode === "reel"
                    ? [{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]
                    : [
                      { id: "img-1", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
                      { id: "img-2", user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
                    ],
                );
              }
              if (table === "media_file_providers") return Response.json([]);
              if (table === "app_settings") {
                return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                  ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                  : null);
              }
              if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
              if (table === "rpc/prepare_instagram_story") return Response.json(true);
              if (table === "rpc/partner_settle_platform_post") {
                resumeRow = {
                  ...resumeRow,
                  status: storedStatus,
                  platform_post_url: storedUrl,
                  error_message: storedErr,
                };
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
              }
              if (table === "system_logs") return new Response(null, { status: 201 });
              if (table === "api_logs") return request.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }));

            await Promise.allSettled(waitUntilPromises);
            assertEquals(res.status, 200);
            assertEquals(enrichmentCalls, []);
            assertEquals(platformPostPatchCount, 0);
            const body = await res.json() as {
              status: string;
              hasSuccess: boolean;
              hasFailed: boolean;
              platform_results: Array<{ platform: string; status: string; platform_post_url?: string; error_message?: string }>;
            };
            assertEquals(body.status, storedStatus === "success" ? "completed" : "failed");
            assertEquals(body.hasSuccess, storedStatus === "success");
            assertEquals(body.hasFailed, storedStatus === "failed");
            assertEquals(body.platform_results, [{
              platform: "instagram",
              status: storedStatus,
              ...(storedUrl ? { platform_post_url: storedUrl } : {}),
              ...(storedErr ? { error_message: storedErr } : {}),
            }]);
          } finally {
            if (previousWaitUntil) {
              (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
            } else {
              delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
            }
          }
        }
      }
    });
  });
});

Deno.test("PR #634 round-2 acceptance: fenced Story recovery, pre-loop abandon, ownership_lost logs, and exhausted terminal read finalization", async (test) => {
  const ORIGIN = "https://pr634-r2-fixture.invalid";
  const SVC = "fixture-service";
  const RESUME_ROW_ID = "00000000-0000-4000-8000-000000000634";
  const WEBHOOK_URL = "https://webhook.fixture.invalid/pr634";

  await withStoryResumeEnv(ORIGIN, SVC, async () => {
    const previousResolveDns = Deno.resolveDns;
    Deno.resolveDns = ((_query: string, recordType: Deno.RecordType) =>
      Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []) as Promise<never>) as typeof Deno.resolveDns;

    try {
      const { mod: { handleProcessPostRequest, normalizeThreadsInternalMetadata } } = await loadProcessPost("pr634-round2");

      type PathKind = "pre_loop_abandon" | "container_still_processing" | "resumed_failure_recovery";

      const makePendingRow = (opts: {
        nowMs: number;
        pastGiveUpAtStart: boolean;
        pastGraceAtStart?: boolean;
        claimedUntil?: string;
        story?: { id: string; url: string } | null;
        extraDeferred?: Record<string, unknown>;
      }) => ({
        id: RESUME_ROW_ID,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: "pending",
        platform_post_url: null as string | null,
        error_message: null as string | null,
        response_data: {
          deferred: {
            kind: "ig_reel",
            container_id: "container-pr634",
            attempts: 1,
            claimed_until: opts.claimedUntil ?? new Date(opts.nowMs + 120_000).toISOString(),
            first_deferred_at: new Date(opts.nowMs - 45 * 60_000).toISOString(),
            give_up_at: opts.pastGiveUpAtStart
              ? new Date(opts.nowMs - (opts.pastGraceAtStart ? STORY_RECOVERY_GRACE_MS + 60_000 : 10_000)).toISOString()
              : new Date(opts.nowMs + 1_000).toISOString(),
            next_check_at: new Date(opts.nowMs).toISOString(),
            carried_cover: false,
            ...(opts.extraDeferred ?? {}),
          },
          ...(opts.story ? { unrecorded_story: opts.story } : {}),
          account_username: "fixture",
          account_metadata: {},
        } as Record<string, unknown>,
      });

      await test.step("unified fenced Story recovery & pre-loop abandon handle CAS retries, 3 misses, read/PATCH errors, lease expiry, carry states, and settle failures", async () => {
        const story1 = { id: "story-r2-1", url: "https://www.instagram.com/stories/fixture/r2-1/" };
        const story2 = { id: "story-r2-2", url: "https://www.instagram.com/stories/fixture/r2-2/" };
        const paths: PathKind[] = ["pre_loop_abandon", "container_still_processing", "resumed_failure_recovery"];

        for (const pathKind of paths) {
          // (a) CAS miss -> retry success with concurrent terminal_error_message & unknown nested deferred key
          {
            let nowMs = Date.now();
            let patchCalls = 0;
            let readCalls = 0;
            const settlements: Array<Record<string, unknown>> = [];
            const webhooks: Array<Record<string, unknown>> = [];
            let resumeRow = makePendingRow({
              nowMs,
              pastGiveUpAtStart: pathKind === "pre_loop_abandon",
              pastGraceAtStart: pathKind === "pre_loop_abandon",
              story: story1,
              extraDeferred: { pre_existing_flag: "keep-me" },
            });
            let postStatus = "processing";
            const postMetadata: Record<string, unknown> = {
              instagram_post_type: ["reel", "story"],
              selected_account_ids: [ACCOUNT],
              webhook_url: WEBHOOK_URL,
            };

            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.origin === "https://webhook.fixture.invalid") {
                webhooks.push(await req.json() as Record<string, unknown>);
                return new Response("ok", { status: 200 });
              }
              if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
                nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
                return Response.json(
                  pathKind === "container_still_processing"
                    ? { status_code: "IN_PROGRESS" }
                    : { status_code: "ERROR", status: "Meta terminal error" },
                );
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  patchCalls += 1;
                  if (patchCalls === 1) {
                    const deferred = resumeRow.response_data.deferred as Record<string, unknown>;
                    deferred.terminal_error_message = "Concurrent confirmed error";
                    deferred.concurrent_custom = { tag: "preserved" };
                  }
                  if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                  const body = await req.json() as { response_data?: Record<string, unknown> };
                  if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                  return Response.json([resumeRow]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                  readCalls += 1;
                  return Response.json(resumeRow);
                }
                // Force degraded fallback on finishDeferredPost list read to verify Story + Reel dual fallback results
                return Response.json({ message: "list read degraded" }, { status: 500 });
              }
              if (table === "posts") {
                if (req.method === "PATCH") {
                  const body = await req.json() as { metadata?: Record<string, unknown> };
                  if (url.searchParams.get("metadata->>final_notification_sent") === "is.null" &&
                      postMetadata.final_notification_sent != null) {
                    return Response.json([]);
                  }
                  if (body.metadata) Object.assign(postMetadata, body.metadata);
                  return Response.json([{ id: POST }]);
                }
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "Story fallback reel",
                  status: postStatus,
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: postMetadata,
                });
              }
              if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
              if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
              if (table === "media_file_providers") return Response.json([]);
              if (table === "app_settings") {
                return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                  ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                  : null);
              }
              if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
              if (table === "rpc/prepare_instagram_story") return Response.json(true);
              if (table === "rpc/record_published_story") return Response.json({ message: "story rpc down" }, { status: 500 });
              if (table === "rpc/partner_settle_platform_post") {
                const payload = await req.json() as Record<string, unknown>;
                settlements.push(payload);
                postStatus = "completed";
                resumeRow = {
                  ...resumeRow,
                  status: String(payload.p_status),
                  platform_post_url: (payload.p_provider_post_url as string | null) ?? null,
                  error_message: (payload.p_error_message as string | null) ?? null,
                  response_data: (payload.p_response_data as Record<string, unknown>) ?? resumeRow.response_data,
                };
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
              }
              if (table === "system_logs") return new Response(null, { status: 201 });
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
              }),
              { now: () => nowMs },
            );
            for (let i = 0; i < 30 && webhooks.length === 0; i++) {
              await new Promise((r) => setTimeout(r, 10));
            }
            assertEquals(res.status, 200, `${pathKind} CAS retry should succeed`);
            assertEquals(patchCalls, 2, `${pathKind} should retry once after CAS miss`);
            assertEquals(readCalls >= 3, true);
            assertEquals(settlements.length, 1);
            assertEquals(settlements[0].p_status, "success");
            assertEquals(settlements[0].p_provider_post_id, story1.id);
            const settledResp = settlements[0].p_response_data as Record<string, unknown>;
            assertEquals(settledResp.story_recorded_on_reel_row, true);
            const expectedErrPrefix = pathKind === "resumed_failure_recovery"
              ? "Instagram could not process the media (ERROR: Meta terminal error)"
              : "Concurrent confirmed error";
            assert((settlements[0].p_error_message as string).startsWith(expectedErrPrefix));
            // Degraded fallback must include BOTH Story success and Reel failed (no duplicates)
            const completedHook = webhooks.find((w) => w.event === "post.completed")?.data as Record<string, unknown> | undefined;
            assert(completedHook, "Expected completed webhook");
            assertEquals(completedHook.status, "completed");
            const hookList = completedHook.platform_results_list as Array<{ platform: string; status: string; post_url: string | null; error_message: string | null }>;
            assertEquals(hookList.length, 2, `${pathKind} degraded fallback must contain exactly 2 entries (story + reel)`);
            assertEquals(
              [...hookList].sort((a, b) => a.status.localeCompare(b.status)),
              [
                { platform: "instagram", status: "failed", post_url: null, error_message: expectedErrPrefix },
                { platform: "instagram", status: "success", post_url: story1.url, error_message: null },
              ],
            );
          }

          // (b) 3 CAS misses, DB read error, PATCH error, lease expiration after PATCH & before RPC
          for (const failMode of ["three_cas_misses", "read_error", "patch_error", "lease_expired_after_patch"] as const) {
            let nowMs = Date.now();
            let patchCalls = 0;
            const settlements: Array<Record<string, unknown>> = [];
            const systemLogs: Array<Record<string, unknown>> = [];
            let resumeRow = makePendingRow({
              nowMs,
              pastGiveUpAtStart: pathKind === "pre_loop_abandon",
              pastGraceAtStart: pathKind === "pre_loop_abandon",
              story: story1,
            });
            let afterInitialRead = false;

            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
                nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
                return Response.json(
                  pathKind === "container_still_processing"
                    ? { status_code: "IN_PROGRESS" }
                    : { status_code: "ERROR", status: "Meta terminal error" },
                );
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  patchCalls += 1;
                  if (failMode === "patch_error") {
                    return Response.json({ message: "patch timeout" }, { status: 500 });
                  }
                  if (failMode === "three_cas_misses") {
                    (resumeRow.response_data.deferred as Record<string, unknown>).terminal_error_message = `miss-${patchCalls}`;
                    return Response.json([]);
                  }
                  if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                  const body = await req.json() as { response_data?: Record<string, unknown> };
                  if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                  if (failMode === "lease_expired_after_patch") {
                    nowMs += GIVE_UP_LEASE_MS + 1_000;
                  }
                  return Response.json([resumeRow]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                  if (failMode === "read_error" && afterInitialRead) {
                    return Response.json({ message: "live read timeout" }, { status: 500 });
                  }
                  afterInitialRead = true;
                  return Response.json(resumeRow);
                }
                return Response.json([]);
              }
              if (table === "posts") {
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "A reel",
                  status: "processing",
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] },
                });
              }
              if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
              if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
              if (table === "media_file_providers") return Response.json([]);
              if (table === "app_settings") {
                return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                  ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                  : null);
              }
              if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
              if (table === "rpc/prepare_instagram_story") return Response.json(true);
              if (table === "rpc/record_published_story") {
                afterInitialRead = true;
                return Response.json({ message: "story rpc down" }, { status: 500 });
              }
              if (table === "rpc/partner_settle_platform_post") {
                settlements.push(await req.json() as Record<string, unknown>);
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
              }
              if (table === "system_logs") {
                systemLogs.push(await req.json() as Record<string, unknown>);
                return new Response(null, { status: 201 });
              }
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
              }),
              { now: () => nowMs },
            );
            assertEquals(res.status, 503, `${pathKind}/${failMode}`);
            assertEquals(settlements.length, 0, `${pathKind}/${failMode}: 0 settlement RPC calls`);
            if (failMode === "three_cas_misses") {
              assertEquals(patchCalls, 3);
              assertEquals(
                systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "deferred_row_settle_failed"),
                true,
              );
            } else if (failMode === "lease_expired_after_patch") {
              assertEquals(patchCalls, 1);
              assertEquals(
                systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "deferred_settlement_ownership_lost"),
                true,
              );
            }
          }

          // (c) Carry disappeared, carry recorded in this run, carry replaced concurrently, terminal winner
          for (const carryCase of ["disappeared", "recorded_in_run", "replaced_story2", "terminal_winner"] as const) {
            let nowMs = Date.now();
            const settlements: Array<Record<string, unknown>> = [];
            let resumeRow = makePendingRow({
              nowMs,
              pastGiveUpAtStart: pathKind === "pre_loop_abandon",
              pastGraceAtStart: pathKind === "pre_loop_abandon",
              story: story1,
            });
            let mutatedAfterStart = false;
            let polledMeta = false;

            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
                polledMeta = true;
                nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
                return Response.json(
                  pathKind === "container_still_processing"
                    ? { status_code: "IN_PROGRESS" }
                    : { status_code: "ERROR", status: "Meta terminal error" },
                );
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                  const body = await req.json() as { response_data?: Record<string, unknown> };
                  if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                  return Response.json([resumeRow]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                  if (!mutatedAfterStart) {
                    mutatedAfterStart = true;
                    return Response.json(structuredClone(resumeRow));
                  }
                  if (carryCase === "disappeared") {
                    const copy = structuredClone(resumeRow);
                    delete copy.response_data.unrecorded_story;
                    resumeRow = copy;
                  } else if (carryCase === "replaced_story2") {
                    resumeRow = { ...resumeRow, response_data: { ...resumeRow.response_data, unrecorded_story: story2 } };
                  } else if (carryCase === "terminal_winner") {
                    resumeRow = {
                      ...resumeRow,
                      status: "success",
                      platform_post_url: "https://www.instagram.com/reel/winner-row/",
                    };
                  }
                  return Response.json(resumeRow);
                }
                return Response.json([resumeRow]);
              }
              if (table === "posts") {
                if (req.method === "PATCH") return Response.json([{ id: POST }]);
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "A reel",
                  status: carryCase === "terminal_winner" && mutatedAfterStart ? "completed" : "processing",
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] },
                });
              }
              if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
              if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
              if (table === "media_file_providers") return Response.json([]);
              if (table === "app_settings") {
                return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                  ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                  : null);
              }
              if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
              if (table === "rpc/prepare_instagram_story") return Response.json(true);
              if (table === "rpc/record_published_story") {
                if (carryCase === "recorded_in_run") {
                  return Response.json({ platform_post_id: "pp-story-recorded" });
                }
                return Response.json({ message: "story rpc down" }, { status: 500 });
              }
              if (table === "rpc/partner_settle_platform_post") {
                const payload = await req.json() as Record<string, unknown>;
                settlements.push(payload);
                resumeRow = { ...resumeRow, status: String(payload.p_status) };
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
              }
              if (table === "system_logs") return new Response(null, { status: 201 });
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
              }),
              { now: () => nowMs },
            );
            assertEquals(res.status, 200, `${pathKind}/${carryCase}`);
            assertEquals(polledMeta, pathKind !== "pre_loop_abandon", `${pathKind}/${carryCase}: Step 4 paths must poll Meta`);
            if (carryCase === "terminal_winner") {
              assertEquals(settlements.length, 0);
            } else if (carryCase === "replaced_story2") {
              assertEquals(settlements.length, 1);
              assertEquals(settlements[0].p_status, "success");
              assertEquals(settlements[0].p_provider_post_id, story2.id);
              assertEquals(settlements[0].p_provider_post_url, story2.url);
            } else {
              assertEquals(settlements.length, 1);
              assertEquals(settlements[0].p_status, "failed");
              assertEquals("unrecorded_story" in resumeRow.response_data, false);
            }
          }
        }
      });

      await test.step("Item 6: ownership_lost writes deferred_settlement_ownership_lost system_logs row and sends 0 settlement RPCs across all 3 sites", async () => {
        const story1 = { id: "story-own-1", url: "https://www.instagram.com/stories/fixture/own/" };
        const sites = [
          "settle_resumed_failure_4051",
          "story_fallback_3933",
          "story_fallback_4071",
          "pre_loop_abandon_ordinary",
          "pre_loop_abandon_story",
        ] as const;

        for (const site of sites) {
          for (const mutation of ["claimed_until", "attempts", "followups_started_at"] as const) {
            let nowMs = Date.now();
            const settlements: Array<Record<string, unknown>> = [];
            const systemLogs: Array<Record<string, unknown>> = [];
            let patchCalls = 0;
            const isPreLoop = site.startsWith("pre_loop_abandon");
            const hasStory = site !== "settle_resumed_failure_4051" && site !== "pre_loop_abandon_ordinary";
            const resumeRow = makePendingRow({
              nowMs,
              pastGiveUpAtStart: isPreLoop,
              pastGraceAtStart: isPreLoop,
              story: hasStory ? story1 : null,
            });
            let initialReadDone = false;

            const mutateOwnership = () => {
              const d = resumeRow.response_data.deferred as Record<string, unknown>;
              if (mutation === "claimed_until") d.claimed_until = new Date(nowMs + 900_000).toISOString();
              else if (mutation === "attempts") d.attempts = 9;
              else d.followups_started_at = new Date(nowMs).toISOString();
            };

            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
                nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
                mutateOwnership();
                return Response.json(
                  site === "story_fallback_3933"
                    ? { status_code: "IN_PROGRESS" }
                    : { status_code: "ERROR", status: "Meta terminal error" },
                );
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  patchCalls += 1;
                  return Response.json([]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                  if (!initialReadDone) {
                    initialReadDone = true;
                    const copy = structuredClone(resumeRow);
                    if (isPreLoop && site === "pre_loop_abandon_ordinary") {
                      // Pre-loop ordinary abandon has no recordCarriedStory RPC, so mutate right after initial read
                      mutateOwnership();
                    }
                    return Response.json(copy);
                  }
                  return Response.json(resumeRow);
                }
                return Response.json([]);
              }
              if (table === "posts") {
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "Ownership test",
                  status: "processing",
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: { instagram_post_type: hasStory ? ["reel", "story"] : ["reel"], selected_account_ids: [ACCOUNT] },
                });
              }
              if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
              if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
              if (table === "media_file_providers") return Response.json([]);
              if (table === "app_settings") {
                return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                  ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                  : null);
              }
              if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
              if (table === "rpc/prepare_instagram_story") return Response.json(true);
              if (table === "rpc/record_published_story") {
                if (site === "pre_loop_abandon_story") mutateOwnership();
                return Response.json({ message: "story rpc down" }, { status: 500 });
              }
              if (table === "rpc/partner_settle_platform_post") {
                settlements.push(await req.json() as Record<string, unknown>);
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: true });
              }
              if (table === "system_logs") {
                systemLogs.push(await req.json() as Record<string, unknown>);
                return new Response(null, { status: 201 });
              }
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
              }),
              { now: () => nowMs },
            );
            assertEquals(res.status, 503, `${site}/${mutation}`);
            assertEquals(settlements.length, 0, `${site}/${mutation}: 0 settlement RPC calls`);
            assertEquals(patchCalls, 0, `${site}/${mutation}: 0 PATCH calls`);
            assertEquals(
              systemLogs.some((l) =>
                l.level === "warn" &&
                (l.metadata as Record<string, unknown>)?.event === "deferred_settlement_ownership_lost" &&
                (l.metadata as Record<string, unknown>)?.platform_post_id === RESUME_ROW_ID
              ),
              true,
              `${site}/${mutation}: must write deferred_settlement_ownership_lost log`,
            );
          }
        }
      });

      await test.step("Item 1/Item 5: settlement failure persists terminal_error_message onto renewed lease when still owning", async () => {
        let nowMs = Date.now();
        const story1 = { id: "story-persist-1", url: "https://www.instagram.com/stories/fixture/p1/" };
        let resumeRow = makePendingRow({
          nowMs,
          pastGiveUpAtStart: false,
          story: story1,
        });
        let patchCount = 0;

        globalThis.fetch = async (input, init) => {
          const req = new Request(input, init);
          const url = new URL(req.url);
          if (url.hostname === "graph.facebook.com" && url.searchParams.get("fields")?.includes("status_code")) {
            nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
            return Response.json({ status_code: "ERROR", status: "Bad reel video" });
          }
          if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
          const table = url.pathname.replace("/rest/v1/", "");
          if (table === "platform_posts") {
            if (req.method === "PATCH") {
              patchCount += 1;
              if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
              const body = await req.json() as { response_data?: Record<string, unknown> };
              if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
              return Response.json([resumeRow]);
            }
            if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) return Response.json(resumeRow);
            return Response.json([]);
          }
          if (table === "posts") {
            return Response.json({
              id: POST,
              user_id: OWNER,
              caption: "A reel",
              status: "processing",
              platforms: ["instagram"],
              created_at: new Date(nowMs).toISOString(),
              media_file_ids: ["media-1"],
              metadata: { instagram_post_type: ["reel", "story"], selected_account_ids: [ACCOUNT] },
            });
          }
          if (table === "social_accounts") return Response.json([{ ...instagramAccount(), access_token: "tok" }]);
          if (table === "media_files") return Response.json([{ ...REEL_MEDIA_FILES[0], file_path: `${CDN_ORIGIN}/reel.mp4` }]);
          if (table === "media_file_providers") return Response.json([]);
          if (table === "app_settings") {
            return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
              ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
              : null);
          }
          if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
          if (table === "rpc/prepare_instagram_story") return Response.json(true);
          if (table === "rpc/record_published_story") return Response.json({ message: "story rpc down" }, { status: 500 });
          if (table === "rpc/partner_settle_platform_post") {
            return Response.json({ message: "settle rpc timeout" }, { status: 500 });
          }
          if (table === "system_logs") return new Response(null, { status: 201 });
          if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
          return Response.json([]);
        };

        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
          }),
          { now: () => nowMs },
        );
        assertEquals(res.status, 503);
        assertEquals(patchCount, 2, "1st PATCH renews lease, 2nd PATCH persists terminal_error_message on renewed lease");
        const savedDef = resumeRow.response_data.deferred as Record<string, unknown>;
        assertEquals(savedDef.terminal_error_message, "Instagram could not process the media (ERROR: Bad reel video)");
      });

      await test.step("Item 4: exhausted 3 terminal reads finalize via finishDeferredPost before returning 503 across all sites", async () => {
        const terminalSites = [
          "pre_loop_abandon",
          "container_still_processing",
          "settle_resumed_failure",
          "story_on_reel_recovery",
          "fallback_settle",
          "business_login_insert_ig_row",
        ] as const;

        for (const site of terminalSites) {
          for (
            const parentScenario of [
              "completed_rollup",
              "failed_with_failed_list_read",
              "completed_with_failed_list_read",
              "still_processing",
            ] as const
          ) {
            // Cover degraded list reads across legacy abandon, Business Login, and legacy unfenced Threads image.
            if (
              parentScenario !== "completed_rollup" &&
              site !== "business_login_insert_ig_row" &&
              site !== "pre_loop_abandon" &&
              site !== "fallback_settle"
            ) {
              continue;
            }
            let nowMs = Date.now();
            const isBL = site === "business_login_insert_ig_row";
            const isPreLoop = site === "pre_loop_abandon";
            const isFallback = site === "fallback_settle";
            const isStoryOnReel = site === "story_on_reel_recovery";
            const isFailedListRead = parentScenario === "failed_with_failed_list_read" ||
              parentScenario === "completed_with_failed_list_read";
            const isCompletedParent = parentScenario === "completed_rollup" ||
              parentScenario === "completed_with_failed_list_read";
            const webhooks: Array<Record<string, unknown>> = [];
            const systemLogs: Array<Record<string, unknown>> = [];
            const enrichmentCalls: string[] = [];
            let settleCalls = 0;
            let pollCalls = 0;
            let terminalReadCallsAfterSettle = 0;
            let settledAlreadyTerminal = false;
            let failListReads = isFailedListRead;
            const postMetadata: Record<string, unknown> = {
              instagram_post_type: isStoryOnReel ? ["reel", "story"] : ["reel"],
              instagram_first_comment: "First!",
              instagram_disable_comments: true,
              selected_account_ids: [ACCOUNT],
              webhook_url: WEBHOOK_URL,
            };

            let resumeRow = makePendingRow({
              nowMs,
              pastGiveUpAtStart: isPreLoop,
              pastGraceAtStart: false,
              story: isStoryOnReel ? { id: "story-term-1", url: "https://www.instagram.com/stories/fixture/term/" } : null,
            });
            if (site === "container_still_processing") {
              // Keep give_up_at in the future at start; poll IN_PROGRESS advances nowMs past give_up_at into ContainerStillProcessing.
              (resumeRow.response_data.deferred as Record<string, unknown>).give_up_at = new Date(nowMs + 1_000).toISOString();
            }
            const attemptStartedAt = new Date(nowMs - 60_000).toISOString();
            if (isFallback) {
              // Legacy unfenced Threads IMAGE path where imageAttemptFence returns undefined.
              (resumeRow.response_data.deferred as Record<string, unknown>).kind = "threads";
              (resumeRow.response_data.deferred as Record<string, unknown>).media_type = "IMAGE";
              (resumeRow.response_data.deferred as Record<string, unknown>).attempt_started_at = attemptStartedAt;
              (resumeRow.response_data.deferred as Record<string, unknown>).execution_id = "exec-term";
              (resumeRow.response_data.deferred as Record<string, unknown>).execution_claimed_until = new Date(nowMs + 120_000).toISOString();
            }

            const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
            const waitUntilPromises: Promise<unknown>[] = [];
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
              waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
            };

            try {
              globalThis.fetch = async (input, init) => {
                const req = new Request(input, init);
                const url = new URL(req.url);
                if (url.origin === "https://webhook.fixture.invalid") {
                  webhooks.push(await req.json() as Record<string, unknown>);
                  return new Response("ok", { status: 200 });
                }
                if (url.hostname === "graph.instagram.com" || url.hostname === "graph.facebook.com") {
                  if (url.searchParams.get("fields")?.includes("status_code")) {
                    pollCalls += 1;
                    if (isStoryOnReel) nowMs += STORY_RECOVERY_GRACE_MS + 60_000;
                    if (isBL) return Response.json({ status_code: "FINISHED" });
                    if (site === "container_still_processing") {
                      nowMs += 2_000;
                      return Response.json({ status_code: "IN_PROGRESS" });
                    }
                    return Response.json({ status_code: "ERROR", status: "Meta failed" });
                  }
                  if (url.pathname.endsWith("/media_publish")) return Response.json({ id: "ig-pub-1" });
                  if (url.searchParams.get("fields")?.includes("permalink") || url.pathname.endsWith("/comments") || url.searchParams.has("comment_enabled")) {
                    enrichmentCalls.push(`${req.method} ${url.pathname}`);
                    return Response.json({ id: "unexpected", permalink: "https://instagram.com/p/unexpected/" });
                  }
                }
                if (url.hostname === "graph.threads.net") {
                  pollCalls += 1;
                  return Response.json({ status: "ERROR", error_message: "Threads image error" });
                }
                if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
                const table = url.pathname.replace("/rest/v1/", "");
                if (table === "platform_posts") {
                  if (req.method === "PATCH") {
                    if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                    const body = await req.json() as { response_data?: Record<string, unknown> };
                    if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                    return Response.json([resumeRow]);
                  }
                  if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                    if (settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                      terminalReadCallsAfterSettle += 1;
                      return Response.json({ message: "terminal row read timeout" }, { status: 500 });
                    }
                    return Response.json(resumeRow);
                  }
                  if (failListReads) {
                    return Response.json({ message: "list read failed" }, { status: 500 });
                  }
                  return platformPostListResponse(req, [{
                    ...resumeRow,
                    status: isCompletedParent ? "success" : parentScenario === "still_processing" ? "pending" : "failed",
                    platform_post_url: isCompletedParent
                      ? (isFallback ? "https://www.threads.com/@th_user/post/final" : "https://www.instagram.com/reel/final/")
                      : null,
                    error_message: parentScenario === "failed_with_failed_list_read" ? "Winner failed" : null,
                  }]);
                }
                if (table === "posts") {
                  if (req.method === "PATCH") {
                    const body = await req.json() as { metadata?: Record<string, unknown> };
                    if (url.searchParams.get("metadata->>final_notification_sent") === "is.null" &&
                        postMetadata.final_notification_sent != null) {
                      return Response.json([]);
                    }
                    if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                        postMetadata.final_notified_at != null) {
                      return Response.json([]);
                    }
                    if (body.metadata) Object.assign(postMetadata, body.metadata);
                    return Response.json([{ id: POST }]);
                  }
                  const resolvedStatus = !settledAlreadyTerminal
                    ? "processing"
                    : isCompletedParent
                    ? "completed"
                    : parentScenario === "failed_with_failed_list_read"
                    ? "failed"
                    : "processing";
                  return Response.json({
                    id: POST,
                    user_id: OWNER,
                    caption: "Exhausted terminal read test",
                    status: resolvedStatus,
                    platforms: [isFallback ? "threads" : "instagram"],
                    created_at: new Date(nowMs).toISOString(),
                    media_file_ids: ["media-1"],
                    metadata: postMetadata,
                    ...(isFallback ? { processing_started_at: attemptStartedAt } : {}),
                  });
                }
                if (table === "social_accounts") {
                  if (isFallback) {
                    return Response.json([{
                      id: ACCOUNT,
                      user_id: OWNER,
                      platform: "threads",
                      platform_user_id: "th-1",
                      platform_username: "th_user",
                      access_token: "tok",
                      is_active: true,
                      account_metadata: {},
                    }]);
                  }
                  return Response.json([{
                    ...instagramAccount(),
                    access_token: "tok",
                    ...(isBL ? { ig_auth_type: "business_login", account_metadata: { account_type: "business_login" } } : {}),
                  }]);
                }
                if (table === "media_files") {
                  return Response.json([{
                    ...REEL_MEDIA_FILES[0],
                    file_type: isFallback ? "image" : "video",
                    mime_type: isFallback ? "image/jpeg" : "video/mp4",
                    file_path: isFallback ? `${CDN_ORIGIN}/img.jpg` : `${CDN_ORIGIN}/reel.mp4`,
                  }]);
                }
                if (table === "media_file_providers") return Response.json([]);
                if (table === "app_settings") {
                  return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
                    ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
                    : null);
                }
                if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
                if (table === "rpc/prepare_instagram_story") return Response.json(true);
                if (table === "rpc/record_published_story") return Response.json({ message: "story rpc down" }, { status: 500 });
                if (table === "rpc/claim_threads_image_execution") return Response.json(true);
                if (table === "rpc/partner_settle_platform_post") {
                  settleCalls += 1;
                  settledAlreadyTerminal = true;
                  const winnerStatus = isCompletedParent ? "success" : "failed";
                  resumeRow = {
                    ...resumeRow,
                    status: winnerStatus,
                    platform_post_url: winnerStatus === "success"
                      ? (isFallback ? "https://www.threads.com/@th_user/post/final" : "https://www.instagram.com/reel/final/")
                      : null,
                    error_message: winnerStatus === "failed" ? "Winner failed" : null,
                  };
                  return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
                }
                if (table === "system_logs") {
                  systemLogs.push(await req.json() as Record<string, unknown>);
                  return new Response(null, { status: 201 });
                }
                if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
                return Response.json([]);
              };

              const res = await handleProcessPostRequest(
                new Request(`${ORIGIN}/functions/v1/process-post`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                  body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
                }),
                { now: () => nowMs },
              );
              await Promise.allSettled(waitUntilPromises);
              for (let i = 0; i < 20 && webhooks.length === 0 && parentScenario !== "still_processing" && !isFailedListRead; i++) {
                await new Promise((r) => setTimeout(r, 10));
              }

              assertEquals(res.status, 503, `${site}/${parentScenario}: must return 503 after finalization`);
              assertEquals(pollCalls > 0, !isPreLoop, `${site}/${parentScenario}: Step 4 sites must poll container`);
              assertEquals(terminalReadCallsAfterSettle, 3, `${site}/${parentScenario}: must exhaust 3 terminal reads`);
              assertEquals(settleCalls, 1, `${site}/${parentScenario}: must not attempt a second settlement`);
              assertEquals(enrichmentCalls, [], `${site}/${parentScenario}: must not run enrichment`);

              if (parentScenario === "still_processing") {
                assertEquals(webhooks.length, 0, `${site}: processing post must send 0 notifications`);
              } else if (parentScenario === "completed_rollup") {
                assertEquals(
                  webhooks.filter((w) => w.event === "post.completed").length,
                  1,
                  `${site}: completed post must send single final webhook before 503`,
                );
                // Repeat resume on a fresh worker now succeeds reading terminal row and sends 0 duplicate notifications
                const repeatRes = await handleProcessPostRequest(
                  new Request(`${ORIGIN}/functions/v1/process-post`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                    body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
                  }),
                );
                await Promise.allSettled(waitUntilPromises);
                assertEquals(repeatRes.status, 200);
                const repeatBody = await repeatRes.json() as { notified: boolean };
                assertEquals(repeatBody.notified, false);
                assertEquals(webhooks.filter((w) => w.event === "post.completed").length, 1);
              } else {
                // Degraded list read during unconfirmed terminal recovery must withhold notification and leave marker unclaimed.
                assertEquals(webhooks.length, 0, `${site}/${parentScenario}: degraded read must send 0 webhooks`);
                assertEquals(postMetadata.final_notified_at, undefined, `${site}/${parentScenario}: marker must remain unclaimed`);
                assertEquals(
                  systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "unconfirmed_terminal_notification_read_degraded"),
                  true,
                  `${site}/${parentScenario}: must log unconfirmed_terminal_notification_read_degraded`,
                );

                // Subsequent retry once reads recover must deliver the complete final notification.
                failListReads = false;
                const repeatRes = await handleProcessPostRequest(
                  new Request(`${ORIGIN}/functions/v1/process-post`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                    body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
                  }),
                  { now: () => nowMs },
                );
                await Promise.allSettled(waitUntilPromises);
                const expectedEvent = isCompletedParent ? "post.completed" : "post.failed";
                for (let i = 0; i < 20 && webhooks.filter((w) => w.event === expectedEvent).length === 0; i++) {
                  await new Promise((r) => setTimeout(r, 10));
                }
                assertEquals(repeatRes.status, 200);
                const repeatBody = await repeatRes.json() as { notified: boolean };
                assertEquals(repeatBody.notified, true);
                const deliveredHooks = webhooks.filter((w) => w.event === expectedEvent);
                assertEquals(deliveredHooks.length, 1, `${site}/${parentScenario}: retry must deliver complete ${expectedEvent} webhook`);
                const deliveredData = deliveredHooks[0].data as { platform_results_list?: unknown[] };
                assertEquals(Array.isArray(deliveredData?.platform_results_list) && deliveredData.platform_results_list.length > 0, true);
              }
            } finally {
              if (previousWaitUntil) {
                (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
              } else {
                delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
              }
            }
          }
        }
      });

      await test.step("Item 4 (Story-only fallback) & PRRT_kwDOTBx00c7AGRK6/AGRLE: unconfirmed abandon with enrolled legacy_notification_candidate retries via runReconcile notification_only after outage and manual terminal resume", async () => {
        const nowMs = Date.now();
        const attemptStartedAt = new Date(nowMs - 120_000).toISOString();
        const candidateId = "c0000000-0000-4000-8000-000000000654";
        const claimId = "c1000000-0000-4000-8000-000000000654";
        const storyRowId = "pp-story-1";
        const story1 = { id: "story-only-1", url: "https://www.instagram.com/stories/fixture/story-only/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
          legacy_notification_candidate: {
            candidate_id: candidateId,
            attempt_started_at: attemptStartedAt,
            ready: false,
            fanout_closed: true,
            exact_platform_post_ids: [RESUME_ROW_ID, storyRowId],
            retained_platform_post_ids: [],
            authorized_platform_post_ids: [RESUME_ROW_ID, storyRowId],
            authorized_platform_post_statuses: { [RESUME_ROW_ID]: "pending", [storyRowId]: "success" },
            consumed: false,
          },
        };
        let resumeRow = makePendingRow({
          nowMs,
          pastGiveUpAtStart: true,
          pastGraceAtStart: false,
          story: story1,
        });
        let settledAlreadyTerminal = false;
        let terminalReadCallsAfterSettle = 0;
        let failListReads = true;
        let claimNotificationAttempts = 0;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                return Response.json([resumeRow]);
              }
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                if (settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                  terminalReadCallsAfterSettle += 1;
                  return Response.json({ message: "terminal row read timeout" }, { status: 500 });
                }
                return Response.json(resumeRow);
              }
              if (failListReads) {
                return Response.json({ message: "list read failed" }, { status: 500 });
              }
              return platformPostListResponse(req, [
                { ...resumeRow, status: "failed", error_message: "Winner reel failed" },
                { id: storyRowId, post_id: POST, social_account_id: ACCOUNT, platform: "instagram", status: "success", platform_post_url: story1.url, error_message: null, response_data: {} },
              ]);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Story-only fallback test",
                status: settledAlreadyTerminal ? "completed" : "processing",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                processing_started_at: attemptStartedAt,
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              });
            }
            if (table === "rpc/prepare_instagram_story") return Response.json(true);
            if (table === "rpc/record_published_story") return Response.json({ platform_post_id: storyRowId });
            if (table === "rpc/partner_settle_platform_post") {
              settledAlreadyTerminal = true;
              resumeRow = { ...resumeRow, status: "failed", error_message: "Winner reel failed" };
              const cand = postMetadata.legacy_notification_candidate as Record<string, unknown>;
              // settle_deferred_publish -> close_post_fanout marks candidate ready when all rows settle.
              cand.authorized_platform_post_statuses = { [RESUME_ROW_ID]: "failed", [storyRowId]: "success" };
              cand.ready = true;
              return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
            }
            if (table === "rpc/tiktok_detached_results") return Response.json([]);
            if (table === "rpc/claim_legacy_notification_snapshot") {
              claimNotificationAttempts += 1;
              const payload = await req.json() as Record<string, unknown>;
              const cand = postMetadata.legacy_notification_candidate as Record<string, unknown>;
              if (cand.consumed === true || postMetadata.final_notified_at != null) {
                return Response.json({ claimed: false, reason: "already_notified" });
              }
              assertEquals(payload.p_candidate_id, cand.candidate_id);
              cand.consumed = true;
              postMetadata.final_notified_at = new Date(nowMs).toISOString();
              return Response.json({
                claimed: true, detached_results: [],
                claim_id: claimId,
                status: "completed",
                authorized_platform_post_ids: cand.authorized_platform_post_ids,
              });
            }
            if (table === "system_logs") {
              systemLogs.push(await req.json() as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // 1. Unconfirmed recovery during platform_posts list-read outage returns 503 and withholds notification.
          const res = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          assertEquals(res.status, 503);
          assertEquals(webhooks.length, 0, "Story-only fallback must not send partial notification when platform_posts list read failed");
          assertEquals(postMetadata.final_notified_at, undefined, "final_notified_at must stay unclaimed");
          assertEquals((postMetadata.legacy_notification_candidate as Record<string, unknown>).consumed, false);
          assertEquals(
            systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "unconfirmed_terminal_notification_read_degraded"),
            true,
          );

          const makeReconcilePorts = () => ({
            claim: (): Promise<ClaimedRow[]> => {
              const cand = postMetadata.legacy_notification_candidate as Record<string, unknown>;
              if (cand.ready === true && cand.consumed === false && postMetadata.final_notified_at == null) {
                return Promise.resolve([{
                  kind: "notification_only",
                  platform_post_id: null,
                  post_id: POST,
                  attempt_started_at: attemptStartedAt,
                  candidate_id: String(cand.candidate_id),
                  claim_id: claimId,
                }]);
              }
              return Promise.resolve([]);
            },
            resume: async (row: ClaimedRow) => {
              const response = await handleProcessPostRequest(
                new Request(`${ORIGIN}/functions/v1/process-post`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                  body: JSON.stringify(resumePayload(row)),
                }),
                { now: () => nowMs },
              );
              const payload = await response.json().catch(() => ({})) as { status?: string; error?: string };
              return response.ok
                ? { ok: true, status: payload.status }
                : { ok: false, error: payload.error ?? `HTTP ${response.status}` };
            },
            sweep: () => Promise.resolve({ posts: 0, rows_failed: 0 }),
            log: () => Promise.resolve(),
          });

          // 2. Subsequent runReconcile tick while list reads are still failing claims notification_only -> 503, leaving candidate unconsumed.
          const outageTick = await runReconcile(makeReconcilePorts());
          await Promise.allSettled(waitUntilPromises);
          assertEquals(outageTick.claimed, 1);
          assertEquals(outageTick.resume_errors, 1);
          assertEquals(webhooks.length, 0);
          assertEquals(postMetadata.final_notified_at, undefined);
          assertEquals((postMetadata.legacy_notification_candidate as Record<string, unknown>).consumed, false);
          assertEquals(claimNotificationAttempts, 0);

          // 3. Manual terminal-row resume hit (index.ts:3040) during the outage also withholds notification (PRRT_kwDOTBx00c7AGRLE).
          const manualTerminalHit = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          assertEquals(manualTerminalHit.status, 200);
          const manualBody = await manualTerminalHit.json() as { status: string; notified: boolean };
          assertEquals(manualBody.status, "skipped");
          assertEquals(manualBody.notified, false);
          assertEquals(webhooks.length, 0);
          assertEquals(postMetadata.final_notified_at, undefined);
          assertEquals((postMetadata.legacy_notification_candidate as Record<string, unknown>).consumed, false);

          // 4. Once platform_posts reads recover, the next runReconcile tick claims notification_only and delivers one complete notification.
          failListReads = false;
          const recoveryTick = await runReconcile(makeReconcilePorts());
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(recoveryTick.claimed, 1);
          assertEquals(recoveryTick.resume_errors, 0);
          assertEquals(claimNotificationAttempts, 1);
          assertEquals((postMetadata.legacy_notification_candidate as Record<string, unknown>).consumed, true);
          assertEquals(typeof postMetadata.final_notified_at, "string");
          const completedHooks = webhooks.filter((w) => w.event === "post.completed");
          assertEquals(completedHooks.length, 1);
          const completedData = completedHooks[0].data as {
            platform_results_list?: Array<{ platform: string; status: string; post_url: string | null }>;
          };
          assertEquals(completedData?.platform_results_list?.length, 2);
          assertEquals(
            [...(completedData?.platform_results_list ?? [])].map((r) => `${r.platform}:${r.status}`).sort(),
            ["instagram:failed", "instagram:success"],
          );
        } finally {
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AGRLB: truncated Story-only list response omitting platformPostId withholds notification until platformPostId appears", async () => {
        const nowMs = Date.now();
        const storyRowId = "pp-story-trunc-1";
        const story1 = { id: "story-trunc-1", url: "https://www.instagram.com/stories/fixture/trunc/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        let resumeRow = makePendingRow({
          nowMs,
          pastGiveUpAtStart: true,
          pastGraceAtStart: false,
          story: story1,
        });
        let settledAlreadyTerminal = false;
        let terminalReadCallsAfterSettle = 0;
        let includeReelInList = false;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                return Response.json([resumeRow]);
              }
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                if (settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                  terminalReadCallsAfterSettle += 1;
                  return Response.json({ message: "terminal row read timeout" }, { status: 500 });
                }
                return Response.json(resumeRow);
              }
              const list: Array<Record<string, unknown>> = [
                { id: storyRowId, post_id: POST, social_account_id: ACCOUNT, platform: "instagram", status: "success", platform_post_url: story1.url, error_message: null, response_data: {} },
              ];
              if (includeReelInList) {
                list.unshift({ ...resumeRow, status: "failed", error_message: "Winner reel failed" });
              }
              return platformPostListResponse(req, list, includeReelInList ? 2 : 2);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Truncated list response test",
                status: settledAlreadyTerminal ? "completed" : "processing",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              });
            }
            if (table === "rpc/prepare_instagram_story") return Response.json(true);
            if (table === "rpc/record_published_story") return Response.json({ platform_post_id: storyRowId });
            if (table === "rpc/partner_settle_platform_post") {
              settledAlreadyTerminal = true;
              resumeRow = { ...resumeRow, status: "failed", error_message: "Winner reel failed" };
              return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
            }
            if (table === "system_logs") {
              systemLogs.push(await req.json() as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // Truncated list response (Story-only, omitting RESUME_ROW_ID) must withhold notification.
          const res = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          assertEquals(res.status, 503);
          assertEquals(webhooks.length, 0);
          assertEquals(postMetadata.final_notified_at, undefined);
          assertEquals(
            systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "unconfirmed_terminal_notification_read_degraded"),
            true,
          );

          // Once RESUME_ROW_ID appears in platform_posts list, terminal resume notifies with both Story and Reel.
          includeReelInList = true;
          const retryRes = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(retryRes.status, 200);
          const body = await retryRes.json() as { notified: boolean };
          assertEquals(body.notified, true);
          const completedHooks = webhooks.filter((w) => w.event === "post.completed");
          assertEquals(completedHooks.length, 1);
          const completedData = completedHooks[0].data as { platform_results_list?: unknown[] };
          assertEquals((completedData?.platform_results_list as unknown[]).length, 2);
        } finally {
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AGRLA: transient posts status read failure after settlement with complete readable platform_posts derives terminal status and notifies", async () => {
        const nowMs = Date.now();
        const storyRowId = "pp-story-parent-err-1";
        const story1 = { id: "story-parent-err-1", url: "https://www.instagram.com/stories/fixture/parent-err/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        let resumeRow = makePendingRow({
          nowMs,
          pastGiveUpAtStart: true,
          pastGraceAtStart: false,
          story: story1,
        });
        let settledAlreadyTerminal = false;
        let terminalReadCallsAfterSettle = 0;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                return Response.json([resumeRow]);
              }
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                if (settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                  terminalReadCallsAfterSettle += 1;
                  return Response.json({ message: "terminal row read timeout" }, { status: 500 });
                }
                return Response.json(resumeRow);
              }
              return platformPostListResponse(req, [
                { ...resumeRow, status: "failed", error_message: "Winner reel failed" },
                { id: storyRowId, post_id: POST, social_account_id: ACCOUNT, platform: "instagram", status: "success", platform_post_url: story1.url, error_message: null, response_data: {} },
              ]);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              if (url.searchParams.get("select") === "status") {
                return Response.json({ message: "transient parent status read failure" }, { status: 500 });
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Parent read failure recovery test",
                status: settledAlreadyTerminal ? "completed" : "processing",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              });
            }
            if (table === "rpc/prepare_instagram_story") return Response.json(true);
            if (table === "rpc/record_published_story") return Response.json({ platform_post_id: storyRowId });
            if (table === "rpc/partner_settle_platform_post") {
              settledAlreadyTerminal = true;
              resumeRow = { ...resumeRow, status: "failed", error_message: "Winner reel failed" };
              return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
            }
            if (table === "system_logs") return new Response(null, { status: 201 });
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          const res = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(res.status, 503);
          assertEquals(typeof postMetadata.final_notified_at, "string", "Derived parent status with complete readable rows must notify");
          const completedHooks = webhooks.filter((w) => w.event === "post.completed");
          assertEquals(completedHooks.length, 1);
          const completedData = completedHooks[0].data as { platform_results_list?: unknown[] };
          assertEquals((completedData?.platform_results_list as unknown[]).length, 2);
        } finally {
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c6_wtqW & Item 6: already_terminal and unconfirmed_terminal abandon recovery notify when post.status already rolled up (including fenced Threads image)", async () => {
        for (
          const scenario of [
            { name: "ig_reel_already_terminal", isImage: false, unconfirmed: false },
            { name: "ig_reel_unconfirmed_terminal", isImage: false, unconfirmed: true },
            { name: "threads_image_already_terminal", isImage: true, unconfirmed: false },
            { name: "threads_image_unconfirmed_terminal", isImage: true, unconfirmed: true },
          ] as const
        ) {
          const nowMs = Date.now();
          const attemptStartedAt = new Date(nowMs - 60_000).toISOString();
          const webhooks: Array<Record<string, unknown>> = [];
          const finalizeCalls: Array<Record<string, unknown>> = [];
          const claimCalls: Array<Record<string, unknown>> = [];
          const ackCalls: Array<Record<string, unknown>> = [];
          const confirmCalls: Array<Record<string, unknown>> = [];
          let terminalReadCallsAfterSettle = 0;
          let settledAlreadyTerminal = false;
          const contentFence = {
            user_id: OWNER,
            caption: "Rolled up before abandon",
            media_file_ids: ["media-1"],
            metadata: {
              selected_account_ids: [ACCOUNT],
              webhook_url: WEBHOOK_URL,
            },
            platforms: ["threads"],
            scheduled_at: null,
            publish_requested_at: null,
            source: null,
          };
          const postMetadata: Record<string, unknown> = {
            selected_account_ids: [ACCOUNT],
            webhook_url: WEBHOOK_URL,
            ...(scenario.isImage
              ? {
                final_notification_intent: {
                  status: "completed",
                  notified: false,
                  attempt_started_at: attemptStartedAt,
                  authorized_platform_post_ids: [RESUME_ROW_ID],
                  delivery_acks: {},
                },
              }
              : {}),
          };

          let resumeRow = makePendingRow({
            nowMs,
            pastGiveUpAtStart: false,
            pastGraceAtStart: false,
          });
          if (scenario.isImage) {
            resumeRow.platform = "threads";
            resumeRow.response_data.content_fence = contentFence;
            Object.assign(resumeRow.response_data.deferred as Record<string, unknown>, {
              kind: "threads",
              media_type: "IMAGE",
              attempt_started_at: attemptStartedAt,
              execution_id: "exec-rolled-up",
              execution_claimed_until: new Date(nowMs + 120_000).toISOString(),
            });
          }

          const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
          const waitUntilPromises: Promise<unknown>[] = [];
          (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
            waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
          };

          try {
            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.origin === "https://webhook.fixture.invalid") {
                webhooks.push(await req.json() as Record<string, unknown>);
                return new Response("ok", { status: 200 });
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                  const body = await req.json() as { response_data?: Record<string, unknown> };
                  if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                  return Response.json([resumeRow]);
                }
                if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                  if (scenario.unconfirmed && settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                    terminalReadCallsAfterSettle += 1;
                    return Response.json({ message: "terminal read timeout" }, { status: 500 });
                  }
                  return Response.json(resumeRow);
                }
                return platformPostListResponse(req, [{
                  ...resumeRow,
                  status: "success",
                  platform_post_url: scenario.isImage
                    ? "https://www.threads.com/@th_user/post/final"
                    : "https://www.instagram.com/reel/final/",
                }]);
              }
              if (table === "posts") {
                if (req.method === "PATCH") {
                  const body = await req.json() as { metadata?: Record<string, unknown> };
                  if (url.searchParams.get("metadata->>final_notification_sent") === "is.null" &&
                      postMetadata.final_notification_sent != null) {
                    return Response.json([]);
                  }
                  if (body.metadata) Object.assign(postMetadata, body.metadata);
                  return Response.json([{ id: POST }]);
                }
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "Rolled up before abandon",
                  status: "completed",
                  platforms: [scenario.isImage ? "threads" : "instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: postMetadata,
                  ...(scenario.isImage ? { processing_started_at: attemptStartedAt } : {}),
                });
              }
              if (table === "rpc/claim_threads_image_execution") return Response.json(true);
              if (table === "rpc/finalize_threads_image_attempt") {
                const payload = await req.json() as Record<string, unknown>;
                finalizeCalls.push(payload);
                return Response.json({
                  status: "completed",
                  stale: false,
                  notify: false,
                  authorized_platform_post_ids: [RESUME_ROW_ID],
                });
              }
              if (table === "rpc/claim_threads_image_notification") {
                const payload = await req.json() as Record<string, unknown>;
                claimCalls.push(payload);
                const intent = postMetadata.final_notification_intent as Record<string, unknown>;
                if (!intent || intent.notified === true) {
                  return Response.json({ claimed: false, status: "completed", error: "intent_unusable" });
                }
                intent.claim_id = "notif-claim-1";
                return Response.json({
                  claimed: true,
                  claim_id: "notif-claim-1",
                  status: "completed",
                  authorized_platform_post_ids: [RESUME_ROW_ID],
                  authorized_platform_post_statuses: { [RESUME_ROW_ID]: "success" },
                  delivery_acks: intent.delivery_acks ?? {},
                });
              }
              if (table === "rpc/ack_threads_image_notification_delivery") {
                const payload = await req.json() as Record<string, unknown>;
                ackCalls.push(payload);
                const intent = postMetadata.final_notification_intent as Record<string, unknown>;
                intent.delivery_acks = {
                  ...(intent.delivery_acks as Record<string, boolean> ?? {}),
                  [String(payload.p_delivery_key)]: true,
                };
                return Response.json(true);
              }
              if (table === "rpc/confirm_threads_image_notification") {
                const payload = await req.json() as Record<string, unknown>;
                confirmCalls.push(payload);
                const intent = postMetadata.final_notification_intent as Record<string, unknown>;
                intent.notified = true;
                return Response.json({ confirmed: true, status: "completed" });
              }
              if (table === "rpc/partner_settle_platform_post") {
                settledAlreadyTerminal = true;
                resumeRow = {
                  ...resumeRow,
                  status: "success",
                  platform_post_url: scenario.isImage
                    ? "https://www.threads.com/@th_user/post/final"
                    : "https://www.instagram.com/reel/final/",
                };
                return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
              }
              if (table === "system_logs") return new Response(null, { status: 201 });
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
              }),
              { now: () => nowMs },
            );
            await Promise.allSettled(waitUntilPromises);
            for (let i = 0; i < 20 && webhooks.length === 0; i++) {
              await new Promise((r) => setTimeout(r, 10));
            }

            if (scenario.unconfirmed) {
              assertEquals(res.status, 503, `${scenario.name}: unconfirmed terminal read returns 503`);
              assertEquals(terminalReadCallsAfterSettle, 3, `${scenario.name}: must exhaust 3 terminal reads`);
            } else {
              assertEquals(res.status, 200, `${scenario.name}: already_terminal returns 200`);
              const body = await res.json() as { notified: boolean; post_status: string; status: string };
              assertEquals(body.status, "success");
              assertEquals(body.post_status, "completed");
              assertEquals(body.notified, true, `${scenario.name}: must deliver unclaimed notification`);
            }
            if (scenario.isImage) {
              assertEquals(finalizeCalls.length, 1, `${scenario.name}: must finalize via managed Threads image RPC`);
              assertEquals(finalizeCalls[0].p_expected_processing_started_at, attemptStartedAt);
              assertEquals(finalizeCalls[0].p_expected_content, contentFence);
              assertEquals(claimCalls.length, 1, `${scenario.name}: must claim via managed Threads image notification RPC`);
              assertEquals(claimCalls[0].p_expected_processing_started_at, attemptStartedAt);
              assertEquals(claimCalls[0].p_expected_content, contentFence);
              assertEquals(ackCalls.length >= 1, true, `${scenario.name}: must acknowledge managed delivery`);
              assertEquals(confirmCalls.length, 1, `${scenario.name}: must confirm managed notification`);
              assertEquals(confirmCalls[0].p_expected_processing_started_at, attemptStartedAt);
              assertEquals(confirmCalls[0].p_expected_content, contentFence);
              assertEquals((postMetadata.final_notification_intent as Record<string, unknown>).notified, true);
            }
            assertEquals(
              webhooks.filter((w) => w.event === "post.completed").length,
              1,
              `${scenario.name}: must deliver unclaimed post.completed webhook even when post.status !== processing`,
            );
          } finally {
            if (previousWaitUntil) {
              (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
            } else {
              delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
            }
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AGoc6: candidate-less recovery with truncated Reel-only list omitting Story withholds notification until complete 2-row list is readable", async () => {
        const nowMs = Date.now();
        const storyRowId = "pp-story-trunc-reel-first";
        const story1 = { id: "story-trunc-reel-first", url: "https://www.instagram.com/stories/fixture/trunc-reel-first/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        let resumeRow = makePendingRow({
          nowMs,
          pastGiveUpAtStart: true,
          pastGraceAtStart: false,
          story: story1,
        });
        let settledAlreadyTerminal = false;
        let terminalReadCallsAfterSettle = 0;
        let includeStoryInList = false;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                if (!matchesPlatformPostsFilters(resumeRow, url.searchParams)) return Response.json([]);
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (body.response_data) resumeRow = { ...resumeRow, response_data: body.response_data };
                return Response.json([resumeRow]);
              }
              if (url.searchParams.get("id") === `eq.${RESUME_ROW_ID}`) {
                if (settledAlreadyTerminal && terminalReadCallsAfterSettle < 3) {
                  terminalReadCallsAfterSettle += 1;
                  return Response.json({ message: "terminal row read timeout" }, { status: 500 });
                }
                return Response.json(resumeRow);
              }
              const list: Array<Record<string, unknown>> = [
                { ...resumeRow, status: "failed", error_message: "Winner reel failed" },
              ];
              if (includeStoryInList) {
                list.unshift({
                  id: storyRowId,
                  post_id: POST,
                  social_account_id: ACCOUNT,
                  platform: "instagram",
                  status: "success",
                  platform_post_url: story1.url,
                  error_message: null,
                  response_data: {},
                });
              }
              return platformPostListResponse(req, list, 2);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Truncated Reel-only list response test",
                status: settledAlreadyTerminal ? "completed" : "processing",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              });
            }
            if (table === "rpc/prepare_instagram_story") return Response.json(true);
            if (table === "rpc/record_published_story") return Response.json({ platform_post_id: storyRowId });
            if (table === "rpc/partner_settle_platform_post") {
              settledAlreadyTerminal = true;
              resumeRow = { ...resumeRow, status: "failed", error_message: "Winner reel failed" };
              return Response.json({ platform_post_id: RESUME_ROW_ID, settled: false, reason: "already terminal" });
            }
            if (table === "system_logs") {
              systemLogs.push(await req.json() as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // Truncated Reel-only list (omitting separately recorded Story, Content-Range: 0-0/2) must withhold notification.
          const res = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          assertEquals(res.status, 503);
          assertEquals(webhooks.length, 0);
          assertEquals(postMetadata.final_notified_at, undefined);
          assertEquals(
            systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "unconfirmed_terminal_notification_read_degraded"),
            true,
          );

          // Once complete 2-row list ([storyRow, reelRow], Content-Range: 0-1/2) is readable, delivers one complete notification.
          includeStoryInList = true;
          const retryRes = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: RESUME_ROW_ID }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(retryRes.status, 200);
          const body = await retryRes.json() as { notified: boolean };
          assertEquals(body.notified, true);
          assertEquals(typeof postMetadata.final_notified_at, "string");
          const completedHooks = webhooks.filter((w) => w.event === "post.completed");
          assertEquals(completedHooks.length, 1);
          const completedData = completedHooks[0].data as {
            platform_results_list?: Array<{ platform: string; status: string }>;
          };
          assertEquals(completedData?.platform_results_list?.length, 2);
          assertEquals(
            [...(completedData?.platform_results_list ?? [])].map((r) => `${r.platform}:${r.status}`).sort(),
            ["instagram:failed", "instagram:success"],
          );
        } finally {
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AIbMj: a candidate-less terminal notification is retried by the reconciler after an exact-count truncation", async () => {
        // The clock sits well behind the worker so the retry can come due
        // without the worker looking spent to the reconciler's own resume.
        let nowMs = Date.now() - 600_000;
        const reelRowId = RESUME_ROW_ID;
        const storyRowId = "pp-story-candidate-less-1";
        const story1 = { id: "story-candidate-less-1", url: "https://www.instagram.com/stories/fixture/candidate-less/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        // The Reel row is already terminal and the Story row already exists:
        // there is no unrecorded_story, so nothing may be recorded again.
        let reelRow: Record<string, unknown> = {
          id: reelRowId,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "failed",
          platform_post_url: null,
          error_message: "Winner reel failed",
          response_data: { account_username: "fixture", account_metadata: {} },
        };
        let includeStoryInList = false;
        let recordStoryCalls = 0;
        let finalNotifiedClaims = 0;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };
        const realNow = Date.now;
        Date.now = () => nowMs;

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            // The reconciler dispatches the retry through this very function.
            if (url.pathname === "/functions/v1/process-post") return await handleProcessPostRequest(req);
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (!matchesPlatformPostsFilters(reelRow as { id: string; status: string; response_data: Record<string, unknown> }, url.searchParams)) {
                  return Response.json([]);
                }
                if (body.response_data) reelRow = { ...reelRow, response_data: body.response_data };
                return Response.json([reelRow]);
              }
              if (url.searchParams.get("id") === `eq.${reelRowId}`) return Response.json(reelRow);
              // The reconciler's discovery read carries no post filter.
              if (!url.searchParams.get("post_id")) {
                const retry = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY];
                return Response.json(retry ? [reelRow] : []);
              }
              // The outcome read: the Story row is missing until the truncation heals.
              const list: Array<Record<string, unknown>> = [];
              if (includeStoryInList) {
                list.push({
                  id: storyRowId,
                  post_id: POST,
                  social_account_id: ACCOUNT,
                  platform: "instagram",
                  status: "success",
                  platform_post_url: story1.url,
                  error_message: null,
                  response_data: {},
                });
              }
              list.push({ ...reelRow });
              return platformPostListResponse(req, list, 2);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                finalNotifiedClaims += 1;
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              // The reconciler reads the parent post by id to check it is eligible.
              if (url.searchParams.get("id")?.startsWith("in.")) {
                return Response.json([{
                  id: POST,
                  user_id: OWNER,
                  caption: "Candidate-less retry test",
                  status: "completed",
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  processing_started_at: new Date(nowMs - 120_000).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: postMetadata,
                }]);
              }
              return Response.json({
                id: POST,
                user_id: OWNER,
                caption: "Candidate-less retry test",
                status: "completed",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                processing_started_at: new Date(nowMs - 120_000).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              });
            }
            if (table === "rpc/record_published_story") {
              recordStoryCalls += 1;
              return Response.json({ platform_post_id: storyRowId });
            }
            if (table === "rpc/claim_post_completion_work") return Response.json([]);
            if (table === "rpc/sweep_stale_processing_posts") return Response.json({ posts: 0, rows_failed: 0 });
            if (table === "system_logs") {
              systemLogs.push(await req.json() as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // The first resume reads an incomplete result set (Story row omitted,
          // Content-Range: 0-0/2), so the notification is withheld and recorded
          // for a later pass.
          const res = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: reelRowId }),
            }),
            { now: () => nowMs },
          );
          await Promise.allSettled(waitUntilPromises);
          assertEquals(res.status, 503);
          assertEquals(webhooks.length, 0);
          assertEquals(postMetadata.final_notified_at, undefined);
          assertEquals(recordStoryCalls, 0, "an existing Story row must never be recorded again");
          const withheld = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown> | undefined;
          assertEquals(typeof withheld, "object", "the withheld notification must be recorded on the Reel row");
          assertEquals(typeof withheld?.first_withheld_at, "string");
          assertEquals(typeof withheld?.give_up_at, "string");
          assertEquals(withheld?.attempts, 1);

          // The reconciler finds that row by itself and dispatches it.
          includeStoryInList = true;
          nowMs += 60_001;
          const summary = await runReconcile(createReconcilePorts());
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(summary.claimed, 1, "the reconciler must discover the withheld notification on its own");
          assertEquals(summary.resume_errors, 0);
          assertEquals(finalNotifiedClaims, 1, "the notification must be claimed exactly once");
          assertEquals(typeof postMetadata.final_notified_at, "string");
          assertEquals(
            (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY],
            undefined,
            "a delivered notification must clear its retry state",
          );
          assertEquals(recordStoryCalls, 0, "an existing Story row must never be recorded again");
          const completedHooks = webhooks.filter((w) => w.event === "post.completed");
          assertEquals(completedHooks.length, 1);
          const completedData = completedHooks[0].data as {
            platform_results_list?: Array<{ platform: string; status: string }>;
          };
          assertEquals(
            [...(completedData?.platform_results_list ?? [])].map((r) => `${r.platform}:${r.status}`).sort(),
            ["instagram:failed", "instagram:success"],
          );
        } finally {
          Date.now = realNow;
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AIbMY: degraded candidate-less retry increments via runReconcile 503, keeps posts.metadata clean, and stops spinning past give_up_at", async () => {
        let nowMs = Date.now() - 600_000;
        const reelRowId = RESUME_ROW_ID;
        const storyRowId = "pp-story-candidate-less-2";
        const story1 = { id: "story-candidate-less-2", url: "https://www.instagram.com/stories/fixture/candidate-less-2/" };
        const webhooks: Array<Record<string, unknown>> = [];
        const systemLogs: Array<Record<string, unknown>> = [];
        const postMetadataPatches: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel", "story"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        let reelRow: Record<string, unknown> = {
          id: reelRowId,
          post_id: POST,
          social_account_id: ACCOUNT,
          platform: "instagram",
          status: "failed",
          platform_post_url: null,
          error_message: "Winner reel failed",
          response_data: { account_username: "fixture", account_metadata: {} },
        };
        let includeStoryInList = false;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };
        const realNow = Date.now;
        Date.now = () => nowMs;

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            if (url.pathname === "/functions/v1/process-post") return await handleProcessPostRequest(req, { now: () => nowMs });
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (!matchesPlatformPostsFilters(reelRow as { id: string; status: string; response_data: Record<string, unknown> }, url.searchParams)) {
                  return Response.json([]);
                }
                if (body.response_data) reelRow = { ...reelRow, response_data: body.response_data };
                return Response.json([reelRow]);
              }
              if (url.searchParams.get("id") === `eq.${reelRowId}`) return Response.json(reelRow);
              if (!url.searchParams.get("post_id")) {
                const retry = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY];
                return Response.json(retry ? [reelRow] : []);
              }
              const list: Array<Record<string, unknown>> = [];
              if (includeStoryInList) {
                list.push({
                  id: storyRowId,
                  post_id: POST,
                  social_account_id: ACCOUNT,
                  platform: "instagram",
                  status: "success",
                  platform_post_url: story1.url,
                  error_message: null,
                  response_data: {},
                });
              }
              list.push({ ...reelRow });
              return platformPostListResponse(req, list, 2);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) {
                  postMetadataPatches.push(structuredClone(body.metadata));
                  Object.assign(postMetadata, body.metadata);
                }
                return Response.json([{ id: POST }]);
              }
              const postRow = {
                id: POST,
                user_id: OWNER,
                caption: "Candidate-less retry bounds test",
                status: "completed",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                processing_started_at: new Date(nowMs - 120_000).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              };
              if (url.searchParams.get("id")?.startsWith("in.")) return Response.json([postRow]);
              return Response.json(postRow);
            }
            if (table === "rpc/claim_post_completion_work") return Response.json([]);
            if (table === "rpc/sweep_stale_processing_posts") return Response.json({ posts: 0, rows_failed: 0 });
            if (table === "system_logs") {
              systemLogs.push(await req.json() as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // Initial withholding writes candidate_less_notification_retry on platform_posts, not posts.metadata.
          const firstRes = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: reelRowId }),
            }),
            { now: () => nowMs },
          );
          assertEquals(firstRes.status, 503);
          assertEquals(postMetadataPatches.length, 0, "retry state must never be written to posts.metadata");
          const retry1 = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown>;
          assertEquals(retry1.attempts, 1);
          const initialFirstWithheldAt = retry1.first_withheld_at;
          const initialGiveUpAt = retry1.give_up_at;

          // Reconciler retry while list is still incomplete must count resume_errors=1 (HTTP 503) and keep bounds.
          nowMs += 60_001;
          const degradedSummary = await runReconcile(createReconcilePorts());
          assertEquals(degradedSummary.claimed, 1);
          assertEquals(degradedSummary.resume_errors, 1);
          assertEquals(postMetadataPatches.length, 0);
          const retry2 = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown>;
          assertEquals(retry2.attempts, 2);
          assertEquals(retry2.first_withheld_at, initialFirstWithheldAt);
          assertEquals(retry2.give_up_at, initialGiveUpAt);
          assertEquals(retry2.claimed_until, null);

          // Once complete list returns, reconciler delivers and posts.metadata has only known keys.
          includeStoryInList = true;
          nowMs += 60_001;
          const deliveredSummary = await runReconcile(createReconcilePorts());
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.completed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(deliveredSummary.claimed, 1);
          assertEquals(deliveredSummary.resume_errors, 0);
          assertEquals(postMetadataPatches.length, 1);
          assertEquals(Object.keys(postMetadata).sort(), [
            "final_notified_at",
            "instagram_post_type",
            "selected_account_ids",
            "webhook_url",
          ]);
          assertEquals(normalizeThreadsInternalMetadata(postMetadata), {
            instagram_post_type: ["reel", "story"],
            selected_account_ids: [ACCOUNT],
            webhook_url: WEBHOOK_URL,
          });
          assertEquals(webhooks.filter((w) => w.event === "post.completed").length, 1);

          // Expired give_up_at bounds retries: reconciler retires expired row + logs error,
          // and direct hit clears any re-seeded expired schedule + logs error too.
          includeStoryInList = false;
          delete postMetadata.final_notified_at;
          const expiredFirstWithheld = new Date(nowMs - CANDIDATE_LESS_RETRY_GIVE_UP_MS - 10_000).toISOString();
          const expiredGiveUpAt = new Date(nowMs - 10_000).toISOString();
          const expiredSchedule = {
            first_withheld_at: expiredFirstWithheld,
            give_up_at: expiredGiveUpAt,
            next_check_at: new Date(nowMs - 5_000).toISOString(),
            claimed_until: null,
            attempts: 3,
          };
          reelRow = {
            ...reelRow,
            response_data: {
              account_username: "fixture",
              account_metadata: {},
              [CANDIDATE_LESS_RETRY_KEY]: { ...expiredSchedule },
            },
          };
          const skippedExpired = await runReconcile(createReconcilePorts());
          assertEquals(skippedExpired.claimed, 0, "expired give_up_at must not be dispatched by reconciler");
          assertEquals(
            (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY],
            undefined,
            "reconciler must retire expired retry schedule",
          );
          assert(
            systemLogs.some((l) =>
              l.level === "error" &&
              l.source === "reconcile-deferred-publishes" &&
              (l.metadata as Record<string, unknown>)?.event === "candidate_less_notification_given_up"
            ),
            "reconciler retirement of expired retry must log an error",
          );

          reelRow = {
            ...reelRow,
            response_data: {
              account_username: "fixture",
              account_metadata: {},
              [CANDIDATE_LESS_RETRY_KEY]: { ...expiredSchedule },
            },
          };
          const giveUpRes = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: reelRowId }),
            }),
            { now: () => nowMs },
          );
          assertEquals(giveUpRes.status, 200);
          const giveUpBody = await giveUpRes.json() as { notified: boolean };
          assertEquals(giveUpBody.notified, false);
          assertEquals(
            (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY],
            undefined,
            "expired retry schedule must be cleared",
          );
          assert(
            systemLogs.some((l) =>
              l.level === "error" &&
              l.source === "process-post" &&
              (l.metadata as Record<string, unknown>)?.event === "candidate_less_notification_given_up"
            ),
            "expired candidate-less retry in process-post must log an error",
          );
          const afterClearSummary = await runReconcile(createReconcilePorts());
          assertEquals(afterClearSummary.claimed, 0);
        } finally {
          Date.now = realNow;
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AIbMY: post-settlement unreadable outcome in finishDeferredPost returns 503 and recovers via reconciler", async () => {
        let nowMs = Date.now() - 600_000;
        const reelRowId = RESUME_ROW_ID;
        const webhooks: Array<Record<string, unknown>> = [];
        const postMetadata: Record<string, unknown> = {
          instagram_post_type: ["reel"],
          selected_account_ids: [ACCOUNT],
          webhook_url: WEBHOOK_URL,
        };
        let reelRow: Record<string, unknown> = makePendingRow({
          nowMs,
          pastGiveUpAtStart: true,
          pastGraceAtStart: false,
          story: null,
        });
        let failOutcomeReads = false;

        const previousWaitUntil = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil;
        const waitUntilPromises: Promise<unknown>[] = [];
        (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = {
          waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p); },
        };
        const realNow = Date.now;
        Date.now = () => nowMs;

        try {
          globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (url.origin === "https://webhook.fixture.invalid") {
              webhooks.push(await req.json() as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            }
            if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
            if (url.pathname === "/functions/v1/process-post") return await handleProcessPostRequest(req, { now: () => nowMs });
            const table = url.pathname.replace("/rest/v1/", "");
            if (table === "platform_posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { response_data?: Record<string, unknown> };
                if (!matchesPlatformPostsFilters(reelRow as { id: string; status: string; response_data: Record<string, unknown> }, url.searchParams)) {
                  return Response.json([]);
                }
                if (body.response_data) reelRow = { ...reelRow, response_data: body.response_data };
                return Response.json([reelRow]);
              }
              if (url.searchParams.get("id") === `eq.${reelRowId}`) return Response.json(reelRow);
              if (!url.searchParams.get("post_id")) {
                const retry = (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY];
                return Response.json(retry ? [reelRow] : []);
              }
              if (failOutcomeReads) {
                return Response.json({ message: "transient list read timeout" }, { status: 500 });
              }
              return platformPostListResponse(req, [reelRow], 1);
            }
            if (table === "posts") {
              if (req.method === "PATCH") {
                const body = await req.json() as { metadata?: Record<string, unknown> };
                if (url.searchParams.get("metadata->>final_notified_at") === "is.null" &&
                    postMetadata.final_notified_at != null) {
                  return Response.json([]);
                }
                if (body.metadata) Object.assign(postMetadata, body.metadata);
                return Response.json([{ id: POST }]);
              }
              if (failOutcomeReads) {
                return Response.json({ message: "transient post read timeout" }, { status: 500 });
              }
              const postRow = {
                id: POST,
                user_id: OWNER,
                caption: "Post-settlement unknown outcome retry test",
                status: reelRow.status === "pending" ? "processing" : "failed",
                platforms: ["instagram"],
                created_at: new Date(nowMs).toISOString(),
                processing_started_at: new Date(nowMs - 120_000).toISOString(),
                media_file_ids: ["media-1"],
                metadata: postMetadata,
              };
              if (url.searchParams.get("id")?.startsWith("in.")) return Response.json([postRow]);
              return Response.json(postRow);
            }
            if (table === "rpc/partner_settle_platform_post") {
              const payload = await req.json() as Record<string, unknown>;
              reelRow = {
                ...reelRow,
                status: String(payload.p_status),
                error_message: String(payload.p_error_message ?? ""),
              };
              failOutcomeReads = true;
              return Response.json({ platform_post_id: reelRowId, settled: true });
            }
            if (table === "rpc/claim_post_completion_work") return Response.json([]);
            if (table === "rpc/sweep_stale_processing_posts") return Response.json({ posts: 0, rows_failed: 0 });
            if (table === "system_logs") return new Response(null, { status: 201 });
            if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
            return Response.json([]);
          };

          // First resume settles the row failed at give_up_at, then hits unreadable outcome reads.
          const settleRes = await handleProcessPostRequest(
            new Request(`${ORIGIN}/functions/v1/process-post`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
              body: JSON.stringify({ post_id: POST, resume_platform_post_id: reelRowId }),
            }),
            { now: () => nowMs },
          );
          assertEquals(settleRes.status, 503);
          assertEquals(webhooks.length, 0);
          assertEquals(typeof (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY], "object");

          // Reconciler discovers and delivers once outcome reads recover.
          failOutcomeReads = false;
          nowMs += 60_001;
          const summary = await runReconcile(createReconcilePorts());
          await Promise.allSettled(waitUntilPromises);
          for (let i = 0; i < 20 && webhooks.filter((w) => w.event === "post.failed").length === 0; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assertEquals(summary.claimed, 1);
          assertEquals(summary.resume_errors, 0);
          assertEquals(webhooks.filter((w) => w.event === "post.failed").length, 1);
        } finally {
          Date.now = realNow;
          if (previousWaitUntil) {
            (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime = { waitUntil: previousWaitUntil };
          } else {
            delete (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime;
          }
        }
      });

      await test.step("PRRT_kwDOTBx00c7AIbMY: retry persistence read/write errors keep withheld notifications fail-closed (503) and signal unpersisted retries", async () => {
        for (const mode of ["read_error", "write_error", "read_and_write_error"] as const) {
          const nowMs = Date.now() - 600_000;
          const reelRowId = RESUME_ROW_ID;
          const webhooks: Array<Record<string, unknown>> = [];
          const systemLogs: Array<Record<string, unknown>> = [];
          const postMetadata: Record<string, unknown> = {
            instagram_post_type: ["reel"],
            selected_account_ids: [ACCOUNT],
            webhook_url: WEBHOOK_URL,
          };
          let reelRow: Record<string, unknown> = {
            id: reelRowId,
            post_id: POST,
            social_account_id: ACCOUNT,
            platform: "instagram",
            status: "failed",
            platform_post_url: null,
            error_message: "Winner reel failed",
            response_data: { account_username: "fixture", account_metadata: {} },
          };
          let singleRowReads = 0;

          const realNow = Date.now;
          Date.now = () => nowMs;
          try {
            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init);
              const url = new URL(req.url);
              if (url.origin === "https://webhook.fixture.invalid") {
                webhooks.push(await req.json() as Record<string, unknown>);
                return new Response("ok", { status: 200 });
              }
              if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
              const table = url.pathname.replace("/rest/v1/", "");
              if (table === "platform_posts") {
                if (req.method === "PATCH") {
                  if (mode === "write_error" || mode === "read_and_write_error") {
                    return Response.json({ message: "retry write failed" }, { status: 500 });
                  }
                  if (!matchesPlatformPostsFilters(reelRow as { id: string; status: string; response_data: Record<string, unknown> }, url.searchParams)) {
                    return Response.json([]);
                  }
                  const patchBody = await req.json() as { response_data?: Record<string, unknown> };
                  if (patchBody.response_data) reelRow = { ...reelRow, response_data: patchBody.response_data };
                  return Response.json([reelRow]);
                }
                if (url.searchParams.get("id") === `eq.${reelRowId}`) {
                  singleRowReads += 1;
                  if ((mode === "read_error" || mode === "read_and_write_error") && singleRowReads > 1) {
                    return Response.json({ message: "retry read failed" }, { status: 500 });
                  }
                  return Response.json(reelRow);
                }
                return Response.json({ message: "outcome read failed" }, { status: 500 });
              }
              if (table === "posts") {
                return Response.json({
                  id: POST,
                  user_id: OWNER,
                  caption: "Retry persistence fail-closed test",
                  status: "failed",
                  platforms: ["instagram"],
                  created_at: new Date(nowMs).toISOString(),
                  processing_started_at: new Date(nowMs - 120_000).toISOString(),
                  media_file_ids: ["media-1"],
                  metadata: postMetadata,
                });
              }
              if (table === "system_logs") {
                systemLogs.push(await req.json() as Record<string, unknown>);
                return new Response(null, { status: 201 });
              }
              if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
              return Response.json([]);
            };

            const res = await handleProcessPostRequest(
              new Request(`${ORIGIN}/functions/v1/process-post`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
                body: JSON.stringify({ post_id: POST, resume_platform_post_id: reelRowId }),
              }),
              { now: () => nowMs },
            );
            assertEquals(res.status, 503, `${mode}: must return 503 instead of silently dropping withheld notification`);
            const body = await res.json() as { retryable_notification_unpersisted?: boolean };
            assertEquals(webhooks.length, 0);
            if (mode === "read_error") {
              assertEquals(typeof (reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY], "object");
              assertEquals(body.retryable_notification_unpersisted, undefined);
            } else {
              assertEquals((reelRow.response_data as Record<string, unknown>)[CANDIDATE_LESS_RETRY_KEY], undefined);
              assertEquals(body.retryable_notification_unpersisted, true);
              assert(
                systemLogs.some((l) =>
                  l.level === "error" &&
                  (l.metadata as Record<string, unknown>)?.event === "candidate_less_notification_retry_unpersisted"
                ),
              );
            }
          } finally {
            Date.now = realNow;
          }
        }
      });
    } finally {
      Deno.resolveDns = previousResolveDns;
    }
  });
});