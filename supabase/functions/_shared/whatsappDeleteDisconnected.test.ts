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

// Records every eq pair in order and resolves the configured result from select.
// When `deleteRow` is given, the row as it looks when the delete runs is matched
// against the recorded filters, the way Postgres would: a row that no longer fits
// the filter matches nothing.
interface DeleteBehavior {
  // What the delete returns regardless of the filters it was given.
  result?: { data: unknown; error: unknown };
  // The row as it looks when the delete runs. It decides the outcome.
  deleteRow?: FakeRow;
  // The pairing row that names the Evolution instance, and the failure its read
  // can hit. A missing row means no remote session is tracked for the account.
  instance?: { instance_name: string } | null;
  instanceError?: unknown;
  // Whether the account row is live when the Direct QR check reads it.
  accountActive?: boolean;
}

function recordingAdmin({
  result = { data: [{ id: ACCOUNT_ID }], error: null },
  deleteRow,
  instance = null,
  instanceError = null,
  accountActive = false,
}: DeleteBehavior = {}) {
  const calls = {
    tables: [] as string[],
    deletes: 0,
    filters: [] as Array<[string, unknown]>,
    selected: [] as string[],
    instanceFilters: [] as Array<[string, unknown]>,
  };
  const filter = {
    eq(column: string, value: unknown) {
      calls.filters.push([column, value]);
      return filter;
    },
    select(columns: string) {
      calls.selected.push(columns);
      if (!deleteRow) return Promise.resolve(result);
      const matches = calls.filters.every(([column, value]) => deleteRow[column] === value);
      return Promise.resolve(
        matches ? { data: [{ id: deleteRow.id }], error: null } : { data: [], error: null },
      );
    },
  };
  const admin: WhatsAppDeleteAdmin = {
    from(table: string) {
      calls.tables.push(table);
      return {
        delete() {
          calls.deletes += 1;
          return filter;
        },
        select(_columns: string) {
          const isStatusRead = table === "social_accounts";
          const instanceQuery = {
            eq(column: string, value: unknown) {
              if (!isStatusRead) calls.instanceFilters.push([column, value]);
              return instanceQuery;
            },
            maybeSingle() {
              return Promise.resolve(
                isStatusRead
                  ? { data: { is_active: accountActive }, error: null }
                  : { data: instance, error: instanceError },
              );
            },
          };
          return instanceQuery;
        },
      };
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
}

function evolutionFake(behavior: EvolutionBehavior = {}) {
  const calls = { logouts: 0, states: 0 };
  const evolution: WhatsAppDeleteDeps["evolution"] = {
    logout(_instanceName: string) {
      calls.logouts += 1;
      return behavior.logoutError
        ? Promise.reject(behavior.logoutError)
        : Promise.resolve({});
    },
    connectionState(_instanceName: string) {
      calls.states += 1;
      return behavior.stateError
        ? Promise.reject(behavior.stateError)
        : Promise.resolve({ instance: { state: behavior.state ?? "close" } });
    },
  };
  return { evolution, calls };
}

function run(
  input: Partial<WhatsAppDeleteInput>,
  rows: Record<string, FakeRow[]>,
  behavior: DeleteBehavior = {},
  evolution?: WhatsAppDeleteDeps["evolution"],
) {
  const access = accessClient(rows);
  const deleter = recordingAdmin(behavior);
  const promise = deleteDisconnectedWhatsAppAccount(
    { userId: CONNECTOR, socialAccountId: ACCOUNT_ID, ...input },
    { accessClient: access.client, admin: deleter.admin, evolution },
  );
  return { promise, access, calls: deleter.calls };
}

function codeOf(result: { body: unknown }): unknown {
  return (result.body as { code?: unknown }).code;
}

Deno.test("connector with role admin deletes an inactive row with every condition in the filter", async () => {
  const { promise, calls } = run({}, rowsFor("admin"));
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(result.body, { success: true });
  assertEquals(calls.tables, ["social_accounts"]);
  assertEquals(calls.filters, [
    ["id", ACCOUNT_ID],
    ["user_id", CONNECTOR],
    ["platform", "whatsapp"],
    ["workspace_id", WORKSPACE_ID],
    ["is_active", false],
  ]);
  assertEquals(calls.selected, ["id"]);
});

Deno.test("connector with role owner deletes", async () => {
  const { promise } = run({}, rowsFor("owner"));
  assertEquals((await promise).status, 200);
});

for (const role of ["agent", "viewer"]) {
  Deno.test(`connector with role ${role} is refused requires_admin and nothing is deleted`, async () => {
    const { promise, calls } = run({}, rowsFor(role));
    const result = await promise;
    assertEquals(result.status, 403);
    assertEquals(codeOf(result), "requires_admin");
    assertEquals(calls.deletes, 0);
  });
}

for (const role of ["admin", "owner"]) {
  Deno.test(`${role} who did not connect the number is refused requires_connector`, async () => {
    const { promise, calls } = run({}, rowsFor(role, accountRow({ user_id: OTHER_USER })));
    const result = await promise;
    assertEquals(result.status, 403);
    assertEquals(codeOf(result), "requires_connector");
    assertEquals(calls.deletes, 0);
  });
}

Deno.test("a caller who is not a member of the workspace gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, rowsFor(null));
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.deletes, 0);
});

Deno.test("an account id that does not exist gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, { ...rowsFor("admin"), social_accounts: [] });
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.deletes, 0);
});

Deno.test("an account that is not WhatsApp gets not_found and nothing is deleted", async () => {
  const { promise, calls } = run({}, rowsFor("admin", accountRow({ platform: "facebook" })));
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_found");
  assertEquals(calls.deletes, 0);
});

for (const mode of ["cloud_api", "coexistence"] as const) {
  Deno.test(`allowActive true drops the is_active filter and pins the observed ${mode} connection mode`, async () => {
    const { promise, calls } = run(
      { allowActive: true },
      rowsFor("admin", accountRow({ connection_mode: mode })),
    );
    assertEquals((await promise).status, 200);
    assertEquals(calls.filters, [
      ["id", ACCOUNT_ID],
      ["user_id", CONNECTOR],
      ["platform", "whatsapp"],
      ["workspace_id", WORKSPACE_ID],
      ["connection_mode", mode],
    ]);
  });
}

for (const mode of ["cloud_api", "coexistence"] as const) {
  Deno.test(`a ${mode} row whose connection mode changed after the access read is not deleted`, async () => {
    // The access read sees a live number, then the row becomes a Direct QR number
    // before the delete runs. The delete still pins the mode it read, so it matches
    // nothing: the refusal is not_deleted, never a delete of the row that replaced it.
    const { promise, calls } = run(
      { allowActive: true },
      rowsFor("admin", accountRow({ connection_mode: mode })),
      { deleteRow: accountRow({ connection_mode: "evolution_qr" }) },
    );
    const result = await promise;
    assertEquals(result.status, 404);
    assertEquals(codeOf(result), "not_deleted");
    assertEquals(calls.filters.at(-1), ["connection_mode", mode]);
  });
}

Deno.test("allowActive true never deletes an active evolution_qr row: the is_active filter stays", async () => {
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ connection_mode: "evolution_qr" })),
    // The row is still active, so the is_active = false filter matches nothing.
    { result: { data: [], error: null } },
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(calls.filters.slice(-2), [["is_active", false], ["connection_mode", "evolution_qr"]]);
});

Deno.test("allowActive true deletes an inactive evolution_qr row: the is_active filter stays", async () => {
  // The real Profiles path: a Direct QR number is disconnected first, which
  // deactivates the row, and only then is it deleted.
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ connection_mode: "evolution_qr" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.filters.slice(-2), [["is_active", false], ["connection_mode", "evolution_qr"]]);
});

Deno.test("allowActive true keeps the is_active filter for a row with no connection mode", async () => {
  // An unknown mode proves nothing about the session behind an active row, so it
  // unlocks nothing: only cloud_api and coexistence drop the filter.
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ connection_mode: null })),
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.filters.at(-1), ["is_active", false]);
});

Deno.test("allowActive true never deletes an active row with no connection mode", async () => {
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("admin", accountRow({ connection_mode: null })),
    { result: { data: [], error: null } },
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(calls.filters.at(-1), ["is_active", false]);
});

for (const allowActive of [false, undefined]) {
  Deno.test(`allowActive ${String(allowActive)} keeps the is_active = false filter`, async () => {
    const { promise, calls } = run({ allowActive }, rowsFor("admin"));
    assertEquals((await promise).status, 200);
    assertEquals(calls.filters.at(-1), ["is_active", false]);
  });
}

Deno.test("a delete that matched no row is not_deleted, never a success", async () => {
  const { promise } = run({}, rowsFor("admin"), { result: { data: [], error: null } });
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
});

Deno.test("a foreign key violation is blocked_by_records", async () => {
  const { promise } = run({}, rowsFor("admin"), { result: { data: null, error: { code: "23503" } } });
  const result = await promise;
  assertEquals(result.status, 409);
  assertEquals(codeOf(result), "blocked_by_records");
});

Deno.test("any other delete error is thrown for the entrypoint to sanitise", async () => {
  const failure = { code: "XX000", message: "boom" };
  const { promise } = run({}, rowsFor("admin"), { result: { data: null, error: failure } });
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
    assertEquals(calls.deletes, 0);
  });
}

for (const allowActive of ["true", 1]) {
  Deno.test(`allowActive ${JSON.stringify(allowActive)} is invalid_request and touches nothing`, async () => {
    const { promise, access, calls } = run({ allowActive }, rowsFor("admin"));
    const result = await promise;
    assertEquals(result.status, 400);
    assertEquals(codeOf(result), "invalid_request");
    assertEquals(access.touched.count, 0);
    assertEquals(calls.deletes, 0);
  });
}

Deno.test("a row without a workspace cannot match the delete filter and is refused not_deleted", async () => {
  // The row has no workspace, so it cannot match workspace_id = <personal workspace>.
  // The fake honours that here: the delete matched no row.
  const { promise, calls } = run(
    {},
    rowsFor("owner", accountRow({ workspace_id: null })),
    { result: { data: [], error: null } },
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(calls.filters[3], ["workspace_id", PERSONAL_WORKSPACE_ID]);
});

// The Direct QR delete: the row is the only record of the phone session, so the
// session has to be confirmed closed before the row goes.
const QR_ROWS = () => rowsFor("admin", accountRow({ connection_mode: "evolution_qr" }));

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
  assertEquals(calls.deletes, 1);
  assertEquals(provider.calls.logouts, 1);
  // The pairing row is read for this account, and for no other.
  assertEquals(calls.tables, ["social_accounts", "whatsapp_evolution_instances", "social_accounts"]);
  assertEquals(calls.instanceFilters, [["social_account_id", ACCOUNT_ID]]);
});

Deno.test("a Direct QR account that is live again is refused before any logout", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" }, accountActive: true },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 404);
  assertEquals(codeOf(result), "not_deleted");
  assertEquals(calls.deletes, 0);
  assertEquals(provider.calls.logouts, 0);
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
  assertEquals(calls.deletes, 0);
  // The logout is retried once before the delete is refused, and the session is
  // read after each attempt.
  assertEquals(provider.calls.logouts, 2);
  assertEquals(provider.calls.states, 2);
});

Deno.test("a Direct QR account waiting for its first QR scan is deleted: no phone is linked", async () => {
  const provider = evolutionFake({ state: "qrcode" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.deletes, 1);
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
  assertEquals(calls.deletes, 0);
});

Deno.test("a Direct QR account reporting a terminal state other than close is deleted", async () => {
  for (const state of ["timeout", "unpaired", "logged_out", "qr"]) {
    const provider = evolutionFake({ state });
    const { promise, calls } = run(
      { allowActive: true },
      QR_ROWS(),
      { instance: { instance_name: "postora_qr" } },
      provider.evolution,
    );
    const result = await promise;
    assertEquals(result.status, 200, state);
    assertEquals(calls.deletes, 1, state);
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
  assertEquals(calls.deletes, 0);
});

Deno.test("a Direct QR account whose Evolution instance is gone is deleted", async () => {
  // An instance the provider no longer knows cannot hold a linked phone.
  const provider = evolutionFake({
    logoutError: new EvolutionApiError("Evolution API request failed with status 404", 404, null),
  });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.deletes, 1);
});

Deno.test("a Direct QR account with no pairing row is deleted: no remote session is tracked", async () => {
  const provider = evolutionFake({ state: "open" });
  const { promise, calls } = run(
    { allowActive: true },
    QR_ROWS(),
    { instance: null },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.deletes, 1);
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
  assertEquals(calls.deletes, 0);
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
  assertEquals(calls.deletes, 0);
  assertEquals(provider.calls.logouts, 0);
});

Deno.test("a Meta account is deleted without touching Evolution", async () => {
  const provider = evolutionFake({ state: "open" });
  const { promise, calls } = run(
    {},
    rowsFor("admin"),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 200);
  assertEquals(calls.deletes, 1);
  assertEquals(calls.tables, ["social_accounts"]);
  assertEquals(provider.calls.logouts, 0);
});

Deno.test("a caller below admin is refused before any logout attempt", async () => {
  const provider = evolutionFake({ state: "close" });
  const { promise, calls } = run(
    { allowActive: true },
    rowsFor("viewer", accountRow({ connection_mode: "evolution_qr" })),
    { instance: { instance_name: "postora_qr" } },
    provider.evolution,
  );
  const result = await promise;
  assertEquals(result.status, 403);
  assertEquals(codeOf(result), "requires_admin");
  assertEquals(provider.calls.logouts, 0);
  assertEquals(calls.deletes, 0);
});
