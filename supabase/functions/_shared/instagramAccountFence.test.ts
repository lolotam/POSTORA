import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  baselineAccountFor,
  captureOwnerAccountBaseline,
  normalizeInstagramUsername,
  writeFencedInstagramAccount,
} from "./instagramAccountFence.ts";

/**
 * The fence of the Instagram account ROW.
 *
 * Issue #694: the legacy OAuth writers wrote the token of the provider into
 * `public.social_accounts` BEFORE the capability fence was checked. A callback
 * that resumed after a newer commit could therefore replace the newer token
 * with its own stale one, and only afterwards was the database asked whether
 * the generation was still the one the callback had seen.
 *
 * The fence of the row closes that window: the row that existed at the
 * capture is updated under a guard, and an account that did not exist is
 * inserted and never upserted.
 */

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "40e7f6d0-e762-4a00-b83e-aa8b56065458";
const UPDATED_AT = "2026-12-06T03:41:44.419696+00:00";

type Write = {
  operation: "update" | "insert";
  values: Record<string, unknown>;
  filters: [string, string][];
};

/**
 * The service client of the account table.
 *
 * The stub answers the way the database does: an update that matched no row
 * answers with no row, and an insert that collided with the unique key
 * answers with the violation.
 */
function accountTable(options: {
  rows?: Record<string, unknown>[];
  insertError?: { code?: string } | null;
} = {}) {
  const writes: Write[] = [];
  const client = {
    from(_table: string) {
      let write: Write | null = null;
      const builder = {
        update(values: Record<string, unknown>) {
          write = { operation: "update", values, filters: [] };
          writes.push(write);
          return builder;
        },
        insert(values: Record<string, unknown>) {
          write = { operation: "insert", values, filters: [] };
          writes.push(write);
          return builder;
        },
        select() { return builder; },
        eq(column: string, value: string) {
          write?.filters.push([column, value]);
          return builder;
        },
        async maybeSingle() {
          if (!write) return { data: null, error: null };
          if (write.operation === "insert") {
            if (options.insertError) {
              return { data: null, error: { code: options.insertError.code ?? "23505", message: "conflict" } };
            }
            return { data: { id: ACCOUNT_ID }, error: null };
          }
          const row = (options.rows ?? []).find((candidate) =>
            (write as Write).filters.every(([column, value]) =>
              String((candidate as Record<string, unknown>)[column]) === value
            )
          );
          return { data: row ?? null, error: null };
        },
      };
      return builder;
    },
  };
  return { client, writes };
}

/** The list read of the account rows of the owner. */
function accountList(rows: Record<string, unknown>[]) {
  return {
    from(_table: string) {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        limit() { return builder; },
        then(resolve: (value: unknown) => void) {
          resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };
}

Deno.test("the handle is matched without the @ and without its case", () => {
  assertEquals(normalizeInstagramUsername("@Brand"), "brand");
  assertEquals(normalizeInstagramUsername("brand"), "brand");
  assertEquals(normalizeInstagramUsername(null), "");
});

Deno.test("the account rows of the owner are captured", async () => {
  const captured = await captureOwnerAccountBaseline(accountList([
    {
      id: ACCOUNT_ID,
      platform_user_id: "igid-1",
      platform_username: "@Brand",
      updated_at: UPDATED_AT,
    },
  ]), USER_ID);

  assertEquals(captured?.rows, [{
    socialAccountId: ACCOUNT_ID,
    platformUserId: "igid-1",
    normalizedUsername: "brand",
    updatedAt: UPDATED_AT,
  }]);
});

Deno.test("a failed read of the account rows is a refusal", async () => {
  const captured = await captureOwnerAccountBaseline({
    from(_table: string) {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        limit() { return builder; },
        then(resolve: (value: unknown) => void) {
          resolve({ data: null, error: { code: "57014", message: "read failed" } });
        },
      };
      return builder;
    },
  }, USER_ID);

  assertEquals(captured, null);
});

Deno.test("the account of the flow is the row of the same handle", () => {
  const baseline = {
    rows: [{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: UPDATED_AT,
    }],
  };

  assertEquals(
    baselineAccountFor(baseline, { platformUserId: "igid-1", normalizedUsername: "brand" })?.socialAccountId,
    ACCOUNT_ID,
  );
  // A renamed account is still the account the flow writes.
  assertEquals(
    baselineAccountFor(baseline, { platformUserId: "igid-1", normalizedUsername: "newname" })?.socialAccountId,
    ACCOUNT_ID,
  );
  assertEquals(
    baselineAccountFor(baseline, { platformUserId: "igid-2", normalizedUsername: "other" }),
    null,
  );
});

Deno.test("the row that existed at the capture is updated under a guard", async () => {
  const table = accountTable({ rows: [{ id: ACCOUNT_ID, updated_at: UPDATED_AT }] });
  const baseline = {
    rows: [{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: UPDATED_AT,
    }],
  };

  const write = await writeFencedInstagramAccount({
    client: table.client,
    baseline,
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    data: { access_token: "token-value" },
  });

  assertEquals(write, { status: "updated", socialAccountId: ACCOUNT_ID });
  assertEquals(table.writes[0].operation, "update");
  assertEquals(table.writes[0].filters, [
    ["id", ACCOUNT_ID],
    ["updated_at", UPDATED_AT],
  ]);
});

Deno.test("a row that another callback moved is refused instead of overwritten", async () => {
  const table = accountTable({ rows: [] });
  const baseline = {
    rows: [{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: UPDATED_AT,
    }],
  };

  const write = await writeFencedInstagramAccount({
    client: table.client,
    baseline,
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    data: { access_token: "token-value" },
  });

  assertEquals(write, { status: "superseded" });
});

Deno.test("an account that did not exist is inserted and never upserted", async () => {
  const table = accountTable();

  const write = await writeFencedInstagramAccount({
    client: table.client,
    baseline: { rows: [] },
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    data: { access_token: "token-value" },
  });

  assertEquals(write, { status: "created", socialAccountId: ACCOUNT_ID });
  assertEquals(table.writes[0].operation, "insert");
  assertEquals(table.writes[0].filters.length, 0);
});

Deno.test("an account a concurrent callback created is refused instead of overwritten", async () => {
  const table = accountTable({ insertError: { code: "23505" } });

  const write = await writeFencedInstagramAccount({
    client: table.client,
    baseline: { rows: [] },
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    data: { access_token: "token-value" },
  });

  assertEquals(write, { status: "superseded" });
});
