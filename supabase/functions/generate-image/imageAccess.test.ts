// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { parseAdmission, refundsTrial, rateLimitHeaders } from "./imageAccess.ts";

Deno.test("an admitted answer is read", () => {
  const admission = parseAdmission({
    outcome: "admitted",
    admission_id: "a1",
    job_id: "j1",
    access_mode: "trial",
    plan_slug: "free",
    limit_hour: 3,
    limit_day: 6,
    remaining_hour: 2,
    remaining_day: 5,
    trial: { limit: 3, used: 1, remaining: 2 },
  });
  assertEquals(admission?.outcome, "admitted");
  if (admission?.outcome !== "admitted") throw new Error("expected an admitted answer");
  assertEquals(admission.trial, { limit: 3, used: 1, remaining: 2 });
  assertEquals(admission.jobId, "j1");
});

Deno.test("a trial, a rate limit and a replay are read", () => {
  assertEquals(parseAdmission({ outcome: "trial_exhausted", trial_limit: 3, trial_used: 3 }), {
    outcome: "trial_exhausted",
    trialLimit: 3,
    trialUsed: 3,
  });
  const limited = parseAdmission({
    outcome: "rate_limited",
    block_reason: "daily",
    limit_hour: 10,
    limit_day: 20,
    remaining_hour: 4,
    remaining_day: 0,
    retry_after_seconds: 900,
  });
  assertEquals(limited?.outcome, "rate_limited");
  assertEquals(limited && limited.outcome === "rate_limited" ? limited.retryAfterSeconds : null, 900);
  assertEquals(parseAdmission({ outcome: "replayed", admission_id: "a1", job_id: "j1", access_mode: "paid", state: "reserved" })?.outcome, "replayed");
});

Deno.test("a malformed answer fails closed", () => {
  assertEquals(parseAdmission(null), null);
  assertEquals(parseAdmission("admitted"), null);
  assertEquals(parseAdmission({}), null);
  assertEquals(parseAdmission({ outcome: "admitted" }), null);
  assertEquals(parseAdmission({ outcome: "rate_limited", limit_hour: 10 }), null);
  assertEquals(parseAdmission({ outcome: "trial_exhausted", trial_limit: 3 }), null);
});

Deno.test("only a definite failure gives the trial unit back", () => {
  // Nothing dispatched is never billed, so it is always refunded.
  assertEquals(refundsTrial("threw", false), true);
  assertEquals(refundsTrial("lease_lost", false), true);
  assertEquals(refundsTrial("outcome_unknown", false), true);
  // A dispatched refusal or failure is definite.
  assertEquals(refundsTrial("refused", true), true);
  assertEquals(refundsTrial("failed", true), true);
  // A success and an unknown outcome are never refunded.
  assertEquals(refundsTrial("succeeded", true), false);
  assertEquals(refundsTrial("succeeded", false), false);
  assertEquals(refundsTrial("outcome_unknown", true), false);
  assertEquals(refundsTrial("threw", true), false);
});

Deno.test("the rate-limit headers carry the real retry time", () => {
  const headers = rateLimitHeaders(parseAdmission({
    outcome: "rate_limited",
    block_reason: "hourly",
    limit_hour: 10,
    limit_day: 20,
    remaining_hour: 0,
    remaining_day: 7,
    retry_after_seconds: 1234,
  }));
  assertEquals(headers["Retry-After"], "1234");
  assertEquals(headers["X-RateLimit-Limit-Hour"], "10");
  assertEquals(headers["X-RateLimit-Remaining-Day"], "7");
});
