import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { AnalyticsWorkerDeadline } from "./deadline.ts";
import { OwnedAnalyticsStore, type AnalyticsRpc, type OwnedAnalyticsPlatform } from "./store.ts";
import { drainOwnedAnalytics } from "./worker.ts";

const OWNER = "e1000000-0000-4000-8000-000000000001";
const JOB = "e2000000-0000-4000-8000-000000000001";
const ACCOUNT = "e3000000-0000-4000-8000-000000000001";
const STAMP = "2026-11-01T10:00:00.000Z";
type PostBehavior = "ok" | "missing" | "missing_404" | "invalid_parameter" | "server_error" | "rate_limited" | "reauth";

const POSTS = {
  facebook: ["772001_1", "772001_2", "772001_3"],
  threads: ["7739001", "7739002", "7739003"],
} as const;

/** Only the database and the network boundary are faked; the real worker, store and providers run. */
function fixture(platform: OwnedAnalyticsPlatform, behavior: Record<string, PostBehavior>) {
  const family = platform === "facebook" ? "fb" : "threads";
  const subject = platform === "facebook" ? "772001" : "773001";
  const posts: string[] = [...POSTS[platform]];
  const authority = platform === "facebook"
    ? { platform_user_id: subject, connection_version: 1, credential_id: "e6000000-0000-4000-8000-000000000001", credential_revision: 1, provider_user_id: "771001", token_expires_at: null }
    : { platform_user_id: subject, credential_generation: 1, token_expires_at: null };
  const job = { platform, job_id: JOB, user_id: OWNER, account_id: ACCOUNT, job_generation: 1, authority,
    claim_token: "e4000000-0000-4000-8000-000000000001", lease_until: "2026-11-01T23:00:00Z",
    due_on: "2026-11-01", due_at: "2026-11-01T07:00:00Z", next_due_at: "2026-11-02T08:00:00Z" };
  const accepted = ["account_day:2026-10-31", "account_day:2026-10-30", ...(platform === "threads" ? ["profile"] : [])]
    .map((key) => ({ operation_key: key, kind: key === "profile" ? "profile" : "account_day", state: "success", reason: null, last_requested_at: null }));
  const persisted: string[] = [];
  const looked: string[] = [];
  const completions: { outcome: unknown; reason: unknown; retryAt: unknown }[] = [];
  let claimed = false;
  let throttle: { usage_percent: number; throttled_until: string | null } | null = null;
  let capture = 0;
  const captureSubjects = new Map<string, string>();

  const rpc: AnalyticsRpc = async (name, args) => {
    let data: unknown;
    if (name === "claim_meta_analytics_collection_job") { data = claimed ? null : job; claimed = true; }
    else if (name.endsWith("_analytics_collection_credential")) data = { job_id: JOB, job_generation: 1, authority, access_token: "fixture-op" };
    else if (name.endsWith("_analytics_worker_state")) data = { checkpoint: { cursor: null, post_ids: posts, pages_fetched: 1, inventory_complete: true, inventory_truncated: false }, operations: accepted };
    else if (name === `reserve_${family}_analytics_capture`) {
      const request = args.p_request as { kind: string; subject_id: string };
      const id = `e5000000-0000-4000-8000-${String(++capture).padStart(12, "0")}`;
      captureSubjects.set(id, request.subject_id);
      data = { capture_id: id, capture_sequence: capture, job_id: JOB, job_generation: 1, kind: request.kind, subject_id: request.subject_id,
        metric_date: null, since: null, until: null, timezone: null };
    } else if (name === `persist_${family}_analytics_capture`) {
      persisted.push(captureSubjects.get(args.p_capture_id as string)!);
      data = { job_id: JOB, job_generation: 1, capture_id: args.p_capture_id, written: 1, report_revision: 1 };
    } else if (name === `complete_${family}_analytics_collection_job`) {
      completions.push({ outcome: args.p_outcome, reason: args.p_reason, retryAt: args.p_retry_at });
      data = { job_id: JOB, job_generation: 1, state: args.p_outcome, on_time: false, due_at: job.due_at, next_due_at: job.next_due_at };
    } else if (name === "read_meta_analytics_provider_throttle") data = throttle;
    else if (name === "record_instagram_provider_throttle_http") {
      throttle = { usage_percent: args.p_usage_percent as number, throttled_until: args.p_throttled_until as string | null };
      data = { bucket_key: args.p_bucket_key, usage_percent: args.p_usage_percent, throttled_until: args.p_throttled_until, job_id: null };
    } else throw new Error(`Unexpected fixture RPC ${name}`);
    return { data, error: null };
  };

  const failure = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) => Response.json({ error }, { status, headers });
  const provider = async (input: URL | RequestInfo): Promise<Response> => {
    const segments = new URL(new Request(input).url).pathname.split("/").filter(Boolean).slice(1);
    const insights = segments.at(-1) === "insights";
    const id = insights ? segments.at(-2)! : segments.at(-1)!;
    const headers = { "facebook-api-version": "v25.0" };
    if (insights) {
      const metric = platform === "facebook" ? [new URL(new Request(input).url).searchParams.get("metric")!] : ["views", "likes", "replies", "reposts", "quotes", "shares"];
      return Response.json({ data: metric.map((name) => ({ name, period: "lifetime", values: [{ value: 3 }] })) }, { headers });
    }
    looked.push(id);
    switch (behavior[id] ?? "ok") {
      case "missing": return platform === "facebook"
        ? failure(400, { code: 100, error_subcode: 33, type: "GraphMethodException", message: "Unsupported get request." })
        : failure(400, { code: 803, message: "Requested object does not exist." });
      case "missing_404": return failure(404, { code: 1, message: "Not found." });
      case "invalid_parameter": return failure(400, { code: 100, message: "Invalid parameter." });
      case "server_error": return failure(500, { code: 2, message: "Temporary failure." });
      case "rate_limited": return failure(429, { code: 4, message: "Application request limit reached." }, { "retry-after": "120" });
      case "reauth": return failure(401, { code: 190, type: "OAuthException", message: "Session invalid." });
      default: return Response.json(platform === "facebook"
        ? { id, created_time: STAMP, message: "hello", permalink_url: `https://example.test/${id}` }
        : { id, timestamp: STAMP, text: "hello", permalink: `https://example.test/${id}` }, { headers });
    }
  };

  const deadline = new AnalyticsWorkerDeadline(Date.now(), new AbortController().signal);
  const run = () => drainOwnedAnalytics({ platform, store: new OwnedAnalyticsStore(rpc, deadline), deadline, activePlatforms: [platform],
    app: () => ({ id: "770001", secret: "fixture-app" }), fetch: provider });
  return { run, persisted, looked, completions, posts };
}

for (const platform of ["facebook", "threads"] as const) {
  const [first, second, third] = POSTS[platform];
  for (const missing of ["missing", "missing_404"] as const) {
    Deno.test(`${platform}: a ${missing} post is skipped and the other posts are still captured`, async () => {
      const scenario = fixture(platform, { [second]: missing });
      const result = await scenario.run();
      assertEquals(scenario.looked, [first, second, third]);
      assertEquals(scenario.persisted, [first, third]);
      assertEquals(scenario.completions.map((entry) => [entry.outcome, entry.reason]), [["partial", "collection_incomplete"]]);
      assertEquals(typeof scenario.completions[0].retryAt, "string");
      assertEquals(result.counts, { visited: 1, collected: 0, partial: 1, refused: 0 });
    });
  }

  Deno.test(`${platform}: a transient provider error keeps today's refusal and retry`, async () => {
    const scenario = fixture(platform, { [second]: "server_error" });
    const result = await scenario.run();
    assertEquals(scenario.persisted, [first]);
    assertEquals(scenario.looked, [first, second]);
    assertEquals(scenario.completions.map((entry) => [entry.outcome, entry.reason]), [["partial", "provider_error"]]);
    assertEquals(result.counts, { visited: 1, collected: 0, partial: 0, refused: 1 });
  });

  Deno.test(`${platform}: an invalid-parameter answer is not mistaken for a missing post`, async () => {
    const scenario = fixture(platform, { [second]: "invalid_parameter" });
    await scenario.run();
    assertEquals(scenario.persisted, [first]);
    assertEquals(scenario.completions.map((entry) => [entry.outcome, entry.reason]), [["partial", "provider_error"]]);
  });

  Deno.test(`${platform}: rate_limited on a post stays a terminal throttle retry`, async () => {
    const scenario = fixture(platform, { [second]: "rate_limited" });
    const result = await scenario.run();
    assertEquals(scenario.persisted, [first]);
    assertEquals(scenario.looked, [first, second]);
    assertEquals(scenario.completions.map((entry) => [entry.outcome, entry.reason]), [["retry", "rate_limited"]]);
    assertEquals(result.reason, "rate_limited");
    assertEquals(result.counts, { visited: 1, collected: 0, partial: 1, refused: 0 });
  });

  Deno.test(`${platform}: a credential failure on a post still fails the job`, async () => {
    const scenario = fixture(platform, { [second]: "reauth" });
    await scenario.run();
    assertEquals(scenario.persisted, [first]);
    assertEquals(scenario.completions.map((entry) => [entry.outcome, entry.reason, entry.retryAt]), [["failed", "reauth_required", null]]);
  });
}
