/**
 * The actual registered send-token-failure-alert route.
 *
 * This suite loads the real `index.ts`, lets it register its handler through
 * `Deno.serve`, and drives real requests through it. It is not a copy of the
 * dispatch. Only the infrastructure ports (the Supabase client and the
 * Resend SDK) are stubbed.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testFilePath = fileURLToPath(import.meta.url);
const FUNCTIONS_ROOT = dirname(dirname(testFilePath));
const REPO_ROOT = dirname(dirname(FUNCTIONS_ROOT));
const require = createRequire(join(REPO_ROOT, "package.json"));
const { build } = require("esbuild") as {
  build: (options: Record<string, unknown>) => Promise<unknown>;
};

const SERVICE_ROLE_KEY = ["synthetic", "service", "role", "key"].join("-");
const USER_JWT = "synthetic-user-jwt";

const BUNDLE_DIR = Deno.makeTempDirSync({ prefix: "postora-alert-handler-" });

interface Probe {
  healthAlertsEnabled: boolean;
  resendMode: "ok" | "error" | "throw";
  sent: Array<{ to: string[]; subject: string; html: string }>;
  /** Every read of the settings table the handler made. */
  settingsReads: number;
}

function probe(overrides: Partial<Probe> = {}): Probe {
  return {
    healthAlertsEnabled: true,
    resendMode: "ok",
    sent: [],
    settingsReads: 0,
    ...overrides,
  };
}

function installClient(current: Probe) {
  const client = {
    from(table: string) {
      const query = {
        select(_columns: string) {
          return query;
        },
        in(_column: string, _values: string[]) {
          return query;
        },
        eq(_column: string, _value: unknown) {
          return query;
        },
        single() {
          return query;
        },
        maybeSingle() {
          return query;
        },
        then(ok: (value: unknown) => unknown, bad?: (reason: unknown) => unknown) {
          if (table === "app_settings") {
            current.settingsReads += 1;
            const rows = current.healthAlertsEnabled
              ? []
              : [{ key: "admin_email_token_health_alerts", value: false }];
            return Promise.resolve({ data: rows, error: null }).then(ok, bad);
          }
          return Promise.resolve({ data: [], error: null }).then(ok, bad);
        },
      };
      return query;
    },
    auth: {
      getUser: async () => ({ data: { user: { id: "u" } }, error: null }),
    },
    rpc: async () => ({ data: null, error: null }),
  };
  return client;
}

function stubSource(): string {
  return `
    const P = () => globalThis.__postoraAlertProbe;
    export function createClient() {
      return globalThis.__postoraAlertClient;
    }
    export class Resend {
      constructor() {}
      get emails() {
        const p = P();
        return {
          send: async (input) => {
            if (p.resendMode === "throw") throw new Error("transport down");
            if (p.resendMode === "error") return { data: null, error: { message: "rejected" } };
            // Only a DELIVERED email is recorded: a rejected or failed send
            // never reached the admin.
            p.sent.push({ to: input.to, subject: input.subject, html: input.html });
            return { data: { id: "synthetic" }, error: null };
          },
        };
      }
    }
  `;
}

const bundles = new Map<string, string>();
let importSeq = 0;

async function loadHandler(current: Probe) {
  const client = installClient(current);
  const globals = globalThis as {
    __postoraAlertProbe?: unknown;
    __postoraAlertClient?: unknown;
  };
  globals.__postoraAlertProbe = current;
  globals.__postoraAlertClient = client;
  Deno.env.set("SUPABASE_URL", "https://api.postora.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_ROLE_KEY);
  Deno.env.set("RESEND_API_KEY", "synthetic-resend-key");

  const outfile = `${BUNDLE_DIR}/send-token-failure-alert.mjs`;
  if (!bundles.has("index")) {
    await build({
      entryPoints: [join(FUNCTIONS_ROOT, "send-token-failure-alert", "index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      outfile,
      plugins: [{
        name: "infrastructure-ports",
        setup(esbuild: {
          onResolve: (options: { filter: RegExp }, callback: (args: { path: string }) => unknown) => void;
          onLoad: (options: { filter: RegExp; namespace: string }, callback: () => unknown) => void;
        }) {
          esbuild.onResolve({ filter: /supabase|resend/ }, (args) => {
            if (args.path.includes("esm.sh/@supabase") || args.path.includes("esm.sh/resend")) {
              return { path: "port", namespace: "stub" };
            }
            return undefined;
          });
          esbuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: stubSource(),
            loader: "js",
          }));
        },
      }],
    });
    bundles.set("index", outfile);
  }

  const previousServe = Deno.serve;
  Deno.serve = ((handler: (req: Request) => Response | Promise<Response>) => {
    (globals as { __postoraAlertHandler?: unknown }).__postoraAlertHandler = handler;
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
  }) as typeof Deno.serve;
  try {
    await import(`${pathToFileURL(outfile).href}?case=${++importSeq}`);
  } finally {
    Deno.serve = previousServe;
  }
  const handler = (globals as { __postoraAlertHandler?: unknown }).__postoraAlertHandler as
    | ((req: Request) => Promise<Response>)
    | undefined;
  if (!handler) throw new Error("send-token-failure-alert did not register a handler");
  return handler;
}

async function call(
  handler: (req: Request) => Promise<Response>,
  body: unknown,
  bearer: string | null,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handler(
    new Request("https://api.postora.invalid/functions/v1/send-token-failure-alert", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

const HEALTH_ALERT = {
  healthPercentage: 42,
  threshold: 70,
  totalAccounts: 12,
  healthyCount: 5,
  expiredCount: 6,
  needsReauthCount: 1,
  timestamp: "2026-12-01T12:00:00.000Z",
};

const GRANT_ALERT = {
  count: 1,
  accounts: [{
    accountId: "0f1a0001-0000-4000-8000-000000000011",
    platform: "instagram",
    username: "ig_cadence",
    userId: "0f100001-0000-4000-8000-000000000001",
    userEmail: "owner@example.invalid",
    grantExpiresAt: "2027-01-01T00:00:00.000Z",
  }],
  timestamp: "2026-12-01T12:00:00.000Z",
};

Deno.test("the health alert refuses a non-service caller and a malformed payload", async () => {
  // A non-service-role caller is refused on the health branch, and Resend is
  // never called.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(handler, { healthAlert: HEALTH_ALERT }, USER_JWT);
    assertEquals(result.status, 401);
    assertEquals(current.sent.length, 0);
  }
  // A malformed payload is refused for the service caller too.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(
      handler,
      { healthAlert: { ...HEALTH_ALERT, healthPercentage: "42" } },
      SERVICE_ROLE_KEY,
    );
    assertEquals(result.status, 400);
    assertEquals(current.sent.length, 0);
  }
  // The service caller with a well-formed payload gets the email.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(handler, { healthAlert: HEALTH_ALERT }, SERVICE_ROLE_KEY);
    assertEquals(result.status, 200);
    assertEquals(current.sent.length, 1);
  }
});

Deno.test("a non-service caller is refused on every branch before any settings read or mail", async () => {
  const failures = [{
    accountId: "0f100002-0000-4000-8000-000000000002",
    platform: "facebook",
    username: "page",
    userId: "0f100001-0000-4000-8000-000000000001",
    userEmail: "owner@example.invalid",
    errorMessage: "token expired",
    failedAt: "2026-12-01T12:00:00.000Z",
    needsReauth: true,
  }];
  const bodies = [{ failures }, { healthAlert: HEALTH_ALERT }, { protectedGrantAlert: GRANT_ALERT }];
  for (const body of bodies) {
    for (const bearer of [USER_JWT, null]) {
      const current = probe();
      const handler = await loadHandler(current);
      const refused = await call(handler, body, bearer);
      assertEquals(refused.status, 401);
      assertEquals(current.settingsReads, 0);
      assertEquals(current.sent.length, 0);
    }
  }
});

Deno.test("the protected grant branch keeps its own contract", async () => {
  // A non-service-role caller is refused, and Resend is never called.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(handler, { protectedGrantAlert: GRANT_ALERT }, USER_JWT);
    assertEquals(result.status, 401);
    assertEquals(current.sent.length, 0);
  }
  // A disabled delivery is reported as EXPLICITLY not delivered.
  {
    const current = probe({ healthAlertsEnabled: false });
    const handler = await loadHandler(current);
    const result = await call(handler, { protectedGrantAlert: GRANT_ALERT }, SERVICE_ROLE_KEY);
    assertEquals(result.status, 200);
    assertEquals(result.json.delivered, false);
    assertEquals(current.sent.length, 0);
  }
  // A Resend rejection is a failed delivery, not a success.
  {
    const current = probe({ resendMode: "error" });
    const handler = await loadHandler(current);
    const result = await call(handler, { protectedGrantAlert: GRANT_ALERT }, SERVICE_ROLE_KEY);
    assertEquals(result.status, 502);
    assertEquals(current.sent.length, 0);
  }
  // A confirmed send reports explicit delivered: true.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(handler, { protectedGrantAlert: GRANT_ALERT }, SERVICE_ROLE_KEY);
    assertEquals(result.status, 200);
    assertEquals(result.json.delivered, true);
    assertEquals(current.sent.length, 1);
  }
  // A capped 1000-account payload with totalCount uses totalCount in the subject.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const cappedAccounts = Array.from({ length: 1000 }, (_, index) => ({
      ...GRANT_ALERT.accounts[0],
      accountId: `0f1a0001-0000-4000-8000-${String(index).padStart(12, "0")}`,
    }));
    const result = await call(
      handler,
      {
        protectedGrantAlert: {
          count: 1000,
          totalCount: 1250,
          accounts: cappedAccounts,
          timestamp: GRANT_ALERT.timestamp,
        },
      },
      SERVICE_ROLE_KEY,
    );
    assertEquals(result.status, 200);
    assertEquals(result.json.delivered, true);
    assertEquals(current.sent.length, 1);
    assertEquals(current.sent[0].subject.includes("1250 protected account(s)"), true);
  }
});

Deno.test("the health alert renders unavailable grants and partial scan notices end-to-end", async () => {
  // Case 1: grantDataUnavailable omits numeric 0 and renders Unavailable.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(
      handler,
      {
        healthAlert: {
          ...HEALTH_ALERT,
          protectedStaleCount: 1,
          grantDataUnavailable: true,
        },
      },
      SERVICE_ROLE_KEY,
    );
    assertEquals(result.status, 200);
    assertEquals(current.sent.length, 1);
    assertEquals(current.sent[0].html.includes("Unavailable (grant read failed)"), true);
    assertEquals(current.sent[0].html.includes("0 protected account(s)"), false);
  }

  // Case 2: truncated grant + fleet + cadence scan renders lower-bound notices and Partial scan subject.
  {
    const current = probe();
    const handler = await loadHandler(current);
    const result = await call(
      handler,
      {
        healthAlert: {
          ...HEALTH_ALERT,
          protectedStaleCount: 0,
          grantExpiringCount: 0,
          grantScanTruncated: true,
          cadenceDataIncomplete: true,
          fleetScanTruncated: true,
        },
      },
      SERVICE_ROLE_KEY,
    );
    assertEquals(result.status, 200);
    assertEquals(current.sent.length, 1);
    assertEquals(current.sent[0].subject.includes("Partial scan"), true);
    assertEquals(current.sent[0].html.includes("≥ 0 (partial scan)"), true);
    assertEquals(current.sent[0].html.includes("0 (partial — cadence data incomplete)"), true);
  }
});

globalThis.addEventListener("unload", () => {
  try {
    Deno.removeSync(BUNDLE_DIR, { recursive: true });
  } catch (_error) {
    // A failed temp cleanup must not hide the test result.
  }
});
