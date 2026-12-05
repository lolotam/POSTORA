import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { z } from "npm:zod@4.1.12";
import { REMOTE_DELETE_PLATFORMS } from "../n8n-api/platformPostDelete.ts";
import { MEDIA_QUOTA_CODE } from "../_shared/mediaQuotaError.ts";
import { resolveTikTokPublishOptions } from "../_shared/tiktokPublishOptions.ts";
import { TOOL_POLICIES, toolAllowed, type ConnectionMode } from "./connectionMode.ts";
import type { McpAdminClient } from "./index.ts";
import { argumentScopes, NOT_YET_GRANTABLE_SCOPES, TOOL_SCOPES } from "./toolScopes.ts";
import {
  REGISTERED_TOOL_NAMES,
  TOOL_REGISTRY,
  type OutputFieldProvenance,
} from "./toolRegistry.ts";

const VALID_PROVENANCE = new Set<OutputFieldProvenance>([
  "owner_authored",
  "postora_generated",
  "third_party",
]);

// Pre-Phase-0 legacy fields on non-untrusted_read tools that can carry
// external platform values or raw provider text today (e.g. D12 in the audit).
// Fixed in Phase 1+; keeping this list explicit prevents new non-untrusted_read
// tools from declaring third_party fields undetected.
const PHASE0_LEGACY_THIRD_PARTY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  list_accounts: [
    "accounts[].platform_username",
    "accounts[].platform_user_id",
    "accounts[].avatar_url",
    "accounts[].linkedin_destinations",
  ],
  list_posts: [
    "posts[].platform_posts[].platform_post_url",
  ],
  get_post: [
    "post.platform_results[].post_id",
    "post.platform_results[].post_url",
  ],
  create_post: [
    "platform_results[].post_id",
    "platform_results[].post_url",
  ],
  upload_media: ["errors[].error"],
  get_post_analytics: ["data", "posts", "videos", "profile"],
  get_account_analytics: ["profile", "posts", "videos", "entries", "media", "metrics"],
  list_competitors: ["content"],
  generate_image: ["image_url"],
  reply_to_comment: ["platform_comment_id"],
  hide_comment: ["platform_comment_id"],
  delete_comment: ["platform_comment_id"],
  reply_to_message: ["platform_message_id", "message_id"],
  get_media: ["media.metadata"],
  retry_failed_post: ["results[].platform_post_url", "results[].error_message"],
  delete_post: ["platforms[].platform_post_id", "platforms[].reason"],
  check_account_health: ["account.platform_username", "account.last_refresh_error"],
};

const MODES: readonly ConnectionMode[] = ["full", "read", "inbox"];
const MODE_PATHS: Record<ConnectionMode, string> = {
  full: "/mcp",
  read: "/mcp/read",
  inbox: "/mcp/inbox",
};

const EXPECTED_CONFIRM_TOOLS = [
  "cancel_scheduled_post",
  "delete_comment",
  "delete_post",
  "hide_comment",
  "retry_failed_post",
].sort();

const VALID_PLATFORMS = new Set([
  "facebook",
  "instagram",
  "tiktok",
  "twitter",
  "linkedin",
  "youtube",
  "pinterest",
  "threads",
  "bluesky",
  "whatsapp",
  "reddit",
]);

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function readSnapshot(filename: string): Promise<string> {
  return Deno.readTextFile(new URL(`./__snapshots__/${filename}`, import.meta.url));
}

Deno.test("registry, TOOL_POLICIES and TOOL_SCOPES name exactly the same set of tools", () => {
  const registryNames = [...REGISTERED_TOOL_NAMES].sort();
  const policyNames = Object.keys(TOOL_POLICIES).sort();
  const scopeNames = Object.keys(TOOL_SCOPES).sort();

  assertEquals(registryNames.length, 48);
  assertEquals(registryNames, policyNames);
  assertEquals(registryNames, scopeNames);

  for (const name of REGISTERED_TOOL_NAMES) {
    assertEquals(TOOL_REGISTRY[name].name, name);
  }
});

Deno.test("TOOL_POLICIES and TOOL_SCOPES match the registry entry for every tool", () => {
  for (const entry of Object.values(TOOL_REGISTRY)) {
    assertEquals(TOOL_POLICIES[entry.name], {
      kind: entry.kind,
      annotations: entry.annotations,
    }, entry.name);

    const expectedScope = entry.scopes.length === 1
      ? entry.scopes[0]
      : [...entry.scopes];
    assertEquals(TOOL_SCOPES[entry.name], expectedScope, entry.name);
  }
});

Deno.test("every registry entry carries valid metadata, route, confirm flag, platforms and OAuth flag", () => {
  const confirmTools: string[] = [];

  for (const entry of Object.values(TOOL_REGISTRY)) {
    assertEquals(entry.description.trim().length > 0, true, entry.name);
    assertEquals(entry.scopes.length > 0, true, entry.name);
    assertEquals(entry.backend.path.startsWith("/api/v1/"), true, entry.name);
    assertEquals(entry.errorCodes.length > 0, true, entry.name);
    assertEquals(entry.gate, "none", entry.name);

    const expectedOAuth = entry.scopes.every((scope) => !NOT_YET_GRANTABLE_SCOPES.has(scope));
    assertEquals(entry.oauthAvailable, expectedOAuth, entry.name);

    const jsonSchema = z.toJSONSchema(entry.inputSchema) as {
      properties?: Record<string, unknown>;
    };
    const hasConfirmProperty = Boolean(
      jsonSchema.properties && Object.hasOwn(jsonSchema.properties, "confirm"),
    );
    assertEquals(entry.requiresConfirm, hasConfirmProperty, entry.name);
    if (entry.requiresConfirm) {
      confirmTools.push(entry.name);
    }

    if (Array.isArray(entry.platforms)) {
      assertEquals(entry.platforms.length > 0, true, entry.name);
      for (const platform of entry.platforms) {
        assertEquals(VALID_PLATFORMS.has(platform), true, `${entry.name}: ${platform}`);
      }
    } else {
      assertEquals(
        entry.platforms === "all" || entry.platforms === "platform_independent",
        true,
        entry.name,
      );
    }
  }

  assertEquals(confirmTools.sort(), EXPECTED_CONFIRM_TOOLS);
});

Deno.test("z.toJSONSchema of every tool input schema per mode matches committed snapshots", async () => {
  for (const mode of MODES) {
    const actualSchemas: Record<string, unknown> = {};
    for (const entry of Object.values(TOOL_REGISTRY)) {
      if (!toolAllowed(mode, entry.name)) continue;
      actualSchemas[entry.name] = z.toJSONSchema(entry.inputSchema);
    }

    const actualJson = `${JSON.stringify(actualSchemas, null, 2)}\n`;
    const expectedJson = normalizeLineEndings(await readSnapshot(`tools.${mode}.json`));
    assertEquals(actualJson, expectedJson, `tools.${mode}.json snapshot mismatch`);
  }
});

Deno.test("every tool declares valid outputProvenance and blocks unallowlisted third_party fields outside untrusted_read", () => {
  for (const entry of Object.values(TOOL_REGISTRY)) {
    const entries = Object.entries(entry.outputProvenance);
    assertEquals(entries.length > 0, true, `${entry.name}: empty outputProvenance`);

    const declaredThirdParty: string[] = [];
    for (const [fieldPath, provenance] of entries) {
      assertEquals(fieldPath.trim().length > 0, true, entry.name);
      assertEquals(
        VALID_PROVENANCE.has(provenance),
        true,
        `${entry.name}: invalid provenance ${provenance} for ${fieldPath}`,
      );
      if (provenance === "third_party") {
        declaredThirdParty.push(fieldPath);
      }
    }

    if (entry.kind === "untrusted_read") {
      assertEquals(
        declaredThirdParty.length > 0,
        true,
        `${entry.name}: untrusted_read tool must declare at least one third_party field`,
      );
    } else {
      const legacyExpected = [...(PHASE0_LEGACY_THIRD_PARTY_FIELDS[entry.name] ?? [])].sort();
      assertEquals(
        declaredThirdParty.sort(),
        legacyExpected,
        `${entry.name} (${entry.kind}): third_party fields mismatch`,
      );
    }
  }

  for (const toolName of Object.keys(PHASE0_LEGACY_THIRD_PARTY_FIELDS)) {
    assertEquals(
      Object.hasOwn(TOOL_REGISTRY, toolName),
      true,
      `Unknown tool in PHASE0_LEGACY_THIRD_PARTY_FIELDS: ${toolName}`,
    );
  }
});

Deno.test("conditionalScopes matches argumentScopes across all tools", () => {
  assertEquals(TOOL_REGISTRY.create_post.conditionalScopes, [
    { scope: "webhooks:manage", when: "webhook_url" },
  ]);
  assertEquals(TOOL_REGISTRY.register_webhook.conditionalScopes, [
    { scope: "messages:read", when: "events", whenEventPrefixes: ["message.", "*"] },
    { scope: "comments:read", when: "events", whenEventPrefixes: ["comment.", "threads.mention.", "*"] },
  ]);

  for (const name of REGISTERED_TOOL_NAMES) {
    if (name === "create_post") {
      assertEquals(argumentScopes(name, { webhook_url: "https://example.com/hook" }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: "   " }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: ["https://example.com"] }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: { url: "x" } }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: "" }), []);
      assertEquals(argumentScopes(name, { webhook_url: null }), []);
      assertEquals(argumentScopes(name, { webhook_url: false }), []);
      assertEquals(argumentScopes(name, { webhook_url: 0 }), []);
      assertEquals(argumentScopes(name, {}), []);
      assertEquals(argumentScopes(name, null), []);
    } else if (name === "register_webhook") {
      assertEquals(argumentScopes(name, { events: ["post.completed"] }), []);
      assertEquals(argumentScopes(name, { events: ["message.whatsapp"] }), ["messages:read"]);
      assertEquals(argumentScopes(name, { events: ["comment.instagram"] }), ["comments:read"]);
      assertEquals(argumentScopes(name, { events: ["threads.mention.created"] }), ["comments:read"]);
      assertEquals(argumentScopes(name, { events: ["*"] }), ["messages:read", "comments:read"]);
      assertEquals(argumentScopes(name, {}), []);
    } else {
      assertEquals(argumentScopes(name, { webhook_url: "https://example.com/hook", events: ["*"] }), [], name);
    }
  }
});

Deno.test("delete_post deletePlatforms matches REMOTE_DELETE_PLATFORMS and excludes Instagram/TikTok", () => {
  const registeredDelete: readonly string[] = TOOL_REGISTRY.delete_post.deletePlatforms ?? [];
  assertEquals(registeredDelete.length > 0, true);
  assertEquals([...registeredDelete].sort(), [...REMOTE_DELETE_PLATFORMS].sort());
  assertEquals(registeredDelete.includes("instagram"), false);
  assertEquals(registeredDelete.includes("tiktok"), false);

  const publishable = new Set<string>(TOOL_REGISTRY.delete_post.platforms);
  for (const platform of registeredDelete) {
    assertEquals(publishable.has(platform), true, platform);
  }
});

const LEGACY_YOUTUBE_ERROR_CODES = new Set([
  "youtube_caption_not_supported",
  "youtube_declaration_required",
  "youtube_composio_dispatch_unavailable",
]);

const UPPER_SNAKE_RE = /^[A-Z][A-Z0-9_]*$/;

Deno.test("documented errorCodes are well-formed, unique per tool, and exclude raw Postgres lock details", () => {
  const deleteCodes: readonly string[] = TOOL_REGISTRY.delete_post.errorCodes;
  assertEquals(deleteCodes.includes(MEDIA_QUOTA_CODE), false);
  for (const quotaTool of ["create_post", "upload_media", "generate_image"] as const) {
    const quotaCodes: readonly string[] = TOOL_REGISTRY[quotaTool].errorCodes;
    assertEquals(quotaCodes.includes(MEDIA_QUOTA_CODE), true, quotaTool);
    assertEquals(quotaCodes.includes("DAILY_MEDIA_QUOTA_EXCEEDED"), false, quotaTool);
  }

  for (const lockTool of ["delete_post", "cancel_scheduled_post", "reschedule_post"] as const) {
    const lockCodes: readonly string[] = TOOL_REGISTRY[lockTool].errorCodes;
    assertEquals(lockCodes.includes("POST_LOCKED"), true, lockTool);
    assertEquals(lockCodes.includes("TIKTOK_REVIEW_POST_LOCKED"), false, lockTool);
  }

  for (const entry of Object.values(TOOL_REGISTRY)) {
    const seen = new Set<string>();
    for (const code of entry.errorCodes) {
      assertEquals(code.length > 0, true, `${entry.name}: empty error code`);
      assertEquals(
        UPPER_SNAKE_RE.test(code) || LEGACY_YOUTUBE_ERROR_CODES.has(code),
        true,
        `${entry.name}: invalid error code format '${code}'`,
      );
      assertEquals(seen.has(code), false, `${entry.name}: duplicate error code '${code}'`);
      seen.add(code);
    }
  }
});

let cachedIndexModule: typeof import("./index.ts") | null = null;
async function loadMcpIndexModule(): Promise<typeof import("./index.ts")> {
  if (cachedIndexModule) return cachedIndexModule;
  const originalServe = Deno.serve;
  const originalEnvGet = Deno.env.get;
  (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) => {
    if (key === "SUPABASE_URL") return "http://127.0.0.1:54321";
    if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-role";
    return undefined;
  };
  Deno.serve = ((_handler: (req: Request) => Response | Promise<Response>) => {
    return {} as Deno.HttpServer;
  }) as typeof Deno.serve;
  try {
    cachedIndexModule = await import("./index.ts");
    return cachedIndexModule;
  } finally {
    Deno.serve = originalServe;
    (Deno.env as { get: typeof originalEnvGet }).get = originalEnvGet;
  }
}

Deno.test("createMcpApp validates SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY eagerly when no admin is injected", async () => {
  const { createMcpApp } = await loadMcpIndexModule();
  const originalEnvGet = Deno.env.get;

  try {
    (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) =>
      key === "SUPABASE_SERVICE_ROLE_KEY" ? "test-service-role" : undefined;
    assertThrows(() => createMcpApp(), Error, "supabaseUrl is required");

    (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) =>
      key === "SUPABASE_URL" ? "http://127.0.0.1:54321" : undefined;
    assertThrows(() => createMcpApp(), Error, "supabaseKey is required");
  } finally {
    (Deno.env as { get: typeof originalEnvGet }).get = originalEnvGet;
  }
});

Deno.test("tools/list output through StreamableHttpTransport is byte-identical to pre-refactor fixtures for all three endpoints", async () => {
  const { createMcpApp } = await loadMcpIndexModule();

  const fakeAdmin = {
    from: (table: string) => {
      assertEquals(table, "profiles");
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: "00000000-0000-0000-0000-000000000001" },
              error: null,
            }),
          }),
        }),
      };
    },
  } as unknown as McpAdminClient;

  const app = createMcpApp({
    admin: fakeAdmin,
    supabaseUrl: "http://127.0.0.1:54321",
    apiOrigin: "https://api.postora.cloud",
    appOrigin: "https://postora.cloud",
  });

  for (const mode of MODES) {
    const path = MODE_PATHS[mode];
    const req = new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json",
        "x-api-key": "postora-test-key",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await app.fetch(req);
    assertEquals(res.status, 200, `${path} returned ${res.status}`);
    const actualBody = await res.text();
    const expectedBody = await readSnapshot(`tools-list.${mode}.json`);
    assertEquals(actualBody, expectedBody, `tools/list byte mismatch for ${path}`);
  }
});

// Exact platform option -> persisted publisher metadata key mapping (Round 1 item 7 + Codex r4788873482).
// Any platform-prefixed option added to TOOL_REGISTRY.create_post MUST map to a publisher-read key.
const CREATE_POST_PUBLISHER_READ_MAP: Record<string, string> = {
  instagram_post_type: "instagram_post_type",
  instagram_media_type: "instagram_post_type",
  instagram_share_to_story: "instagram_share_to_story",
  instagram_share_to_feed: "instagram_share_to_feed",
  instagram_collaborators: "instagram_collaborator",
  instagram_location_id: "instagram_location_id",
  instagram_alt_text: "instagram_alt_text",
  instagram_first_comment: "instagram_first_comment",
  instagram_audio_name: "instagram_audio_name",
  instagram_cover_url: "instagram_cover_url",
  instagram_cover_thumbnail_offset: "instagram_cover_thumbnail_offset",
  instagram_disable_comments: "instagram_disable_comments",
  facebook_post_type: "facebook_post_type",
  facebook_media_type: "facebook_post_type",
  facebook_location_id: "facebook_location_id",
  facebook_location: "facebook_location_id",
  facebook_first_comment: "facebook_first_comment",
  facebook_link: "facebook_link",
  facebook_share_to_story: "facebook_share_to_story",
  facebook_reel_description: "facebook_reel_description",
  facebook_reel_collaborator: "facebook_reel_collaborator",
  youtube_title: "youtube_title",
  youtube_description: "youtube_description",
  youtube_privacy: "youtube_visibility",
  youtube_tags: "youtube_tags",
  youtube_video_type: "youtube_video_type",
  youtube_category: "youtube_category",
  youtube_allow_embedding: "youtube_allow_embedding",
  youtube_public_stats_viewable: "youtube_public_stats_viewable",
  youtube_made_for_kids: "youtube_made_for_kids",
  youtube_contains_synthetic_media: "youtube_contains_synthetic_media",
  youtube_has_paid_product_placement: "youtube_has_paid_product_placement",
  youtube_notify_subscribers: "youtube_notify_subscribers",
  youtube_default_language: "youtube_video_language",
  youtube_default_audio_language: "youtube_audio_language",
  youtube_license: "youtube_license",
  youtube_allowed_countries: "youtube_allowed_countries",
  youtube_blocked_countries: "youtube_blocked_countries",
  youtube_first_comment: "youtube_first_comment",
  youtube_thumbnail: "youtube_thumbnail_url",
  youtube_recording_date: "youtube_recording_date",
  youtube_publish_at: "youtube_publish_at",
  youtube_playlist_id: "youtube_playlist_id",
  tiktok_privacy: "tiktok_privacy_level",
  tiktok_privacy_level: "tiktok_privacy_level",
  tiktok_allow_comments: "tiktok_allow_comment",
  tiktok_allow_comment: "tiktok_allow_comment",
  tiktok_disable_comment: "tiktok_allow_comment",
  tiktok_allow_duet: "tiktok_allow_duet",
  tiktok_disable_duet: "tiktok_allow_duet",
  tiktok_allow_stitch: "tiktok_allow_stitch",
  tiktok_disable_stitch: "tiktok_allow_stitch",
  tiktok_disclose_content: "tiktok_disclose_content",
  tiktok_disclosure_content: "tiktok_disclose_content",
  tiktok_your_brand: "tiktok_your_brand",
  tiktok_brand_organic_toggle: "tiktok_your_brand",
  tiktok_branded_content: "tiktok_branded_content",
  tiktok_brand_content: "tiktok_branded_content",
  tiktok_brand_content_toggle: "tiktok_branded_content",
  tiktok_ai_generated: "tiktok_ai_generated",
  tiktok_title: "tiktok_title",
  pinterest_board_id: "pinterest_board_id",
  pinterest_title: "pinterest_title",
  pinterest_link: "pinterest_link",
  pinterest_alt_text: "pinterest_alt_text",
  pinterest_note: "pinterest_note",
  linkedin_page_id: "linkedin_page_id",
  linkedin_article_url: "linkedin_article_link",
  linkedin_visibility: "linkedin_visibility",
  linkedin_destinations: "linkedin_destinations",
  twitter_reply_to_tweet_id: "twitter_reply_to_tweet_id",
  twitter_quote_tweet_id: "twitter_quote_tweet_url",
  twitter_reply_settings: "twitter_reply_settings",
  twitter_for_super_followers_only: "twitter_for_super_followers_only",
  twitter_tagged_user_ids: "twitter_tagged_user_ids",
  twitter_exclude_reply_user_ids: "twitter_exclude_reply_user_ids",
  twitter_place_id: "twitter_place_id",
  twitter_dm_deep_link: "twitter_dm_deep_link",
  twitter_custom_title: "twitter_custom_title",
  twitter_thread_mode: "twitter_thread_mode",
  twitter_poll_enabled: "twitter_poll_enabled",
  twitter_poll_options: "twitter_poll_options",
  twitter_poll_duration: "twitter_poll_duration",
  reddit_subreddit: "reddit_subreddit",
  reddit_title: "reddit_title",
  reddit_post_type: "reddit_post_type",
  reddit_link_url: "reddit_link_url",
  reddit_spoiler: "reddit_spoiler",
  reddit_nsfw: "reddit_nsfw",
  reddit_send_replies: "reddit_send_replies",
  reddit_flair: "reddit_flair",
  threads_reply_control: "threads_reply_control",
  threads_location_id: "threads_location_id",
  threads_first_comment: "threads_first_comment",
  threads_cross_share_to_ig: "threads_cross_share_to_ig",
  threads_cross_share_to_ig_dark_mode: "threads_cross_share_to_ig_dark_mode",
  bluesky_alt_text: "bluesky_alt_text",
  bluesky_language: "bluesky_language",
  bluesky_embed_link: "bluesky_embed_link",
  bluesky_content_warning: "bluesky_content_warning",
  bluesky_adult_content: "bluesky_adult_content",
  bluesky_reply_control: "bluesky_reply_control",
};

const PLATFORM_OPTION_PREFIXES = [
  "instagram_",
  "facebook_",
  "youtube_",
  "tiktok_",
  "pinterest_",
  "linkedin_",
  "twitter_",
  "reddit_",
  "threads_",
  "bluesky_",
];

Deno.test("create_post schema declares only platform options persisted and read by process-post", () => {
  const schema = z.toJSONSchema(TOOL_REGISTRY.create_post.inputSchema) as {
    properties?: Record<string, unknown>;
  };
  const props = Object.keys(schema.properties ?? {});
  const platformProps = props.filter((key) => PLATFORM_OPTION_PREFIXES.some((prefix) => key.startsWith(prefix)));
  for (const key of platformProps) {
    assertEquals(
      Object.hasOwn(CREATE_POST_PUBLISHER_READ_MAP, key),
      true,
      `create_post declares platform option "${key}" that is not mapped to any process-post reader`,
    );
    const targetKey = CREATE_POST_PUBLISHER_READ_MAP[key];
    assertEquals(typeof targetKey === "string" && targetKey.trim().length > 0, true, `Empty publisher key for ${key}`);
  }
  assertEquals(platformProps.sort(), Object.keys(CREATE_POST_PUBLISHER_READ_MAP).sort());

  // Behavioral check: exercise TikTok option normalization for every declared tiktok_* input
  // key and prove each maps into the canonical metadata key referenced by process-post.
  const sampleTikTokInputs: Array<[string, unknown, string]> = [
    ["tiktok_privacy", "PUBLIC_TO_EVERYONE", "tiktok_privacy_level"],
    ["tiktok_privacy_level", "MUTUAL_FOLLOW_FRIENDS", "tiktok_privacy_level"],
    ["tiktok_allow_comments", false, "tiktok_allow_comment"],
    ["tiktok_allow_comment", false, "tiktok_allow_comment"],
    ["tiktok_disable_comment", true, "tiktok_allow_comment"],
    ["tiktok_allow_duet", false, "tiktok_allow_duet"],
    ["tiktok_disable_duet", true, "tiktok_allow_duet"],
    ["tiktok_allow_stitch", false, "tiktok_allow_stitch"],
    ["tiktok_disable_stitch", true, "tiktok_allow_stitch"],
    ["tiktok_disclose_content", true, "tiktok_disclose_content"],
    ["tiktok_disclosure_content", true, "tiktok_disclose_content"],
    ["tiktok_your_brand", true, "tiktok_your_brand"],
    ["tiktok_brand_organic_toggle", true, "tiktok_your_brand"],
    ["tiktok_branded_content", true, "tiktok_branded_content"],
    ["tiktok_brand_content", true, "tiktok_branded_content"],
    ["tiktok_brand_content_toggle", true, "tiktok_branded_content"],
    ["tiktok_ai_generated", true, "tiktok_ai_generated"],
    ["tiktok_title", "Caption override", "tiktok_title"],
  ];
  const declaredTikTokProps = platformProps.filter((key) => key.startsWith("tiktok_")).sort();
  assertEquals(sampleTikTokInputs.map(([k]) => k).sort(), declaredTikTokProps);
  for (const [inputKey, val, expectedMetaKey] of sampleTikTokInputs) {
    assertEquals(CREATE_POST_PUBLISHER_READ_MAP[inputKey], expectedMetaKey);
    const payload: Record<string, unknown> = { [inputKey]: val };
    if (inputKey === "tiktok_disclose_content" || inputKey === "tiktok_disclosure_content") {
      payload.tiktok_your_brand = true;
    }
    if (
      inputKey === "tiktok_branded_content" ||
      inputKey === "tiktok_brand_content" ||
      inputKey === "tiktok_brand_content_toggle"
    ) {
      payload.tiktok_privacy = "PUBLIC_TO_EVERYONE";
    }
    const res = resolveTikTokPublishOptions(payload);
    assertEquals(res.ok, true, `Failed normalizing ${inputKey}`);
    if (res.ok) {
      assertEquals(
        Object.hasOwn(res.value.metadata, expectedMetaKey),
        true,
        `${inputKey} did not populate canonical metadata key ${expectedMetaKey}`,
      );
    }
  }

  // Schema alignment checks for single-surface Facebook alias, rejected multi-surface combination, and Threads followers reply control.
  const fbMultiRes = TOOL_REGISTRY.create_post.inputSchema.safeParse({
    platforms: ["facebook"],
    caption: "FB",
    facebook_media_type: ["FEED", "REELS"],
  });
  assertEquals(fbMultiRes.success, false);
  const fbSingleArrayRes = TOOL_REGISTRY.create_post.inputSchema.safeParse({
    platforms: ["facebook"],
    caption: "FB",
    facebook_media_type: ["FEED"],
  });
  assertEquals(fbSingleArrayRes.success, true);
  const threadsFollowersRes = TOOL_REGISTRY.create_post.inputSchema.safeParse({
    platforms: ["threads"],
    caption: "Threads",
    threads_reply_control: "followers",
  });
  assertEquals(threadsFollowersRes.success, true);
});
