import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolvePlatformCaption } from "./caption.ts";
import type { PlatformMetadata } from "./metadata.ts";

const MASTER = "Master copy";

const meta = (extra: Partial<PlatformMetadata>): PlatformMetadata => extra;

Deno.test("a platform copy wins over the master copy", () => {
  const metadata = meta({ platform_captions: { instagram: "Instagram copy" } });
  assertEquals(resolvePlatformCaption("instagram", MASTER, metadata), "Instagram copy");
});

Deno.test("every platform publishes its own copy when it has one", () => {
  const platforms = [
    "facebook",
    "instagram",
    "tiktok",
    "twitter",
    "linkedin",
    "pinterest",
    "youtube",
    "threads",
    "bluesky",
    "reddit",
  ] as const;

  for (const platform of platforms) {
    const metadata = meta({ platform_captions: { [platform]: `${platform} copy` } });
    assertEquals(
      resolvePlatformCaption(platform, MASTER, metadata),
      `${platform} copy`,
      platform,
    );
  }
});

Deno.test("a platform without a copy publishes the master copy", () => {
  assertEquals(resolvePlatformCaption("instagram", MASTER, meta({})), MASTER);
  assertEquals(resolvePlatformCaption("instagram", MASTER, null), MASTER);
  assertEquals(resolvePlatformCaption("instagram", MASTER, undefined), MASTER);
});

Deno.test("a blank, whitespace-only or wrongly typed copy is ignored", () => {
  const blank = meta({ platform_captions: { instagram: "" } });
  const whitespace = meta({ platform_captions: { instagram: "   \n  " } });
  const wronglyTyped = meta({
    platform_captions: { instagram: 42 as unknown as string },
  });

  assertEquals(resolvePlatformCaption("instagram", MASTER, blank), MASTER);
  assertEquals(resolvePlatformCaption("instagram", MASTER, whitespace), MASTER);
  assertEquals(resolvePlatformCaption("instagram", MASTER, wronglyTyped), MASTER);
});

Deno.test("a missing master copy publishes an empty caption, not the word null", () => {
  assertEquals(resolvePlatformCaption("instagram", null, meta({})), "");
  assertEquals(resolvePlatformCaption("instagram", undefined, meta({})), "");
});

Deno.test("Facebook publishes the platform copy for a feed post", () => {
  const metadata = meta({ platform_captions: { facebook: "Facebook copy" } });
  assertEquals(
    resolvePlatformCaption("facebook", MASTER, metadata, { facebookMediaKind: "feed" }),
    "Facebook copy",
  );
});

Deno.test("Facebook publishes the reel description for a reel, then the platform copy", () => {
  const both = meta({
    facebook_reel_description: "Reel description",
    platform_captions: { facebook: "Facebook copy" },
  });
  assertEquals(
    resolvePlatformCaption("facebook", MASTER, both, { facebookMediaKind: "reel" }),
    "Reel description",
  );

  const onlyPlatformCopy = meta({ platform_captions: { facebook: "Facebook copy" } });
  assertEquals(
    resolvePlatformCaption("facebook", MASTER, onlyPlatformCopy, { facebookMediaKind: "reel" }),
    "Facebook copy",
  );

  assertEquals(
    resolvePlatformCaption("facebook", MASTER, meta({}), { facebookMediaKind: "reel" }),
    MASTER,
  );
});

Deno.test("LinkedIn falls back to its legacy description, then the master copy", () => {
  assertEquals(
    resolvePlatformCaption(
      "linkedin",
      MASTER,
      meta({ linkedin_description: "LinkedIn description" }),
    ),
    "LinkedIn description",
  );
  assertEquals(
    resolvePlatformCaption(
      "linkedin",
      MASTER,
      meta({
        linkedin_description: "LinkedIn description",
        platform_captions: { linkedin: "LinkedIn copy" },
      }),
    ),
    "LinkedIn copy",
  );
  assertEquals(resolvePlatformCaption("linkedin", MASTER, meta({})), MASTER);
});

Deno.test("TikTok falls back to its title, then the master copy", () => {
  assertEquals(
    resolvePlatformCaption("tiktok", MASTER, meta({ tiktok_title: "TikTok title" })),
    "TikTok title",
  );
  assertEquals(
    resolvePlatformCaption(
      "tiktok",
      MASTER,
      meta({ tiktok_title: "TikTok title", platform_captions: { tiktok: "TikTok copy" } }),
    ),
    "TikTok copy",
  );
  assertEquals(resolvePlatformCaption("tiktok", MASTER, meta({})), MASTER);
});

Deno.test("Twitter falls back to its custom title, then the master copy", () => {
  assertEquals(
    resolvePlatformCaption("twitter", MASTER, meta({ twitter_custom_title: "Tweet title" })),
    "Tweet title",
  );
  assertEquals(
    resolvePlatformCaption(
      "twitter",
      MASTER,
      meta({
        twitter_custom_title: "Tweet title",
        platform_captions: { twitter: "Tweet copy" },
      }),
    ),
    "Tweet copy",
  );
  assertEquals(resolvePlatformCaption("twitter", MASTER, meta({})), MASTER);
});

Deno.test("YouTube falls back to its description, then the master copy", () => {
  assertEquals(
    resolvePlatformCaption("youtube", MASTER, meta({ youtube_description: "Video description" })),
    "Video description",
  );
  assertEquals(
    resolvePlatformCaption(
      "youtube",
      MASTER,
      meta({
        youtube_description: "Video description",
        platform_captions: { youtube: "Video copy" },
      }),
    ),
    "Video copy",
  );
  assertEquals(resolvePlatformCaption("youtube", MASTER, meta({})), MASTER);
});

Deno.test("Pinterest and Reddit keep their own title out of the caption", () => {
  const pinterest = meta({
    pinterest_title: "Pin title",
    platform_captions: { pinterest: "Pin copy" },
  });
  assertEquals(resolvePlatformCaption("pinterest", MASTER, pinterest), "Pin copy");

  const reddit = meta({
    reddit_title: "Post title",
    platform_captions: { reddit: "Post copy" },
  });
  assertEquals(resolvePlatformCaption("reddit", MASTER, reddit), "Post copy");

  assertEquals(
    resolvePlatformCaption("pinterest", MASTER, meta({ pinterest_title: "Pin title" })),
    MASTER,
  );
  assertEquals(
    resolvePlatformCaption("reddit", MASTER, meta({ reddit_title: "Post title" })),
    MASTER,
  );
});

Deno.test("Threads, Bluesky and Reddit publish the master copy when they have none", () => {
  assertEquals(resolvePlatformCaption("threads", MASTER, meta({})), MASTER);
  assertEquals(resolvePlatformCaption("bluesky", MASTER, meta({})), MASTER);
  assertEquals(resolvePlatformCaption("reddit", MASTER, meta({})), MASTER);
});
