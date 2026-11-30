// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { createPendingQrCleanupPorts } from "./pendingQrCleanupPorts.ts";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

interface RpcCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * A fake of the service client, shaped like the queries the cleanup issues.
 *
 * The claim RPCs are answered the way migration 20261130120000 does: the
 * acquire hands out a token, and the release removes the row it names.
 */
function fakeAdmin(options: { deleted?: boolean } = {}) {
  const rpcCalls: RpcCall[] = [];
  const deletes: Array<[string, unknown]> = [];

  const accountQuery = {
    select: () => accountQuery,
    eq: () => accountQuery,
    maybeSingle: () =>
      Promise.resolve({
        data: { user_id: "user-1", workspace_id: "ws-1" },
        error: null,
      }),
  };
  const deleteQuery = {
    eq: (column: string, value: unknown) => {
      deletes.push([column, value]);
      return deleteQuery;
    },
    like: (column: string, value: unknown) => {
      deletes.push([column, value]);
      return deleteQuery;
    },
    select: () =>
      Promise.resolve({
        data: options.deleted === false ? [] : [{ id: ACCOUNT_ID }],
        error: null,
      }),
  };

  const admin = {
    from: (table: string) => {
      if (table === "social_accounts") {
        return {
          select: () => accountQuery,
          delete: () => deleteQuery,
        };
      }
      return { select: () => accountQuery, delete: () => deleteQuery };
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === "acquire_whatsapp_account_operation_claim") {
        return Promise.resolve({
          data: {
            ok: true,
            claim_token: "claim-token-1",
            expires_at: "2026-11-30T00:01:00.000Z",
          },
          error: null,
        });
      }
      if (name === "release_whatsapp_account_operation_claim") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { admin: admin as unknown as SupabaseClient, rpcCalls, deletes };
}

const evolution = { deleteInstance: () => Promise.resolve({}) };

Deno.test("a deleted pending attempt releases no claim: the cascade took the claim row with it", async () => {
  const { admin, rpcCalls } = fakeAdmin();
  const ports = createPendingQrCleanupPorts(
    admin,
    evolution,
    "sweep-pending-whatsapp-qr",
  );

  const deleted = await ports.deleteIfPending(ACCOUNT_ID, null);

  assertEquals(deleted, true);
  assertEquals(
    rpcCalls.some((call) =>
      call.name === "release_whatsapp_account_operation_claim"
    ),
    false,
  );
});

Deno.test("a pending attempt that was not deleted still releases its claim", async () => {
  const { admin, rpcCalls } = fakeAdmin({ deleted: false });
  const ports = createPendingQrCleanupPorts(
    admin,
    evolution,
    "sweep-pending-whatsapp-qr",
  );

  const deleted = await ports.deleteIfPending(ACCOUNT_ID, null);

  assertEquals(deleted, false);
  assertEquals(
    rpcCalls.filter((call) =>
      call.name === "release_whatsapp_account_operation_claim"
    ).length,
    1,
  );
});

Deno.test("the cleanup takes the claim before it deletes, scoped to the row's own workspace", async () => {
  const { admin, rpcCalls, deletes } = fakeAdmin();
  const ports = createPendingQrCleanupPorts(
    admin,
    evolution,
    "sweep-pending-whatsapp-qr",
  );

  await ports.deleteIfPending(ACCOUNT_ID, "user-1");

  const acquire = rpcCalls.find((call) =>
    call.name === "acquire_whatsapp_account_operation_claim"
  );
  assertEquals(acquire?.args.p_operation, "delete");
  assertEquals(acquire?.args.p_user_id, "user-1");
  assertEquals(acquire?.args.p_workspace_id, "ws-1");
  // The delete keeps its own rule: a pending attempt that never paired.
  assertEquals(
    deletes.some(([column, value]) =>
      column === "user_id" && value === "user-1"
    ),
    true,
  );
  assertEquals(
    deletes.some(([column, value]) =>
      column === "platform" && value === "whatsapp"
    ),
    true,
  );
  assertEquals(
    deletes.some(([column, value]) =>
      column === "platform_user_id" && value === "pending_%"
    ),
    true,
  );
});
