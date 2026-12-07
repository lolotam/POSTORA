import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { discoveryCacheKey, discoveryMedia, discoveryProfile, InstagramDiscoveryError, parseDiscoveryPlatform, resolveDiscoveryAuthority, scrapeInstagramOfficial, scrapeInstagramOwn } from "./instagramDiscovery.ts";

const OWNER = "8a000000-0000-4000-8000-000000000001";
const ACCOUNT = "8a000000-0000-4000-8000-000000000002";
const CREDENTIAL = "8a000000-0000-4000-8000-000000000003";
const ACCOUNT_ROW = { id: ACCOUNT, user_id: OWNER, platform: "instagram", platform_user_id: "77001", platform_username: "owner", access_token: "synthetic-page-token", is_active: true, ig_auth_type: "facebook_business" };
const capability = (overrides: Record<string, unknown> = {}) => ({ social_account_id: ACCOUNT, capability_present: true, login_kind: "page_linked",
  permission_read_state: "ok", scopes_authoritative: true, granted_scopes: ["instagram_manage_insights"], scopes_read_at: "2026-11-01T00:00:00Z",
  last_read_failed_at: null, last_read_error_code: null, credential_generation: 4, credential_updated_at: null,
  generation_reason: null, reconnected_at: null, has_protected_credential: true, updated_at: null, ...overrides });
const credential = (overrides: Record<string, unknown> = {}) => ({ found: true, social_account_id: ACCOUNT, platform: "instagram", credential_id: CREDENTIAL,
  credential_kind: "facebook_user", token: "synthetic-user-token", token_expires_at: null, revision: 3, capability_generation: 4, connection_version: 2, ...overrides });
const media = (id = "1", overrides: Record<string, unknown> = {}) => ({ id, timestamp: "2026-11-01T00:00:00Z", media_type: "VIDEO", media_product_type: "FEED", like_count: 0, comments_count: 0, view_count: 0, ...overrides });
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

Deno.test("official discovery uses bounded cursor grammar, deduplicates media and preserves FEED video and unavailable counts", async () => {
  const urls: URL[] = [];
  const report = await scrapeInstagramOfficial({ username: "target", viewerIgUserId: "77001", accessToken: "synthetic-user-token", maxPosts: 26,
    fetchFn: ((url) => {
      urls.push(new URL(String(url)));
      return Promise.resolve(json({ business_discovery: { id: "target", username: "target", followers_count: 0, media_count: 26,
        media: urls.length === 1 ? { data: Array.from({ length: 25 }, (_, index) => media(String(index))), paging: { cursors: { after: "page_2" }, next: "https://untrusted.invalid/?token=never" } } :
          { data: [media("0"), media("25", { like_count: -1, view_count: undefined })] } } }));
    }) as typeof fetch });
  assertEquals(urls.length, 2);
  const fields = urls[1].searchParams.get("fields")!;
  assertStringIncludes(fields, "business_discovery.username(target)");
  assertStringIncludes(fields, "media.limit(25).after(page_2)");
  assertStringIncludes(fields, "view_count");
  assertEquals(fields.includes("video_view_count"), false);
  assertEquals(urls.every((url) => url.hostname === "graph.facebook.com"), true);
  assertEquals(report.posts.length, 26);
  assertEquals(report.posts[0].mediaType, "VIDEO");
  assertEquals(report.posts[0].engagementScore, 0);
  assertEquals(report.posts[25].likesCount, null);
  assertEquals(report.posts[25].videoViewCount, null);
  assertEquals(report.posts[25].engagementScore, null);
  assertEquals(report.profile.source, "official");
  assertEquals(report.profile.followersCount, 0);
});

Deno.test("discovery refuses malformed grammar, cursor loops and provider bodies without exposing provider text", async (test) => {
  for (const scenario of ["handle", "loop", "token", "insufficient_data_10", "insufficient_data_200"] as const) await test.step(scenario, async () => {
    let requests = 0;
    const error = await assertRejects(() => scrapeInstagramOfficial({ username: scenario === "handle" ? "target){token}" : "target",
      viewerIgUserId: "77001", accessToken: "synthetic-user-token", maxPosts: 75,
      fetchFn: (() => { requests++;
        return Promise.resolve(scenario.startsWith("insufficient_data") ? json({ error: { code: scenario.endsWith("200") ? 200 : 10, message: "Insufficient viewers for this target" } }, 400) :
          scenario === "token" ? json({ error: { code: 190, message: "synthetic-user-token" } }, 400) :
          json({ business_discovery: { id: "target", media: { data: [media(String(requests))], paging: { cursors: { after: "repeated" } } } } }));
      }) as typeof fetch }), InstagramDiscoveryError);
    assertEquals(error.message.includes("synthetic-user-token"), false);
    if (scenario === "token") assertEquals(error.code, "IG_RECONNECT_REQUIRED");
    if (scenario.startsWith("insufficient_data")) assertEquals(error.code, "DISCOVERY_PROVIDER_UNAVAILABLE");
    assertEquals(requests, scenario === "handle" ? 0 : scenario === "loop" ? 2 : 1);
  });
});

Deno.test("an image and a carousel are scored on their interactions, not on a view count they never have", () => {
  // Meta reports no view count for an image, so requiring views there scored
  // every image and carousel as unknown and ranked them behind the videos.
  const image = discoveryMedia(media("image", { media_type: "IMAGE", view_count: undefined, like_count: 120, comments_count: 15 }));
  assertEquals(image.mediaType, "IMAGE");
  assertEquals(image.videoViewCount, null);
  assertEquals(image.engagementScore, 150);

  const carousel = discoveryMedia(media("carousel", { media_type: "CAROUSEL_ALBUM", view_count: undefined, like_count: 40, comments_count: 5 }));
  assertEquals(carousel.mediaType, "CAROUSEL");
  assertEquals(carousel.engagementScore, 50);

  // A video or reel still needs its views, and a missing or negative interaction
  // count still leaves the score unknown.
  assertEquals(discoveryMedia(media("video", { view_count: undefined })).engagementScore, null);
  assertEquals(discoveryMedia(media("reel", { media_product_type: "REELS", view_count: undefined })).engagementScore, null);
  assertEquals(discoveryMedia(media("image", { media_type: "IMAGE", view_count: undefined, like_count: undefined })).engagementScore, null);
  assertEquals(discoveryMedia(media("image", { media_type: "IMAGE", view_count: undefined, comments_count: undefined })).engagementScore, null);
  assertEquals(discoveryMedia(media("image", { media_type: "IMAGE", view_count: undefined, like_count: -1, comments_count: 5 })).engagementScore, null);
  assertEquals(discoveryMedia(media("carousel", { media_type: "CAROUSEL_ALBUM", view_count: undefined, like_count: 10, comments_count: -1 })).engagementScore, null);
  assertEquals(discoveryMedia(media("video", { like_count: 100, comments_count: 10, view_count: 200 })).engagementScore, 140);
  assertEquals(discoveryMedia(media("reel", { media_product_type: "REELS", like_count: 100, comments_count: 10, view_count: 200 })).engagementScore, 140);
});

Deno.test("own-account source and FEED video survive the direct transport with missing views remaining null", async () => {
  const report = await scrapeInstagramOwn({ username: "owner", igUserId: "77001", accessToken: "synthetic-direct-token", maxPosts: 25,
    fetchFn: ((url) => Promise.resolve(new URL(String(url)).pathname.endsWith("/media") ? json({ data: [media("1", { view_count: undefined })] }) : json({ id: "77001", username: "owner", followers_count: 0 }))) as typeof fetch });
  assertEquals(report.source, "graph_own");
  assertEquals(report.profile.followersCount, 0);
  assertEquals(report.profile.followingCount, null);
  assertEquals(report.posts[0].mediaType, "VIDEO");
  assertEquals(report.posts[0].videoViewCount, null);
  assertEquals(report.posts[0].engagementScore, null);
  assertEquals(discoveryMedia(media("reel", { media_product_type: "REELS" })).mediaType, "REEL");
});

Deno.test("discovery classifies throttling independently of HTTP success and provider text", async (test) => {
  for (const scenario of ["http429", "http429cancelerror", "code4", "code17", "code32", "code613", "code80001", "code80002", "usage80"] as const) {
    await test.step(scenario, async () => {
      let bodyCancelled = false;
      const response = scenario.startsWith("http429") ? new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("upstream throttle")); },
        cancel() { bodyCancelled = true; if (scenario === "http429cancelerror") throw new Error("synthetic cancellation failure"); },
      }), { status: 429 }) :
        scenario === "usage80" ? json({ business_discovery: { id: "target", media: { data: [] } } }) :
          json({ error: { code: Number(scenario.slice(4)), message: "synthetic-provider-secret" } }, 400);
      if (scenario === "usage80") response.headers.set("x-app-usage", JSON.stringify({ call_count: 80 }));
      const error = await assertRejects(() => scrapeInstagramOfficial({ username: "target", viewerIgUserId: "77001",
        accessToken: "synthetic", maxPosts: 25, fetchFn: (() => Promise.resolve(response)) as typeof fetch }), InstagramDiscoveryError);
      assertEquals(error.code, "DISCOVERY_RATE_LIMITED");
      assertEquals(error.status, 429);
      assertEquals(error.message.includes("synthetic-provider-secret"), false);
      if (scenario.startsWith("http429")) assertEquals(bodyCancelled, true);
    });
  }
});

Deno.test("profile counts preserve measured safe integers and make invalid counts unavailable", () => {
  for (const count of [0, Number.MAX_SAFE_INTEGER, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, null, undefined, "2"]) {
    const profile = discoveryProfile({ id: "target", followers_count: count, follows_count: count, media_count: count }, "target", "official");
    const expected = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
    assertEquals([profile.followersCount, profile.followingCount, profile.postsCount], [expected, expected, expected]);
  }
});

Deno.test("malformed shared provider rows become sanitized discovery errors", async () => {
  const error = await assertRejects(() => scrapeInstagramOfficial({ username: "target", viewerIgUserId: "77001",
    accessToken: "synthetic", maxPosts: 25, fetchFn: (() => Promise.resolve(json({ business_discovery: {
      id: "target", media: { data: [{ id: "synthetic-provider-secret" }] },
    } }))) as typeof fetch }), InstagramDiscoveryError);
  assertEquals(error.code, "DISCOVERY_PROVIDER_UNAVAILABLE");
  assertEquals(error.status, 502);
  assertEquals(error.message.includes("synthetic-provider-secret"), false);
});

Deno.test("duplicate-only pages follow valid cursors but cannot claim completion beyond the accepted page budget", async (test) => {
  for (const source of ["official", "graph_own"] as const) for (const capped of [false, true]) {
    await test.step(`${source}:${capped ? "capped" : "exhausted"}`, async () => {
      let mediaRequests = 0;
      const fetchFn = ((url) => {
        if (source === "graph_own" && !new URL(String(url)).pathname.endsWith("/media")) return Promise.resolve(json({ id: "77001", username: "owner" }));
        mediaRequests++;
        const connection = { data: [media(mediaRequests === 3 ? "2" : "1")],
          ...(mediaRequests < 3 ? { paging: { cursors: { after: `page_${mediaRequests + 1}` } } } : {}) };
        return Promise.resolve(json(source === "official" ? { business_discovery: { id: "target", media: connection } } : connection));
      }) as typeof fetch;
      const capture = () => source === "official"
        ? scrapeInstagramOfficial({ username: "target", viewerIgUserId: "77001", accessToken: "synthetic", maxPosts: capped ? 26 : 75, fetchFn })
        : scrapeInstagramOwn({ username: "owner", igUserId: "77001", accessToken: "synthetic", maxPosts: capped ? 26 : 75, fetchFn });
      if (capped) {
        const error = await assertRejects(capture, InstagramDiscoveryError);
        assertEquals(error.code, "DISCOVERY_PROVIDER_UNAVAILABLE");
        assertEquals(mediaRequests, 2);
      } else {
        const report = await capture();
        assertEquals(report.posts.map((post) => post.id), ["1", "2"]);
        assertEquals(mediaRequests, 3);
      }
    });
  }
});

Deno.test("official and own transports reject malformed optional profile text instead of serializing unknown values", async (test) => {
  const malformedFields = [
    { name: {} }, { username: [] }, { biography: 1 }, { profile_picture_url: true }, { website: {} },
    { name: "a".repeat(256) }, { biography: "bad\u0000text" },
  ];
  for (const source of ["official", "graph_own"] as const) for (const [index, fields] of malformedFields.entries()) {
    await test.step(`${source}:${index}`, async () => {
      const profile = { id: "77001", username: "owner", media: { data: [] }, ...fields };
      const fetchFn = (() => Promise.resolve(json(source === "official" ? { business_discovery: profile } :
        { ...profile, data: [] }))) as typeof fetch;
      const error = await assertRejects(() => source === "official"
        ? scrapeInstagramOfficial({ username: "owner", viewerIgUserId: "77001", accessToken: "synthetic", maxPosts: 25, fetchFn })
        : scrapeInstagramOwn({ username: "owner", igUserId: "77001", accessToken: "synthetic", maxPosts: 25, fetchFn }), InstagramDiscoveryError);
      assertEquals(error.code, "DISCOVERY_PROVIDER_UNAVAILABLE");
      assertEquals(error.status, 502);
    });
  }
});

Deno.test("protected discovery never substitutes the Page token and scopes cache by owner and authority revision", async () => {
  const resolved = await resolveDiscoveryAuthority({ accounts: [{ ...ACCOUNT_ROW, access_token: "" }], userId: OWNER, username: "target",
    rpc: (name) => Promise.resolve({ data: name.includes("capability") ? capability() : credential(), error: null }) });
  assertEquals(resolved.authority?.token, "synthetic-user-token");
  const original = await discoveryCacheKey(OWNER, "target", resolved.cacheIdentity);
  assertEquals(original.includes("token"), false);
  assertEquals(original === await discoveryCacheKey("other-owner", "target", resolved.cacheIdentity), false);
  assertEquals(original === await discoveryCacheKey(OWNER, "target", `${resolved.cacheIdentity}:reconnected`), false);
  const absent = await resolveDiscoveryAuthority({ accounts: [ACCOUNT_ROW], userId: OWNER, username: "target",
    rpc: (name) => Promise.resolve({ data: name.includes("capability") ? capability() : credential({ found: false, credential_id: null, token: null, revision: null }), error: null }) });
  assertEquals(absent.authority, null);
  await assertRejects(() => resolveDiscoveryAuthority({ accounts: [ACCOUNT_ROW], userId: OWNER, username: "target",
    rpc: (name) => Promise.resolve({ data: name.includes("capability") ? capability() : credential({ capability_generation: 3 }), error: null }) }), InstagramDiscoveryError);
});

Deno.test("a newer missing or expired credential cannot hide a usable protected sibling", async (test) => {
  const newer = "8a000000-0000-4000-8000-000000000004";
  for (const unavailable of ["missing", "expired"] as const) await test.step(unavailable, async () => {
    const resolved = await resolveDiscoveryAuthority({ userId: OWNER, username: "target",
      accounts: [{ ...ACCOUNT_ROW, connected_at: "2026-11-01T00:00:00Z" },
        { ...ACCOUNT_ROW, id: newer, platform_user_id: "77002", connected_at: "2026-11-02T00:00:00Z" }],
      rpc: (name, args) => {
        const accountId = String(args.p_social_account_id);
        const binding = accountId === newer
          ? unavailable === "missing" ? credential({ found: false, social_account_id: newer,
              credential_id: null, credential_kind: null, token: null, revision: null, capability_generation: null, connection_version: null })
            : credential({ social_account_id: newer, credential_id: "8a000000-0000-4000-8000-000000000005", token_expires_at: "2020-01-01T00:00:00Z" })
          : credential();
        return Promise.resolve({ data: name.includes("capability") ? capability({ social_account_id: accountId }) : binding, error: null });
      } });
    assertEquals(resolved.authority?.account.id, ACCOUNT);
    assertEquals(resolved.authority?.token, "synthetic-user-token");
    assertEquals(resolved.refusalCode, null);
  });
});

Deno.test("a direct-login account does not falsely establish missing Business Discovery permission", async () => {
  const resolved = await resolveDiscoveryAuthority({ userId: OWNER, username: "target",
    accounts: [{ ...ACCOUNT_ROW, ig_auth_type: "business_login" }],
    rpc: () => Promise.resolve({ data: capability({ login_kind: "direct", granted_scopes: ["instagram_business_basic"] }), error: null }) });
  assertEquals(resolved.authority, null);
  // The owner IS connected, so the refusal names the step that is actually
  // missing: the official Meta competitor data reads through
  // `business_discovery`, which a direct login cannot reach.
  assertEquals(resolved.refusalCode, "IG_PAGE_LINK_REQUIRED");
});

Deno.test("an explicitly credentialless capability cannot hide a usable protected sibling", async () => {
  const newer = "8a000000-0000-4000-8000-000000000004";
  const resolved = await resolveDiscoveryAuthority({ userId: OWNER, username: "target",
    accounts: [{ ...ACCOUNT_ROW, connected_at: "2026-11-01T00:00:00Z" },
      { ...ACCOUNT_ROW, id: newer, connected_at: "2026-11-02T00:00:00Z" }],
    rpc: (name, args) => {
      const accountId = String(args.p_social_account_id);
      return Promise.resolve({ data: name.includes("capability")
        ? capability({ social_account_id: accountId, has_protected_credential: accountId !== newer })
        : accountId === newer ? credential({ found: false, social_account_id: newer, credential_id: null,
            credential_kind: null, token: null, revision: null, capability_generation: null, connection_version: null }) : credential(), error: null });
    } });
  assertEquals(resolved.authority?.account.id, ACCOUNT);
  assertEquals(resolved.refusalCode, null);
});

Deno.test("resolveDiscoveryAuthority reads capabilities with bounded parallelism, validates ownership upfront, and includes graph_own account identity in cacheIdentity", async () => {
  let inflight = 0;
  let maxInflight = 0;
  const rows = Array.from({ length: 6 }, (_, index) => ({
    ...ACCOUNT_ROW,
    id: `8a000000-0000-4000-8000-00000000001${index}`,
    platform_username: `owner_${index}`,
    ig_auth_type: "business_login",
  }));
  const resolved = await resolveDiscoveryAuthority({
    userId: OWNER,
    username: "owner_3",
    accounts: rows,
    rpc: async (_name, args) => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inflight--;
      return {
        data: capability({
          social_account_id: String(args.p_social_account_id),
          login_kind: "direct",
          granted_scopes: ["instagram_business_basic"],
        }),
        error: null,
      };
    },
  });
  assertEquals(maxInflight, 4);
  assertEquals(resolved.authority?.source, "graph_own");
  assertEquals(resolved.authority?.account.id, rows[3].id);
  assertEquals(resolved.cacheIdentity.endsWith(`:graph_own:${rows[3].id}`), true);

  let rpcCalls = 0;
  await assertRejects(
    () =>
      resolveDiscoveryAuthority({
        userId: OWNER,
        username: "owner_0",
        accounts: [rows[0], { ...rows[1], user_id: "8a000000-0000-4000-8000-000000000999" }],
        rpc: () => {
          rpcCalls++;
          return Promise.resolve({ data: capability(), error: null });
        },
      }),
    InstagramDiscoveryError,
  );
  assertEquals(rpcCalls, 0);
});

Deno.test("registered discovery handler retains source and null cells through cache and history, then refuses denied scopes", async () => {
  const originalFetch = globalThis.fetch;
  const originalServe = Deno.serve;
  const environment = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "APIFY_API_TOKEN", "FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET"].map((name) => [name, Deno.env.get(name)] as const);
  let handler: (request: Request) => Promise<Response>;
  let cache: Record<string, unknown> | null = null;
  const history: Record<string, unknown>[] = [];
  let denied = false;
  let providerCalls = 0;
  let apifyCalls = 0;
  let authorityReads = 0;
  let apifySetting: unknown = false;
  let maxPostsSetting = 1;
  let providerFailure: "malformed" | "rate" | null = null;
  let facebookSecondPageTimesOut = true;
  let customGraphHandler: ((url: URL) => Response) | null = null;
  const throttleWrites: Record<string, unknown>[] = [];
  try {
    Deno.env.set("SUPABASE_URL", "http://127.0.0.1:61999");
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "synthetic-discovery-service-key");
    Deno.env.set("APIFY_API_TOKEN", "synthetic-apify-token");
    Deno.env.set("FACEBOOK_APP_ID", "synthetic-fb-app");
    Deno.env.set("FACEBOOK_APP_SECRET", "synthetic-fb-secret");
    Deno.serve = ((registered: typeof handler) => { handler = registered; return {}; }) as typeof Deno.serve;
    globalThis.fetch = (async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "graph.facebook.com" && url.searchParams.get("access_token") === "synthetic-fb-app|synthetic-fb-secret") {
        if (url.pathname.endsWith("/video_reels")) return json({ data: [] });
        if (!url.pathname.endsWith("/posts")) return json({ id: "777", name: "Synthetic Page", username: "fbtarget" });
        if (url.searchParams.has("after")) throw new DOMException("Signal timed out.", "TimeoutError");
        return json({ data: [{ id: "777_1", message: "post" }],
          ...(facebookSecondPageTimesOut ? { paging: { cursors: { after: "page_2" }, next: "https://graph.facebook.com/next" } } : {}) });
      }
      if (url.hostname === "graph.facebook.com") {
        providerCalls++;
        assertEquals(url.searchParams.get("access_token"), "synthetic-user-token");
        if (customGraphHandler) return customGraphHandler(url);
        if (providerFailure === "rate") return json({ error: { code: 4 } }, 400);
        return json({ business_discovery: { id: "target", username: "target", media: { data: providerFailure === "malformed" ? [{}] :
          [media("1", { like_count: undefined, view_count: undefined }), media("2", { like_count: undefined, view_count: undefined })] } } });
      }
      if (url.hostname === "api.apify.com") {
        apifyCalls++;
        return json([{ id: "apify-1", shortCode: "synthetic", type: "Image", timestamp: "2026-11-01T00:00:00Z" }]);
      }
      assertEquals(url.origin, "http://127.0.0.1:61999");
      if (url.pathname === "/auth/v1/user") return json({ id: OWNER });
      const table = url.pathname.split("/").at(-1);
      if (table === "read_meta_analytics_provider_throttle") return json(null);
      if (table === "record_instagram_provider_throttle_http") {
        const write = await request.json();
        throttleWrites.push(write);
        return json({ bucket_key: write.p_bucket_key, throttled_until: write.p_throttled_until });
      }
      if (table === "read_instagram_account_capability") {
        authorityReads++;
        return json(capability(denied ? { granted_scopes: [], updated_at: "2026-11-02T00:00:00Z" } : {}));
      }
      if (table === "read_facebook_user_account_credential") return json(credential());
      if (table === "social_accounts") return json([ACCOUNT_ROW]);
      if (table === "app_settings") return json(url.searchParams.get("key")?.includes("ttl") ? { value: 60 } :
        [{ key: "brand_scrape_max_posts", value: maxPostsSetting }, ...(apifySetting === undefined ? [] : [{ key: "apify_enabled", value: apifySetting }])]);
      if (table === "brand_scrape_cache") {
        if (request.method === "GET") return json(cache && url.searchParams.get("cache_key") === `eq.${cache.cache_key}` ? cache : null);
        cache = await request.json(); return json(null);
      }
      if (table === "brand_scrape_sessions") { history.push(await request.json()); return json(null); }
      if (table === "system_logs" || table === "profiles") return json(null);
      throw new Error(`Unexpected synthetic database route ${table}`);
    }) as typeof fetch;
    const { resolveMaxPosts } = await import("./index.ts");
    const request = (platform = "instagram", username = "target", offset?: number) => new Request("http://127.0.0.1:61999/functions/v1/brand-scrape", {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-caller", "Content-Type": "application/json" },
      body: JSON.stringify({ platform, username, ...(offset !== undefined ? { offset } : {}) }),
    });
    const invalidHandle = await handler!(request("instagram", "tar@get"));
    assertEquals(invalidHandle.status, 400);
    assertEquals(authorityReads, 0);
    assertEquals(providerCalls, 0);
    for (const cached of [false, true]) {
      const response = await handler!(request("instagram", cached ? "target" : " @@TARGET "));
      assertEquals(response.status, 200);
      const payload = await response.json();
      assertEquals(payload.source, "official");
      assertEquals(payload.profile.source, "official");
      assertEquals(payload.posts[0].likesCount, null);
      assertEquals(payload.posts[0].engagementScore, null);
      assertEquals(payload.fromCache === true, cached);
    }
    assertEquals(providerCalls, 1);
    assertEquals(history.length, 2);
    for (const session of history) assertEquals((session.profile_data as Record<string, unknown>).source, "official");
    maxPostsSetting = 2;
    const expanded = await handler!(request());
    assertEquals(expanded.status, 200);
    assertEquals((await expanded.json()).totalPosts, 2);
    assertEquals(providerCalls, 2);
    cache = null;
    providerFailure = "malformed";
    apifySetting = true;
    const recovered = await handler!(request());
    assertEquals(recovered.status, 200);
    assertEquals((await recovered.json()).source, "apify");
    assertEquals(apifyCalls, 1);
    cache = null;
    providerFailure = "rate";
    const throttled = await handler!(request());
    assertEquals(throttled.status, 429);
    assertEquals((await throttled.json()).error_code, "DISCOVERY_RATE_LIMITED");
    assertEquals(throttleWrites.length, 1);
    assertEquals(Date.parse(String(throttleWrites[0].p_throttled_until)) > Date.now(), true);
    assertEquals(apifyCalls, 1);
    providerFailure = null;
    denied = true;
    for (const setting of [false, undefined, "malformed", '"true"']) {
      apifySetting = setting;
      const refused = await handler!(request());
      assertEquals(refused.status, 409);
      assertEquals((await refused.json()).error_code, "IG_INSIGHTS_SCOPE_MISSING");
    }
    assertEquals(providerCalls, 4);
    assertEquals(apifyCalls, 1);
    apifySetting = true;
    const fallback = await handler!(request());
    assertEquals(fallback.status, 200);
    const fallbackPayload = await fallback.json();
    assertEquals(fallbackPayload.source, "apify");
    assertEquals(fallbackPayload.profile.source, "apify");
    assertEquals(fallbackPayload.warning.code, "IG_INSIGHTS_SCOPE_MISSING");
    assertEquals(fallbackPayload.posts[0].likesCount, null);
    assertEquals(apifyCalls, 2);
    const readsBeforeThreads = authorityReads;
    const threads = await handler!(request("threads"));
    assertEquals(threads.status, 200);
    assertEquals((await threads.json()).reason, "deprecated_endpoint");
    assertEquals(authorityReads, readsBeforeThreads);
    assertEquals(apifyCalls, 2);
    denied = false;
    apifySetting = false;
    for (const [setting, expectedPosts] of [[0.5, 1], [1.5, 1], [0, 2]] as const) {
      cache = null;
      maxPostsSetting = setting;
      const response = await handler!(request());
      assertEquals(response.status, 200);
      assertEquals((await response.json()).posts.length, expectedPosts);
    }
    // PR #373 review: a Facebook read that stopped early was cached under the
    // Page's shared key and served to every caller until it expired.
    cache = null;
    const partial = await handler!(request("facebook", "fbtarget"));
    assertEquals(partial.status, 200);
    assertEquals((await partial.json()).totalPosts, 1);
    assertEquals(cache, null);
    facebookSecondPageTimesOut = false;
    const complete = await handler!(request("facebook", "fbtarget"));
    assertEquals(complete.status, 200);
    assertEquals((cache as Record<string, unknown> | null)?.cache_key, "facebook:fbtarget");

    // >10-post mixed-media scrape (maxPosts = 26) returns all 26 posts on
    // initial offset = 0 (not capped at 10), includes follows_count, scores
    // IMAGE/CAROUSEL on interactions while keeping unviewed VIDEO/REEL and
    // missing/negative interaction rows null, and paginates via offset > 0.
    cache = null;
    maxPostsSetting = 26;
    const mixedPage1 = [
      ...Array.from({ length: 10 }, (_, i) => media(`m-${String(i).padStart(2, "0")}`, {
        media_type: "IMAGE", media_product_type: "FEED", view_count: undefined, like_count: 100 + i * 10, comments_count: 5,
      })),
      ...Array.from({ length: 6 }, (_, i) => media(`m-${String(10 + i).padStart(2, "0")}`, {
        media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", view_count: undefined, like_count: 50 + i * 5, comments_count: 2,
      })),
      ...Array.from({ length: 3 }, (_, i) => media(`m-${String(16 + i).padStart(2, "0")}`, {
        media_type: "VIDEO", media_product_type: "REELS", like_count: 10, comments_count: 5, view_count: 100 + i * 100,
      })),
      media("m-19", { media_type: "VIDEO", media_product_type: "REELS", like_count: 500, comments_count: 50, view_count: undefined }),
      media("m-20", { media_type: "VIDEO", media_product_type: "REELS", like_count: 450, comments_count: 45, view_count: undefined }),
      media("m-21", { media_type: "VIDEO", media_product_type: "FEED", like_count: 400, comments_count: 40, view_count: undefined }),
      media("m-22", { media_type: "VIDEO", media_product_type: "FEED", like_count: 350, comments_count: 35, view_count: undefined }),
      media("m-23", { media_type: "IMAGE", media_product_type: "FEED", view_count: undefined, like_count: undefined, comments_count: 20 }),
      media("m-24", { media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", view_count: undefined, like_count: 90, comments_count: -1 }),
    ];
    const mixedPage2 = [
      media("m-25", { media_type: "VIDEO", media_product_type: "FEED", like_count: 80, comments_count: 10, view_count: 2000 }),
    ];
    customGraphHandler = (url) => {
      const fields = url.searchParams.get("fields") ?? "";
      assertStringIncludes(fields.slice(0, fields.indexOf("media.limit(")), "follows_count");
      return json({
        business_discovery: {
          id: "target",
          username: "target",
          followers_count: 5000,
          follows_count: 321,
          media_count: 26,
          media: fields.includes("after(page_2_mixed)")
            ? { data: mixedPage2 }
            : { data: mixedPage1, paging: { cursors: { after: "page_2_mixed" } } },
        },
      });
    };

    const twentySixRes = await handler!(request("instagram", "target", 0));
    assertEquals(twentySixRes.status, 200);
    const twentySixPayload = await twentySixRes.json();
    assertEquals(twentySixPayload.profile.followingCount, 321);
    assertEquals(twentySixPayload.posts.length, 26);
    assertEquals(twentySixPayload.totalPosts, 26);
    assertEquals(twentySixPayload.hasMore, false);
    assertEquals(twentySixPayload.fromCache, undefined);
    const byId = new Map((twentySixPayload.posts as Array<Record<string, unknown>>).map((p) => [p.id, p]));
    assertEquals(twentySixPayload.posts[0].id, "m-25");
    assertEquals(byId.get("m-25")?.engagementScore, 300);
    assertEquals(byId.get("m-09")?.mediaType, "IMAGE");
    assertEquals(byId.get("m-09")?.engagementScore, 200);
    assertEquals(byId.get("m-15")?.mediaType, "CAROUSEL");
    assertEquals(byId.get("m-15")?.engagementScore, 79);
    assertEquals(byId.get("m-18")?.mediaType, "REEL");
    assertEquals(byId.get("m-18")?.engagementScore, 50);
    for (const nullId of ["m-19", "m-20", "m-21", "m-22", "m-23", "m-24"]) {
      assertEquals(byId.get(nullId)?.engagementScore, null, nullId);
    }
    assertEquals(twentySixPayload.posts.slice(20).map((p: { id: string }) => p.id), ["m-19", "m-20", "m-21", "m-22", "m-23", "m-24"]);

    const offsetTenRes = await handler!(request("instagram", "target", 10));
    assertEquals(offsetTenRes.status, 200);
    const offsetTenPayload = await offsetTenRes.json();
    assertEquals(offsetTenPayload.fromCache, true);
    assertEquals(offsetTenPayload.posts.length, 16);
    assertEquals(offsetTenPayload.totalPosts, 26);
    assertEquals(offsetTenPayload.hasMore, false);
    assertEquals(
      offsetTenPayload.posts.map((p: { id: string }) => p.id),
      twentySixPayload.posts.slice(10).map((p: { id: string }) => p.id),
    );

    const offsetEndRes = await handler!(request("instagram", "target", 26));
    assertEquals(offsetEndRes.status, 200);
    const offsetEndPayload = await offsetEndRes.json();
    assertEquals(offsetEndPayload.fromCache, true);
    assertEquals(offsetEndPayload.posts.length, 0);
    assertEquals(offsetEndPayload.totalPosts, 26);
    assertEquals(offsetEndPayload.hasMore, false);

    // Cached hits carrying more than maxPosts are sliced to maxPosts and offset.
    customGraphHandler = null;
    maxPostsSetting = 12;
    cache = {
      cache_key: "facebook:fbtarget",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      response_data: {
        profile: { id: "777", username: "fbtarget", platform: "facebook" },
        posts: twentySixPayload.posts,
      },
    };
    const fbSlicedRes = await handler!(request("facebook", "fbtarget", 0));
    assertEquals(fbSlicedRes.status, 200);
    const fbSlicedPayload = await fbSlicedRes.json();
    assertEquals(fbSlicedPayload.fromCache, true);
    assertEquals(fbSlicedPayload.posts.length, 12);
    assertEquals(fbSlicedPayload.totalPosts, 12);
    assertEquals(fbSlicedPayload.hasMore, false);

    const fbOffsetRes = await handler!(request("facebook", "fbtarget", 5));
    assertEquals(fbOffsetRes.status, 200);
    const fbOffsetPayload = await fbOffsetRes.json();
    assertEquals(fbOffsetPayload.fromCache, true);
    assertEquals(fbOffsetPayload.posts.length, 7);
    assertEquals(fbOffsetPayload.totalPosts, 12);
    assertEquals(fbOffsetPayload.hasMore, false);
    const resolverCases: [unknown, number][] = [
      [1, 1], [50, 50], [100, 100], [101, 100], [150, 100], [-3, 1], [-0.5, 1],
      [1.5, 1], [99.9, 99], [100.5, 100], [0.5, 1], [0, 50],
      ["10", 10], ["1.5", 1], ['"25"', 25], ["1e2", 100], ["0", 50], ["-3", 1],
      ["", 50], ["not json", 50], ['{"a":1}', 50], [null, 50], [undefined, 50], [false, 50], [Number.NaN, 50], [{}, 50],
    ];
    for (const [setting, expected] of resolverCases) assertEquals(resolveMaxPosts(setting), expected, `setting ${JSON.stringify(setting)}`);
  } finally {
    globalThis.fetch = originalFetch;
    Deno.serve = originalServe;
    for (const [name, value] of environment) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

Deno.test("a platform must be a supported value before it can address a cache key", () => {
  for (const absent of [undefined, null, ""]) assertEquals(parseDiscoveryPlatform(absent), "instagram");
  for (const supported of ["instagram", "facebook", "tiktok", "threads"]) assertEquals(parseDiscoveryPlatform(supported), supported);
  for (const unsupported of ["Instagram", "instagram ", "instagram:v2:owner", "instagram:v2:8a000000-0000-4000-8000-000000000001:target", "x", 1, true, {}, []]) {
    const error = assertThrows(() => parseDiscoveryPlatform(unsupported), InstagramDiscoveryError);
    assertEquals([error.code, error.status], ["INVALID_DISCOVERY_REQUEST", 400]);
  }
});

Deno.test("the handler validates the platform before it builds or reads any cache key", async () => {
  // index.ts registers Deno.serve at import time, so the ordering is pinned on its source text.
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  const validate = source.indexOf("parseDiscoveryPlatform(body.platform)");
  assertEquals(validate > 0, true);
  for (const later of ["let cacheKey", '.from("brand_scrape_cache")']) assertEquals(validate < source.indexOf(later), true, later);
});

Deno.test("discoveryMedia truncates Instagram captions up to 2,200 characters without splitting surrogate pairs and rejects captions above 2,200", () => {
  const truncated = discoveryMedia(media("caption-2150", { caption: "a".repeat(2_150) }));
  assertEquals(truncated.caption.length, 2_000);
  assertEquals(truncated.caption, "a".repeat(2_000));
  const emojiBoundary = discoveryMedia(media("caption-emoji", { caption: `${"a".repeat(1_999)}🔥${"b".repeat(100)}` }));
  assertEquals(emojiBoundary.caption.length, 1_999);
  assertEquals(emojiBoundary.caption, "a".repeat(1_999));
  const error = assertThrows(() => discoveryMedia(media("caption-2201", { caption: "a".repeat(2_201) })), InstagramDiscoveryError);
  assertEquals([error.code, error.status], ["DISCOVERY_PROVIDER_UNAVAILABLE", 502]);
});
