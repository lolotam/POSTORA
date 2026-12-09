import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { mapDatabaseError, ReviewError } from "./errors.ts";

// The review surface answers with its own codes, and every database failure
// that is not one of them stays INTERNAL: the database text is not returned
// to the client.

Deno.test("a known review code becomes its own answer", () => {
  const mapped = mapDatabaseError({ message: "TIKTOK_REVIEW_NOT_FOUND: no draft" });
  assertEquals(mapped instanceof ReviewError, true);
  assertEquals(mapped.status, 404);
  assertEquals(mapped.code, "NOT_FOUND");
});

Deno.test("a quota refusal is a 429 the customer can act on", () => {
  const mapped = mapDatabaseError({ message: "POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached" });
  assertEquals(mapped.status, 429);
  assertEquals(mapped.code, "QUOTA_EXCEEDED");
  // The database sent no quota object, so the answer carries none: the client
  // is never given a placeholder.
  const details = mapped.details as { quota?: unknown } | undefined;
  assertEquals(details?.quota, null);
});

Deno.test("a quota refusal carries the quota of the limit that was reached", () => {
  // The route keeps its OWN code, but the quota object is the shared one: the
  // client shows WHICH limit was reached (Plan section 4.9).
  const mapped = mapDatabaseError({
    message: "POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached",
    details: JSON.stringify({
      allowed: false,
      scope: "daily",
      plan_slug: "pro",
      daily: { limit: 10, used: 10, day: "2026-12-09", resets_at: "2026-12-10T00:00:00Z" },
    }),
  });
  assertEquals(mapped.status, 429);
  assertEquals(mapped.code, "QUOTA_EXCEEDED");
  const details = mapped.details as { quota?: { scope?: string; daily?: { limit?: number } } } | undefined;
  assertEquals(details?.quota?.scope, "daily");
  assertEquals(details?.quota?.daily?.limit, 10);
});

Deno.test("the TikTok daily cap is a refusal of its own, with the quota", () => {
  // The cap is a DIFFERENT fact from the daily and the monthly limit: it
  // belongs to one TikTok account, and the client shows which one (Plan
  // section 4.12 item 5).
  const mapped = mapDatabaseError({
    message: "TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @mybrand can take 10 posts per day.",
    details: JSON.stringify({
      allowed: false,
      scope: "tiktok_daily",
      account_handle: "mybrand",
      limit: 10,
      used: 10,
      day: "2026-12-04",
      tiktok: [],
    }),
  });
  assertEquals(mapped.status, 429);
  assertEquals(mapped.code, "TIKTOK_DAILY_CAP_EXCEEDED");
  const details = mapped.details as { quota?: { account_handle?: string } } | undefined;
  assertEquals(details?.quota?.account_handle, "mybrand");
});

Deno.test("the TikTok cap without a quota object is still the cap", () => {
  const mapped = mapDatabaseError({ message: "TIKTOK_DAILY_CAP_EXCEEDED: cap reached" });
  assertEquals(mapped.status, 429);
  assertEquals(mapped.code, "TIKTOK_DAILY_CAP_EXCEEDED");
});

Deno.test("a foreign key on the media is a media answer, not a fault", () => {
  const mapped = mapDatabaseError({
    code: "23503",
    message: "insert or update on table violates foreign key constraint tiktok_review_drafts_media_fkey",
  });
  assertEquals(mapped.status, 422);
  assertEquals(mapped.code, "MEDIA_NOT_OWNED");
});

Deno.test("an unknown failure stays INTERNAL and the database text is not returned", () => {
  const mapped = mapDatabaseError({ message: "relation \"secret_table\" does not exist" });
  assertEquals(mapped.status, 500);
  assertEquals(mapped.code, "INTERNAL");
  assertEquals(mapped.message.includes("secret_table"), false);
});
