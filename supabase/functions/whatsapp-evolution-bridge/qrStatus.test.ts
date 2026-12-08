import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createWhatsAppAccountOperationClaim } from "../_shared/whatsappAccountOperationClaim.ts";
import { createEvolutionApi, type EvolutionApi } from "../_shared/evolutionApi.ts";

type GetQrStatusResultFn = (deps: any, input: any) => Promise<any>;

async function loadGetQrStatusResult(): Promise<GetQrStatusResultFn> {
  const mod = await import("./qrStatus.ts");
  return mod.getQrStatusResult;
}

interface RecordedCall {
  target: string;
  args: unknown[];
}

const MOCK_CLAIM = "claim-1";

function createDeps(overrides: {
  connect?: () => Promise<unknown>;
  connectionState?: () => Promise<unknown>;
  readStoredQr?: (socialAccountId: string) => Promise<{ found: boolean; lastQr: string | null }>;
  reconcileResult?: { ownerNumber: string; mismatch: boolean; skipped?: "claim_held" | "account_not_found" | "claim_deadline" };
  reconcileError?: unknown;
  /** What the claim acquire RPC answers instead of a token. */
  claim?: { data: unknown; error: unknown };
  /** What the fenced pairing save answers instead of a successful write. */
  save?: { data: unknown; error: unknown };
} = {}) {
  const calls: RecordedCall[] = [];

  const claim = createWhatsAppAccountOperationClaim(
    {
      rpc: (name: string, args: Record<string, unknown>) => {
        calls.push({ target: name, args: [args] });
        if (name === "acquire_whatsapp_account_operation_claim") {
          return Promise.resolve(
            overrides.claim ?? {
              data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" },
              error: null,
            },
          );
        }
        if (name === "release_whatsapp_account_operation_claim") {
          return Promise.resolve({ data: true, error: null });
        }
        if (name === "save_whatsapp_pairing_with_claim") {
          return Promise.resolve(overrides.save ?? { data: { ok: true }, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
    },
    {
      scope: {
        userId: "user-123",
        workspaceId: null,
        holderUserId: "user-123",
        holderSource: "whatsapp-evolution-bridge",
      },
    },
  );

  const deps = {
    api: {
      connect: (...args: unknown[]) => {
        calls.push({ target: "api.connect", args });
        if (overrides.connect) return overrides.connect();
        return Promise.resolve({ qrcode: { base64: "qr-data" } });
      },
      connectionState: (...args: unknown[]) => {
        calls.push({ target: "api.connectionState", args });
        if (overrides.connectionState) return overrides.connectionState();
        return Promise.resolve({ instance: { state: "open" } });
      },
      fetchInstance: (...args: unknown[]) => {
        calls.push({ target: "api.fetchInstance", args });
        return Promise.resolve({ ownerJid: "96597950350@s.whatsapp.net" });
      },
      logout: (...args: unknown[]) => {
        calls.push({ target: "api.logout", args });
        return Promise.resolve({ status: "SUCCESS" });
      },
      deleteInstance: (...args: unknown[]) => {
        calls.push({ target: "api.deleteInstance", args });
        return Promise.resolve({ status: "SUCCESS" });
      },
    },
    readStoredQr: async (socialAccountId: string) => {
      calls.push({ target: "readStoredQr", args: [socialAccountId] });
      if (overrides.readStoredQr) return await overrides.readStoredQr(socialAccountId);
      return { found: false, lastQr: null };
    },
    saveConnectionState: (...args: unknown[]) => {
      calls.push({ target: "saveConnectionState", args });
      return Promise.resolve();
    },
    reconcile: (...args: unknown[]) => {
      calls.push({ target: "reconcile", args });
      if (overrides.reconcileError) return Promise.reject(overrides.reconcileError);
      return Promise.resolve(overrides.reconcileResult ?? { ownerNumber: "96597950350", mismatch: false });
    },
    autoImport: (...args: unknown[]) => {
      calls.push({ target: "autoImport", args });
      return Promise.resolve();
    },
    logMissingInstance: (accountId: string) => {
      calls.push({ target: "logMissingInstance", args: [accountId] });
      return Promise.resolve();
    },
    claim,
  };

  return { deps, calls };
}

const targets = (calls: RecordedCall[]) => calls.map((call) => call.target);

Deno.test("getQrStatusResult: account_metadata.number_mismatch true returns mismatch payload and calls neither connectionState nor autoImport", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps();

  const account = {
    id: "acc-1",
    platform_user_id: "96597950350",
    account_metadata: { number_mismatch: true },
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  const result = await getQrStatusResult(deps, { account, instance, refreshQr: false });

  assertEquals(result, {
    success: true,
    social_account_id: "acc-1",
    qr: null,
    state: "number_mismatch",
    expected_last4: "0350",
  });

  const connectionStateCalls = calls.filter((c) => c.target === "api.connectionState");
  assertEquals(connectionStateCalls.length, 0);

  const autoImportCalls = calls.filter((c) => c.target === "autoImport");
  assertEquals(autoImportCalls.length, 0);
});

Deno.test("getQrStatusResult: reconcile returns mismatch:true returns mismatch payload and does not call autoImport", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    reconcileResult: { ownerNumber: "96597950350", mismatch: true },
  });

  const account = {
    id: "acc-1",
    platform_user_id: "96597950350",
    account_metadata: {},
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  const result = await getQrStatusResult(deps, { account, instance, refreshQr: false });

  assertEquals(result, {
    success: true,
    social_account_id: "acc-1",
    qr: null,
    state: "number_mismatch",
    expected_last4: "0350",
  });

  const autoImportCalls = calls.filter((c) => c.target === "autoImport");
  assertEquals(autoImportCalls.length, 0);
});

Deno.test("getQrStatusResult: when provider reports open and reconcile returns mismatch:true, saveConnectionState is NEVER called and mismatch payload is returned", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    connectionState: () => Promise.resolve({ instance: { state: "open" } }),
    reconcileResult: { ownerNumber: "96597950350", mismatch: true },
  });

  const account = {
    id: "acc-1",
    platform_user_id: "96597950350",
    account_metadata: {},
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  const result = await getQrStatusResult(deps, { account, instance, refreshQr: false });

  assertEquals(result, {
    success: true,
    social_account_id: "acc-1",
    qr: null,
    state: "number_mismatch",
    expected_last4: "0350",
  });

  const saveCalls = calls.filter((c) => c.target === "saveConnectionState");
  assertEquals(saveCalls.length, 0, "saveConnectionState must NEVER be called when reconcile detects mismatch");
});

Deno.test("getQrStatusResult: open + no mismatch calls autoImport once with ownerNumber", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    reconcileResult: { ownerNumber: "96597950350", mismatch: false },
  });

  const account = {
    id: "acc-1",
    platform_user_id: "pending_acc-1",
    account_metadata: {},
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  const result = await getQrStatusResult(deps, { account, instance, refreshQr: false });

  assertEquals(result.success, true);
  assertEquals(result.state, "open");

  const saveCalls = calls.filter((c) => c.target === "saveConnectionState");
  assertEquals(saveCalls.length, 1);
  assertEquals(saveCalls[0].args, ["acc-1", "open"]);

  const autoImportCalls = calls.filter((c) => c.target === "autoImport");
  assertEquals(autoImportCalls.length, 1);
  assertEquals(autoImportCalls[0].args[0], {
    ...account,
    platform_user_id: "96597950350",
  });
  assertEquals(autoImportCalls[0].args[1], instance);
});

Deno.test("getQrStatusResult: when provider reports close for ACTIVE account, reconcile runs BEFORE saveConnectionState", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    connectionState: () => Promise.resolve({ instance: { state: "close" } }),
    reconcileResult: { ownerNumber: "96597950350", mismatch: false },
  });

  const account = {
    id: "acc-active-1",
    platform_user_id: "96597950350",
    is_active: true,
    account_metadata: {},
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  const result = await getQrStatusResult(deps, { account, instance, refreshQr: false });
  assertEquals(result.state, "close");

  const callTargets = targets(calls);
  const reconcileIdx = callTargets.indexOf("reconcile");
  const saveIdx = callTargets.indexOf("saveConnectionState");

  assert(reconcileIdx !== -1, "Expected reconcile to be called");
  assert(saveIdx !== -1, "Expected saveConnectionState to be called");
  assert(reconcileIdx < saveIdx, "Expected reconcile to run BEFORE saveConnectionState");
});

Deno.test("getQrStatusResult: when provider reports close for ACTIVE account and reconcile throws, saveConnectionState is NOT called", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    connectionState: () => Promise.resolve({ instance: { state: "close" } }),
    reconcileError: new Error("reconcile deactivation failed"),
  });

  const account = {
    id: "acc-active-1",
    platform_user_id: "96597950350",
    is_active: true,
    account_metadata: {},
  };
  const instance = {
    instance_name: "postora_acc-1",
    last_qr: "existing-qr",
  };

  await assertRejects(
    () => getQrStatusResult(deps, { account, instance, refreshQr: false }),
    Error,
    "reconcile deactivation failed",
  );

  const saveCalls = calls.filter((c) => c.target === "saveConnectionState");
  assertEquals(saveCalls.length, 0, "saveConnectionState must NOT be called if reconcile throws");
});

// ---- The operation claim -------------------------------------------------

Deno.test("getQrStatusResult: a plain poll takes no claim", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps();

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
    refreshQr: false,
  });

  assertEquals(result.success, true);
  assertEquals(
    calls.some((call) => call.target === "acquire_whatsapp_account_operation_claim"),
    false,
  );
});

Deno.test("getQrStatusResult: a refresh that loses the claim skips connect, returns the stored QR and flags the skip", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    claim: { data: { ok: false, reason: "claim_held", operation: "delete" }, error: null },
  });

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
    refreshQr: true,
  });

  assertEquals(result.qr, "existing-qr");
  assertEquals(result.qr_refresh_skipped, true);
  // The answer carries the stored code, which nobody can scan: the scanner must not
  // restart its countdown over it, and `qr_source` is what says so.
  assertEquals(result.qr_source, "stored");
  // No connect ran.
  assertEquals(calls.some((call) => call.target === "api.connect"), false);
  // The poll itself still runs.
  assertEquals(calls.some((call) => call.target === "api.connectionState"), true);
});

Deno.test("getQrStatusResult: a skipped refresh whose activation is skipped too still names the source of its code", async () => {
  // The early return for a skipped activation answers before any state is stored; the
  // source of the code has to travel through that branch as well, or the scanner falls
  // back to comparing codes it may not have.
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps } = createDeps({
    claim: { data: { ok: false, reason: "claim_held", operation: "delete" }, error: null },
    reconcileResult: { ownerNumber: "96597950350", mismatch: false, skipped: "claim_held" },
  });

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
    refreshQr: true,
  });

  assertEquals(result.state, "connecting");
  assertEquals(result.qr, "existing-qr");
  assertEquals(result.qr_refresh_skipped, true);
  assertEquals(result.qr_source, "stored");
});

Deno.test("getQrStatusResult: a refresh that wins the claim connects, saves through the token and releases", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps();

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
    refreshQr: true,
  });

  assertEquals(result.qr, "qr-data");
  assertEquals(result.qr_refresh_skipped, undefined);
  // A refresh that stored its code answers exactly as it did before qr_source existed:
  // no skip flag and no source, because the scanner already reads a stored code as fresh.
  assertEquals(result.qr_source, undefined);
  assertEquals(calls.filter((c) => c.target === "api.connect").length, 1);
  const save = calls.find((c) => c.target === "save_whatsapp_pairing_with_claim");
  assertEquals(save?.args[0], {
    p_account_id: "acc-1",
    p_claim_token: MOCK_CLAIM,
    p_qr: "qr-data",
    p_state: null,
  });
  // The fenced save consumed the claim, so there is nothing left to release.
  assertEquals(calls.some((c) => c.target === "release_whatsapp_account_operation_claim"), false);
});

// Both ways a fenced save refuses a live pairing row leave the provider's code as the
// only one the owner can scan, so both answer the same way.
for (const reason of ["claim_lost", "instance_not_found"] as const) {
  for (const lastQr of ["stale-qr", null] as const) {
    Deno.test(`getQrStatusResult: a refresh whose save was refused with ${reason} (last_qr=${String(lastQr)}) returns the fresh QR and pre-issuance qr_stored`, async () => {
      const getQrStatusResult = await loadGetQrStatusResult();
      const { deps } = createDeps({
        save: { data: { ok: false, reason }, error: null },
      });

      const result = await getQrStatusResult(deps, {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: lastQr },
        refreshQr: true,
      });

      // The provider issued a new code; it is the only one the owner can scan.
      assertEquals(result.qr, "qr-data");
      assertEquals(result.qr_refresh_skipped, true);
      // The skip flag alone does not say which code this is: `qr_source` does, and it says
      // the code was issued, so the scanner can show it without a stored code to compare.
      assertEquals(result.qr_source, "issued");
      // Issue #618 (ourO + ovAt): include the pre-issuance stored snapshot so the scanner
      // distinguishes a confirmed null baseline from an unknown one.
      assertEquals(result.qr_stored, lastQr);
    });
  }
}

for (
  const scenario of [
    {
      name: "issue #618 (ourZ) instance_not_found skips save_owned_evolution_state when Evolution reports connecting and still returns issued QR",
      saveReason: "instance_not_found" as const,
      stateSaveData: false,
      lastQr: null,
      expectedStateSaveCalls: 0,
    },
    {
      name: "claim_lost still calls save_owned_evolution_state when Evolution reports connecting",
      saveReason: "claim_lost" as const,
      stateSaveData: true,
      lastQr: "old-qr",
      expectedStateSaveCalls: 1,
    },
  ]
) {
  Deno.test(`getQrStatusResult: ${scenario.name}`, async () => {
    const { buildQrStatusDeps, getQrStatusResult } = await import("./qrStatus.ts");
    const rpcCalls: RecordedRpc[] = [];

    const admin = {
      rpc(name: string, args: Record<string, unknown>) {
        rpcCalls.push({ name, args });
        if (name === "acquire_whatsapp_account_operation_claim") {
          return Promise.resolve({
            data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" },
            error: null,
          });
        }
        if (name === "save_whatsapp_pairing_with_claim") {
          return Promise.resolve({ data: { ok: false, reason: scenario.saveReason }, error: null });
        }
        if (name === "release_whatsapp_account_operation_claim") {
          return Promise.resolve({ data: true, error: null });
        }
        if (name === "save_owned_evolution_state") {
          return Promise.resolve({ data: scenario.stateSaveData, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      from() {
        const selectBuilder = {
          eq() {
            return selectBuilder;
          },
          maybeSingle() {
            return Promise.resolve({
              data: scenario.saveReason === "instance_not_found" ? null : { last_qr: scenario.lastQr },
              error: null,
            });
          },
        };
        return {
          select() {
            return selectBuilder;
          },
          update() {
            return {
              eq() {
                return Promise.resolve({ error: null });
              },
            };
          },
        };
      },
    };

    const fakeApi = {
      connect: () => Promise.resolve({ qrcode: { base64: "qr-data" } }),
      connectionState: () => Promise.resolve({ instance: { state: "connecting" } }),
      deleteInstance: () => Promise.resolve({ status: "SUCCESS" }),
    } as unknown as EvolutionApi;

    const builtDeps = buildQrStatusDeps(admin, { userId: "user-123" }, fakeApi);
    const result = await getQrStatusResult(
      { ...builtDeps, autoImport: () => Promise.resolve() },
      {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: scenario.lastQr },
        refreshQr: true,
      },
    );

    assertEquals(result, {
      success: true,
      social_account_id: "acc-1",
      qr: "qr-data",
      state: "connecting",
      qr_refresh_skipped: true,
      qr_source: "issued",
      qr_stored: scenario.lastQr,
    });
    assertEquals(
      rpcCalls.filter((c) => c.name === "save_owned_evolution_state").length,
      scenario.expectedStateSaveCalls,
    );
  });
}

Deno.test("getQrStatusResult: a refresh whose save finds the account gone deletes the instance and answers 404", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    save: { data: { ok: false, reason: "account_not_found" }, error: null },
  });

  const { QrStatusError } = await import("./qrStatus.ts");
  const error = await assertRejects(
    () =>
      getQrStatusResult(deps, {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
        refreshQr: true,
      }),
    QrStatusError,
  );
  assertEquals((error as { status?: number }).status, 404);
  assertEquals(calls.filter((c) => c.target === "api.deleteInstance").length, 1);
  assertEquals(calls.some((c) => c.target === "release_whatsapp_account_operation_claim"), true);
});

Deno.test("getQrStatusResult: a skipped activation reports connecting, saves no state and starts no import", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    reconcileResult: { ownerNumber: "96597950350", mismatch: false, skipped: "claim_held" },
  });

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
    refreshQr: false,
  });

  assertEquals(result.state, "connecting");
  assertEquals(calls.some((c) => c.target === "saveConnectionState"), false);
  assertEquals(calls.some((c) => c.target === "autoImport"), false);
});

Deno.test("getQrStatusResult: an activation that finds no account answers 404, not still connecting", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps } = createDeps({
    reconcileResult: { ownerNumber: "96597950350", mismatch: false, skipped: "account_not_found" },
  });

  const { QrStatusError } = await import("./qrStatus.ts");
  const error = await assertRejects(
    () =>
      getQrStatusResult(deps, {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
        refreshQr: false,
      }),
    QrStatusError,
  );
  assertEquals((error as { status?: number }).status, 404);
});

type BuildQrStatusDepsFn = (
  admin: any,
  ctx: { userId: string },
  api?: any,
) => any;

async function loadBuildQrStatusDeps(): Promise<BuildQrStatusDepsFn> {
  const mod = await import("./qrStatus.ts");
  const fn = (mod as any).buildQrStatusDeps;
  assert(typeof fn === "function", "buildQrStatusDeps must be exported from ./qrStatus.ts");
  return fn;
}

interface RecordedRpc {
  name: string;
  args: Record<string, unknown>;
}

interface RecordedFrom {
  table: string;
  selectColumns?: string;
  eqFilters: Array<[string, unknown]>;
}

function createMockAdminForDeps(options: {
  rpcResult?: { data: unknown; error: unknown };
  /** An answer per rpc name, for a request that calls more than one. */
  rpcResults?: Record<string, { data: unknown; error: unknown }>;
  selectResult?: { data: unknown; error: unknown };
  /** An answer per table, for a request that reads more than one table. */
  selectResults?: Record<string, { data: unknown; error: unknown }>;
} = {}) {
  const rpcCalls: RecordedRpc[] = [];
  const fromCalls: RecordedFrom[] = [];
  const insertedLogs: Array<Record<string, unknown>> = [];

  const admin = {
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      return Promise.resolve(
        options.rpcResults?.[name] ?? options.rpcResult ?? { data: true, error: null },
      );
    },
    from(table: string) {
      const entry: RecordedFrom = { table, eqFilters: [] };
      fromCalls.push(entry);
      const selectBuilder = {
        eq(column: string, value: unknown) {
          entry.eqFilters.push([column, value]);
          return selectBuilder;
        },
        maybeSingle() {
          return Promise.resolve(
            options.selectResults?.[table] ?? options.selectResult ?? { data: null, error: null },
          );
        },
      };
      return {
        select(columns: string) {
          entry.selectColumns = columns;
          return selectBuilder;
        },
        update() {
          return {
            eq() {
              return Promise.resolve({ error: null });
            },
          };
        },
        insert(row: Record<string, unknown>) {
          if (table === "system_logs") insertedLogs.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  };

  return { admin, rpcCalls, fromCalls, insertedLogs };
}

Deno.test("buildQrStatusDeps: saveConnectionState makes exactly one admin.rpc('save_owned_evolution_state') with user scope and no .from('whatsapp_evolution_instances')", async () => {
  const buildQrStatusDeps = await loadBuildQrStatusDeps();
  const { admin, rpcCalls, fromCalls } = createMockAdminForDeps({
    rpcResult: { data: true, error: null },
  });
  const ctx = { userId: "user-123" };
  const fakeApi = {} as any;
  const deps = buildQrStatusDeps(admin, ctx, fakeApi);

  await deps.saveConnectionState("acc-1", "open");

  assertEquals(rpcCalls.length, 1);
  assertEquals(rpcCalls[0], {
    name: "save_owned_evolution_state",
    args: {
      p_account_id: "acc-1",
      p_user_id: "user-123",
      p_state: "open",
    },
  });
  const instanceFromCalls = fromCalls.filter((c) => c.table === "whatsapp_evolution_instances");
  assertEquals(instanceFromCalls.length, 0, "Must not update whatsapp_evolution_instances directly");
});

Deno.test("buildQrStatusDeps: saveConnectionState throws when save_owned_evolution_state returns an rpc error", async () => {
  const buildQrStatusDeps = await loadBuildQrStatusDeps();
  const dbError = new Error("rpc statement timeout");
  const { admin } = createMockAdminForDeps({
    rpcResult: { data: null, error: dbError },
  });
  const ctx = { userId: "user-123" };
  const fakeApi = {} as any;
  const deps = buildQrStatusDeps(admin, ctx, fakeApi);

  await assertRejects(
    () => deps.saveConnectionState("acc-1", "open"),
    Error,
    "rpc statement timeout",
  );
});

Deno.test("buildQrStatusDeps: saveConnectionState throws when save_owned_evolution_state returns false", async () => {
  const buildQrStatusDeps = await loadBuildQrStatusDeps();
  const { admin, rpcCalls } = createMockAdminForDeps({
    rpcResult: { data: false, error: null },
  });
  const ctx = { userId: "user-123" };
  const fakeApi = {} as any;
  const deps = buildQrStatusDeps(admin, ctx, fakeApi);

  await assertRejects(
    () => deps.saveConnectionState("acc-alien", "open"),
    Error,
  );
  assertEquals(rpcCalls.length, 1);
});

Deno.test("buildQrStatusDeps: the claim is scoped to the caller's user id and names the bridge as its source", async () => {
  const buildQrStatusDeps = await loadBuildQrStatusDeps();
  const { admin, rpcCalls } = createMockAdminForDeps({
    rpcResult: { data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" }, error: null },
  });
  const ctx = { userId: "user-123" };
  const deps = buildQrStatusDeps(admin, ctx, {} as unknown as EvolutionApi);

  await deps.claim.acquire({ accountId: "acc-1", operation: "pairing", ttlSeconds: 60 });

  assertEquals(rpcCalls[0], {
    name: "acquire_whatsapp_account_operation_claim",
    args: {
      p_account_id: "acc-1",
      p_operation: "pairing",
      p_holder_source: "whatsapp-evolution-bridge",
      p_ttl_seconds: 60,
      p_user_id: "user-123",
      p_workspace_id: null,
      p_holder_user_id: "user-123",
    },
  });
});

// ---- Post-claim readStoredQr baseline & missing-instance handling (Round 2) ---

Deno.test("getQrStatusResult: post-claim readStoredQr overrides stale instance.last_qr as qr_stored when savePairing loses claim (issue #618 sir4)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    connect: () => Promise.resolve({ qrcode: { base64: "qr-c" } }),
    readStoredQr: () => Promise.resolve({ found: true, lastQr: "qr-b" }),
    save: { data: { ok: false, reason: "claim_lost" }, error: null },
    connectionState: () => Promise.resolve({ instance: { state: "connecting" } }),
  });

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: "qr-a" },
    refreshQr: true,
  });

  assertEquals(result.qr, "qr-c");
  assertEquals(result.qr_refresh_skipped, true);
  assertEquals(result.qr_source, "issued");
  assertEquals(result.qr_stored, "qr-b");

  const targetOrder = targets(calls);
  const acquireIdx = targetOrder.indexOf("acquire_whatsapp_account_operation_claim");
  const readIdx = targetOrder.indexOf("readStoredQr");
  const connectIdx = targetOrder.indexOf("api.connect");
  assert(acquireIdx !== -1 && readIdx !== -1 && connectIdx !== -1);
  assert(acquireIdx < readIdx && readIdx < connectIdx, "readStoredQr must run after acquire and before api.connect");
});

Deno.test("getQrStatusResult: when readStoredQr throws after claim acquire, claim is released and api.connect is not called (issue #618 sir4)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    readStoredQr: () => Promise.reject(new Error("readStoredQr db failure")),
  });

  await assertRejects(
    () =>
      getQrStatusResult(deps, {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: "qr-a" },
        refreshQr: true,
      }),
    Error,
    "readStoredQr db failure",
  );

  assertEquals(calls.filter((c) => c.target === "api.connect").length, 0);
  assertEquals(calls.filter((c) => c.target === "release_whatsapp_account_operation_claim").length, 1);
});

for (
  const caseDef of [
    {
      label: "missing row returns found:false and lastQr:null",
      selectResult: { data: null, error: null },
      expected: { found: false, lastQr: null },
    },
    {
      label: "present row with null last_qr returns found:true and lastQr:null",
      selectResult: { data: { last_qr: null }, error: null },
      expected: { found: true, lastQr: null },
    },
    {
      label: "present row with qr returns found:true and that qr",
      selectResult: { data: { last_qr: "qr-b" }, error: null },
      expected: { found: true, lastQr: "qr-b" },
    },
  ]
) {
  Deno.test(`buildQrStatusDeps: readStoredQr scopes query by owner and platform and ${caseDef.label}`, async () => {
    const buildQrStatusDeps = await loadBuildQrStatusDeps();
    const { admin, fromCalls } = createMockAdminForDeps({ selectResult: caseDef.selectResult });
    const deps = buildQrStatusDeps(admin, { userId: "user-123" }, {} as unknown as EvolutionApi);

    const actual = await deps.readStoredQr("acc-1");
    assertEquals(actual, caseDef.expected);
    assertEquals(fromCalls, [
      {
        table: "whatsapp_evolution_instances",
        selectColumns: "last_qr, social_accounts!inner(user_id, platform)",
        eqFilters: [
          ["social_account_id", "acc-1"],
          ["social_accounts.user_id", "user-123"],
          ["social_accounts.platform", "whatsapp"],
        ],
      },
    ]);
  });
}

Deno.test("buildQrStatusDeps: readStoredQr throws when query returns a database error", async () => {
  const buildQrStatusDeps = await loadBuildQrStatusDeps();
  const dbError = new Error("readStoredQr timeout");
  const { admin } = createMockAdminForDeps({ selectResult: { data: null, error: dbError } });
  const deps = buildQrStatusDeps(admin, { userId: "user-123" }, {} as unknown as EvolutionApi);

  await assertRejects(() => deps.readStoredQr("acc-1"), Error, "readStoredQr timeout");
});

for (
  const accountVariant of [
    {
      label: "active final-number account",
      account: { id: "acc-active-1", platform_user_id: "96597950350", is_active: true, account_metadata: {} },
    },
    {
      label: "pending_ account",
      account: { id: "acc-pending-1", platform_user_id: "pending_acc-pending-1", is_active: false, account_metadata: {} },
    },
  ]
) {
  Deno.test(`getQrStatusResult: instance_not_found + open on ${accountVariant.label} returns instance_not_found, logs refusal, and skips reconcile, saveConnectionState, and autoImport (issue #639)`, async () => {
    const getQrStatusResult = await loadGetQrStatusResult();
    const { deps, calls } = createDeps({
      save: { data: { ok: false, reason: "instance_not_found" }, error: null },
      connectionState: () => Promise.resolve({ instance: { state: "open" } }),
    });

    const result = await getQrStatusResult(deps, {
      account: accountVariant.account,
      instance: { instance_name: `postora_${accountVariant.account.id}`, last_qr: null },
      refreshQr: true,
    });

    assertEquals(result, {
      success: true,
      social_account_id: accountVariant.account.id,
      qr: "qr-data",
      state: "instance_not_found",
      qr_refresh_skipped: true,
      qr_source: "issued",
      qr_stored: null,
    });
    assertEquals(calls.filter((c) => c.target === "logMissingInstance"), [
      { target: "logMissingInstance", args: [accountVariant.account.id] },
    ]);
    assertEquals(calls.filter((c) => c.target === "reconcile").length, 0);
    assertEquals(calls.filter((c) => c.target === "saveConnectionState").length, 0);
    assertEquals(calls.filter((c) => c.target === "autoImport").length, 0);
  });
}

Deno.test("buildQrStatusDeps: instance_not_found + open writes a system_logs refusal row and returns instance_not_found (issue #639)", async () => {
  const { buildQrStatusDeps, getQrStatusResult } = await import("./qrStatus.ts");
  const insertedLogs: Array<Record<string, unknown>> = [];

  const admin = {
    rpc(name: string) {
      if (name === "acquire_whatsapp_account_operation_claim") {
        return Promise.resolve({
          data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" },
          error: null,
        });
      }
      if (name === "save_whatsapp_pairing_with_claim") {
        return Promise.resolve({ data: { ok: false, reason: "instance_not_found" }, error: null });
      }
      if (name === "release_whatsapp_account_operation_claim") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from(table: string) {
      const selectBuilder = {
        eq() {
          return selectBuilder;
        },
        maybeSingle() {
          return Promise.resolve({ data: null, error: null });
        },
      };
      return {
        select() {
          return selectBuilder;
        },
        update() {
          return {
            eq() {
              return Promise.resolve({ error: null });
            },
          };
        },
        insert(row: Record<string, unknown>) {
          if (table === "system_logs") insertedLogs.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  };

  const fakeApi = {
    connect: () => Promise.resolve({ qrcode: { base64: "qr-data" } }),
    connectionState: () => Promise.resolve({ instance: { state: "open" } }),
    deleteInstance: () => Promise.resolve({ status: "SUCCESS" }),
  } as unknown as EvolutionApi;

  const builtDeps = buildQrStatusDeps(admin, { userId: "user-123" }, fakeApi);
  const result = await getQrStatusResult(
    { ...builtDeps, autoImport: () => Promise.resolve() },
    {
      account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
      instance: { instance_name: "postora_acc-1", last_qr: null },
      refreshQr: true,
    },
  );

  assertEquals(result.state, "instance_not_found");
  assertEquals(insertedLogs.length, 1);
  assertEquals(insertedLogs[0], {
    level: "warn",
    category: "edge",
    source: "whatsapp-evolution-bridge",
    message: "WhatsApp pairing refused: the account operation was not granted",
    user_id: null,
    metadata: {
      event: "whatsapp_account_operation_refused",
      account_id: "acc-1",
      operation: "pairing",
      reason: "instance_not_found",
      held_operation: null,
      actor_id: "user-123",
    },
  });
});

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 40; index++) await Promise.resolve();
}

interface FakeTimeoutClock {
  delays: number[];
  fireNext(): void;
  clearedCount(): number;
}

async function withFakeTimeouts<T>(fn: (clock: FakeTimeoutClock) => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  let nextId = 1;
  let cleared = 0;

  globalThis.setTimeout = ((handler: Parameters<typeof setTimeout>[0], timeout?: number, ...args: unknown[]) => {
    const id = nextId++;
    delays.push(typeof timeout === "number" ? timeout : 0);
    timers.set(id, () => {
      if (typeof handler === "function") {
        (handler as (...cbArgs: unknown[]) => void)(...args);
      }
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((id?: number) => {
    if (id !== undefined && timers.delete(id)) {
      cleared += 1;
    }
  }) as typeof clearTimeout;

  try {
    return await fn({
      delays,
      fireNext() {
        const first = timers.entries().next();
        if (first.done) throw new Error("No pending fake timeout to fire");
        const [id, callback] = first.value;
        timers.delete(id);
        callback();
      },
      clearedCount: () => cleared,
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

async function withEdgeRuntime<T>(
  runtime: { waitUntil(promise: Promise<unknown>): void } | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const globalWithRuntime = globalThis as typeof globalThis & {
    EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void };
  };
  const hadOwn = Object.prototype.hasOwnProperty.call(globalWithRuntime, "EdgeRuntime");
  const previous = globalWithRuntime.EdgeRuntime;
  if (runtime === undefined) {
    delete globalWithRuntime.EdgeRuntime;
  } else {
    globalWithRuntime.EdgeRuntime = runtime;
  }
  try {
    return await fn();
  } finally {
    if (hadOwn) {
      globalWithRuntime.EdgeRuntime = previous;
    } else {
      delete globalWithRuntime.EdgeRuntime;
    }
  }
}

Deno.test("getQrStatusResult: instance_not_found + open bounds slow logMissingInstance at 250ms deterministically and hands pending write to EdgeRuntime.waitUntil (issue #639)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps({
    save: { data: { ok: false, reason: "instance_not_found" }, error: null },
    connectionState: () => Promise.resolve({ instance: { state: "open" } }),
  });

  const loggedAccounts: string[] = [];
  const waitUntilPromises: Promise<unknown>[] = [];
  let resolveLog!: () => void;
  let logSettled = false;
  const pendingLog = new Promise<void>((resolve) => {
    resolveLog = () => {
      logSettled = true;
      resolve();
    };
  });

  await withEdgeRuntime({ waitUntil: (promise) => waitUntilPromises.push(promise) }, async () => {
    await withFakeTimeouts(async (clock) => {
      const boundedDeps = {
        ...deps,
        logMissingInstance: (accountId: string) => {
          loggedAccounts.push(accountId);
          return pendingLog;
        },
      };

      let resultSettled = false;
      const resultPromise = getQrStatusResult(boundedDeps, {
        account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
        instance: { instance_name: "postora_acc-1", last_qr: null },
        refreshQr: true,
      }).then((value: unknown) => {
        resultSettled = true;
        return value as { state: string };
      });

      await flushMicrotasks();
      assertEquals(loggedAccounts, ["acc-1"]);
      assertEquals(clock.delays, [250]);
      assertEquals(resultSettled, false);
      assertEquals(waitUntilPromises.length, 0);

      clock.fireNext();
      await flushMicrotasks();

      const result = await resultPromise;
      assertEquals(resultSettled, true);
      assertEquals(result.state, "instance_not_found");
      assertEquals(logSettled, false);
      assertEquals(waitUntilPromises.length, 1);
      assertEquals(calls.filter((c) => c.target === "reconcile").length, 0);

      resolveLog();
      await Promise.all(waitUntilPromises);
      assertEquals(logSettled, true);
    });
  });
});

Deno.test("getQrStatusResult: instance_not_found + open clears the 250ms timer without waitUntil when logMissingInstance settles first, and tolerates missing EdgeRuntime (issue #639)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps } = createDeps({
    save: { data: { ok: false, reason: "instance_not_found" }, error: null },
    connectionState: () => Promise.resolve({ instance: { state: "open" } }),
  });

  const waitUntilPromises: Promise<unknown>[] = [];
  await withEdgeRuntime({ waitUntil: (promise) => waitUntilPromises.push(promise) }, async () => {
    await withFakeTimeouts(async (clock) => {
      const result = await getQrStatusResult(
        { ...deps, logMissingInstance: () => Promise.resolve() },
        {
          account: { id: "acc-fast", platform_user_id: "pending_acc-fast", is_active: false, account_metadata: {} },
          instance: { instance_name: "postora_acc-fast", last_qr: null },
          refreshQr: true,
        },
      );
      assertEquals(result.state, "instance_not_found");
      assertEquals(waitUntilPromises.length, 0);
      assertEquals(clock.clearedCount(), 1);
    });
  });

  await withEdgeRuntime(undefined, async () => {
    await withFakeTimeouts(async (clock) => {
      let settled = false;
      const resultPromise = getQrStatusResult(
        { ...deps, logMissingInstance: () => new Promise<void>(() => {}) },
        {
          account: { id: "acc-no-rt", platform_user_id: "pending_acc-no-rt", is_active: false, account_metadata: {} },
          instance: { instance_name: "postora_acc-no-rt", last_qr: null },
          refreshQr: true,
        },
      ).then((value: unknown) => {
        settled = true;
        return value as { state: string };
      });

      await flushMicrotasks();
      assertEquals(settled, false);
      clock.fireNext();
      await flushMicrotasks();
      assertEquals((await resultPromise).state, "instance_not_found");
    });
  });
});

Deno.test("getQrStatusResult: instance_not_found + open still returns instance_not_found when logMissingInstance rejects (issue #639)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps } = createDeps({
    save: { data: { ok: false, reason: "instance_not_found" }, error: null },
    connectionState: () => Promise.resolve({ instance: { state: "open" } }),
  });

  const failingLogDeps = {
    ...deps,
    logMissingInstance: () => Promise.reject(new Error("system_logs unavailable")),
  };

  const result = await getQrStatusResult(failingLogDeps, {
    account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
    instance: { instance_name: "postora_acc-1", last_qr: null },
    refreshQr: true,
  });

  assertEquals(result.state, "instance_not_found");
});

Deno.test("getQrStatusResult: instance_not_found + close on active account deactivates once via reconcile and skips saveConnectionState and autoImport (issue #618 sir8)", async () => {
  const { buildQrStatusDeps, getQrStatusResult } = await import("./qrStatus.ts");
  const rpcCalls: RecordedRpc[] = [];
  const accountUpdates: Array<{ table: string; values: Record<string, unknown>; eqCol: string; eqVal: unknown }> = [];
  let autoImportCalls = 0;

  const admin = {
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      if (name === "acquire_whatsapp_account_operation_claim") {
        return Promise.resolve({
          data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" },
          error: null,
        });
      }
      if (name === "save_whatsapp_pairing_with_claim") {
        return Promise.resolve({ data: { ok: false, reason: "instance_not_found" }, error: null });
      }
      if (name === "release_whatsapp_account_operation_claim") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from(table: string) {
      const selectBuilder = {
        eq() {
          return selectBuilder;
        },
        maybeSingle() {
          if (table === "social_accounts") {
            return Promise.resolve({
              data: { account_metadata: {}, is_active: true, workspace_id: null },
              error: null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        },
      };
      return {
        select() {
          return selectBuilder;
        },
        update(values: Record<string, unknown>) {
          return {
            eq(eqCol: string, eqVal: unknown) {
              accountUpdates.push({ table, values, eqCol, eqVal });
              return Promise.resolve({ error: null });
            },
          };
        },
      };
    },
  };

  const fakeApi = {
    connect: () => Promise.resolve({ qrcode: { base64: "qr-data" } }),
    connectionState: () => Promise.resolve({ instance: { state: "close" } }),
    deleteInstance: () => Promise.resolve({ status: "SUCCESS" }),
  } as unknown as EvolutionApi;

  const builtDeps = buildQrStatusDeps(admin, { userId: "user-123" }, fakeApi);
  const result = await getQrStatusResult(
    {
      ...builtDeps,
      autoImport: () => {
        autoImportCalls += 1;
        return Promise.resolve();
      },
    },
    {
      account: { id: "acc-active-1", platform_user_id: "96597950350", is_active: true, account_metadata: {} },
      instance: { instance_name: "postora_acc-active-1", last_qr: null },
      refreshQr: true,
    },
  );

  assertEquals(result, {
    success: true,
    social_account_id: "acc-active-1",
    qr: "qr-data",
    state: "close",
    qr_refresh_skipped: true,
    qr_source: "issued",
    qr_stored: null,
  });
  assertEquals(accountUpdates, [
    { table: "social_accounts", values: { is_active: false }, eqCol: "id", eqVal: "acc-active-1" },
  ]);
  assertEquals(rpcCalls.filter((c) => c.name === "save_owned_evolution_state").length, 0);
  assertEquals(autoImportCalls, 0);
});

Deno.test("getQrStatusResult: a missing instance row answers instance_not_found, writes one refusal log and makes no claim or provider call (issue #663)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  for (const refreshQr of [false, true]) {
    const { deps, calls } = createDeps();

    const result = await getQrStatusResult(deps, {
      account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
      instance: null,
      refreshQr,
    });

    assertEquals(result, { success: true, social_account_id: "acc-1", qr: null, state: "instance_not_found" });
    assertEquals(targets(calls), ["logMissingInstance"]);
  }
});

Deno.test("getQrStatusResult: a missing instance row wins over a durable number_mismatch (issue #663)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps, calls } = createDeps();

  const result = await getQrStatusResult(deps, {
    account: { id: "acc-1", platform_user_id: "96597950350", is_active: true, account_metadata: { number_mismatch: true } },
    instance: null,
    refreshQr: false,
  });

  assertEquals(result, { success: true, social_account_id: "acc-1", qr: null, state: "instance_not_found" });
  assertEquals(targets(calls), ["logMissingInstance"]);
});

Deno.test("getQrStatusResult: a missing instance row still answers instance_not_found when the refusal log rejects (issue #663)", async () => {
  const getQrStatusResult = await loadGetQrStatusResult();
  const { deps } = createDeps();

  const result = await getQrStatusResult(
    { ...deps, logMissingInstance: () => Promise.reject(new Error("system_logs unavailable")) },
    {
      account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
      instance: null,
      refreshQr: true,
    },
  );

  assertEquals(result, { success: true, social_account_id: "acc-1", qr: null, state: "instance_not_found" });
});

// ---- Issue #682: the Evolution client is built on demand, and the account and
// ---- its pairing row are read in one owner-scoped query.

/** Runs the body with no Evolution configuration, then puts the environment back. */
async function withMissingEvolutionConfig<T>(fn: () => Promise<T>): Promise<T> {
  const previousUrl = Deno.env.get("EVOLUTION_API_URL");
  const previousKey = Deno.env.get("EVOLUTION_API_KEY");
  Deno.env.delete("EVOLUTION_API_URL");
  Deno.env.delete("EVOLUTION_API_KEY");
  try {
    return await fn();
  } finally {
    if (previousUrl !== undefined) Deno.env.set("EVOLUTION_API_URL", previousUrl);
    if (previousKey !== undefined) Deno.env.set("EVOLUTION_API_KEY", previousKey);
  }
}

/** The claim and the state RPCs the poll calls, answered the way it expects. */
const POLL_RPC_RESULTS: Record<string, { data: unknown; error: unknown }> = {
  acquire_whatsapp_account_operation_claim: {
    data: { ok: true, claim_token: MOCK_CLAIM, expires_at: "2026-11-30T00:01:00.000Z" },
    error: null,
  },
  release_whatsapp_account_operation_claim: { data: true, error: null },
  save_whatsapp_pairing_with_claim: { data: { ok: true }, error: null },
  save_owned_evolution_state: { data: true, error: null },
};

/**
 * The poll's deps, with the Evolution client built on demand and counted.
 *
 * The count is what proves the client was not built for a database-only answer:
 * with the configuration missing, building it would have thrown.
 */
async function pollWithCountedClient() {
  const { buildQrStatusDeps } = await import("./qrStatus.ts");
  const { admin, rpcCalls } = createMockAdminForDeps({ rpcResults: POLL_RPC_RESULTS });
  let clientBuilds = 0;
  const deps = buildQrStatusDeps(admin, { userId: "user-123" }, () => {
    clientBuilds += 1;
    return createEvolutionApi();
  });
  return { admin, deps, rpcCalls, clientBuilds: () => clientBuilds };
}

/** The owner's Direct QR account, as the single owner-scoped query answers it. */
function ownedQrAccountRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "acc-1",
    user_id: "user-123",
    workspace_id: null,
    platform: "whatsapp",
    connection_mode: "evolution_qr",
    platform_user_id: "pending_acc-1",
    platform_username: null,
    is_active: false,
    account_metadata: {},
    whatsapp_evolution_instances: null,
    ...overrides,
  };
}

/** The pairing row, as the embed answers it. */
function embeddedInstanceRow(overrides: Record<string, unknown> = {}) {
  return {
    social_account_id: "acc-1",
    instance_name: "postora_acc-1",
    jwt_key: "jwt-1",
    last_qr: "existing-qr",
    last_sync_at: "2026-11-30T00:00:00.000Z",
    sync_started_at: null,
    last_sync_outcome: null,
    ...overrides,
  };
}

function createQrLookupApi(state = "connecting") {
  const calls: string[] = [];
  const api = {
    connect: (instanceName: string) => {
      calls.push(`connect:${instanceName}`);
      return Promise.resolve({ qrcode: { base64: "qr-data" } });
    },
    connectionState: (instanceName: string) => {
      calls.push(`connectionState:${instanceName}`);
      return Promise.resolve({ instance: { state } });
    },
    deleteInstance: (instanceName: string) => {
      calls.push(`deleteInstance:${instanceName}`);
      return Promise.resolve({ status: "SUCCESS" });
    },
  } as unknown as EvolutionApi;
  return { api, calls };
}

Deno.test("buildQrStatusDeps: a missing pairing row answers instance_not_found without building the Evolution client (issue #682)", async () => {
  await withMissingEvolutionConfig(async () => {
    const { getQrStatusResult } = await import("./qrStatus.ts");
    const { deps, clientBuilds } = await pollWithCountedClient();

    const result = await getQrStatusResult({ ...deps, autoImport: () => Promise.resolve() }, {
      account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
      instance: null,
      refreshQr: false,
    });

    assertEquals(result, { success: true, social_account_id: "acc-1", qr: null, state: "instance_not_found" });
    // The Evolution configuration is missing, so building the client would have
    // thrown. The database-only answer must never reach for it.
    assertEquals(clientBuilds(), 0);
  });
});

Deno.test("buildQrStatusDeps: a durable number_mismatch answers without building the Evolution client (issue #682)", async () => {
  await withMissingEvolutionConfig(async () => {
    const { getQrStatusResult } = await import("./qrStatus.ts");
    const { deps, clientBuilds } = await pollWithCountedClient();

    const result = await getQrStatusResult({ ...deps, autoImport: () => Promise.resolve() }, {
      account: {
        id: "acc-1",
        platform_user_id: "96597950350",
        is_active: true,
        account_metadata: { number_mismatch: true },
      },
      instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
      refreshQr: false,
    });

    assertEquals(result.state, "number_mismatch");
    assertEquals(clientBuilds(), 0);
  });
});

Deno.test("buildQrStatusDeps: a provider call builds the Evolution client on demand and reports the missing configuration (issue #682)", async () => {
  await withMissingEvolutionConfig(async () => {
    const { getQrStatusResult } = await import("./qrStatus.ts");
    const { deps, clientBuilds } = await pollWithCountedClient();

    await assertRejects(
      () =>
        getQrStatusResult({ ...deps, autoImport: () => Promise.resolve() }, {
          account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
          instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
          refreshQr: false,
        }),
      Error,
      "EVOLUTION_API_URL is not configured",
    );
    assertEquals(clientBuilds(), 1);
  });
});

Deno.test("buildQrStatusDeps: a QR refresh builds the Evolution client on demand and releases the claim when it fails (issue #682)", async () => {
  await withMissingEvolutionConfig(async () => {
    const { getQrStatusResult } = await import("./qrStatus.ts");
    const { deps, rpcCalls, clientBuilds } = await pollWithCountedClient();

    await assertRejects(
      () =>
        getQrStatusResult({ ...deps, autoImport: () => Promise.resolve() }, {
          account: { id: "acc-1", platform_user_id: "pending_acc-1", is_active: false, account_metadata: {} },
          instance: { instance_name: "postora_acc-1", last_qr: "existing-qr" },
          refreshQr: true,
        }),
      Error,
      "EVOLUTION_API_URL is not configured",
    );
    assertEquals(clientBuilds(), 1);
    assertEquals(
      rpcCalls.some((call) => call.name === "release_whatsapp_account_operation_claim"),
      true,
      "the claim must be released when the provider call fails",
    );
  });
});

Deno.test("runGetQrStatus: the account and its pairing row are read in one owner-scoped query (issue #682)", async () => {
  const { buildQrStatusDeps, runGetQrStatus } = await import("./qrStatus.ts");
  const { admin, fromCalls } = createMockAdminForDeps({
    rpcResults: POLL_RPC_RESULTS,
    selectResults: { social_accounts: { data: ownedQrAccountRow(), error: null } },
  });
  const { api } = createQrLookupApi();
  const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

  const result = await runGetQrStatus(admin, deps, {
    userId: "user-123",
    socialAccountId: "acc-1",
    refreshQr: false,
  });

  assertEquals(result.state, "instance_not_found");
  const accountReads = fromCalls.filter((call) => call.table === "social_accounts");
  assertEquals(accountReads.length, 1, "the account must be read exactly once");
  assertEquals(accountReads[0].eqFilters, [
    ["id", "acc-1"],
    ["user_id", "user-123"],
    ["platform", "whatsapp"],
  ]);
  assert(
    accountReads[0].selectColumns?.includes("whatsapp_evolution_instances(") === true,
    "the pairing row must be embedded in the same query",
  );
  assertEquals(
    fromCalls.filter((call) => call.table === "whatsapp_evolution_instances").length,
    0,
    "the pairing row must not be read in a second query",
  );
});

Deno.test("runGetQrStatus: an account that is gone answers 404, never instance_not_found (issue #682)", async () => {
  const { buildQrStatusDeps, runGetQrStatus, QrStatusError } = await import("./qrStatus.ts");
  const { admin } = createMockAdminForDeps({
    rpcResults: POLL_RPC_RESULTS,
    selectResults: { social_accounts: { data: null, error: null } },
  });
  const { api } = createQrLookupApi();
  const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

  const error = await assertRejects(
    () => runGetQrStatus(admin, deps, { userId: "user-123", socialAccountId: "acc-1", refreshQr: false }),
    QrStatusError,
  );
  assertEquals((error as { status?: number }).status, 404);
});

Deno.test("runGetQrStatus: an account that is not a Direct QR account answers 404 (issue #682)", async () => {
  const { buildQrStatusDeps, runGetQrStatus, QrStatusError } = await import("./qrStatus.ts");
  const { admin } = createMockAdminForDeps({
    rpcResults: POLL_RPC_RESULTS,
    selectResults: {
      social_accounts: { data: ownedQrAccountRow({ connection_mode: "cloud_api" }), error: null },
    },
  });
  const { api } = createQrLookupApi();
  const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

  const error = await assertRejects(
    () => runGetQrStatus(admin, deps, { userId: "user-123", socialAccountId: "acc-1", refreshQr: false }),
    QrStatusError,
  );
  assertEquals((error as { status?: number }).status, 404);
});

for (
  const embedded of [
    { label: "a null embed", value: null },
    { label: "an empty array", value: [] },
  ] as const
) {
  Deno.test(`runGetQrStatus: an owned account with ${embedded.label} for its pairing row answers instance_not_found (issue #682)`, async () => {
    const { buildQrStatusDeps, runGetQrStatus } = await import("./qrStatus.ts");
    const { admin } = createMockAdminForDeps({
      rpcResults: POLL_RPC_RESULTS,
      selectResults: {
        social_accounts: {
          data: ownedQrAccountRow({ whatsapp_evolution_instances: embedded.value }),
          error: null,
        },
      },
    });
    const { api, calls } = createQrLookupApi();
    const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

    const result = await runGetQrStatus(admin, deps, {
      userId: "user-123",
      socialAccountId: "acc-1",
      refreshQr: false,
    });

    assertEquals(result, { success: true, social_account_id: "acc-1", qr: null, state: "instance_not_found" });
    assertEquals(calls, [], "no provider call may run without a pairing row");
  });
}

for (
  const embedded of [
    { label: "an object", value: embeddedInstanceRow() },
    { label: "a one-element array", value: [embeddedInstanceRow()] },
  ] as const
) {
  Deno.test(`runGetQrStatus: the pairing row comes from ${embedded.label} in the embed (issue #682)`, async () => {
    const { buildQrStatusDeps, runGetQrStatus } = await import("./qrStatus.ts");
    const { admin } = createMockAdminForDeps({
      rpcResults: POLL_RPC_RESULTS,
      selectResults: {
        social_accounts: {
          data: ownedQrAccountRow({ whatsapp_evolution_instances: embedded.value }),
          error: null,
        },
      },
    });
    const { api, calls } = createQrLookupApi();
    const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

    const result = await runGetQrStatus(admin, deps, {
      userId: "user-123",
      socialAccountId: "acc-1",
      refreshQr: false,
    });

    assertEquals(result.success, true);
    assertEquals(result.state, "connecting");
    assertEquals(result.qr, "existing-qr");
    assertEquals(calls, ["connectionState:postora_acc-1"]);
  });
}

Deno.test("runGetQrStatus: a failed read throws instead of answering as an empty account (issue #682)", async () => {
  const { buildQrStatusDeps, runGetQrStatus, QrStatusError } = await import("./qrStatus.ts");
  const dbError = new Error("statement timeout");
  const { admin } = createMockAdminForDeps({
    rpcResults: POLL_RPC_RESULTS,
    selectResults: { social_accounts: { data: null, error: dbError } },
  });
  const { api } = createQrLookupApi();
  const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

  const error = await assertRejects(
    () => runGetQrStatus(admin, deps, { userId: "user-123", socialAccountId: "acc-1", refreshQr: false }),
    Error,
    "statement timeout",
  );
  assertEquals(
    error instanceof QrStatusError,
    false,
    "a failed read must not be reported as a missing account",
  );
});

Deno.test("buildQrStatusDeps: reading a method property or symbol on deps.api without invoking it does not build the Evolution client (issue #682)", async () => {
  await withMissingEvolutionConfig(async () => {
    const { deps, clientBuilds } = await pollWithCountedClient();

    const connectMethod = deps.api.connect;
    const tag = Reflect.get(deps.api, Symbol.toStringTag);
    const jsonProp = Reflect.get(deps.api, "toJSON");

    assertEquals(typeof connectMethod, "function");
    assertEquals(tag, undefined);
    assertEquals(jsonProp, undefined);
    assertEquals(clientBuilds(), 0);
  });
});

for (
  const badEmbed of [
    { label: "empty instance_name", value: { instance_name: "" }, expected: "Invalid Evolution instance payload" },
    { label: "empty object", value: {}, expected: "Invalid Evolution instance payload" },
    {
      label: "multiple instance rows",
      value: [embeddedInstanceRow(), embeddedInstanceRow({ instance_name: "postora_acc-2" })],
      expected: "Multiple Evolution instances returned for social account",
    },
  ] as const
) {
  Deno.test(`runGetQrStatus: malformed embedded pairing row (${badEmbed.label}) throws instead of answering instance_not_found (issue #682)`, async () => {
    const { buildQrStatusDeps, runGetQrStatus, QrStatusError } = await import("./qrStatus.ts");
    const { admin } = createMockAdminForDeps({
      rpcResults: POLL_RPC_RESULTS,
      selectResults: {
        social_accounts: {
          data: ownedQrAccountRow({ whatsapp_evolution_instances: badEmbed.value }),
          error: null,
        },
      },
    });
    const { api } = createQrLookupApi();
    const deps = { ...buildQrStatusDeps(admin, { userId: "user-123" }, api), autoImport: () => Promise.resolve() };

    const error = await assertRejects(
      () => runGetQrStatus(admin, deps, { userId: "user-123", socialAccountId: "acc-1", refreshQr: false }),
      Error,
      badEmbed.expected,
    );
    assertEquals(
      error instanceof QrStatusError,
      false,
      "malformed instance embed must fail loudly rather than return 404 or instance_not_found",
    );
  });
}
