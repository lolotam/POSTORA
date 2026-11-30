import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createEvolutionApi } from "./evolutionApi.ts";
import {
  disconnectWhatsAppAccount,
  reconnectWhatsAppAccount,
  WhatsAppReconnectRefusal,
  type WhatsAppDisconnectAdmin,
} from "./whatsappDisconnect.ts";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedUpdate {
  table: string;
  values: Record<string, unknown>;
  filters: Array<[string, unknown]>;
}

interface RecordedRpc {
  name: string;
  args: Record<string, unknown>;
}

// Stands in for the Supabase client the way evolutionQrAccount.test.ts does: the
// assertions are on the rows the teardown would write, not on how it called the
// client. `updateError` makes the write for one table fail, for the propagation case.
// `rpcData` is what the RPC returned: the deliberate-disconnect marker writes `true`
// when it wrote the marker and `false` when the row did not match, and the teardown
// treats anything but `true` as a failed mark.
function recordingAdmin(
  options: {
    instanceRow?: { instance_name: string } | null;
    instanceError?: unknown;
    updateError?: { table: string; error: unknown };
    rpcError?: unknown;
    rpcData?: unknown;
    /** What the claim acquire RPC answers instead of a token. */
    claim?: { data: unknown; error: unknown };
    /** The rows the reactivation wrote. Empty means the row did not match. */
    reactivated?: unknown[];
  } = {},
) {
  const updates: RecordedUpdate[] = [];
  const rpcs: RecordedRpc[] = [];
  const admin = {
    rpc(name: string, args: Record<string, unknown>) {
      rpcs.push({ name, args });
      if (name === "deactivate_whatsapp_deliberately") {
        const error = options.rpcError ?? (options.updateError?.table === "social_accounts" ? options.updateError.error : null);
        if (!error && options.rpcData !== false) updates.push({
          table: "social_accounts", values: { is_active: false },
          filters: args.p_workspace_id ? [["id", args.p_account_id], ["workspace_id", args.p_workspace_id]] : [["id", args.p_account_id]],
        });
        return Promise.resolve({ data: options.rpcData === undefined ? true : options.rpcData, error });
      }
      if (name === "acquire_whatsapp_account_operation_claim") {
        return Promise.resolve(
          options.claim ?? {
            data: { ok: true, claim_token: "claim-token-1", expires_at: "2026-11-30T00:01:00.000Z" },
            error: null,
          },
        );
      }
      if (name === "release_whatsapp_account_operation_claim") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({
        data: options.rpcData === undefined ? true : options.rpcData,
        error: options.rpcError ?? null,
      });
    },
    from(table: string) {
      return {
        select(_columns: string) {
          return {
            eq(_column: string, _value: unknown) {
              return this;
            },
            maybeSingle: () =>
              Promise.resolve({
                data: options.instanceRow ?? null,
                error: options.instanceError ?? null,
              }),
          };
        },
        update(values: Record<string, unknown>) {
          const filters: Array<[string, unknown]> = [];
          const chain = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
              return chain;
            },
            // The builder resolves only once awaited, which is when the recorded
            // filters are complete -- recording inside eq would miss the scope terms.
            then(
              onFulfilled?: (value: { error: unknown }) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) {
              updates.push({ table, values: { ...values }, filters: [...filters] });
              const error = options.updateError?.table === table
                ? options.updateError.error
                : null;
              return Promise.resolve({ error }).then(
                onFulfilled as never,
                onRejected as never,
              );
            },
            // The reactivation reads the rows it wrote, so a row that did not
            // match is visible instead of silent.
            select(_columns: string) {
              updates.push({ table, values: { ...values }, filters: [...filters] });
              const error = options.updateError?.table === table
                ? options.updateError.error
                : null;
              return Promise.resolve({
                data: error ? null : (options.reactivated ?? [{ id: "acc-1" }]),
                error,
              });
            },
          };
          return chain;
        },
      };
    },
  };
  return { updates, rpcs, admin: admin as unknown as WhatsAppDisconnectAdmin };
}

function evolutionRecorder(
  calls: Array<{ url: string; method?: string }>,
  behavior: { failUrls?: RegExp[] } = {},
) {
  return createEvolutionApi(async (url, init) => {
    const urlText = String(url);
    calls.push({ url: urlText, method: init?.method });
    if (behavior.failUrls?.some((pattern) => pattern.test(urlText))) {
      throw new Error("Evolution unreachable");
    }
    return response({});
  }, { baseUrl: "https://wa.postora.cloud", apiKey: "k" });
}

function graphRecorder(calls: Array<{ url: string; method?: string; authorization?: string }>) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method,
      authorization: (init?.headers as Record<string, string>)?.Authorization,
    });
    return response({ success: true });
  };
}

const deactivationOf = (updates: RecordedUpdate[]) =>
  updates.find((update) => update.table === "social_accounts");

Deno.test("an evolution_qr account is torn down at Evolution, recorded locally, deactivated, and never touches Meta", async () => {
  // Regression, 2026-08-27: disconnect spoke only to the Meta Graph API, so an
  // Evolution QR account deactivated in Postora kept its linked Baileys session
  // (Evolution reported connectionStatus "open" for minutes afterwards) and kept
  // ingesting messages and auto-replying to them.
  const { updates, admin } = recordingAdmin({ instanceRow: { instance_name: "postora_acc-1" } });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];
  const graphCalls: Array<{ url: string; method?: string; authorization?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-1",
      workspaceId: "ws-1",
      connectionMode: "evolution_qr",
    },
    {
      admin,
      evolution: evolutionRecorder(evolutionCalls),
      fetcher: graphRecorder(graphCalls),
    },
  );

  assertEquals(evolutionCalls, [
    { url: "https://wa.postora.cloud/instance/logout/postora_acc-1", method: "DELETE" },
    { url: "https://wa.postora.cloud/instance/delete/postora_acc-1", method: "DELETE" },
  ]);
  assertEquals(
    updates.find((update) => update.table === "whatsapp_evolution_instances"),
    {
      table: "whatsapp_evolution_instances",
      values: { last_connection_state: "close", last_qr: null },
      filters: [["social_account_id", "acc-1"]],
    },
  );
  assertEquals(deactivationOf(updates), {
    table: "social_accounts",
    values: { is_active: false },
    filters: [["id", "acc-1"], ["workspace_id", "ws-1"]],
  });
  assertEquals(graphCalls, []);
  assertEquals(result, { deactivated: true, evolution: "ok", graph: "skipped", warnings: [] });
});

Deno.test("a deliberate evolution_qr disconnect is marked as deliberate", async () => {
  // A disconnect the owner asked for is not an outage: without the marker the watcher
  // would alert them about the session they just closed on purpose.
  const { rpcs, admin } = recordingAdmin({ instanceRow: { instance_name: "postora_acc-1" } });

  await disconnectWhatsAppAccount(
    { accountId: "acc-1", workspaceId: "ws-1", connectionMode: "evolution_qr" },
    { admin, evolution: evolutionRecorder([]), fetcher: graphRecorder([]) },
  );

  assertEquals(rpcs, [
    { name: "deactivate_whatsapp_deliberately", args: { p_account_id: "acc-1", p_workspace_id: "ws-1" } },
  ]);
});

Deno.test("a Meta-mode disconnect is not marked as deliberate", async () => {
  // The watcher only polls Evolution QR accounts, so a Meta-mode account needs no marker.
  const { rpcs, admin } = recordingAdmin();

  await disconnectWhatsAppAccount(
    { accountId: "acc-1", workspaceId: "ws-1", connectionMode: "coexistence" },
    { admin, evolution: evolutionRecorder([]), fetcher: graphRecorder([]) },
  );

  assertEquals(rpcs, []);
});

Deno.test("a failed deliberate mark stops the disconnect before anything is torn down", async () => {
  // Without the marker the watcher would see the closed session as an outage and email the
  // owner about a disconnect they asked for, so the teardown must not start unmarked.
  const { admin, updates } = recordingAdmin({
    instanceRow: { instance_name: "postora_acc-1" },
    rpcError: { message: "mark failed" },
  });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];

  await assertRejects(() =>
    disconnectWhatsAppAccount(
      { accountId: "acc-1", workspaceId: "ws-1", connectionMode: "evolution_qr" },
      { admin, evolution: evolutionRecorder(evolutionCalls), fetcher: graphRecorder([]) },
    )
  );

  assertEquals(evolutionCalls, []);
  assertEquals(updates, []);
});

Deno.test("a deliberate mark that wrote nothing stops the disconnect before anything is torn down", async () => {
  // The RPC answers `false` when the row did not match its predicate: nothing was
  // written, so the watcher would still read the session as an outage and alert the
  // owner about a disconnect they asked for. An unanswered mark is not a successful one.
  const { admin, updates } = recordingAdmin({
    instanceRow: { instance_name: "postora_acc-1" },
    rpcData: false,
  });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];

  await assertRejects(() =>
    disconnectWhatsAppAccount(
      { accountId: "acc-1", workspaceId: "ws-1", connectionMode: "evolution_qr" },
      { admin, evolution: evolutionRecorder(evolutionCalls), fetcher: graphRecorder([]) },
    )
  );

  assertEquals(evolutionCalls, []);
  assertEquals(updates, []);
});

Deno.test("a failed atomic deactivation preserves local state and never destroys the remote session", async () => {
  const { rpcs, admin, updates } = recordingAdmin({
    updateError: { table: "social_accounts", error: { message: "row is locked" } },
  });
  const remoteCalls: Array<{ url: string; method?: string }> = [];
  await assertRejects(() => disconnectWhatsAppAccount(
    { accountId: "acc-7", workspaceId: "ws-7", connectionMode: "evolution_qr" },
    { admin, evolution: evolutionRecorder(remoteCalls) },
  ));
  assertEquals(rpcs, [{ name: "deactivate_whatsapp_deliberately", args: { p_account_id: "acc-7", p_workspace_id: "ws-7" } }]);
  assertEquals(updates, []);
  assertEquals(remoteCalls, []);
});

Deno.test("a remote lookup failure after atomic deactivation reports partial cleanup without undoing intent", async () => {
  const { rpcs, admin, updates } = recordingAdmin({ instanceError: { message: "instances unreachable" } });
  const result = await disconnectWhatsAppAccount(
    { accountId: "acc-9", workspaceId: "ws-9", connectionMode: "evolution_qr" },
    { admin, evolution: evolutionRecorder([]) },
  );
  assertEquals(result.deactivated, true);
  assertEquals(result.evolution, "failed");
  assertEquals(result.warnings.length, 1);
  assertEquals(rpcs.length, 1);
  assertEquals(deactivationOf(updates)?.values, { is_active: false });
});

Deno.test("a failed deactivation of a Meta account rolls no marker back", async () => {
  // A Meta-mode disconnect never writes the marker, so there is nothing to undo.
  const { rpcs, admin } = recordingAdmin({
    updateError: { table: "social_accounts", error: { message: "row is locked" } },
  });

  await assertRejects(() =>
    disconnectWhatsAppAccount(
      {
        accountId: "acc-8",
        workspaceId: "ws-8",
        connectionMode: "coexistence",
        wabaId: "waba-8",
        accessToken: "token-8",
      },
      { admin, fetcher: graphRecorder([]) },
    )
  );

  assertEquals(rpcs, []);
});

Deno.test("a coexistence account unsubscribes the WABA webhook, never touches Evolution, and deactivates", async () => {
  const { updates, admin } = recordingAdmin();
  const evolutionCalls: Array<{ url: string; method?: string }> = [];
  const graphCalls: Array<{ url: string; method?: string; authorization?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-2",
      workspaceId: "ws-2",
      connectionMode: "coexistence",
      wabaId: "waba-2",
      accessToken: "token-2",
    },
    {
      admin,
      evolution: evolutionRecorder(evolutionCalls),
      fetcher: graphRecorder(graphCalls),
    },
  );

  assertEquals(graphCalls, [{
    url: "https://graph.facebook.com/v22.0/waba-2/subscribed_apps",
    method: "DELETE",
    authorization: "Bearer token-2",
  }]);
  assertEquals(evolutionCalls, []);
  assertEquals(deactivationOf(updates), {
    table: "social_accounts",
    values: { is_active: false },
    filters: [["id", "acc-2"], ["workspace_id", "ws-2"]],
  });
  assertEquals(result, { deactivated: true, evolution: "skipped", graph: "ok", warnings: [] });
});

Deno.test("a Meta account without a WABA id or token skips the unsubscribe and still deactivates", async () => {
  // Preserves the old whatsapp-oauth behaviour: the Graph call was conditional on
  // both existing, and its absence never blocked the deactivation.
  const { updates, admin } = recordingAdmin();
  const graphCalls: Array<{ url: string; method?: string; authorization?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-3",
      workspaceId: "ws-3",
      connectionMode: "cloud_api",
      wabaId: null,
      accessToken: null,
    },
    { admin, fetcher: graphRecorder(graphCalls) },
  );

  assertEquals(graphCalls, []);
  assertEquals(deactivationOf(updates)?.values, { is_active: false });
  assertEquals(result.graph, "skipped");
  assertEquals(result.deactivated, true);
});

Deno.test("an unreachable Evolution server still deactivates the account locally and reports the failed step", async () => {
  // The property that stops a silent half-disconnect: the user can always
  // disconnect, but a failed remote teardown is never reported as clean.
  const { updates, admin } = recordingAdmin({ instanceRow: { instance_name: "postora_acc-4" } });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];
  const graphCalls: Array<{ url: string; method?: string; authorization?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-4",
      workspaceId: "ws-4",
      connectionMode: "evolution_qr",
    },
    {
      admin,
      evolution: evolutionRecorder(evolutionCalls, { failUrls: [/instance\//] }),
      fetcher: graphRecorder(graphCalls),
    },
  );

  // BOTH assertions matter: deactivation happened AND the caller can see the
  // remote session may still be live.
  assertEquals(result.deactivated, true);
  assertEquals(result.evolution, "failed");
  assertEquals(result.warnings.length, 2);
  assertEquals(deactivationOf(updates)?.values, { is_active: false });
  assertEquals(graphCalls, []);
});

Deno.test("a logout that succeeds while the delete fails still reports a partial remote teardown", async () => {
  // Logging out ends the linked session but leaves the instance registered; the
  // caller must be able to tell that apart from a full teardown.
  const { updates, admin } = recordingAdmin({ instanceRow: { instance_name: "postora_acc-5" } });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-5",
      workspaceId: "ws-5",
      connectionMode: "evolution_qr",
    },
    {
      admin,
      evolution: evolutionRecorder(evolutionCalls, { failUrls: [/instance\/delete/] }),
    },
  );

  assertEquals(evolutionCalls.length, 2);
  assertEquals(result.evolution, "failed");
  assertEquals(result.deactivated, true);
  assertEquals(deactivationOf(updates)?.values, { is_active: false });
});

Deno.test("an evolution_qr account with no instance row is treated as skipped and still deactivates", async () => {
  // A provisioning failure or an already-removed instance must not make the
  // instance lookup an error the user cannot get past.
  const { updates, admin } = recordingAdmin({ instanceRow: null });
  const evolutionCalls: Array<{ url: string; method?: string }> = [];

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-6",
      workspaceId: "ws-6",
      connectionMode: "evolution_qr",
    },
    { admin, evolution: evolutionRecorder(evolutionCalls) },
  );

  assertEquals(evolutionCalls, []);
  assertEquals(result.evolution, "skipped");
  assertEquals(result.deactivated, true);
  assertEquals(deactivationOf(updates)?.values, { is_active: false });
});

Deno.test("a failed local deactivation is raised, not swallowed", async () => {
  // A no-op update (no matching row, rejected write) is exactly the half-disconnect
  // state this module exists to make impossible, so it is the one error that throws.
  const { updates, admin } = recordingAdmin({
    instanceRow: { instance_name: "postora_acc-7" },
    updateError: { table: "social_accounts", error: { message: "row is locked" } },
  });

  // The raw database error object propagates, matching how every other write in
  // this code base surfaces a rejected statement.
  const rejection = await assertRejects(
    () =>
      disconnectWhatsAppAccount(
        {
          accountId: "acc-7",
          workspaceId: "ws-7",
          connectionMode: "evolution_qr",
        },
        { admin, evolution: evolutionRecorder([]) },
      ),
  );
  assertEquals(rejection, { message: "row is locked" });
  assertEquals(deactivationOf(updates), undefined);
});

Deno.test("an account with no workspace scoping deactivates by id alone", async () => {
  // Legacy bridge rows predate workspace scoping; their id is a UUID primary key,
  // which is a sufficient scope on its own.
  const { updates, admin } = recordingAdmin();

  const result = await disconnectWhatsAppAccount(
    {
      accountId: "acc-8",
      workspaceId: null,
      connectionMode: "coexistence",
      wabaId: "waba-8",
      accessToken: "token-8",
    },
    { admin, fetcher: graphRecorder([]) },
  );

  assertEquals(deactivationOf(updates), {
    table: "social_accounts",
    values: { is_active: false },
    filters: [["id", "acc-8"]],
  });
  assertEquals(result.deactivated, true);
});

Deno.test("reconnect resubscribes the WABA webhook and reactivates the account", async () => {
  // The state this exists for: a healthy, already-onboarded coexistence number
  // that the product disconnected. Embedded Signup lists numbers available to
  // ONBOARD, so it never shows this one and the operator has no way back.
  const { updates, admin, rpcs } = recordingAdmin();
  const graphCalls: Array<{ url: string; method?: string; authorization?: string }> = [];

  const result = await reconnectWhatsAppAccount(
    {
      accountId: "acc-9",
      workspaceId: "ws-9",
      connectionMode: "coexistence",
      wabaId: "waba-9",
      accessToken: "token-9",
    },
    { admin, fetcher: graphRecorder(graphCalls) },
  );

  assertEquals(graphCalls, [{
    url: "https://graph.facebook.com/v22.0/waba-9/subscribed_apps",
    method: "POST",
    authorization: "Bearer token-9",
  }]);
  assertEquals(deactivationOf(updates), {
    table: "social_accounts",
    values: { is_active: true },
    filters: [["id", "acc-9"], ["workspace_id", "ws-9"]],
  });
  assertEquals(rpcs.filter((rpc) => rpc.name === "clear_undelivered_store_events"), [{
    name: "clear_undelivered_store_events",
    args: { p_account_id: "acc-9" },
  }]);
  assertEquals(result, { deactivated: false, evolution: "skipped", graph: "ok", warnings: [] });
});

Deno.test("reconnect succeeds even when clear_undelivered_store_events RPC fails", async () => {
  const { updates, admin, rpcs } = recordingAdmin({ rpcError: new Error("rpc failed") });

  const result = await reconnectWhatsAppAccount(
    {
      accountId: "acc-9",
      workspaceId: "ws-9",
      connectionMode: "coexistence",
      wabaId: "waba-9",
      accessToken: "token-9",
    },
    { admin, fetcher: graphRecorder([]) },
  );

  assertEquals(result.deactivated, false);
  assertEquals(rpcs.filter((rpc) => rpc.name === "clear_undelivered_store_events").length, 1);
  assertEquals(deactivationOf(updates)?.values, { is_active: true });
});

Deno.test("reconnect leaves the account disconnected when the resubscribe fails", async () => {
  // The inverse of disconnect's best-effort rule. Reactivating a row whose
  // webhook subscription is still missing yields an account that looks connected
  // and silently receives nothing -- the exact state being escaped.
  const { updates, admin } = recordingAdmin();

  await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-10",
        workspaceId: "ws-10",
        connectionMode: "coexistence",
        wabaId: "waba-10",
        accessToken: "token-10",
      },
      { admin, fetcher: () => Promise.resolve(response({ error: "nope" }, 400)) },
    )
  );

  assertEquals(deactivationOf(updates), undefined);
});

Deno.test("reconnect refuses a Direct QR account", async () => {
  // A logged-out Baileys session cannot be restored by resubscribing; the
  // operator has to scan a new QR, and pretending otherwise would reactivate a
  // row with no live session behind it.
  const { updates, admin } = recordingAdmin();

  await assertRejects(() =>
    reconnectWhatsAppAccount(
      { accountId: "acc-11", workspaceId: "ws-11", connectionMode: "evolution_qr" },
      { admin, fetcher: graphRecorder([]) },
    )
  );

  assertEquals(updates.length, 0);
});

Deno.test("reconnect refuses an account missing its WABA id or token", async () => {
  const { updates, admin } = recordingAdmin();

  await assertRejects(() =>
    reconnectWhatsAppAccount(
      { accountId: "acc-12", workspaceId: "ws-12", connectionMode: "coexistence", wabaId: null, accessToken: "t" },
      { admin, fetcher: graphRecorder([]) },
    )
  );

  assertEquals(updates.length, 0);
});

// ---- The operation claim -------------------------------------------------

const CLAIM_RPCS = [
  "acquire_whatsapp_account_operation_claim",
  "release_whatsapp_account_operation_claim",
];

Deno.test("a Meta reconnect that loses the claim is refused and makes no Graph call", async () => {
  const { admin, rpcs } = recordingAdmin({
    claim: { data: { ok: false, reason: "claim_held", operation: "delete" }, error: null },
  });
  const graphCalls: Array<{ url: string; method?: string }> = [];

  const error = await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-20",
        workspaceId: "ws-20",
        connectionMode: "coexistence",
        wabaId: "waba-20",
        accessToken: "token-20",
      },
      { admin, fetcher: graphRecorder(graphCalls) },
    )
  );

  assertEquals(error instanceof WhatsAppReconnectRefusal, true);
  assertEquals((error as WhatsAppReconnectRefusal).code, "account_operation_in_progress");
  assertEquals((error as WhatsAppReconnectRefusal).status, 409);
  // The operator's log carries what the live holder owns, and never a token.
  assertEquals((error as WhatsAppReconnectRefusal).refusal, {
    reason: "claim_held",
    heldOperation: "delete",
  });
  assertEquals(graphCalls, []);
  assertEquals(rpcs.map((rpc) => rpc.name), ["acquire_whatsapp_account_operation_claim"]);
});

Deno.test("a Meta reconnect for an account that no longer exists is a 404", async () => {
  const { admin } = recordingAdmin({
    claim: { data: { ok: false, reason: "account_not_found" }, error: null },
  });
  const graphCalls: Array<{ url: string; method?: string }> = [];

  const error = await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-21",
        workspaceId: "ws-21",
        connectionMode: "coexistence",
        wabaId: "waba-21",
        accessToken: "token-21",
      },
      { admin, fetcher: graphRecorder(graphCalls) },
    )
  );

  assertEquals(error instanceof WhatsAppReconnectRefusal, true);
  assertEquals((error as WhatsAppReconnectRefusal).code, "not_found");
  assertEquals((error as WhatsAppReconnectRefusal).status, 404);
  assertEquals(graphCalls, []);
});

Deno.test("the Meta reconnect claim is scoped to the workspace and released on every path", async () => {
  const { admin, rpcs } = recordingAdmin();
  const graphCalls: Array<{ url: string; method?: string }> = [];

  await reconnectWhatsAppAccount(
    {
      accountId: "acc-22",
      workspaceId: "ws-22",
      connectionMode: "coexistence",
      wabaId: "waba-22",
      accessToken: "token-22",
    },
    { admin, fetcher: graphRecorder(graphCalls) },
  );

  assertEquals(rpcs.find((rpc) => rpc.name === "acquire_whatsapp_account_operation_claim")?.args, {
    p_account_id: "acc-22",
    p_operation: "meta_reconnect",
    p_holder_source: "whatsapp-oauth",
    p_ttl_seconds: 60,
    p_user_id: null,
    p_workspace_id: "ws-22",
    p_holder_user_id: null,
  });
  assertEquals(rpcs.some((rpc) => rpc.name === "release_whatsapp_account_operation_claim"), true);
});

Deno.test("the Meta reconnect releases the claim when the resubscribe fails", async () => {
  const { admin, rpcs } = recordingAdmin();

  await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-23",
        workspaceId: "ws-23",
        connectionMode: "coexistence",
        wabaId: "waba-23",
        accessToken: "token-23",
      },
      { admin, fetcher: () => Promise.resolve(response({ error: "nope" }, 400)) },
    )
  );

  assertEquals(rpcs.some((rpc) => rpc.name === "release_whatsapp_account_operation_claim"), true);
});

Deno.test("a reactivation that matched no row unsubscribes the WABA and reports the failure", async () => {
  // The row was deleted between the resubscribe and the write. The WABA is
  // still subscribed, so the remote side is undone before the error leaves.
  const { admin, rpcs, updates } = recordingAdmin({ reactivated: [] });
  const graphCalls: Array<{ url: string; method?: string }> = [];

  await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-24",
        workspaceId: "ws-24",
        connectionMode: "coexistence",
        wabaId: "waba-24",
        accessToken: "token-24",
      },
      { admin, fetcher: graphRecorder(graphCalls) },
    )
  );

  assertEquals(graphCalls.map((call) => call.method), ["POST", "DELETE"]);
  assertEquals(deactivationOf(updates)?.values, { is_active: true });
  assertEquals(rpcs.some((rpc) => rpc.name === "release_whatsapp_account_operation_claim"), true);
});

Deno.test("the Graph resubscribe carries an abort signal", async () => {
  // ARCHITECTURE.md section 13: a network call without an explicit timeout is
  // never allowed.
  const { admin } = recordingAdmin();
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal ?? null);
    return response({ success: true });
  };

  await reconnectWhatsAppAccount(
    {
      accountId: "acc-25",
      workspaceId: "ws-25",
      connectionMode: "coexistence",
      wabaId: "waba-25",
      accessToken: "token-25",
    },
    { admin, fetcher },
  );

  assertEquals(signals.length, 1);
  assertEquals(signals[0] instanceof AbortSignal, true);
});

Deno.test("a Meta reconnect for an account without a workspace is refused before any claim or Graph call", async () => {
  // The reconnect scopes both the claim and the reactivation by workspace, so
  // an account without one cannot be reconnected. It must not reach the RPCs
  // with an empty scope, which the database answers invalid_request.
  const { admin, rpcs } = recordingAdmin();
  const graphCalls: Array<{ url: string; method?: string }> = [];

  const error = await assertRejects(() =>
    reconnectWhatsAppAccount(
      {
        accountId: "acc-30",
        workspaceId: null,
        connectionMode: "coexistence",
        wabaId: "waba-30",
        accessToken: "token-30",
      },
      { admin, fetcher: graphRecorder(graphCalls) },
    )
  );

  assertEquals(error instanceof WhatsAppReconnectRefusal, true);
  assertEquals((error as WhatsAppReconnectRefusal).code, "workspace_missing");
  assertEquals((error as WhatsAppReconnectRefusal).status, 409);
  assertEquals(graphCalls, []);
  assertEquals(rpcs, []);
});

Deno.test("a disconnect makes no claim call in any mode", async () => {
  // Disconnect is the safety action: it takes no claim, so it is never refused
  // because another operation holds the account.
  const qr = recordingAdmin({ instanceRow: { instance_name: "postora_acc-1" } });
  await disconnectWhatsAppAccount(
    { accountId: "acc-1", workspaceId: "ws-1", connectionMode: "evolution_qr" },
    { admin: qr.admin, evolution: evolutionRecorder([]), fetcher: graphRecorder([]) },
  );
  assertEquals(qr.rpcs.some((rpc) => CLAIM_RPCS.includes(rpc.name)), false);

  const meta = recordingAdmin();
  await disconnectWhatsAppAccount(
    {
      accountId: "acc-2",
      workspaceId: "ws-2",
      connectionMode: "coexistence",
      wabaId: "waba-2",
      accessToken: "token-2",
    },
    { admin: meta.admin, fetcher: graphRecorder([]) },
  );
  assertEquals(meta.rpcs.some((rpc) => CLAIM_RPCS.includes(rpc.name)), false);
});
