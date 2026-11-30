import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { removeProvisionedAccount } from "./provisionedAccount.ts";

const ACCOUNT = {
  socialAccountId: "11111111-1111-4111-8111-111111111111",
  userId: "user-1",
  workspaceId: "ws-1",
};

/**
 * A fake that models the claim table the way migration 20261130120000 does.
 *
 * The two rules that matter are reproduced exactly: the fenced save refuses a
 * claim that is not a `pairing` claim, and the fenced delete refuses a claim
 * that is not a `delete` claim. A fake that accepted either would hide the
 * bug this suite exists to catch.
 */
function fakeAdmin() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let liveClaim: { operation: string; token: string } | null = null;
  let tokenCounter = 0;
  const deletedAccounts: string[] = [];

  const admin = {
    rpc(
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ data: unknown; error: unknown }> {
      calls.push({ name, args });
      if (name === "acquire_whatsapp_account_operation_claim") {
        // A live claim refuses every other acquire, whatever the operation.
        if (liveClaim) {
          return Promise.resolve({
            data: {
              ok: false,
              reason: "claim_held",
              operation: liveClaim.operation,
            },
            error: null,
          });
        }
        tokenCounter += 1;
        liveClaim = {
          operation: String(args.p_operation),
          token: `token-${tokenCounter}`,
        };
        return Promise.resolve({
          data: {
            ok: true,
            claim_token: liveClaim.token,
            expires_at: "2026-11-30T00:01:00.000Z",
          },
          error: null,
        });
      }
      if (name === "release_whatsapp_account_operation_claim") {
        if (liveClaim && liveClaim.token === args.p_claim_token) {
          liveClaim = null;
        }
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "save_whatsapp_pairing_with_claim") {
        // The save refuses a claim that is not a pairing claim, and it removes
        // the claim when it writes.
        if (
          !liveClaim || liveClaim.operation !== "pairing" ||
          liveClaim.token !== args.p_claim_token
        ) {
          return Promise.resolve({
            data: { ok: false, reason: "claim_lost" },
            error: null,
          });
        }
        liveClaim = null;
        return Promise.resolve({ data: { ok: true }, error: null });
      }
      if (name === "delete_whatsapp_account_with_claim") {
        // The delete refuses a claim that is not a delete claim.
        if (
          !liveClaim || liveClaim.operation !== "delete" ||
          liveClaim.token !== args.p_claim_token
        ) {
          return Promise.resolve({
            data: { ok: false, reason: "claim_lost" },
            error: null,
          });
        }
        liveClaim = null;
        deletedAccounts.push(String(args.p_account_id));
        return Promise.resolve({ data: { ok: true }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
  };
  return {
    admin,
    calls,
    deletedAccounts,
    liveOperation: () => liveClaim?.operation ?? null,
  };
}

Deno.test("removeProvisionedAccount removes the row through a delete claim of its own", async () => {
  const { admin, calls, deletedAccounts } = fakeAdmin();
  let released = 0;

  const removed = await removeProvisionedAccount({
    admin,
    account: ACCOUNT,
    releasePairingClaim: () => {
      released += 1;
      return Promise.resolve();
    },
  });

  assertEquals(removed, true);
  assertEquals(released, 1);
  assertEquals(deletedAccounts, [ACCOUNT.socialAccountId]);
  // The removal took a delete claim, because the fenced delete refuses any
  // other kind of claim.
  const acquires = calls.filter((call) =>
    call.name === "acquire_whatsapp_account_operation_claim"
  );
  assertEquals(acquires.length, 1);
  assertEquals(acquires[0].args.p_operation, "delete");
  assertEquals(acquires[0].args.p_user_id, ACCOUNT.userId);
  assertEquals(acquires[0].args.p_workspace_id, ACCOUNT.workspaceId);
});

Deno.test("removeProvisionedAccount removes the row even when no pairing claim was ever taken", async () => {
  // The acquire of the new connection was refused, so there is no pairing claim
  // to release: the pending row must still go.
  const { admin, deletedAccounts } = fakeAdmin();

  const removed = await removeProvisionedAccount({ admin, account: ACCOUNT });

  assertEquals(removed, true);
  assertEquals(deletedAccounts, [ACCOUNT.socialAccountId]);
});

Deno.test("a pairing claim cannot remove the row: the SQL refuses it, so the release comes first", async () => {
  // The regression this module exists for: the cleanup used the pairing claim
  // the new connection holds, and delete_whatsapp_account_with_claim answers
  // claim_lost for any claim that is not a delete claim.
  const { admin, calls, deletedAccounts } = fakeAdmin();

  const pairingAcquired = await admin.rpc(
    "acquire_whatsapp_account_operation_claim",
    {
      p_account_id: ACCOUNT.socialAccountId,
      p_operation: "pairing",
      p_ttl_seconds: 180,
      p_user_id: ACCOUNT.userId,
      p_workspace_id: ACCOUNT.workspaceId,
      p_holder_user_id: ACCOUNT.userId,
      p_holder_source: "whatsapp-evolution-bridge",
    },
  );
  const pairingToken =
    (pairingAcquired.data as { claim_token: string }).claim_token;

  const refused = await admin.rpc("delete_whatsapp_account_with_claim", {
    p_account_id: ACCOUNT.socialAccountId,
    p_claim_token: pairingToken,
    p_user_id: ACCOUNT.userId,
    p_workspace_id: ACCOUNT.workspaceId,
    p_connection_mode: "evolution_qr",
    p_require_inactive: true,
  });
  assertEquals(refused, {
    data: { ok: false, reason: "claim_lost" },
    error: null,
  });
  assertEquals(deletedAccounts, []);

  // The cleanup releases the pairing claim and takes a delete claim, so the row
  // goes.
  const removed = await removeProvisionedAccount({
    admin,
    account: ACCOUNT,
    releasePairingClaim: () =>
      admin.rpc("release_whatsapp_account_operation_claim", {
        p_account_id: ACCOUNT.socialAccountId,
        p_claim_token: pairingToken,
      }).then(() => undefined),
  });
  assertEquals(removed, true);
  assertEquals(deletedAccounts, [ACCOUNT.socialAccountId]);
  const deletes = calls.filter((call) =>
    call.name === "delete_whatsapp_account_with_claim"
  );
  assertEquals(deletes.length, 2);
});

Deno.test("removeProvisionedAccount leaves the row for the sweep when the delete claim cannot be taken", async () => {
  const { admin } = fakeAdmin();
  // The account is already claimed by another operation.
  await admin.rpc("acquire_whatsapp_account_operation_claim", {
    p_account_id: ACCOUNT.socialAccountId,
    p_operation: "pairing",
    p_ttl_seconds: 180,
    p_user_id: ACCOUNT.userId,
    p_workspace_id: ACCOUNT.workspaceId,
    p_holder_user_id: ACCOUNT.userId,
    p_holder_source: "whatsapp-evolution-bridge",
  });

  const removed = await removeProvisionedAccount({ admin, account: ACCOUNT });

  assertEquals(removed, false);
});
