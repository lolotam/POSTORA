import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { handleRequest, mergeAttachments } from "./index.ts";

const DB = "https://inbox-fixture.invalid";
const RESEND = "https://api.resend.com";
const USER = "a0000000-0000-4000-8000-000000000001";
const OTHER_USER = "a0000000-0000-4000-8000-000000000002";
const MESSAGE = "b0000000-0000-4000-8000-000000000001";
const OTHER_MESSAGE = "b0000000-0000-4000-8000-000000000002";
const EMAIL = "c0000000-0000-4000-8000-000000000001";
const OTHER_EMAIL = "c0000000-0000-4000-8000-000000000002";
const TEXT = "Synthetic selected email body";
const HTML = "<p>Synthetic selected email body</p>";
const BEARER = "Bearer fixture-user-token";
const ENV = {
  SUPABASE_URL: DB,
  SUPABASE_ANON_KEY: "fixture-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-service-key",
  RESEND_API_KEY: "fixture-resend-key",
};
const ROLE_ERROR = "fixture raw role error: SELECT role FROM user_roles";
const INBOX_ERROR = "fixture raw inbox error: SELECT body FROM admin_inbox_messages";
const RECEIVE_PATH = `/emails/receiving/${EMAIL}`;

const selected = {
  id: MESSAGE,
  direction: "inbound",
  message_type: "email",
  resend_id: EMAIL as string | null,
  metadata: null as { raw_event: { data: { email_id: string } } } | null,
  body: "",
  html_body: null,
  attachments: [],
};
const other = { ...selected, id: OTHER_MESSAGE, resend_id: OTHER_EMAIL };
const scope = { id: `eq.${MESSAGE}`, direction: "eq.inbound", message_type: "eq.email" };
const adminScope = { user_id: `eq.${USER}`, role: "eq.admin" };

type Scenario = {
  auth?: "missing" | "invalid";
  role?: "non-admin" | "failed";
  requestBody?: unknown;
  selected?: typeof selected | null;
  failInboxRead?: boolean;
};
type Call = { target: string; method: string; query: Record<string, string>; body?: unknown };

function filters(query: Call["query"]) {
  return Object.fromEntries(Object.entries(query).filter(([key]) => key !== "select" && key !== "limit"));
}

function rowsResponse(request: Request, rows: Record<string, unknown>[]) {
  if (!request.headers.get("accept")?.includes("application/vnd.pgrst.object+json")) {
    return Response.json(rows);
  }
  return rows.length === 1 ? Response.json(rows[0]) : Response.json({
    code: "PGRST116",
    details: `The result contains ${rows.length} rows`,
    message: "JSON object requested, multiple (or no) rows returned",
  }, { status: 406 });
}

async function run(scenario: Scenario = {}) {
  const previousFetch = globalThis.fetch;
  const previousEnv = Object.keys(ENV).map((key) => [key, Deno.env.get(key)] as const);
  const calls: Call[] = [];
  const unexpected: string[] = [];
  const authorized = scenario.auth !== "invalid";
  const roles = [
    { user_id: OTHER_USER, role: "admin" },
    { user_id: USER, role: "subscriber" },
    ...(scenario.role === "non-admin" ? [] : [{ user_id: USER, role: "admin" }]),
  ];
  const inbox = [other, ...(scenario.selected === null ? [] : [scenario.selected ?? selected])];
  const matchingRows = (rows: Record<string, unknown>[], query: Call["query"]) =>
    rows.filter((row) => Object.entries(filters(query)).every(([column, op]) => op === `eq.${row[column]}`));

  try {
    for (const [key, value] of Object.entries(ENV)) Deno.env.set(key, value);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { method } = request;
      const url = new URL(request.url);
      const query = Object.fromEntries(url.searchParams);
      const payload = request.body ? await request.json() : undefined;
      const target = url.origin === DB ? url.pathname.replace(/^\/rest\/v1\//, "") : url.origin + url.pathname;
      calls.push({ target, method, query, body: payload });

      if (url.origin === DB) {
        if (target === "/auth/v1/user" && method === "GET") {
          return authorized && request.headers.get("authorization") === BEARER
            ? Response.json({ id: USER, aud: "authenticated", role: "authenticated" })
            : Response.json({ message: "Invalid fixture authorization" }, { status: 401 });
        }
        if (target === "user_roles" && method === "GET") {
          return scenario.role === "failed"
            ? Response.json({ code: "PGRST000", message: ROLE_ERROR }, { status: 503 })
            : rowsResponse(request, matchingRows(roles, query));
        }
        if (target === "admin_inbox_messages") {
          if (method === "GET" && scenario.failInboxRead) {
            return Response.json({ code: "PGRST000", message: INBOX_ERROR }, { status: 503 });
          }
          if (method === "GET") return rowsResponse(request, matchingRows(inbox, query));
          if (method === "PATCH") {
            const rows = matchingRows(inbox, query).map(({ id }) => ({ id }));
            return query.select ? rowsResponse(request, rows) : new Response(null, { status: 204 });
          }
        }
        if (target === "system_logs" && method === "POST") return new Response(null, { status: 201 });
      }
      if (url.origin === RESEND && method === "GET" &&
        request.headers.get("authorization") === `Bearer ${ENV.RESEND_API_KEY}`) {
        if (url.pathname === RECEIVE_PATH) return Response.json({ text: TEXT, html: HTML });
        if (url.pathname === `${RECEIVE_PATH}/attachments`) return Response.json({ data: [] });
      }
      unexpected.push(`${method} ${target}`);
      return Response.json({ message: "Unexpected fixture request" }, { status: 500 });
    };

    const headers = new Headers({ "Content-Type": "application/json" });
    if (scenario.auth !== "missing") headers.set("Authorization", BEARER);
    const response = await handleRequest(new Request(`${DB}/functions/v1/fetch-email-content`, {
      method: "POST",
      headers,
      body: JSON.stringify(scenario.requestBody ?? { messageId: MESSAGE }),
    }));
    const body = await response.json();
    assertEquals(unexpected, [], "Every outbound request must be handled by the offline fixture");
    return {
      status: response.status,
      body,
      work: calls.filter(({ target }) => target !== "system_logs"),
      logs: calls.filter(({ target }) => target === "system_logs").map(({ body }) => body),
    };
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of previousEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

const AUTH = "/auth/v1/user";
const ROLES = "user_roles";
const INBOX = "admin_inbox_messages";
const signature = ({ method, target }: Call) => `${method} ${target}`;
const authorizedRead = [`GET ${AUTH}`, `GET ${ROLES}`, `GET ${INBOX}`];

type Receipt = Awaited<ReturnType<typeof run>>;

function assertScopedReads({ work }: Receipt) {
  const roleRead = work.find(({ target }) => target === ROLES);
  assert(roleRead);
  assertEquals(filters(roleRead.query), adminScope);
  const inboxRead = work.find(({ target, method }) => target === INBOX && method === "GET");
  if (inboxRead) assertEquals(filters(inboxRead.query), scope);
}

const refusals: Array<[string, Scenario, number, string[]]> = [
  ["missing authorization", { auth: "missing" }, 401, []],
  ["failed getUser", { auth: "invalid" }, 401, [`GET ${AUTH}`]],
  ["authenticated non-admin with a different admin present", { role: "non-admin" }, 403, authorizedRead.slice(0, 2)],
  ["role lookup error", { role: "failed" }, 503, authorizedRead.slice(0, 2)],
  ["missing selected row with another inbound email present", { selected: null }, 404, authorizedRead],
  ["selected outbound email", { selected: { ...selected, direction: "outbound" } }, 404, authorizedRead],
  ["selected inbound non-email", { selected: { ...selected, message_type: "whatsapp" } }, 404, authorizedRead],
  ["missing Resend reference", { selected: { ...selected, resend_id: null } }, 400, authorizedRead],
  ["invalid stored Resend reference", { selected: { ...selected, resend_id: ".." } }, 400, authorizedRead],
  ["invalid metadata Resend reference", {
    selected: { ...selected, resend_id: null, metadata: { raw_event: { data: { email_id: ".." } } } },
  }, 400, authorizedRead],
];

for (const [name, scenario, status, expectedWork] of refusals) {
  Deno.test(`Inbox refuses ${name} without provider calls or inbox writes`, async () => {
    const receipt = await run(scenario);
    assertEquals(receipt.status, status);
    assertEquals(receipt.work.map(signature), expectedWork);
    if (expectedWork.includes(`GET ${ROLES}`)) assertScopedReads(receipt);
    const diagnostics = JSON.stringify({ response: receipt.body, logs: receipt.logs });
    for (const raw of [ROLE_ERROR, ENV.SUPABASE_SERVICE_ROLE_KEY, ENV.RESEND_API_KEY, BEARER]) {
      assert(!diagnostics.includes(raw), "A refusal must not expose raw errors or credentials");
    }
  });
}

for (const [name, requestBody] of Object.entries({
  "missing messageId": {},
  "non-UUID messageId": { messageId: "fixture-not-a-uuid" },
  "array of message IDs": { messageId: [MESSAGE, OTHER_MESSAGE] },
})) {
  Deno.test(`Inbox rejects ${name} before any inbox or provider request`, async () => {
    const { status, work } = await run({ requestBody });
    assertEquals(status, 400);
    assert(work.every(({ target, method }) => method === "GET" && (target === AUTH || target === ROLES)));
  });
}

Deno.test("Inbox fails closed on a database read error without exposing database diagnostics", async () => {
  const receipt = await run({ failInboxRead: true });
  assert(receipt.status >= 500 && receipt.status < 600, "Do not turn a failed lookup into a missing row");
  assertEquals(receipt.work.map(signature), authorizedRead);
  assertScopedReads(receipt);
  assert(!JSON.stringify({ response: receipt.body, logs: receipt.logs }).includes(INBOX_ERROR));
});

Deno.test("Inbox fetches and patches only the selected inbound email for an admin", async () => {
  const receipt = await run();
  assertEquals(receipt.status, 200);
  assertEquals(receipt.work.slice(0, 3).map(signature), authorizedRead);
  assertScopedReads(receipt);
  assertEquals(receipt.work.slice(3, -1).map(signature).sort(), [
    `GET ${RESEND}${RECEIVE_PATH}`,
    `GET ${RESEND}${RECEIVE_PATH}/attachments`,
  ]);
  const write = receipt.work.at(-1);
  assert(write);
  assertEquals(signature(write), `PATCH ${INBOX}`);
  assertEquals(filters(write.query), scope);
  assertEquals(write.query.select, "id");
  assertEquals(write.body, { body: TEXT, html_body: HTML });
  assertEquals(receipt.body.success, true);
  assertEquals(receipt.body.fetched.body, true);
  assertEquals(receipt.body.fetched.attachments, 0);
  assertEquals(receipt.body.fetched.attachments_failed, 0);
});

Deno.test("Inbox attachment merge keeps existing records and adds each new publicId once", () => {
  const stored = {
    id: "stored-id",
    filename: "fixture.txt",
    content_type: "text/plain",
    size: 12,
    url: "https://storage-fixture.invalid/fixture.txt",
    publicId: "existing-public-id",
  };
  const existing = [{ ...stored, id: "original-id" }, { filename: "legacy-without-url.txt" }];
  const fresh = { ...stored, id: "new-id", publicId: "new-public-id" };
  assertEquals(mergeAttachments(existing, [stored, fresh, { ...fresh, id: "duplicate-id" }]), [...existing, fresh]);
  assertEquals(mergeAttachments(null, [fresh]), [fresh]);

  const { url, ...withoutUrl } = stored;
  const legacy = { ...withoutUrl, id: "legacy-id", filename: "legacy-name.txt", size: 24 };
  assertEquals(mergeAttachments([legacy], [stored]), [{ ...legacy, url }]);
});
