import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { logTheAccountOperationRefusal } from "./whatsappOperationRefusalLog.ts";

interface LogRow {
  level: string;
  category: string;
  source: string;
  message: string;
  user_id?: string;
  metadata: Record<string, unknown>;
}

function fakeAdmin() {
  const rows: LogRow[] = [];
  const admin = {
    from(table: string) {
      return {
        insert(row: LogRow) {
          rows.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
    rpc() {
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { admin, rows };
}

Deno.test("the refusal row carries the account, the operation, the reason and the held operation", async () => {
  const { admin, rows } = fakeAdmin();

  await logTheAccountOperationRefusal(admin, "partner-api", {
    accountId: "11111111-1111-4111-8111-111111111111",
    operation: "pairing",
    reason: "claim_held",
    heldOperation: "delete",
  });

  assertEquals(rows.length, 1);
  assertEquals(rows[0].source, "partner-api");
  assertEquals(rows[0].metadata, {
    event: "whatsapp_account_operation_refused",
    account_id: "11111111-1111-4111-8111-111111111111",
    operation: "pairing",
    reason: "claim_held",
    held_operation: "delete",
  });
});

Deno.test("the refusal row carries no token and no user identity", async () => {
  const { admin, rows } = fakeAdmin();

  await logTheAccountOperationRefusal(admin, "whatsapp-oauth", {
    accountId: "11111111-1111-4111-8111-111111111111",
    operation: "meta_reconnect",
    reason: "claim_held",
    heldOperation: null,
    actorId: "user-1",
  });

  // No user_id: logToDatabase would enrich the row with the caller's email,
  // name and plan, and the ids are enough.
  assertEquals(rows[0].user_id, null);
  const written = JSON.stringify(rows[0]);
  assertEquals(written.includes("claim_token"), false);
  assertEquals(written.includes("token"), false);
  assertEquals(rows[0].metadata.actor_id, "user-1");
});
