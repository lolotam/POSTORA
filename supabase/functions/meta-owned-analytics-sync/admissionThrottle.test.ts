import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { admitOwnedAnalyticsAccount } from "./admission.ts";
import { AnalyticsWorkerDeadline } from "./deadline.ts";
import { OwnedAnalyticsStore, type AnalyticsClaim } from "./store.ts";
import { collectionBucketKey, platformBucketKey } from "./throttle.ts";

const APP_ID = "790001";
const ACCOUNT = "c2000000-0000-4000-8000-000000000001";
const OWNER = "c1000000-0000-4000-8000-000000000001";
const SUBJECT = "793001";
const authority = { platform_user_id: SUBJECT, credential_generation: 1, token_expires_at: null };
const credential = { account_id: ACCOUNT, user_id: OWNER, authority, access_token: "fixture-op", permission_token: "fixture-op" };
const GRANTED_SCOPES = ["threads_basic", "threads_manage_insights"];
type Persisted = { usage_percent: number; throttled_until: string | null } | null;
type Reply = (url: URL) => Response;

function verifiedReply(headers: Record<string, string> = {}): Reply {
  return (url) => Response.json(url.pathname.endsWith("/debug_token")
    ? { data: { is_valid: true, user_id: SUBJECT, scopes: GRANTED_SCOPES } } : { id: SUBJECT }, { headers });
}

function scenario(options: { persisted?: Persisted; reply?: Reply } = {}) {
  const events: string[] = [];
  const recorded: { bucket: unknown; usage: unknown; until: unknown }[] = [];
  const readBuckets: unknown[] = [];
  let persisted: Persisted = options.persisted ?? null;
  const reply = options.reply ?? verifiedReply();
  const deadline = new AnalyticsWorkerDeadline(Date.now(), new AbortController().signal);
  const store = new OwnedAnalyticsStore(async (name, args) => {
    events.push(name);
    if (name === "read_threads_analytics_admission_credential") return { data: credential, error: null };
    if (name === "read_meta_analytics_provider_throttle") { readBuckets.push(args.p_bucket_key); return { data: persisted, error: null }; }
    if (name === "record_instagram_provider_throttle_http") {
      recorded.push({ bucket: args.p_bucket_key, usage: args.p_usage_percent, until: args.p_throttled_until });
      persisted = { usage_percent: Number(args.p_usage_percent), throttled_until: args.p_throttled_until as string | null };
      return { data: { bucket_key: args.p_bucket_key, ...persisted, job_id: null }, error: null };
    }
    if (name === "observe_threads_analytics_permissions") return { data: { account_id: ACCOUNT, authority, state: "verified" }, error: null };
    throw new Error(`Unexpected fixture RPC ${name}`);
  }, deadline);
  const fetchReply: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    events.push(`provider ${url.pathname.split("/").pop()}`);
    return reply(url);
  };
  const admit = () => admitOwnedAnalyticsAccount({ platform: "threads", accountId: ACCOUNT, store, deadline,
    app: { id: APP_ID, secret: "fixture-app" }, fetch: fetchReply });
  return { admit, events, recorded, readBuckets, get persisted() { return persisted; } };
}

const providerEvents = (events: string[]) => events.filter((event) => event.startsWith("provider "));

Deno.test("admission reads the shared app bucket before each provider request", async () => {
  const run = scenario();
  assertEquals(await run.admit(), { status: "complete" });
  const bucket = await platformBucketKey("threads", APP_ID);
  assertEquals(run.readBuckets, [bucket, bucket]);
  assertEquals(providerEvents(run.events), ["provider debug_token", "provider me"]);
  const firstRead = run.events.indexOf("read_meta_analytics_provider_throttle");
  const secondRead = run.events.indexOf("read_meta_analytics_provider_throttle", firstRead + 1);
  assert(firstRead >= 0 && firstRead < run.events.indexOf("provider debug_token"));
  assert(secondRead > run.events.indexOf("provider debug_token") && secondRead < run.events.indexOf("provider me"));
});

Deno.test("an active throttle window refuses admission without any provider request", async () => {
  const run = scenario({ persisted: { usage_percent: 90, throttled_until: new Date(Date.now() + 600_000).toISOString() } });
  assertEquals(await run.admit(), { status: "refused", reason: "rate_limited" });
  assertEquals(providerEvents(run.events), []);
  assertEquals(run.recorded, []);
  assertEquals(run.events.includes("observe_threads_analytics_permissions"), false);
});

Deno.test("an expired throttle window does not block admission", async () => {
  const run = scenario({ persisted: { usage_percent: 90, throttled_until: new Date(Date.now() - 1_000).toISOString() } });
  assertEquals(await run.admit(), { status: "complete" });
  assertEquals(providerEvents(run.events), ["provider debug_token", "provider me"]);
});

Deno.test("a 429 during admission parks the shared bucket and later admissions skip the provider", async () => {
  const run = scenario({ reply: () => Response.json({ error: { code: 190 } }, { status: 429, headers: { "retry-after": "120" } }) });
  assertEquals(await run.admit(), { status: "refused", reason: "rate_limited" });
  assertEquals(providerEvents(run.events), ["provider debug_token"]);
  const bucket = await platformBucketKey("threads", APP_ID);
  assert(run.recorded.length >= 1);
  for (const write of run.recorded) {
    assertEquals(write.bucket, bucket);
    assert(typeof write.until === "string" && Date.parse(write.until) > Date.now());
  }
  assert(run.persisted?.throttled_until && Date.parse(run.persisted.throttled_until) > Date.now());
  assertEquals(await run.admit(), { status: "refused", reason: "rate_limited" });
  assertEquals(providerEvents(run.events), ["provider debug_token"]);
});

Deno.test("a business-usage limit code during admission parks the shared bucket", async () => {
  for (const code of [80001, 80002]) {
    const run = scenario({ reply: () => Response.json({ error: { code, message: "Application request limit reached" } }, { status: 400 }) });
    assertEquals(await run.admit(), { status: "refused", reason: "rate_limited" }, `code ${code}`);
    assertEquals(providerEvents(run.events), ["provider debug_token"]);
    assertEquals(run.recorded.length, 1);
    assertEquals(run.recorded[0].bucket, await platformBucketKey("threads", APP_ID));
    assert(typeof run.recorded[0].until === "string" && Date.parse(run.recorded[0].until) > Date.now());
    assertEquals(run.events.includes("observe_threads_analytics_permissions"), false);
  }
});

Deno.test("usage headers from admission responses are recorded without parking the bucket", async () => {
  const run = scenario({ reply: verifiedReply({ "x-app-usage": '{"call_count":42}' }) });
  assertEquals(await run.admit(), { status: "complete" });
  const bucket = await platformBucketKey("threads", APP_ID);
  assertEquals(run.recorded, [{ bucket, usage: 42, until: null }, { bucket, usage: 42, until: null }]);
});

Deno.test("high usage reported by the first admission response parks the bucket before the next request", async () => {
  const run = scenario({ reply: verifiedReply({ "x-app-usage": '{"call_count":95}' }) });
  assertEquals(await run.admit(), { status: "refused", reason: "rate_limited" });
  assertEquals(run.recorded.length, 1);
  assertEquals(run.recorded[0].usage, 95);
  assert(typeof run.recorded[0].until === "string" && Date.parse(run.recorded[0].until) > Date.now());
  assertEquals(providerEvents(run.events), ["provider debug_token"]);
});

Deno.test("admission and collection share one bucket per app and platform", async () => {
  const job: AnalyticsClaim = { platform: "threads", job_id: "c4000000-0000-4000-8000-000000000001", job_generation: 1, user_id: OWNER,
    account_id: ACCOUNT, claim_token: "c5000000-0000-4000-8000-000000000001", lease_until: "2026-11-02T20:00:00Z", due_on: "2026-11-02",
    due_at: "2026-11-02T08:00:00Z", next_due_at: "2026-11-03T08:00:00Z", authority };
  assertEquals(await collectionBucketKey(job, APP_ID), await platformBucketKey("threads", APP_ID));
  assertEquals(await platformBucketKey("threads", APP_ID) === await platformBucketKey("facebook", APP_ID), false);
  assertEquals(await platformBucketKey("threads", APP_ID) === await platformBucketKey("threads", "790002"), false);
});
