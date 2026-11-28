import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FacebookInsightsProvider } from "../facebook-page-insights/provider.ts";
import { createOwnedAnalyticsSyncHandler, OWNED_ANALYTICS_AUDIT_TIMEOUT_MS, type OwnedAnalyticsAudit } from "./handler.ts";
import type { MetricValue } from "../_shared/analyticsContract.ts";
import { ThreadsInsightsProvider } from "../threads-insights/provider.ts";
import { threadsCollection } from "./threadsCollection.ts";
import { projectThreadsPostMetric, projectThreadsAccountMetric } from "../threads-insights/analyticsProjection.ts";
import { closedAnalyticsPeriods } from "../_shared/analyticsCalendar.ts";
import { MetaAnalyticsTransport } from "../_shared/metaAnalyticsTransport.ts";
import { analyticsDefinitions } from "../_shared/analyticsRegistry.ts";
import { analyticsDayBucket } from "../_shared/analyticsCalendar.ts";
import { z } from "https://esm.sh/zod@3.25.76";
import { facebookCollection } from "./facebookCollection.ts";
import { CollectionProviderRefused, collectionPost } from "./collectionProvider.ts";
import { OwnedAnalyticsStore, type AnalyticsCapture, type AnalyticsClaim } from "./store.ts";
import { collectionBucketKey, CollectionThrottle } from "./throttle.ts";
import { AnalyticsWorkerDeadline } from "./deadline.ts";

Deno.test("a collected day preserves zero and distinguishes missing, duplicate and misaligned cells", async (test) => {
  const day = analyticsDayBucket("2026-11-01", "America/Los_Angeles");
  const capture: AnalyticsCapture = { capture_id: "c1000000-0000-4000-8000-000000000001", capture_sequence: 1,
    job_id: "c2000000-0000-4000-8000-000000000001", job_generation: 1, kind: "account_day", subject_id: "772001", metric_date: day.date,
    since: day.since, until: day.until, timezone: "America/Los_Angeles" };
  const definitions = analyticsDefinitions("facebook", "account").filter((entry) => entry.capability === "available" && entry.windowKind === "day");
  for (const scenario of ["mixed", "duplicate", "misaligned", "version_mismatch"] as const) {
    await test.step(scenario, async () => {
      const provider = new FacebookInsightsProvider({ token: "fixture-page", startedAt: Date.now(), signal: new AbortController().signal,
        fetch: async (input) => {
          const url = new URL(String(input));
          const metric = url.searchParams.get("metric")!;
          const row = { name: metric, period: "day", values: [{ value: 0, end_time: scenario === "misaligned" ? "2026-11-02T07:00:00Z" : day.until }] };
          const rows = scenario === "mixed" && metric === "page_follows" ? [] : scenario === "duplicate" ? [row, row] : [row];
          return Response.json({ data: rows }, { headers: { "facebook-api-version": scenario === "version_mismatch" ? "v26.0" : "v25.0" } });
        } });
      const { cells } = await facebookCollection(provider, capture.subject_id).metrics(capture, definitions);
      if (scenario === "mixed") {
        assertEquals(cells.views, { status: "available", value: 0 });
        assertEquals(cells.followers, { status: "unavailable", reason: "provider_error" });
      } else for (const cell of Object.values(cells)) assertEquals(cell, { status: "unavailable",
        reason: scenario === "duplicate" ? "provider_error" : scenario === "misaligned" ? "window_mismatch" : "capability_unverified" });
    });
  }
});

// Production 2026-11-05: Graph answers a post metric asked for without a period
// with a lifetime row beside a daily one, and every Facebook post capture ended
// provider_error because the decoder counted both rows as answers.
Deno.test("a Facebook post capture stores the lifetime row whatever rows Graph puts beside it", async (test) => {
  const capture: AnalyticsCapture = { capture_id: "c1000000-0000-4000-8000-000000000002", capture_sequence: 1,
    job_id: "c2000000-0000-4000-8000-000000000001", job_generation: 1, kind: "post", subject_id: "772001_1", metric_date: null,
    since: null, until: null, timezone: null };
  const definitions = analyticsDefinitions("facebook", "post").filter((entry) => entry.capability === "available");
  const lifetime = (metric: string) => ({ name: metric, period: "lifetime", values: [{ value: 7 }] });
  const daily = (metric: string) => ({ name: metric, period: "day", values: [{ value: 1, end_time: "2026-11-05T08:00:00+0000" }, { value: 2, end_time: "2026-11-06T08:00:00+0000" }] });
  const scenarios = {
    lifetime_beside_daily: { rows: (metric: string) => [lifetime(metric), daily(metric)], expected: { status: "available", value: 7 } },
    lifetime_only: { rows: (metric: string) => [lifetime(metric)], expected: { status: "available", value: 7 } },
    daily_only: { rows: (metric: string) => [daily(metric)], expected: { status: "unavailable", reason: "window_mismatch" } },
    duplicate_lifetime: { rows: (metric: string) => [lifetime(metric), lifetime(metric)], expected: { status: "unavailable", reason: "provider_error" } },
  } as const;
  for (const [scenario, { rows, expected }] of Object.entries(scenarios)) {
    await test.step(scenario, async () => {
      const provider = new FacebookInsightsProvider({ token: "fixture-page", startedAt: Date.now(), signal: new AbortController().signal,
        fetch: async (input) => Response.json({ data: rows(new URL(String(input)).searchParams.get("metric")!) }, { headers: { "facebook-api-version": "v25.0" } }) });
      const { cells } = await facebookCollection(provider, "772001").metrics(capture, definitions);
      for (const definition of definitions) assertEquals(cells[definition.key], expected);
    });
  }
});

Deno.test("Threads snapshots share live and saved decoding without inventing daily periods", async (test) => {
  const windows = closedAnalyticsPeriods({ now: "2026-11-01T12:00:00Z", days: 7, timezone: "America/Los_Angeles" });
  for (const kind of ["profile", "post"] as const) for (const scenario of ["zero_total", "single_lifetime_value", "null_total_with_value", "wrong_period", "missing_value"] as const) {
    await test.step(`${kind}: ${scenario}`, async () => {
      const definition = analyticsDefinitions("threads", kind === "profile" ? "account" : "post").find((entry) => entry.key === (kind === "profile" ? "followers" : "views"))!;
      const row = { name: definition.providerMetric!, ...(scenario === "null_total_with_value" ? { total_value: { value: null }, values: [{ value: 0 }] }
        : scenario === "single_lifetime_value" ? { period: "lifetime" as const, values: [{ value: 0 }] }
        : { ...(scenario === "wrong_period" ? { period: "week" as const } : {}), total_value: { value: scenario === "missing_value" ? null : 0 } }) };
      const reply = { data: { data: [row] }, error: null, status: 200, retryAt: null };
      const provider = new ThreadsInsightsProvider({ token: "fixture-threads", startedAt: Date.now(), signal: new AbortController().signal,
        fetch: async () => Response.json(reply.data) });
      const capture: AnalyticsCapture = { capture_id: "c1000000-0000-4000-8000-000000000001", capture_sequence: 1,
        job_id: "c2000000-0000-4000-8000-000000000001", job_generation: 1, kind, subject_id: "773001", metric_date: null,
        since: null, until: null, timezone: null };
      const { cells } = await threadsCollection(provider, "773001", windows.current.buckets[0]).metrics(capture, [definition]);
      const live = kind === "post" ? projectThreadsPostMetric(definition, reply, "2026-11-01T12:00:00Z")
        : projectThreadsAccountMetric({ definition, current: reply, previous: reply, windows, observedAt: "2026-11-01T12:00:00Z" });
      const expected: MetricValue = scenario === "zero_total" || kind === "post" && ["single_lifetime_value", "null_total_with_value"].includes(scenario) ? { status: "available", value: 0 }
        : { status: "unavailable", reason: scenario === "wrong_period" || scenario === "single_lifetime_value" ? "window_mismatch" : "provider_error" };
      assertEquals(cells[definition.key], expected);
      assertEquals(live.current, expected);
    });
  }
});

Deno.test("one platform backoff preserves its retry and permits the other platform to finish", async () => {
  let claims = 0;
  const completed: string[] = [];
  const job = (platform: "facebook" | "threads") => ({ platform, job_id: `c2000000-0000-4000-8000-${platform === "facebook" ? "000000000001" : "000000000002"}`,
    user_id: "c1000000-0000-4000-8000-000000000001", account_id: "c3000000-0000-4000-8000-000000000001", job_generation: 1,
    claim_token: "c4000000-0000-4000-8000-000000000001", lease_until: "2026-11-01T20:00:00Z", due_on: "2026-11-01", due_at: "2026-11-01T07:00:00Z", next_due_at: "2026-11-02T08:00:00Z",
    authority: platform === "facebook" ? { platform_user_id: "772001", connection_version: 1, credential_id: "c5000000-0000-4000-8000-000000000001", credential_revision: 1, provider_user_id: "771001", token_expires_at: null }
      : { platform_user_id: "773001", credential_generation: 1, token_expires_at: null } });
  const retryAt = new Date(Date.now() + 120_000).toISOString();
  const handler = createOwnedAnalyticsSyncHandler({ authorize: () => ({ ok: true }), app: () => ({ id: "770001", secret: "fixture-app" }), audit: async () => true,
    fetch: async () => { throw new Error("A known throttle and accepted captures must not call Meta"); },
    rpc: async (name, args) => {
      const active = job(claims === 1 ? "facebook" : "threads");
      let data: unknown;
      if (name === "next_meta_analytics_dispatch_target") data = { state: "not_started" };
      else if (name === "claim_meta_analytics_collection_job") { claims++; data = claims < 3 ? job(claims === 1 ? "facebook" : "threads") : null; }
      else if (name.endsWith("_analytics_collection_credential")) data = { job_id: active.job_id, job_generation: 1, authority: active.authority, access_token: "fixture-token" };
      else if (name.endsWith("_analytics_worker_state")) data = { checkpoint: { cursor: null, post_ids: [], pages_fetched: 1, inventory_complete: true, inventory_truncated: false },
        operations: active.platform === "facebook" ? [] : ["account_day:2026-10-31", "account_day:2026-10-30", "profile"].map((key) => ({ operation_key: key, kind: key === "profile" ? "profile" : "account_day", state: "success", reason: null, last_requested_at: null })) };
      else if (name === "reserve_fb_analytics_capture") data = { capture_id: "c6000000-0000-4000-8000-000000000001", capture_sequence: 1, job_id: active.job_id, job_generation: 1,
        kind: "account_day", subject_id: "772001", metric_date: "2026-10-31", since: "2026-10-31T07:00:00Z", until: "2026-11-01T07:00:00Z", timezone: "America/Los_Angeles" };
      else if (name === "read_meta_analytics_provider_throttle") data = { usage_percent: 90, throttled_until: retryAt };
      else if (name === "record_instagram_provider_throttle_http") {
        assertEquals(args.p_usage_percent, 90);
        data = { bucket_key: args.p_bucket_key, usage_percent: args.p_usage_percent, throttled_until: args.p_throttled_until, job_id: null };
      }
      else if (name.endsWith("_analytics_collection_job")) {
        completed.push(`${active.platform}:${args.p_outcome}`);
        if (active.platform === "facebook") assertEquals(args.p_retry_at, retryAt);
        data = { job_id: active.job_id, job_generation: 1, state: args.p_outcome, on_time: false, due_at: active.due_at, next_due_at: active.next_due_at };
      } else throw new Error(`Unexpected database operation: ${name}`);
      return { data, error: null };
    } });
  const response = await handler(new Request("https://owned-analytics.invalid", { method: "POST", body: JSON.stringify({ action: "drain", platform: "all" }) }));
  const receipt = await response.json();
  assertEquals(response.status, 200, JSON.stringify(receipt));
  assertEquals(completed, ["facebook:retry", "threads:success"]);
  assertEquals(receipt.counts, { visited: 2, collected: 1, partial: 1, refused: 0 });
  assertEquals(receipt.reason, "rate_limited");
});

Deno.test("inventory with a missing continuation cursor and mismatched post identity refuse", async () => {
  const provider = new FacebookInsightsProvider({ token: "fixture-page", startedAt: Date.now(), signal: new AbortController().signal,
    fetch: async (input) => String(input).includes("/posts?") ? Response.json({ data: [], paging: { next: "https://graph.facebook.com/next" } },
      { headers: { "facebook-api-version": "v25.0" } }) : Response.json({ id: "772001_9002", created_time: "2026-10-30T00:00:00Z" },
      { headers: { "facebook-api-version": "v25.0" } }) });
  const collection = facebookCollection(provider, "772001");
  await assertRejects(() => collection.page(null), CollectionProviderRefused);
  await assertRejects(() => collection.post("772001_9001"), CollectionProviderRefused);
});

Deno.test("an unknown usage write leaves the actual transport unchanged for the caller", async () => {
  const failure = new Error("Synthetic usage store outcome unknown");
  const transport = new MetaAnalyticsTransport({ origin: "https://graph.facebook.com", version: "v25.0", token: "fixture-page",
    signal: new AbortController().signal, startedAt: Date.now(), fallbackReason: "provider_error", rateLimitedReason: "rate_limited",
    failureMessage: "Synthetic provider failure", classifyFailure: () => null,
    fetch: async () => Response.json({ id: "772001" }), afterResponse: async () => { throw failure; } });
  let caught: unknown;
  try { await transport.request(["me"], {}, z.object({ id: z.string() })); } catch (error) { caught = error; }
  assertEquals(caught, failure, "A store outcome must not become a sanitized successful/failed provider response");
});

Deno.test("drain isolates known target refusals within one shared cap but stops on an unknown read", async (test) => {
  for (const code of ["MAH03", "57014"] as const) {
    await test.step(code, async () => {
      let claimed = 0;
      let providerCalls = 0;
      const handler = createOwnedAnalyticsSyncHandler({ authorize: () => ({ ok: true }), app: () => ({ id: "770001", secret: "fixture-app" }), audit: async () => true,
        fetch: async () => { providerCalls++; throw new Error("No failed authority read may reach Meta"); },
        rpc: (name) => {
          if (name === "next_meta_analytics_dispatch_target") return Promise.resolve({ data: { state: "not_started" }, error: null });
          if (name === "claim_meta_analytics_collection_job") {
            claimed++;
            const platform = claimed % 2 ? "facebook" : "threads";
            return Promise.resolve({ data: { job_id: `c2000000-0000-4000-8000-${String(claimed).padStart(12, "0")}`,
              user_id: "c1000000-0000-4000-8000-000000000001", account_id: "c3000000-0000-4000-8000-000000000001",
              platform, job_generation: 1, claim_token: "c4000000-0000-4000-8000-000000000001", lease_until: "2026-11-01T20:00:00Z",
              due_on: "2026-11-01", due_at: "2026-11-01T07:00:00Z", next_due_at: "2026-11-02T08:00:00Z",
              authority: platform === "facebook" ? { platform_user_id: "772001", connection_version: 1,
                credential_id: "c5000000-0000-4000-8000-000000000001", credential_revision: 1, provider_user_id: "771001", token_expires_at: null }
                : { platform_user_id: "773001", credential_generation: 1, token_expires_at: null } }, error: null });
          }
          return Promise.resolve({ data: null, error: { code } });
        } });
      const response = await handler(new Request("https://owned-analytics.invalid", { method: "POST", body: JSON.stringify({ action: "drain", platform: "all" }) }));
      const receipt = await response.json();
      assertEquals(claimed, code === "MAH03" ? 50 : 1);
      assertEquals(providerCalls, 0);
      assertEquals(response.status, code === "MAH03" ? 200 : 503);
      assertEquals(receipt.counts.refused, code === "MAH03" ? 50 : 0);
    });
  }
});

Deno.test("app usage stops another account and survives credential rotation", async () => {
  const job: AnalyticsClaim = { platform: "threads", job_id: "c2000000-0000-4000-8000-000000000001", job_generation: 1,
    user_id: "c1000000-0000-4000-8000-000000000001", account_id: "c3000000-0000-4000-8000-000000000001",
    claim_token: "c4000000-0000-4000-8000-000000000001", lease_until: "2026-11-02T20:00:00Z", due_on: "2026-11-02",
    due_at: "2026-11-02T08:00:00Z", next_due_at: "2026-11-03T08:00:00Z",
    authority: { platform_user_id: "773001", credential_generation: 1, token_expires_at: null } };
  const deadline = new AnalyticsWorkerDeadline(Date.now(), new AbortController().signal);
  let persisted: { usage_percent: number; throttled_until: string | null } | null = null;
  const store = new OwnedAnalyticsStore(async (name, args) => {
    if (name === "record_instagram_provider_throttle_http") {
      persisted = { usage_percent: Number(args.p_usage_percent), throttled_until: args.p_throttled_until as string | null };
      return { data: { bucket_key: args.p_bucket_key, ...persisted, job_id: null }, error: null };
    }
    return { data: persisted, error: null };
  }, deadline);
  const bucket = await collectionBucketKey(job, "770001");
  const throttle = new CollectionThrottle(store, bucket, deadline);
  await throttle.afterResponse(200, new Headers({ "x-app-usage": '{"call_count":85}' }));
  const retryAt = new Date(Date.now() + 180_000).toISOString();
  assertEquals(await throttle.refuse(retryAt), retryAt);
  assertEquals(persisted, { usage_percent: 85, throttled_until: retryAt });
  for (const authority of [{ platform_user_id: "773002", credential_generation: 1, token_expires_at: null },
    { platform_user_id: "773001", credential_generation: 2, token_expires_at: null }]) {
    const nextBucket = await collectionBucketKey({ ...job, authority }, "770001");
    assertEquals(nextBucket, bucket);
    await assertRejects(() => new CollectionThrottle(store, nextBucket, deadline).beforeRequest(), CollectionProviderRefused);
  }
  assertEquals(await collectionBucketKey(job, "770002") === bucket, false);
});

Deno.test("post metadata truncation preserves complete Unicode characters at the SQL boundary", () => {
  for (const [text, expected] of [["a".repeat(9999) + "😀suffix", "a".repeat(9999) + "😀"],
    ["a".repeat(9998) + "😀suffix", "a".repeat(9998) + "😀s"], ["short", "short"]]) {
    assertEquals(collectionPost({ text, published_at: "2026-11-01T00:00:00Z", permalink: null }).text, expected);
  }
});

Deno.test("pre-parse method, auth, and body refusals audit as owned_analytics_request instead of admission", async (test) => {
  const scenarios = [
    {
      name: "method_not_allowed",
      authorized: true,
      request: new Request("https://owned-analytics.invalid", { method: "GET" }),
      expectedStatus: 405,
      expectedReason: "method_not_allowed",
    },
    {
      name: "invalid_request",
      authorized: true,
      request: new Request("https://owned-analytics.invalid", { method: "POST", body: JSON.stringify({ action: "unknown" }) }),
      expectedStatus: 400,
      expectedReason: "invalid_request",
    },
    {
      name: "pre_parse_unauthorized",
      authorized: false,
      request: new Request("https://owned-analytics.invalid", { method: "POST", body: "not-json" }),
      expectedStatus: 401,
      expectedReason: "unauthorized",
    },
    {
      name: "valid_body_unauthorized",
      authorized: false,
      request: new Request("https://owned-analytics.invalid", { method: "POST", body: JSON.stringify({ action: "drain", platform: "all" }) }),
      expectedStatus: 401,
      expectedReason: "unauthorized",
    },
  ] as const;
  for (const scenario of scenarios) {
    await test.step(scenario.name, async () => {
      const audits: OwnedAnalyticsAudit[] = [];
      const handler = createOwnedAnalyticsSyncHandler({
        authorize: () => scenario.authorized ? { ok: true } : { ok: false, status: 401 },
        app: () => null,
        audit: async (event) => { audits.push(event); return true; },
        rpc: async () => { throw new Error("Pre-parse refusals must not call RPCs"); },
      });
      const response = await handler(scenario.request);
      const body = await response.json();
      assertEquals(response.status, scenario.expectedStatus);
      assertEquals(body.action, null);
      assertEquals(body.platform, null);
      assertEquals(body.status, "refused");
      assertEquals(body.reason, scenario.expectedReason);
      assertEquals(audits, [{
        event: "owned_analytics_request",
        status: "refused",
        reason: scenario.expectedReason,
        platform: null,
        accountId: null,
      }]);
    });
  }
});

/** A retention write commits, then the caller disconnects before the handler can read the receipt. */
function abortedAfterWriteHandler(audit: (event: OwnedAnalyticsAudit, signal: AbortSignal) => PromiseLike<boolean>) {
  const caller = new AbortController();
  const handler = createOwnedAnalyticsSyncHandler({ authorize: () => ({ ok: true }), app: () => null, audit,
    rpc: (name) => {
      if (name === "list_meta_analytics_retention_targets") {
        return Promise.resolve({ error: null, data: { state: "enabled", targets: [{ account_id: "c1000000-0000-4000-8000-000000000001", last_visited_at: null }] } });
      }
      caller.abort();
      return Promise.resolve({ error: null, data: { deleted: 1, visible_deleted: 1, skipped: false, dry_run: false, report_revision: 1, floor: "2025-01-01T00:00:00.000Z" } });
    } });
  const request = new Request("https://owned-analytics.invalid", { method: "POST", signal: caller.signal,
    body: JSON.stringify({ action: "retention", platform: "threads", dryRun: false }) });
  return { caller, run: () => handler(request) };
}

Deno.test("a caller abort after a committed write still attempts the audit once with its own live signal", async () => {
  const audits: { event: OwnedAnalyticsAudit; callerAborted: boolean; auditAborted: boolean }[] = [];
  let caller: AbortController | null = null;
  const scenario = abortedAfterWriteHandler(async (event, signal) => {
    audits.push({ event, callerAborted: caller!.signal.aborted, auditAborted: signal.aborted });
    return true;
  });
  caller = scenario.caller;
  const response = await scenario.run();
  assertEquals(caller.signal.aborted, true);
  assertEquals(audits.length, 1);
  assertEquals(audits[0].event.event, "owned_analytics_retention");
  assertEquals(audits[0].callerAborted, true);
  assertEquals(audits[0].auditAborted, false);
  assertEquals((await response.json()).auditStored, true);
});

Deno.test("an audit that outlives its bound fails closed instead of hanging the response", async () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms: number) => realTimeout(ms === OWNED_ANALYTICS_AUDIT_TIMEOUT_MS ? 25 : ms);
  try {
    let attempts = 0;
    const scenario = abortedAfterWriteHandler(() => { attempts++; return new Promise<boolean>(() => undefined); });
    const response = await scenario.run();
    const body = await response.json();
    assertEquals(attempts, 1);
    assertEquals(response.status, 503);
    assertEquals(body.auditStored, false);
    assertEquals(body.reason, "audit_unavailable");
  } finally { AbortSignal.timeout = realTimeout; }
});