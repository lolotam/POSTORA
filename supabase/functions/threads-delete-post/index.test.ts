import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const DB = "https://threads-delete-fixture.invalid";
const THREADS = "https://graph.threads.net";
const OWNER = "a0000000-0000-4000-8000-000000000001";
const OTHER_OWNER = "a0000000-0000-4000-8000-000000000002";
const POST = "b0000000-0000-4000-8000-000000000001";
const OTHER_POST = "b0000000-0000-4000-8000-000000000002";
const ROW = "c0000000-0000-4000-8000-000000000001";
const OTHER_ROW = "c0000000-0000-4000-8000-000000000002";
const ACCOUNT = "d0000000-0000-4000-8000-000000000001";
const OTHER_ACCOUNT = "d0000000-0000-4000-8000-000000000002";
const THREAD = "18000000000000001";
const OTHER_THREAD = "18000000000000002";
const TOKEN = "fixture-confirmed-threads-token";
const FALLBACK_TOKEN = "fixture-newer-threads-token";
const SERVICE_KEY = "fixture-delete-service-role-key";
const JWT = (() => {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: OWNER,
    aud: "authenticated",
    role: "authenticated",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-signature-abcd`;
})();

const historyTarget = {
  post_id: POST,
  platform_post_row_id: ROW,
  thread_id: THREAD,
  social_account_id: ACCOUNT,
};
const historyPayload = { history_target: historyTarget };
const platformRow = {
  id: ROW,
  post_id: POST,
  platform: "threads",
  status: "success",
  platform_post_id: THREAD,
  social_account_id: ACCOUNT,
};
const account = {
  id: ACCOUNT,
  user_id: OWNER,
  platform: "threads",
  is_active: true,
  platform_user_id: "18700000000000001",
  platform_username: "fixture-owner",
  access_token: TOKEN,
  connected_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  token_expires_at: null,
  account_metadata: { capabilities: { canDeleteThreadsPosts: null } },
};
const newerAccount = {
  ...account,
  id: OTHER_ACCOUNT,
  access_token: FALLBACK_TOKEN,
  platform_user_id: "18700000000000002",
  connected_at: "2026-12-02T00:00:00Z",
};

const acknowledgment = () => Response.json({ success: true, deleted_id: THREAD });
const DB_ERROR_DETAIL = `Fixture database detail: SELECT id FROM posts; access_token=${TOKEN}`;
type DbRow = Record<string, unknown>;
type Scenario = {
  body?: unknown;
  row?: DbRow | null;
  failPostsRead?: boolean;
  owner?: string;
  selectedAccount?: DbRow | null;
  reply?: () => Response;
};
type Handler = (request: Request) => Response | Promise<Response>;
let handler: Handler | undefined;

async function run(scenario: Scenario = {}) {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const env = { SUPABASE_URL: DB, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY };
  const prevEnv = Object.keys(env).map((key) => [key, Deno.env.get(key)] as const);
  const providerCalls: Array<{ method: string; path: string; token: string | null }> = [];
  const writes: string[] = [];
  const logs: Array<{ metadata?: Record<string, unknown> }> = [];
  const unexpected: string[] = [];
  const tables: Record<string, DbRow[]> = {
    platform_posts: [
      ...(scenario.row === null ? [] : [scenario.row ?? platformRow]),
      { ...platformRow, id: OTHER_ROW },
    ],
    posts: [
      { id: POST, user_id: scenario.owner ?? OWNER },
      { id: OTHER_POST, user_id: OWNER },
    ],
    social_accounts: [
      newerAccount,
      ...(scenario.selectedAccount === null ? [] : [scenario.selectedAccount ?? account]),
    ],
    profiles: [],
    user_subscriptions: [],
    user_roles: [],
  };

  try {
    for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const { method } = request;
      if (url.origin === DB && url.pathname === "/auth/v1/user" && method === "GET") {
        return request.headers.get("authorization") === `Bearer ${JWT}`
          ? Response.json({ id: OWNER, aud: "authenticated", role: "authenticated" })
          : Response.json({ message: "Invalid fixture authorization" }, { status: 401 });
      }
      if (url.origin === DB && url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length);
        if (table === "system_logs" && method === "POST") {
          logs.push(await request.json());
          return new Response(null, { status: 201 });
        }
        if (method !== "GET") {
          writes.push(`${method} ${table}`);
          return new Response(null, { status: 204 });
        }
        if (table === "posts" && scenario.failPostsRead) {
          return Response.json({ code: "PGRST000", message: "Database unavailable", details: DB_ERROR_DETAIL }, {
            status: 503,
          });
        }
        if (Object.hasOwn(tables, table)) {
          const filters = [...url.searchParams].filter(([key]) => !["select", "order", "limit"].includes(key));
          for (const [column, filter] of filters) {
            if (!filter.startsWith("eq.")) unexpected.push(`${table}.${column}: ${filter}`);
          }
          const matching = tables[table].filter((row) =>
            filters.every(([column, filter]) => filter === `eq.${String(row[column])}`)
          );
          const limit = Number(url.searchParams.get("limit") ?? matching.length);
          const select = url.searchParams.get("select") ?? "*";
          const rows = matching.slice(0, limit).map((row) => select === "*" ? row :
            Object.fromEntries(select.split(",").map((column) => [column, row[column]])));
          if (request.headers.get("accept")?.includes("application/vnd.pgrst.object+json")) {
            return rows.length === 1 ? Response.json(rows[0]) : Response.json({
              code: "PGRST116",
              details: `Results contain ${rows.length} rows, application/vnd.pgrst.object+json requires 1 row`,
              message: "JSON object requested, multiple (or no) rows returned",
            }, { status: 406 });
          }
          return Response.json(rows);
        }
      }
      if (url.origin === THREADS) {
        const token = url.searchParams.get("access_token") ?? request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
        providerCalls.push({ method, path: url.pathname, token });
        if (method === "GET" && url.pathname === "/v1.0/me") {
          const id = token === FALLBACK_TOKEN ? newerAccount.platform_user_id : account.platform_user_id;
          return Response.json({ id, username: account.platform_username });
        }
        if (method === "DELETE") return (scenario.reply ?? acknowledgment)();
      }
      unexpected.push(`${method} ${url.origin}${url.pathname}`);
      return Response.json({ message: "Unexpected fixture request" }, { status: 500 });
    };

    if (!handler) {
      Deno.serve = ((registered: Handler) => {
        handler = registered;
        return {} as Deno.HttpServer;
      }) as typeof Deno.serve;
      await import("./index.ts");
      Deno.serve = prevServe;
    }
    const serve = handler;
    assert(serve, "The real module must register a handler");
    const response = await serve(new Request(`${DB}/functions/v1/threads-delete-post`, {
      method: "POST",
      headers: { Authorization: `Bearer ${JWT}`, "Content-Type": "application/json" },
      body: JSON.stringify(scenario.body ?? historyPayload),
    }));
    const body = await response.json();
    assertEquals(unexpected, [], "Fixture must account for every outbound request");
    return { response, body, providerCalls, writes, logs };
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    for (const [key, value] of prevEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

function assertExactDelete(calls: Awaited<ReturnType<typeof run>>["providerCalls"], thread = THREAD) {
  assertEquals(calls.filter(({ method }) => method === "DELETE"), [
    { method: "DELETE", path: `/v1.0/${thread}`, token: TOKEN },
  ]);
  assert(calls.every(({ token }) => token === TOKEN), "Never use a substitute account token");
}

Deno.test("History acknowledges only the exact confirmed Threads target without writing app data", async () => {
  const { response, body, providerCalls, writes } = await run();
  assertExactDelete(providerCalls);
  assert(response.ok);
  assertEquals({ ok: body.ok, deleted: body.deleted, thread_id: body.thread_id }, {
    ok: true,
    deleted: true,
    thread_id: THREAD,
  });
  assertEquals(writes, [], "History must not mutate capability metadata or local records");
});

const refusals: Array<[string, Scenario]> = [
  ["incomplete confirmation", { body: { history_target: { ...historyTarget, social_account_id: undefined } } }],
  ["missing confirmed row, even with an otherwise identical row", { row: null }],
  ["changed parent post", { row: { ...platformRow, post_id: OTHER_POST } }],
  ["changed Threads id", { row: { ...platformRow, platform_post_id: OTHER_THREAD } }],
  ["changed account id", { row: { ...platformRow, social_account_id: OTHER_ACCOUNT } }],
  ["non-Threads result", { row: { ...platformRow, platform: "instagram" } }],
  ["unsuccessful result", { row: { ...platformRow, status: "failed" } }],
  ["post owned by a different user", { owner: OTHER_OWNER }],
  ["account owned by a different user", { selectedAccount: { ...account, user_id: OTHER_OWNER } }],
  ["missing account with a newer eligible account present", { selectedAccount: null }],
  ["inactive confirmed account", { selectedAccount: { ...account, is_active: false } }],
  ["known permission denial", {
    selectedAccount: { ...account, account_metadata: { capabilities: { canDeleteThreadsPosts: false } } },
  }],
];

for (const [name, scenario] of refusals) {
  Deno.test(`History refuses ${name} before any Threads request`, async () => {
    const { body, providerCalls, writes } = await run(scenario);
    assertEquals(providerCalls, []);
    assertEquals(body.ok, false);
    assert(body.deleted !== true);
    assert(body.reason !== "rate_limited");
    assertEquals(writes, []);
  });
}

Deno.test("History distinguishes a failed parent lookup from a missing parent without leaking diagnostics", async () => {
  const missing = await run({ owner: OTHER_OWNER });
  assertEquals(missing.body.reason, "unavailable");
  assertEquals(missing.providerCalls, []);

  const { response, body, providerCalls, writes, logs } = await run({ failPostsRead: true });
  assert(response.ok, "The invoke client must be able to read the structured refusal");
  assertEquals({ ok: body.ok, reason: body.reason }, { ok: false, reason: "lookup_failed" });
  assert(body.deleted !== true);
  assertEquals(providerCalls, []);
  assertEquals(writes, []);
  assert(logs.some((log) => log.metadata?.reason === "lookup_failed"), "Record the refusal reason");
  const diagnostics = JSON.stringify({ body, logs });
  for (const raw of ["SELECT id FROM posts", TOKEN, SERVICE_KEY, JWT]) {
    assert(!diagnostics.includes(raw), "Do not expose raw database details or credentials");
  }
});

const ambiguous: Array<[string, () => Response]> = [
  ["non-2xx despite matching acknowledgment", () => Response.json({ success: true, deleted_id: THREAD }, { status: 502 })],
  ["empty JSON", () => Response.json({})],
  ["invalid JSON", () => new Response("not JSON")],
  ["success without deleted_id", () => Response.json({ success: true })],
  ["success for a different Threads id", () => Response.json({ success: true, deleted_id: OTHER_THREAD })],
  ["matching deleted_id without success true", () => Response.json({ success: false, deleted_id: THREAD })],
  ["transport failure", () => { throw new TypeError("Fixture lost the provider response"); }],
];

for (const [name, reply] of ambiguous) {
  Deno.test(`History does not acknowledge or mark ${name} retryable`, async () => {
    const { body, providerCalls, writes } = await run({ reply });
    assertExactDelete(providerCalls);
    assertEquals(body.ok, false);
    assert(body.deleted !== true);
    assert(body.reason !== "rate_limited");
    assertEquals(writes, []);
  });
}

Deno.test("History exposes an explicit Meta rate limit as a structured refusal", async () => {
  const { response, body, providerCalls, writes } = await run({
    reply: () => Response.json({ error: { code: 4, message: "Application request limit reached" } }, { status: 429 }),
  });
  assertExactDelete(providerCalls);
  assert(response.ok, "The invoke client must be able to read the structured refusal");
  assertEquals({ ok: body.ok, reason: body.reason }, { ok: false, reason: "rate_limited" });
  assert(body.deleted !== true);
  assertEquals(writes, []);
});

Deno.test("Legacy direct-ID caller can still delete without a local History row", async () => {
  const { response, body, providerCalls } = await run({
    body: { thread_id: OTHER_THREAD, social_account_id: ACCOUNT },
    reply: () => Response.json({ success: true, deleted_id: OTHER_THREAD }),
  });
  assertExactDelete(providerCalls, OTHER_THREAD);
  assert(response.ok);
  assertEquals({ ok: body.ok, deleted: body.deleted, thread_id: body.thread_id }, {
    ok: true,
    deleted: true,
    thread_id: OTHER_THREAD,
  });
});
