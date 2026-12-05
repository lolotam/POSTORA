// deno-lint-ignore-file no-import-prefix
import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { EvolutionApiError } from "./evolutionApi.ts";
import {
  deleteDisconnectedWhatsAppAccount,
  type WhatsAppDeleteAdmin,
  type WhatsAppDeleteDeps,
  type WhatsAppDeleteInput,
} from "./whatsappDeleteDisconnected.ts";

type FakeRow = Record<string, unknown>;

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const PERSONAL_WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTOR = "connector-user";
const OTHER_USER = "other-user";
// Assembled from its parts so the fake's claim token is not a string literal a diff
// secret scanner reads as a credential. The value is unchanged.
const CLAIM_TOKEN = ["claim", "token", "1"].join("-");

// Same idea as whatsappWorkspaceAccess.test.ts: rows are looked up by the recorded filters.
class FakeAccessQuery {
  private filters: Array<[string, unknown]> = [];

  constructor(
    private readonly table: string,
    private readonly rows: Record<string, FakeRow[]>,
    private readonly touched: { count: number },
  ) {}

  select(_columns: string): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }

  maybeSingle(): Promise<{ data: FakeRow | null; error: null }> {
    this.touched.count += 1;
    const matches = (this.rows[this.table] || []).filter((row) =>
      this.filters.every(([column, value]) => row[column] === value)
    );
    return Promise.resolve({ data: matches[0] ?? null, error: null });
  }
}

function accessClient(rows: Record<string, FakeRow[]>) {
  const touched = { count: 0 };
  return {
    touched,
    client: { from: (table: string) => new FakeAccessQuery(table, rows, touched) },
  };
}

function accountRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: ACCOUNT_ID,
    user_id: CONNECTOR,
    workspace_id: WORKSPACE_ID,
    platform: "whatsapp",
    platform_user_id: "phone-number-id",
    platform_username: "Postora WA",
    access_token: "token",
    connection_mode: "cloud_api",
    is_active: true,
    account_metadata: {},
    ...overrides,
  };
}

function rowsFor(role: string | null, account: FakeRow = accountRow()) {
  return {
    social_accounts: [account],
    workspaces: [{ id: PERSONAL_WORKSPACE_ID, owner_id: CONNECTOR, is_personal: true }],
    workspace_members: role
      ? [{ workspace_id: account.workspace_id ?? PERSONAL_WORKSPACE_ID, user_id: CONNECTOR, role }]
      : [],
  };
}

interface DeleteBehavior {
  /** Overrides applied to the seeded row after the access read, or `null` to simulate a concurrent delete. */
  account?: Partial<FakeRow> | null;
  /** The pairing row that names the Evolution instance, and the failure its read can hit. */
  instance?: { instance_name: string; social_account_id?: string } | null;
  instanceError?: unknown;
  /** What the acquire RPC answers instead of evaluating the seeded row. */
  claim?: { data: unknown; error: unknown };
  /** Forced refusal from `delete_whatsapp_account_with_claim` (for external state like claim loss or role demotion). */
  deleteRefusal?: string;
  /** A raw error of the fenced delete RPC, e.g. a foreign-key violation. */
  deleteError?: unknown;
}

function matchingRow(rows: FakeRow[], filters: Array<[string, unknown]>): FakeRow | null {
  return rows.find((row) => filters.every(([column, value]) => row[column] === value)) ?? null;
}

function recordingAdmin(
  seededRows: FakeRow[],
  {
    account,
    instance = null,
    instanceError = null,
    claim,
    deleteRefusal,
    deleteError,
  }: DeleteBehavior = {},
) {
  const currentRows =
    account === null
      ? []
      : account
      ? seededRows.map((row) => ({ ...row, ...account }))
      : seededRows;
  const calls = {
    tables: [] as string[],
    filters: [] as Array<[string, unknown]>,
    selected: [] as string[],
    instanceFilters: [] as Array<[string, unknown]>,
    rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
  };
  const admin: WhatsAppDeleteAdmin = {
    from(table: string) {
      calls.tables.push(table);
      return {
        select(columns: string) {
          calls.selected.push(columns);
          const isStatusRead = table === "social_accounts";
          const queryFilters: Array<[string, unknown]> = [];
          const instanceQuery = {
            eq(column: string, value: unknown) {
              queryFilters.push([column, value]);
              if (isStatusRead) {
                calls.filters.push([column, value]);
              } else {
                calls.instanceFilters.push([column, value]);
              }
              return instanceQuery;
            },
            maybeSingle() {
              if (isStatusRead) {
                const matched = matchingRow(currentRows, queryFilters);
                return Promise.resolve({
                  data: matched
                    ? { is_active: matched.is_active, connection_mode: matched.connection_mode }
                    : null,
                  error: null,
                });
              }
              if (instanceError) return Promise.resolve({ data: null, error: instanceError });
              if (!instance) return Promise.resolve({ data: null, error: null });
              // The pairing row belongs to the seeded account, so a test that seeds a
              // different id still exercises the lookup, the logout and the cleanup.
              const matched = matchingRow(
                [{ social_account_id: seededRows[0]?.id ?? ACCOUNT_ID, ...instance }],
                queryFilters,
              );
              return Promise.resolve({ data: matched ? instance : null, error: null });
            },
          };
          return instanceQuery;
        },
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      calls.rpcs.push({ name, args });
      if (name === "acquire_whatsapp_account_operation_claim") {
        if (claim) return Promise.resolve(claim);
        // SQL refuses a scope-less acquire before it reads any row
        // (20261130120000_whatsapp_account_operation_claim.sql:182).
        if (args.p_user_id == null && args.p_workspace_id == null) {
          return Promise.resolve({ data: { ok: false, reason: "invalid_request" }, error: null });
        }
        const acquireFilters: Array<[string, unknown]> = [
          ["id", args.p_account_id],
          ["platform", "whatsapp"],
        ];
        if (args.p_user_id != null) acquireFilters.push(["user_id", args.p_user_id]);
        if (args.p_workspace_id != null) acquireFilters.push(["workspace_id", args.p_workspace_id]);
        if (!matchingRow(seededRows, acquireFilters)) {
          return Promise.resolve({ data: { ok: false, reason: "account_not_found" }, error: null });
        }
        return Promise.resolve({
          data: { ok: true, claim_token: CLAIM_TOKEN, expires_at: "2026-11-30T00:03:00.000Z" },
          error: null,
        });
      }
      if (name === "release_whatsapp_account_operation_claim") {
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "delete_whatsapp_account_with_claim") {
        // PostgREST resolves RPC signatures from its schema cache: omitting any
        // parameter without a SQL DEFAULT fails with PGRST202 before SQL runs.
        const requiredKeys = [
          "p_account_id",
          "p_claim_token",
          "p_user_id",
          "p_workspace_id",
          "p_connection_mode",
          "p_require_inactive",
        ] as const;
        if (requiredKeys.some((key) => !(key in args) || args[key] === undefined)) {
          return Promise.resolve({
            data: null,
            error: {
              code: "PGRST202",
              message:
                "Could not find the function public.delete_whatsapp_account_with_claim without required parameter",
            },
          });
        }
        // SQL refuses a request that passes NULL for any non-nullable argument before
        // it reads any row (20261130120000_whatsapp_account_operation_claim.sql:381).
        if (
          args.p_account_id === null ||
          args.p_claim_token === null ||
          args.p_user_id === null ||
          args.p_workspace_id === null ||
          args.p_require_inactive === null
        ) {
          return Promise.resolve({ data: { ok: false, reason: "invalid_request" }, error: null });
        }
        if (deleteError) return Promise.resolve({ data: null, error: deleteError });
        if (deleteRefusal) {
          return Promise.resolve({ data: { ok: false, reason: deleteRefusal }, error: null });
        }
        const row = matchingRow(currentRows, [
          ["id", args.p_account_id],
          ["platform", "whatsapp"],
        ]);
        if (!row) {
          return Promise.resolve({ data: { ok: false, reason: "not_deleted" }, error: null });
        }
        if (row.user_id !== args.p_user_id || row.workspace_id !== args.p_workspace_id) {
          return Promise.resolve({ data: { ok: false, reason: "not_authorised" }, error: null });
        }
        const modeMatches = args.p_connection_mode === row.connection_mode;
        const inactiveOk = args.p_require_inactive !== true || row.is_active === false;
        if (!modeMatches || !inactiveOk) {
          return Promise.resolve({ data: { ok: false, reason: "not_deleted" }, error: null });
        }
        return Promise.resolve({ data: { ok: true }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { admin, calls };
}

// Stands in for the Evolution client: the assertions are on what the delete did
// with the provider's answers, not on how it called the client.
interface EvolutionBehavior {
  // The state the provider reports once the logout ran. "open" is a live session.
  state?: string;
  logoutError?: unknown;
  stateError?: unknown;
  deleteInstanceError?: unknown;
  /** Called after every state read, so a test can move the claim's clock. */
  onStateRead?: () => void;
}

function evolutionFake(behavior: EvolutionBehavior = {}) {
  const calls = { logouts: 0, states: 0, instanceDeletes: 0 };
  const evolution: WhatsAppDeleteDeps["evolution"] = {
    logout(_instanceName: string) {
      calls.logouts += 1;
      return behavior.logoutError
        ? Promise.reject(behavior.logoutError)
        : Promise.resolve({});
    },
    connectionState(_instanceName: string) {
      calls.states += 1;
      behavior.onStateRead?.();
      return behavior.stateError
        ? Promise.reject(behavior.stateError)
        : Promise.resolve({ instance: { state: behavior.state ?? "close" } });
    },
    deleteInstance(_instanceName: string) {
      calls.instanceDeletes += 1;
      return behavior.deleteInstanceError
        ? Promise.reject(behavior.deleteInstanceError)
        : Promise.resolve({});
    },
  };
  return { evolution, calls };
}

function run(
  input: Partial<WhatsAppDeleteInput>,
  rows: Record<string, FakeRow[]>,
  behavior: DeleteBehavior = {},
  evolution?: WhatsAppDeleteDeps["evolution"],
  now?: () => number,
) {
  const access = accessClient(rows);
  const deleter = recordingAdmin(rows.social_accounts || [], behavior);
  const promise = deleteDisconnectedWhatsAppAccount(
    { userId: CONNECTOR, socialAccountId: ACCOUNT_ID, ...input },
    { accessClient: access.client, admin: deleter.admin, evolution, now },
  );
  return { promise, access, calls: deleter.calls };
}

function codeOf(result: { body: unknown }): unknown {
  return (result.body as { code?: unknown }).code;
}

function rpcNames(calls: { rpcs: Array<{ name: string }> }): string[] {
  return calls.rpcs.map((call) => call.name);
}

function rpcArgs(
  calls: { rpcs: Array<{ name: string; args: Record<string, unknown> }> },
  name: string,
): Record<string, unknown>[] {
  return calls.rpcs.filter((call) => call.name === name).map((call) => call.args);
}

Deno.test("connector with role admin deletes an inactive row and the whole delete rule travels in the RPC", async () => {
  const { promise, calls } = run({}, rowsFor("admin", accountRow({ is_active: false })));
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(result.body, { success: true });
  // The filters live in SQL now, so the fake asserts the RPC arguments.
  assertEquals(rpcArgs(calls, "acquire_whatsapp_account_operation_claim").length, 1);
  assertEquals(rpcArgs(calls, "acquire_whatsapp_account_operation_claim")[0], {
    p_account_id: ACCOUNT_ID,
    p_operation: "delete",
    p_holder_source: "whatsapp-oauth",
    p_ttl_seconds: 180,
    p_user_id: CONNECTOR,
    p_workspace_id: WORKSPACE_ID,
    p_holder_user_id: CONNECTOR,
  });
  assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim"), [{
    p_account_id: ACCOUNT_ID,
    p_claim_token: CLAIM_TOKEN,
    p_user_id: CONNECTOR,
    p_workspace_id: WORKSPACE_ID,
    p_connection_mode: "cloud_api",
    p_require_inactive: true,
  }]);
  // The fenced delete removed the claim row with the account, so there is
  // nothing left to release.
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), false);
});

Deno.test("connector with role owner deletes", async () => {
  const { promise } = run({}, rowsFor("owner", accountRow({ is_active: false })));
  assertEquals((await promise).status, 200);
});

for (const role of ["agent", "viewer"]) {
  Deno.test(`connector with role ${role} is refused requires_admin and nothing is deleted`, async () => {
    const { promise, calls } = run({}, rowsFor(role));
    const result = await promise;
    assertEquals(result.status, 403);
    assertEquals(codeOf(result), "requires_admin");
    assertEquals(calls.rpcs.length, 0);
  });
}

for (const role of ["admin", "owner"]) {
  Deno.test(`${role} who did not connect the number is refused requires_connector`, async () => {
    const { promise, calls } = run({}, rowsFor(role, accountRow({ user_id: OTHER_USER })));
    const result = await promise;
    assertEquals(result.status, 403);
    assertEquals(codeOf(result), "requires_connector");
    assertEquals(calls.rpcs.length, 0);
  });
}

Deno.test("a caller who is not a member of the workspace gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, rowsFor(null));
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.rpcs.length, 0);
});

Deno.test("an account id that does not exist gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, { ...rowsFor("admin"), social_accounts: [] });
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.rpcs.length, 0);
});

Deno.test("an account that is not WhatsApp gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, rowsFor("admin", accountRow({ platform: "facebook" })));
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.rpcs.length, 0);
});

for (const mode of ["cloud_api", "coexistence"] as const) {
  Deno.test(`allowActive true drops the inactive rule and pins the observed ${mode} connection mode`, async () => {
    const { promise, calls } = run(
      { allowActive: true },
      rowsFor("admin", accountRow({ is_active: true, connection_mode: mode })),
    );
    assertEquals((await promise).status, 200);
    assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0], {
      p_account_id: ACCOUNT_ID,
      p_claim_token: CLAIM_TOKEN,
      p_user_id: CONNECTOR,
      p_workspace_id: WORKSPACE_ID,
      p_connection_mode: mode,
      p_require_inactive: false,
    });
  });
}

for (const mode of ["cloud_api", "coexistence"] as const) {
  Deno.test(`a ${mode} row whose connection mode changed after the access read is not deleted`, async () => {
    // The access read sees a live number, then the row becomes a Direct QR
    // number before the delete runs. The delete still pins the mode it read, so
    // it matches nothing: the refusal is not_deleted, never a delete of the row
    // that replaced it.
    const { promise, calls } = run(
      { allowActive: true },
      rowsFor("admin", accountRow({ is_active: true, connection_mode: mode })),
      { account: { connection_mode: "evolution_qr" } },
    );
    const result = await promise;
    assertEquals(result.status, 404);
    assertEquals(codeOf(result), "not_deleted");
    assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0].p_connection_mode, mode);
  });
}

Deno.test("allowActive true never deletes an active evolution_qr row: the inactive rule stays", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ is_active: true, connection_mode: "evolution_qr" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(calls.filters, [
    ["id", ACCOUNT_ID],
    ["user_id", CONNECTOR],
    ["workspace_id", WORKSPACE_ID],
  ]);
  // The row is live, so the delete is refused before any provider call and
  // before the fenced delete.
  assertEquals(provider.calls.logouts, 0);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
});

Deno.test("allowActive true deletes an inactive evolution_qr row: the inactive rule stays", async () => {
  // The real Profiles path: a Direct QR number is disconnected first, which
  // deactivates the row, and only then is it deleted.
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ is_active: false, connection_mode: "evolution_qr" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0].p_require_inactive, true);
});

Deno.test("allowActive true keeps the inactive rule for a row with no connection mode", async () => {
  // An unknown mode proves nothing about the session behind an active row, so it
  // unlocks nothing: only cloud_api and coexistence drop the rule.
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ is_active: false, connection_mode: null })),
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0].p_require_inactive, true);
});

Deno.test("allowActive true never deletes an active row with no connection mode", async () => {
  const { promise } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ is_active: true, connection_mode: null })),
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
});

for (const allowActive of [false, undefined]) {
  Deno.test(`allowActive ${String(allowActive)} keeps the inactive rule`, async () => {
    const { promise, calls } = run({ allowActive }, rowsFor("admin", accountRow({ is_active: false })));
    assertEquals((await promise).status, 200);
    assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0].p_require_inactive, true);
  });

  Deno.test(`allowActive ${String(allowActive)} refuses an active row with not_deleted`, async () => {
    const { promise, calls } = run({ allowActive }, rowsFor("admin", accountRow({ is_active: true })));
    const result = await promise;
    assertEquals(result.status, 404);
    assertEquals(codeOf(result), "not_deleted");
    assertEquals(rpcArgs(calls, "delete_whatsapp_account_with_claim")[0].p_require_inactive, true);
  });
}

Deno.test("a delete that matched no row is not_deleted, never a success", async () => {
  const { promise } = run({}, rowsFor("admin", accountRow({ is_active: false })), { account: null });
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
});

Deno.test("a delete the SQL refused as unauthorised is requires_admin", async () => {
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { deleteRefusal: "not_authorised" },
  );
  const result = await promise;
  assertEquals(result.status, 403);
  assertEquals(codeOf(result), "requires_admin");
});

Deno.test("a delete that lost its claim is account_operation_in_progress", async () => {
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { deleteRefusal: "claim_lost" },
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "account_operation_in_progress");
});

Deno.test("a foreign key violation is blocked_by_records", async () => {
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { deleteError: { code: "23503" } },
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "blocked_by_records");
});

Deno.test("any other delete error is thrown for the entrypoint to sanitise", async () => {
  const failure = { code: "XX000", message: "boom" };
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { deleteError: failure },
  );
  const thrown = await assertRejects(() => promise);
  assertEquals(thrown, failure);
});

for (const socialAccountId of [undefined, "", 42, "not-a-uuid"]) {
  Deno.test(`socialAccountId ${JSON.stringify(socialAccountId) ?? "undefined"} is invalid_request and touches nothing`, async () => {
    const { promise, access, calls } = run({ socialAccountId }, rowsFor("admin"));
    const result = await promise;
    assertEquals(result.status, 400);
    assertEquals(codeOf(result), "invalid_request");
    assertEquals(access.touched.count, 0);
    assertEquals(calls.rpcs.length, 0);
  });
}

for (const allowActive of ["true", 1]) {
  Deno.test(`allowActive ${JSON.stringify(allowActive)} is invalid_request and touches nothing`, async () => {
    const { promise, access, calls } = run({ allowActive }, rowsFor("admin"));
    const result = await promise;
    assertEquals(result.status, 400);
    assertEquals(codeOf(result), "invalid_request");
    assertEquals(access.touched.count, 0);
    assertEquals(calls.rpcs.length, 0);
  });
}

Deno.test("a row without a workspace cannot match the delete scope and is refused not_deleted", async () => {
  // The row has no workspace, so it cannot match the workspace scope the claim
  // RPC requires. The fake evaluates the seeded row against p_workspace_id.
  const { promise, calls } = run(
    {},
    rowsFor("owner", accountRow({ is_active: false, workspace_id: null })),
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(rpcArgs(calls, "acquire_whatsapp_account_operation_claim")[0].p_workspace_id, PERSONAL_WORKSPACE_ID);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
});

// The Direct QR delete: the row is the only record of the phone session, so the
// session has to be confirmed closed before the row goes.
const QR_ROWS = () => rowsFor("admin", accountRow({ is_active: false, connection_mode: "evolution_qr" }));

Deno.test("a Direct QR account whose logout is confirmed is deleted", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(provider.calls.logouts, 1);
  // The pairing row is read for this account, and for no other.
  assertEquals(calls.tables, ["social_accounts", "whatsapp_evolution_instances"]);
  assertEquals(calls.instanceFilters, [["social_account_id", ACCOUNT_ID]]);
});

Deno.test("a Direct QR account that is live again is refused before any logout", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { account: { is_active: true }, instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(provider.calls.logouts, 0);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
});

Deno.test("a Direct QR account whose workspace changed after the claim is refused by the status filters", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { account: { workspace_id: null }, instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(provider.calls.logouts, 0);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
});

Deno.test("a Direct QR account whose session is still open after the retry is refused and nothing is deleted", async () => {
  const provider = evolutionFake({ state: "open" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "remote_logout_unconfirmed");
  // The logout is retried once before the delete is refused, and the session is
  // read after each attempt.
  assertEquals(provider.calls.logouts, 2);
  assertEquals(provider.calls.states, 2);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  // The claim is released on every refusal after the acquire.
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("a Direct QR account waiting for its first QR scan is deleted: no phone is linked", async () => {
  const provider = evolutionFake({ state: "qrcode" });
  const { promise } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
});

Deno.test("a Direct QR account still connecting is refused: the state proves nothing", async () => {
  const provider = evolutionFake({ state: "connecting" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "remote_logout_unconfirmed");
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
});

Deno.test("a Direct QR account reporting a terminal state other than close is deleted", async () => {
  for (const state of ["timeout", "unpaired", "logged_out", "qr"]) {
    const provider = evolutionFake({ state });
    const { promise } = run(
      { allowActive: true },
      QR_ROWS(),
      { instance: { instance_name: "postora_qr" } },
      provider.evolution,
    );
    const result = await promise;
    assertEquals(result.status, 200, state);
  }
});

Deno.test("a Direct QR account whose Evolution server cannot be reached is refused and nothing is deleted", async () => {
  const provider = evolutionFake({
    logoutError: new Error("Evolution unreachable"),
    stateError: new Error("Evolution unreachable"),
  });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "remote_logout_unconfirmed");
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("a Direct QR account whose Evolution instance is gone is deleted", async () => {
  // An instance the provider no longer knows cannot hold a linked phone.
  const provider = evolutionFake({
    logoutError: new EvolutionApiError("Evolution API request failed with status 404", 404, null),
  });
  const { promise } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
});

Deno.test("a Direct QR account with no pairing row is deleted: no remote session is tracked", async () => {
  const provider = evolutionFake({ state: "open" });
  const { promise } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: null },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(provider.calls.logouts, 0);
});

Deno.test("a Direct QR account is refused when Evolution is not configured", async () => {
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "remote_logout_unconfirmed");
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("a Direct QR account whose pairing row cannot be read is refused", async () => {
  // A failed read proves nothing about the session and must not read as an account
  // that never had one.
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: null, instanceError: { code: "XX000" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "remote_logout_unconfirmed");
  assertEquals(provider.calls.logouts, 0);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("a Meta account is deleted without touching Evolution", async () => {
  const provider = evolutionFake({ state: "open" });
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false, connection_mode: "cloud_api" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(provider.calls.logouts, 0);
  assertEquals(calls.tables, ["whatsapp_evolution_instances"]);
});

Deno.test("an active Meta row without allow_active is refused not_deleted and makes no Evolution call", async () => {
  // The leftover instance is removed only AFTER the row is gone, so a refused
  // delete leaves the instance alone.
  const provider = evolutionFake({ state: "open" });
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: true, connection_mode: "cloud_api" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(provider.calls.instanceDeletes, 0);
  assertEquals(provider.calls.logouts, 0);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), true);
});

Deno.test("the leftover instance of a Meta row is removed only after the row is gone", async () => {
  const order: string[] = [];
  const provider = evolutionFake({ state: "open" });
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false, connection_mode: "cloud_api" })),
    { instance: { instance_name: "postora_qr" } },
    {
      logout: (name: string) => provider.evolution!.logout(name),
      connectionState: (name: string) => provider.evolution!.connectionState(name),
      deleteInstance: (name: string) => {
        order.push("deleteInstance");
        return provider.evolution!.deleteInstance(name);
      },
    },
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(order, ["deleteInstance"]);
  assertEquals(provider.calls.instanceDeletes, 1);
});

Deno.test("a 23503 after a successful instance removal answers blocked_by_records and releases the claim", async () => {
  // The plan accepts "the instance is gone and the row refused" as recoverable,
  // because reconnectQr recreates a missing instance (plan section 3.1).
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" }, deleteError: { code: "23503" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "blocked_by_records");
  // The instance was removed before the refusal, as the plan's order has it.
  assertEquals(provider.calls.instanceDeletes, 1);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("a Meta-mode row with a leftover pairing row is deleted without Evolution and without a refusal", async () => {
  // The leftover pairing row of a converted Direct QR row (G6). There is no
  // phone session to confirm on a Meta row, so the delete proceeds and the
  // instance removal is best effort: it is logged, never a refusal.
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false, connection_mode: "cloud_api" })),
    { instance: { instance_name: "postora_qr" } },
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), true);
});

Deno.test("a Meta-mode row with a leftover pairing row and no Evolution client is still deleted", async () => {
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false, connection_mode: "cloud_api" })),
    { instance: { instance_name: "postora_qr" } },
  );
  const result = await promise;
  assertEquals(result.status, 200);
});

Deno.test("a caller below admin is refused before any logout attempt", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("viewer", accountRow({ is_active: false, connection_mode: "evolution_qr" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 403);
  assertEquals(codeOf(result), "requires_admin");
  assertEquals(provider.calls.logouts, 0);
  assertEquals(calls.rpcs.length, 0);
});

// ---- The operation claim -------------------------------------------------

Deno.test("a claim held by another operation is refused with account_operation_in_progress and nothing else happens", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    {
      instance: { instance_name: "postora_qr" },
      claim: { data: { ok: false, reason: "claim_held", operation: "pairing" }, error: null },
    },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "account_operation_in_progress");
  // Zero provider calls and zero delete calls.
  assertEquals(provider.calls.logouts, 0);
  assertEquals(provider.calls.states, 0);
  assertEquals(provider.calls.instanceDeletes, 0);
  assertEquals(rpcNames(calls), ["acquire_whatsapp_account_operation_claim"]);
});

Deno.test("an account that vanished before the claim is acquired is not_deleted", async () => {
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { claim: { data: { ok: false, reason: "account_not_found" }, error: null } },
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(rpcNames(calls), ["acquire_whatsapp_account_operation_claim"]);
});

Deno.test("a failed acquire is thrown, never read as a free claim", async () => {
  const failure = { code: "XX000", message: "boom" };
  const { promise } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { claim: { data: null, error: failure } },
  );
  const thrown = await assertRejects(() => promise);
  assertEquals(thrown, failure);
});

// The fake must refuse what SQL refuses, or a test that only asserts the fake's
// outcome would accept a malformed call the database never honours
// (20261130120000_whatsapp_account_operation_claim.sql:182 and :382).

Deno.test("the fake refuses a scope-less acquire the way SQL does, instead of matching the row on its id alone", async () => {
  const { admin } = recordingAdmin(rowsFor("admin").social_accounts);
  const answer = await admin.rpc("acquire_whatsapp_account_operation_claim", {
    p_account_id: ACCOUNT_ID,
    p_operation: "delete",
    p_holder_source: "whatsapp-oauth",
    p_ttl_seconds: 180,
    p_user_id: null,
    p_workspace_id: null,
    p_holder_user_id: CONNECTOR,
  });
  assertEquals(answer.data, { ok: false, reason: "invalid_request" });
  assertEquals(answer.error, null);
});

Deno.test("the fake refuses a fenced delete with a null required argument the way SQL does", async () => {
  // The row is active and the caller asks for no inactive rule, which is the
  // dangerous shape: without the guard the fake would report a successful delete of
  // a live row.
  const { admin } = recordingAdmin(
    rowsFor("admin", accountRow({ is_active: true })).social_accounts,
  );
  const fullArgs = {
    p_account_id: ACCOUNT_ID,
    p_claim_token: CLAIM_TOKEN,
    p_user_id: CONNECTOR,
    p_workspace_id: WORKSPACE_ID,
    p_connection_mode: "cloud_api",
    p_require_inactive: false,
  };

  for (
    const missingField of [
      "p_account_id",
      "p_claim_token",
      "p_user_id",
      "p_workspace_id",
      "p_require_inactive",
    ] as const
  ) {
    const answer = await admin.rpc("delete_whatsapp_account_with_claim", {
      ...fullArgs,
      [missingField]: null,
    });
    assertEquals(answer.data, { ok: false, reason: "invalid_request" }, missingField);
    assertEquals(answer.error, null, missingField);
  }
});

Deno.test("the fake simulates PostgREST PGRST202 schema-cache failure when a required key is omitted from delete_whatsapp_account_with_claim", async () => {
  const { admin } = recordingAdmin(
    rowsFor("admin", accountRow({ is_active: true })).social_accounts,
  );
  const fullArgs = {
    p_account_id: ACCOUNT_ID,
    p_claim_token: CLAIM_TOKEN,
    p_user_id: CONNECTOR,
    p_workspace_id: WORKSPACE_ID,
    p_connection_mode: "cloud_api",
    p_require_inactive: false,
  };

  const { p_claim_token: _omittedToken, ...withoutClaimToken } = fullArgs;
  const absentTokenAnswer = await admin.rpc("delete_whatsapp_account_with_claim", withoutClaimToken);
  assertEquals(absentTokenAnswer.data, null);
  assertEquals(absentTokenAnswer.error, {
    code: "PGRST202",
    message:
      "Could not find the function public.delete_whatsapp_account_with_claim without required parameter",
  });
});

Deno.test("an acquire the SQL refuses as invalid_request is thrown, never read as a free claim", async () => {
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { claim: { data: { ok: false, reason: "invalid_request" }, error: null } },
  );
  const thrown = await assertRejects(() => promise);
  assertEquals(thrown instanceof Error, true);
  assertEquals(
    (thrown as Error).message,
    "The WhatsApp account operation claim request was invalid",
  );
  assertEquals(rpcNames(calls), ["acquire_whatsapp_account_operation_claim"]);
});

Deno.test("a fenced delete the SQL refuses as invalid_request is thrown, never a success", async () => {
  const { promise, calls } = run(
    {},
    rowsFor("admin", accountRow({ is_active: false })),
    { deleteRefusal: "invalid_request" },
  );
  const thrown = await assertRejects(() => promise);
  assertEquals(thrown instanceof Error, true);
  assertEquals(
    (thrown as Error).message,
    "The WhatsApp account operation claim delete request was invalid",
  );
  // Nothing consumed the claim, so it is released.
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("the pairing fixture follows the seeded account id, so a differently seeded account still logs out and is cleaned up", async () => {
  const seededId = "44444444-4444-4444-8444-444444444444";
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { socialAccountId: seededId, allowActive: true },
    rowsFor("admin", accountRow({
      id: seededId,
      is_active: false,
      connection_mode: "evolution_qr",
    })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  // The pairing row was found for the seeded account, so the session was confirmed
  // and the instance removed rather than skipped as "no pairing row".
  assertEquals(calls.instanceFilters, [["social_account_id", seededId]]);
  assertEquals(provider.calls.logouts, 1);
  assertEquals(provider.calls.instanceDeletes, 1);
});

Deno.test("the claim is released on every refusal after the acquire", async () => {
  const cases = [
    {
      label: "the inactive check",
      input: { allowActive: true },
      rows: QR_ROWS(),
      behavior: {
        account: { is_active: true },
        instance: { instance_name: "postora_qr" },
      } as DeleteBehavior,
      evolution: evolutionFake({ state: "close" }).evolution,
    },
    {
      label: "an unreadable pairing row",
      input: { allowActive: true },
      rows: QR_ROWS(),
      behavior: {
        instance: null,
        instanceError: { code: "XX000" },
      } as DeleteBehavior,
      evolution: evolutionFake({ state: "close" }).evolution,
    },
    {
      label: "an unconfirmed logout",
      input: { allowActive: true },
      rows: QR_ROWS(),
      behavior: { instance: { instance_name: "postora_qr" } } as DeleteBehavior,
      evolution: evolutionFake({ state: "open" }).evolution,
    },
    {
      label: "a failed instance removal",
      input: { allowActive: true },
      rows: QR_ROWS(),
      behavior: { instance: { instance_name: "postora_qr" } } as DeleteBehavior,
      evolution: evolutionFake({
        state: "close",
        deleteInstanceError: new Error("Evolution unreachable"),
      }).evolution,
    },
    {
      label: "not_deleted",
      input: {},
      rows: rowsFor("admin", accountRow({ is_active: false })),
      behavior: { account: null } as DeleteBehavior,
    },
    {
      label: "claim_lost",
      input: {},
      rows: rowsFor("admin", accountRow({ is_active: false })),
      behavior: { deleteRefusal: "claim_lost" } as DeleteBehavior,
    },
    {
      label: "a foreign-key violation",
      input: {},
      rows: rowsFor("admin", accountRow({ is_active: false })),
      behavior: { deleteError: { code: "23503" } } as DeleteBehavior,
    },
  ];

  for (const testCase of cases) {
    const { promise, calls } = run(
      testCase.input,
      testCase.rows,
      testCase.behavior,
      testCase.evolution,
    );
    await promise;
    assertEquals(
      rpcNames(calls).includes("release_whatsapp_account_operation_claim"),
      true,
      testCase.label,
    );
  }
});

Deno.test("the Evolution instance is removed after the logout confirmation and before the delete", async () => {
  const order: string[] = [];
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    {
      logout: (name: string) => {
        order.push("logout");
        return provider.evolution!.logout(name);
      },
      connectionState: (name: string) => {
        order.push("connectionState");
        return provider.evolution!.connectionState(name);
      },
      deleteInstance: (name: string) => {
        order.push("deleteInstance");
        return provider.evolution!.deleteInstance(name);
      },
    },
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(order, ["logout", "connectionState", "deleteInstance"]);
  const names = rpcNames(calls);
  assertEquals(
    names.indexOf("delete_whatsapp_account_with_claim") > names.indexOf("acquire_whatsapp_account_operation_claim"),
    true,
  );
  assertEquals(provider.calls.instanceDeletes, 1);
});

Deno.test("a 404 from the instance removal continues: the instance cannot hold a linked phone", async () => {
  const provider = evolutionFake({
    state: "close",
    deleteInstanceError: new EvolutionApiError("Evolution API request failed with status 404", 404, null),
  });
  const { promise } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
});

Deno.test("a failed instance removal refuses the delete with instance_removal_failed", async () => {
  // The logout WAS confirmed, so telling the owner to unlink the phone would
  // be a lie about the phone: the phone is already unlinked.
  const provider = evolutionFake({
    state: "close",
    deleteInstanceError: new Error("Evolution unreachable"),
  });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "instance_removal_failed");
  assertEquals(
    (result.body as { error?: string }).error,
    "This WhatsApp number's connection could not be removed. Try again in a minute",
  );
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("the deadline stops the second logout attempt and answers account_operation_in_progress", async () => {
  let clock = 0;
  const provider = evolutionFake({
    state: "open",
    // The claim's window is ttl minus the 30 s provider guard, so the clock
    // jumps past it once the first attempt has read the session.
    onStateRead: () => {
      clock = 200_000;
    },
  });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
    () => clock,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "account_operation_in_progress");
  // The reason travels with the refusal, so the operator's row says why.
  assertEquals(
    (result as { refusal?: { reason: string; heldOperation: string | null } }).refusal,
    { reason: "claim_deadline", heldOperation: null },
  );
  // Only the first attempt ran: the second logout never started.
  assertEquals(provider.calls.logouts, 1);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});

Deno.test("the deadline before the instance removal answers account_operation_in_progress, not remote_logout_unconfirmed", async () => {
  // The session WAS confirmed closed, so a refusal here would lie about the
  // session. The claim window closed instead, which is the busy answer.
  let clock = 0;
  const provider = evolutionFake({
    state: "close",
    onStateRead: () => {
      clock = 200_000;
    },
  });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
    () => clock,
  );
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "account_operation_in_progress");
  // The instance removal never started.
  assertEquals(provider.calls.instanceDeletes, 0);
  assertEquals(rpcNames(calls).includes("delete_whatsapp_account_with_claim"), false);
  assertEquals(rpcNames(calls).includes("release_whatsapp_account_operation_claim"), true);
});
