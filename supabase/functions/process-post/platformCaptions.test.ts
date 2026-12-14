/**
 * Every platform publishes the copy that was written for it.
 *
 * The post carries one master copy and, optionally, one copy per platform in
 * `metadata.platform_captions`. This suite drives the real publishers of
 * `process-post` against a synthetic provider boundary and asserts that the
 * copy the creator wrote for a platform is the copy that reaches the provider
 * — including the Instagram retry guard, which looks for the published text.
 *
 * Only the provider HTTP boundary is synthetic. No network is allowed.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { PlatformMetadata } from "../_shared/platforms/metadata.ts";

// The module registers its handler when it is imported, so the registration is
// captured instead of opened.
const previousServe = Deno.serve;
Deno.serve = ((registered: (request: Request) => Response | Promise<Response>) => ({
  finished: Promise.resolve(),
  shutdown: () => Promise.resolve(),
})) as unknown as typeof Deno.serve;
const processPost = await import("./index.ts");
Deno.serve = previousServe;

const MASTER = "Master copy";
const OWNER = "f1000000-0000-4000-8000-000000000001";
const POST = "f3000000-0000-4000-8000-000000000001";

interface Recorded {
  url: string;
  method: string;
  body: Record<string, string> | null;
  raw: string;
}

/**
 * A provider boundary that records every request and answers with the fixture
 * the publisher of the platform under test expects.
 */
function installProvider(
  answer: (recorded: Recorded) => Response,
): { recorded: Recorded[]; restore: () => void } {
  const previousFetch = globalThis.fetch;
  const recorded: Recorded[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const raw = request.method === "GET" ? "" : await request.clone().text();
    let body: Record<string, string> | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        body = Object.fromEntries(
          Object.entries(parsed).map(([key, value]) => [key, String(value)]),
        );
      } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
    }
    const entry: Recorded = { url: request.url, method: request.method, body, raw };
    recorded.push(entry);
    return answer(entry);
  };
  return {
    recorded,
    restore: () => {
      globalThis.fetch = previousFetch;
    },
  };
}

/** The publishers never read the database for a caption, so the client is a stub. */
const supabase = {
  from: () => ({
    select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }),
    insert: () => ({ select: () => Promise.resolve({ data: null, error: null }) }),
    update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
  }),
  rpc: () => Promise.resolve({ data: null, error: null }),
} as unknown as Parameters<typeof processPost.postToInstagram>[4];

const account = (platform: string, platformUserId: string) => ({
  id: "f2000000-0000-4000-8000-000000000001",
  platform,
  platform_user_id: platformUserId,
  platform_username: "fixture",
  access_token: "fixture-token",
  refresh_token: null,
  account_metadata: {},
});

const post = (platform: string, metadata: PlatformMetadata, caption: string = MASTER) => ({
  id: POST,
  user_id: OWNER,
  caption,
  platforms: [platform],
  media_file_ids: [],
  created_at: new Date().toISOString(),
  metadata,
});


/** The media file row the Instagram publisher reads its shape from. */
function instagramMediaFiles() {
  return [{
    id: "media-1",
    file_path: "https://media-fixture.invalid/photo.jpg",
    file_type: "image",
    mime_type: "image/jpeg",
  }] as unknown as Parameters<typeof processPost.postToInstagram>[3];
}

/** The copy the creator wrote for the platform, next to the master copy. */
const withPlatformCopy = (platform: string, copy: string): PlatformMetadata => ({
  platform_captions: { [platform]: copy },
});

Deno.test("Bluesky publishes the copy written for Bluesky, and parses its facets from it", async () => {
  const copy = "Bluesky copy #tag";
  const provider = installProvider(() => Response.json({ uri: "at://did/app.bsky.feed.post/1", cid: "cid" }));
  try {
    await processPost.postToBluesky(
      account("bluesky", "did:plc:fixture"),
      post("bluesky", withPlatformCopy("bluesky", copy)),
      [],
      supabase,
    );
  } finally {
    provider.restore();
  }

  const create = provider.recorded.find((entry) => entry.url.includes("com.atproto.repo.createRecord"));
  assert(create, "Bluesky must create the post record");
  const record = JSON.parse(create.raw) as { record: { text: string; facets?: unknown[] } };
  assertEquals(record.record.text, copy);
  // The facets are parsed from the copy that is published, not from the master copy.
  assertEquals(record.record.facets?.length, 1);
  const facet = record.record.facets?.[0] as { features: Array<{ tag?: string }> };
  assertEquals(facet.features[0].tag, "tag");
});

Deno.test("LinkedIn publishes the copy written for LinkedIn", async () => {
  const copy = "LinkedIn copy";
  const provider = installProvider(() => Response.json({ id: "urn:li:share:1" }));
  try {
    await processPost.postToLinkedIn(
      account("linkedin", "person-1"),
      post("linkedin", withPlatformCopy("linkedin", copy)),
      [],
    );
  } finally {
    provider.restore();
  }

  const publish = provider.recorded.find((entry) => entry.url.includes("/v2/ugcPosts"));
  assert(publish, "LinkedIn must publish the post");
  const body = JSON.parse(publish.raw) as {
    specificContent: Record<string, { shareCommentary: { text: string } }>;
  };
  assertEquals(
    body.specificContent["com.linkedin.ugc.ShareContent"].shareCommentary.text,
    copy,
  );
});

Deno.test("Facebook publishes the copy written for Facebook on its feed", async () => {
  const copy = "Facebook copy";
  const provider = installProvider(() => Response.json({ id: "page-1_post-1" }));
  try {
    await processPost.postToFacebook(
      account("facebook", "page-1"),
      post("facebook", withPlatformCopy("facebook", copy)),
      [],
      [],
    );
  } finally {
    provider.restore();
  }

  const feed = provider.recorded.find((entry) => entry.url.includes("/feed"));
  assert(feed, "Facebook must publish to the feed");
  const body = JSON.parse(feed.raw) as { message: string };
  assertEquals(body.message, copy);
});

Deno.test("Threads publishes the copy written for Threads, before the 500 character cut", async () => {
  const copy = "Threads copy";
  const provider = installProvider((entry) => {
    if (entry.method === "GET") {
      return Response.json({ status: "FINISHED", permalink: "https://www.threads.net/@fixture/post/abc" });
    }
    return entry.url.includes("threads_publish")
      ? Response.json({ id: "thread-1" })
      : Response.json({ id: "container-1" });
  });
  try {
    await processPost.postToThreads(
      account("threads", "threads-user"),
      post("threads", withPlatformCopy("threads", copy)),
      [],
    );
  } finally {
    provider.restore();
  }

  const container = provider.recorded.find((entry) =>
    entry.method === "POST" &&
    entry.url.includes("graph.threads.net") &&
    !entry.url.includes("threads_publish")
  );
  assert(container, "Threads must create the text container");
  // The Threads container carries its copy as a query parameter.
  assertEquals(new URL(container.url).searchParams.get("text"), copy);
});

Deno.test("Pinterest publishes the copy written for Pinterest as the pin description", async () => {
  const copy = "Pinterest copy";
  const provider = installProvider((entry) =>
    entry.method === "GET"
      ? Response.json({ items: [{ id: "board-1" }] })
      : Response.json({ id: "pin-1" })
  );
  try {
    await processPost.postToPinterest(
      account("pinterest", "pinterest-user"),
      post("pinterest", withPlatformCopy("pinterest", copy)),
      ["https://media-fixture.invalid/pin.jpg"],
      supabase,
    );
  } finally {
    provider.restore();
  }

  const pin = provider.recorded.find((entry) => entry.url.includes("/v5/pins"));
  assert(pin, "Pinterest must create the pin");
  const body = JSON.parse(pin.raw) as { description: string; title: string };
  assertEquals(body.description, copy);
  // The Pin Title stays its own field, so it is not the copy of the platform.
  assertEquals(body.title, copy);
});

Deno.test("Pinterest keeps the dedicated Pin Title out of the pin description", async () => {
  const provider = installProvider((entry) =>
    entry.method === "GET"
      ? Response.json({ items: [{ id: "board-1" }] })
      : Response.json({ id: "pin-1" })
  );
  try {
    await processPost.postToPinterest(
      account("pinterest", "pinterest-user"),
      post("pinterest", { pinterest_title: "Pin title" }),
      ["https://media-fixture.invalid/pin.jpg"],
      supabase,
    );
  } finally {
    provider.restore();
  }

  const pin = provider.recorded.find((entry) => entry.url.includes("/v5/pins"));
  assert(pin, "Pinterest must create the pin");
  const body = JSON.parse(pin.raw) as { description: string; title: string };
  assertEquals(body.title, "Pin title");
  assertEquals(body.description, MASTER);
});

Deno.test("Reddit publishes the copy written for Reddit as the body of the self post", async () => {
  const copy = "Reddit copy";
  const provider = installProvider(() =>
    Response.json({ json: { errors: [], data: { url: "https://reddit.com/r/fixture/comments/abc", name: "t3_abc" } } })
  );
  try {
    await processPost.postToReddit(
      account("reddit", "reddit-user"),
      post("reddit", { ...withPlatformCopy("reddit", copy), reddit_subreddit: "fixture" }),
      [],
    );
  } finally {
    provider.restore();
  }

  const submit = provider.recorded.find((entry) => entry.url.includes("/api/submit"));
  assert(submit, "Reddit must submit the post");
  const params = new URLSearchParams(submit.raw);
  assertEquals(params.get("text"), copy);
  // The Post Title stays its own field, so it is not the copy of the platform.
  assertEquals(params.get("title"), copy);
});

Deno.test("Reddit keeps the dedicated Post Title out of the body", async () => {
  const provider = installProvider(() =>
    Response.json({ json: { errors: [], data: { url: "https://reddit.com/r/fixture/comments/abc", name: "t3_abc" } } })
  );
  try {
    await processPost.postToReddit(
      account("reddit", "reddit-user"),
      post("reddit", { reddit_title: "Post title", reddit_subreddit: "fixture" }),
      [],
    );
  } finally {
    provider.restore();
  }

  const submit = provider.recorded.find((entry) => entry.url.includes("/api/submit"));
  assert(submit, "Reddit must submit the post");
  const params = new URLSearchParams(submit.raw);
  assertEquals(params.get("title"), "Post title");
  assertEquals(params.get("text"), MASTER);
});

Deno.test("Instagram publishes the copy written for Instagram", async () => {
  const copy = "Instagram copy";
  const provider = installProvider((entry) => {
    if (entry.method === "GET") {
      return Response.json({ status_code: "FINISHED", permalink: "https://www.instagram.com/p/fixture/" });
    }
    if (entry.url.includes("/media_publish")) return Response.json({ id: "media-1" });
    if (entry.url.includes("/media")) return Response.json({ id: "container-1" });
    return Response.json({});
  });
  try {
    await processPost.postToInstagram(
      account("instagram", "ig-user"),
      post("instagram", withPlatformCopy("instagram", copy)),
      ["https://media-fixture.invalid/photo.jpg"],
      instagramMediaFiles(),
      supabase,
    );
  } finally {
    provider.restore();
  }

  const container = provider.recorded.find((entry) =>
    entry.method === "POST" && entry.url.includes("/media") && !entry.url.includes("/media_publish")
  );
  assert(container, "Instagram must create the container");
  const body = JSON.parse(container.raw) as { caption: string };
  assertEquals(body.caption, copy);
});

Deno.test("the Instagram retry guard looks for the copy that was published", async () => {
  const copy = "Instagram copy";
  // The account already shows the post, with the copy the creator wrote for
  // Instagram. A retry must record it instead of posting it again.
  const alreadyLive = installProvider(() =>
    Response.json({
      data: [{
        id: "live-1",
        media_type: "IMAGE",
        caption: copy,
        timestamp: new Date().toISOString(),
        permalink: "https://www.instagram.com/p/live/",
      }],
    })
  );
  try {
    await processPost.postToInstagram(
      account("instagram", "ig-user"),
      post("instagram", withPlatformCopy("instagram", copy)),
      ["https://media-fixture.invalid/photo.jpg"],
      instagramMediaFiles(),
      supabase,
      undefined,
      undefined,
      { storyRecorded: false, recordedMediaIds: async () => new Set<string>() },
    );
  } finally {
    alreadyLive.restore();
  }

  assertEquals(
    alreadyLive.recorded.filter((entry) => entry.method === "POST" && entry.url.includes("/media")),
    [],
    "A retry must not create a container when the copy is already live",
  );

  // The account shows a post with the master copy. That is not what this post
  // published, so the retry must publish its own copy again.
  const otherCopy = installProvider((entry) => {
    if (entry.method === "GET") {
      if (entry.url.includes("status_code")) {
        return Response.json({ status_code: "FINISHED", permalink: "https://www.instagram.com/p/fixture/" });
      }
      return Response.json({
        data: [{
          id: "live-2",
          media_type: "IMAGE",
          caption: MASTER,
          timestamp: new Date().toISOString(),
          permalink: "https://www.instagram.com/p/other/",
        }],
      });
    }
    if (entry.url.includes("/media_publish")) return Response.json({ id: "media-1" });
    if (entry.url.includes("/media")) return Response.json({ id: "container-1" });
    return Response.json({});
  });
  try {
    await processPost.postToInstagram(
      account("instagram", "ig-user"),
      post("instagram", withPlatformCopy("instagram", copy)),
      ["https://media-fixture.invalid/photo.jpg"],
      instagramMediaFiles(),
      supabase,
      undefined,
      undefined,
      { storyRecorded: false, recordedMediaIds: async () => new Set<string>() },
    );
  } finally {
    otherCopy.restore();
  }

  const container = otherCopy.recorded.find((entry) =>
    entry.method === "POST" && entry.url.includes("/media") && !entry.url.includes("/media_publish")
  );
  assert(container, "A retry whose live copy differs must publish again");
  const body = JSON.parse(container.raw) as { caption: string };
  assertEquals(body.caption, copy);
});

