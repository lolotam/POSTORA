import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://schedule-fixture.invalid";
const OWNER = "e1000000-0000-4000-8000-000000000011";
const ACCOUNT = "e2000000-0000-4000-8000-000000000011";
const FIXTURE_KEY = ["postora", crypto.randomUUID()].join("-");

type StoredPost = {
  id: string;
  user_id: string;
  caption: string;
  status: string;
  scheduled_at: string | null;
  metadata: Record<string, unknown>;
};

type Handler = (request: Request) => Response | Promise<Response>;

interface ScheduleCase {
  label: string;
  field?: "scheduled_at" | "scheduled_date";
  rawTimestamp: string;
  requestTimezone?: string;
  preferredTimezone?: string;
  expectedScheduledAt: string;
}

const SCHEDULE_CASES: readonly ScheduleCase[] = [
  {
    label: "month-end forward across Jan 31 -> Feb 1 in America/New_York",
    rawTimestamp: "2026-01-31T23:30:00",
    requestTimezone: "America/New_York",
    expectedScheduledAt: "2026-02-01T04:30:00.000Z",
  },
  {
    label: "month-end backward across Feb 1 -> Jan 31 in Asia/Kuwait",
    rawTimestamp: "2026-02-01T00:30:00",
    requestTimezone: "Asia/Kuwait",
    expectedScheduledAt: "2026-01-31T21:30:00.000Z",
  },
  {
    label: "year-end forward across Dec 31 -> Jan 1 in America/New_York",
    rawTimestamp: "2026-12-31T23:30:00",
    requestTimezone: "America/New_York",
    expectedScheduledAt: "2027-01-01T04:30:00.000Z",
  },
  {
    label: "year-end backward across Jan 1 -> Dec 31 in Asia/Kuwait",
    rawTimestamp: "2027-01-01T00:30:00",
    requestTimezone: "Asia/Kuwait",
    expectedScheduledAt: "2026-12-31T21:30:00.000Z",
  },
  {
    label: "half-hour offset in Asia/Kolkata (+05:30)",
    rawTimestamp: "2026-06-15T12:00:00",
    requestTimezone: "Asia/Kolkata",
    expectedScheduledAt: "2026-06-15T06:30:00.000Z",
  },
  {
    label: "45-minute offset in Asia/Kathmandu (+05:45) via preferred_timezone and scheduled_date",
    field: "scheduled_date",
    rawTimestamp: "2026-06-15T12:00:00",
    preferredTimezone: "Asia/Kathmandu",
    expectedScheduledAt: "2026-06-15T06:15:00.000Z",
  },
  {
    label: "spring-forward gap in Europe/Berlin",
    rawTimestamp: "2026-03-29T02:30:00",
    requestTimezone: "Europe/Berlin",
    expectedScheduledAt: "2026-03-29T01:30:00.000Z",
  },
  {
    label: "autumn repeat in Europe/Berlin resolves to earlier instant",
    rawTimestamp: "2026-10-25T02:30:00",
    requestTimezone: "Europe/Berlin",
    expectedScheduledAt: "2026-10-25T00:30:00.000Z",
  },
  {
    label: "spring-forward gap in America/New_York",
    rawTimestamp: "2026-03-08T02:30:00",
    requestTimezone: "America/New_York",
    expectedScheduledAt: "2026-03-08T07:30:00.000Z",
  },
  {
    label: "autumn repeat in America/New_York resolves to earlier instant",
    rawTimestamp: "2026-11-01T01:30:00",
    requestTimezone: "America/New_York",
    expectedScheduledAt: "2026-11-01T05:30:00.000Z",
  },
  {
    label: "explicit offset is kept unchanged regardless of request timezone",
    rawTimestamp: "2026-12-31T23:30:00+03:00",
    requestTimezone: "America/New_York",
    expectedScheduledAt: "2026-12-31T23:30:00+03:00",
  },
  {
    label: "explicit Z is kept unchanged regardless of request timezone",
    rawTimestamp: "2026-12-31T23:30:00Z",
    requestTimezone: "Asia/Kathmandu",
    expectedScheduledAt: "2026-12-31T23:30:00Z",
  },
  {
    label: "unknown timezone reads naive timestamp as UTC",
    rawTimestamp: "2026-12-31T23:30:00",
    requestTimezone: "Invalid/Zone",
    expectedScheduledAt: "2026-12-31T23:30:00.000Z",
  },
  {
    label: "date-only schedule resolves as midnight in requested zone",
    rawTimestamp: "2027-01-01",
    requestTimezone: "Asia/Kuwait",
    expectedScheduledAt: "2026-12-31T21:00:00.000Z",
  },
  {
    label: "microsecond precision is preserved through timezone conversion",
    rawTimestamp: "2026-06-15T12:00:00.123456",
    requestTimezone: "Asia/Kolkata",
    expectedScheduledAt: "2026-06-15T06:30:00.123456Z",
  },
  {
    label: "T24:00:00 end-of-day resolves as next day midnight in requested zone",
    rawTimestamp: "2026-06-15T24:00:00",
    requestTimezone: "Asia/Kolkata",
    expectedScheduledAt: "2026-06-15T18:30:00.000Z",
  },
];

Deno.test("n8n-api create route and MCP create_post convert scheduled times through toScheduleInstant", async (test) => {
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  const previousEnvironment = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "PUBLIC_API_ORIGIN"].map((key) => [key, Deno.env.get(key)]),
  );
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");
  Deno.env.set("PUBLIC_API_ORIGIN", ORIGIN);

  const inserted: StoredPost[] = [];
  let preferredTimezone = "UTC";
  let published = 0;
  let api: Handler;
  let mcp: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assertEquals(url.origin, ORIGIN, "No provider or production request is allowed");

    if (url.pathname.startsWith("/functions/v1/n8n-api")) {
      url.pathname = url.pathname.replace("/functions/v1", "");
      return await api(new Request(url, request));
    }
    if (url.pathname === "/functions/v1/process-post") {
      published++;
      return Response.json({ success: true });
    }
    if (url.pathname === "/rest/v1/profiles") {
      return Response.json({ id: OWNER, preferred_timezone: preferredTimezone });
    }
    if (
      ["user_rate_limits", "user_subscriptions", "tier_rate_limits", "rate_limit_settings"].some(
        (table) => url.pathname === `/rest/v1/${table}`,
      )
    ) {
      return Response.json([]);
    }
    if (url.pathname === "/rest/v1/social_accounts") {
      return Response.json([
        {
          id: ACCOUNT,
          platform: "facebook",
          platform_user_id: "fb-page-1",
          platform_username: "schedule_fixture",
          auth_provider: "native",
        },
      ]);
    }
    if (url.pathname === "/rest/v1/rpc/can_create_post") return Response.json(true);
    if (url.pathname === "/rest/v1/api_logs" && request.method === "HEAD") {
      return new Response(null, { headers: { "content-range": "*/0" } });
    }
    if (
      ["api_logs", "system_logs"].some((table) => url.pathname === `/rest/v1/${table}`) &&
      request.method === "POST"
    ) {
      return new Response(null, { status: 201 });
    }
    if (url.pathname === "/rest/v1/posts" && request.method === "POST") {
      const post: StoredPost = { ...await request.json(), id: crypto.randomUUID() };
      assertEquals(post.user_id, OWNER);
      inserted.push(post);
      return Response.json(post, { status: 201 });
    }
    throw new Error(`Unexpected fixture boundary ${request.method} ${url.pathname}`);
  };

  try {
    ({ handleRequest: api } = await import("./index.ts"));
    Deno.serve = ((registered: Handler) => {
      mcp = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("../mcp/index.ts");
    Deno.serve = previousServe;
    assert(mcp, "The production MCP composition must register its HTTP handler");

    for (const entry of SCHEDULE_CASES) {
      const basePayload = {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        [entry.field ?? "scheduled_at"]: entry.rawTimestamp,
        ...(entry.requestTimezone !== undefined ? { timezone: entry.requestTimezone } : {}),
      };

      await test.step(`n8n-api create: ${entry.label}`, async () => {
        preferredTimezone = entry.preferredTimezone ?? "UTC";
        const beforeCount = inserted.length;
        const caption = `n8n-api: ${entry.label}`;
        const response = await fetch(`${ORIGIN}/functions/v1/n8n-api/api/v1/post`, {
          method: "POST",
          headers: { "x-api-key": FIXTURE_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ ...basePayload, caption }),
        });
        assertEquals(response.status, 201, await response.clone().text());
        const body = await response.json();
        assertEquals(inserted.length, beforeCount + 1, "n8n-api request must insert exactly one row");
        const stored = inserted[beforeCount];
        assertEquals(stored.caption, caption);
        assertEquals(body.post.id, stored.id);
        assertEquals(stored.status, "scheduled");
        assertEquals(stored.scheduled_at, entry.expectedScheduledAt);
        assertEquals(body.post.scheduled_at, entry.expectedScheduledAt);
        assertEquals(body.scheduled, true);
      });

      await test.step(`MCP create_post: ${entry.label}`, async () => {
        preferredTimezone = entry.preferredTimezone ?? "UTC";
        const beforeCount = inserted.length;
        const caption = `MCP: ${entry.label}`;
        const response = await mcp!(
          new Request(`${ORIGIN}/functions/v1/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${FIXTURE_KEY}`,
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "create_post", arguments: { ...basePayload, caption } },
            }),
          }),
        );
        assertEquals(response.status, 200);
        const envelope = await response.json();
        assertEquals(envelope.result?.isError, undefined, JSON.stringify(envelope));
        const receipt = JSON.parse(envelope.result.content[0].text);
        assertEquals(inserted.length, beforeCount + 1, "MCP request must insert exactly one row");
        const stored = inserted[beforeCount];
        assertEquals(stored.caption, caption);
        assertEquals(receipt.post.id, stored.id);
        assertEquals(stored.status, "scheduled");
        assertEquals(stored.scheduled_at, entry.expectedScheduledAt);
        assertEquals(receipt.post.scheduled_at, entry.expectedScheduledAt);
        assertEquals(receipt.scheduled, true);
      });
    }

    assertEquals(published, 0, "Scheduled creates must never invoke process-post immediately");
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
