/**
 * The real recovery adapter: the account read that decides whether a claimed
 * attempt may be polled at all, and the claim that hands out the saved events
 * of an attempt whose result row went with the account.
 *
 * The adapter is the boundary with the database, so this suite drives it with
 * a synthetic client: a read that returns the wrong owner, a non-native
 * platform, a connector-managed provider, a disconnected account, a re-bound
 * identity or a claim without an expectation must never hand back a token, and
 * a refused read must never reach the budget or the provider. A claim that
 * failed must never look like a claim that found nothing.
 */

import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createTikTokRecoveryPorts } from "./deps.ts";

type Row = Record<string, unknown>;

/** The answer a synthetic read resolves with. */
interface FakeAnswer {
  data: Row | null;
  error: null;
}

/**
 * The chain one read builds before it resolves.
 *
 * It carries exactly the surface `readAccount` uses: a read that grew another
 * call would fail here instead of silently passing against a fake that answers
 * everything.
 */
interface FakeQuery {
  select(columns: string): FakeQuery;
  eq(column: string, value: unknown): FakeQuery;
  maybeSingle(): Promise<FakeAnswer>;
}

/** The client type the adapter is declared against. */
type PortsAdmin = Parameters<typeof createTikTokRecoveryPorts>[0];

type FakeRpc = (name: string, params: unknown) => Promise<{ data: unknown; error: { message: string } | null }>;

function fakeAdmin(row: Row | null, rpc: FakeRpc = () => Promise.resolve({ data: true, error: null })) {
  const calls: string[] = [];
  const admin = {
    from: (table: string) => {
      calls.push(`from:${table}`);
      const builder: FakeQuery = {
        select: (columns: string) => {
          calls.push(`select:${columns}`);
          return builder;
        },
        eq: (column: string, value: unknown) => {
          calls.push(`eq:${column}=${String(value)}`);
          return builder;
        },
        maybeSingle: () => Promise.resolve({ data: row, error: null }),
      };
      return builder;
    },
    rpc: (name: string, params: unknown) => {
      calls.push(`rpc:${name}`);
      return rpc(name, params);
    },
  };
  return { admin: admin as unknown as PortsAdmin, calls };
}

function accountRow(overrides: Row = {}): Row {
  return {
    access_token: "tok",
    platform_username: "tt_a",
    account_metadata: {},
    user_id: "user-1",
    platform: "tiktok",
    is_active: true,
    platform_user_id: "open-1",
    auth_provider: "native",
    ...overrides,
  };
}

const expectation = {
  socialAccountId: "acct-1",
  expectedUserId: "user-1",
  expectedPlatformUserId: "open-1",
};

Deno.test("the matching native active account hands back its token", async () => {
  const { admin, calls } = fakeAdmin(accountRow());
  const ports = createTikTokRecoveryPorts(admin);
  const account = await ports.readAccount(expectation);
  assertEquals(account.token, "tok");
  assertEquals(account.refused, null);
  assertEquals(account.handle, "tt_a");
  // The owner, the platform, the provider, the active flag and the identity
  // are read in the SAME statement as the token.
  assert(calls.some((call) => call.includes("auth_provider")), "the read carries the auth provider");
  assert(calls.some((call) => call.includes("platform_user_id")), "the read carries the identity");
  assert(calls.some((call) => call.includes("user_id")), "the read carries the owner");
});

Deno.test("a claim without an owner or without an identity never reads a token", async () => {
  const { admin, calls } = fakeAdmin(accountRow());
  const ports = createTikTokRecoveryPorts(admin);

  const noOwner = await ports.readAccount({ ...expectation, expectedUserId: null });
  assertEquals(noOwner.token, null);
  assertEquals(noOwner.refused, "claim_identity_missing");

  const noIdentity = await ports.readAccount({ ...expectation, expectedPlatformUserId: null });
  assertEquals(noIdentity.token, null);
  assertEquals(noIdentity.refused, "claim_identity_missing");

  // The refusal happens before the read: no account is even looked up.
  assertEquals(calls.filter((call) => call.startsWith("from:")).length, 0);
});

Deno.test("a foreign owner, a non-native platform and a connector provider are refused", async () => {
  const foreign = fakeAdmin(accountRow({ user_id: "user-2" }));
  const foreignAnswer = await createTikTokRecoveryPorts(foreign.admin).readAccount(expectation);
  assertEquals(foreignAnswer.token, null);
  assertEquals(foreignAnswer.refused, "account_foreign");

  const otherPlatform = fakeAdmin(accountRow({ platform: "instagram" }));
  const platformAnswer = await createTikTokRecoveryPorts(otherPlatform.admin).readAccount(expectation);
  assertEquals(platformAnswer.token, null);
  assertEquals(platformAnswer.refused, "account_not_native");

  const connector = fakeAdmin(accountRow({ auth_provider: "composio" }));
  const connectorAnswer = await createTikTokRecoveryPorts(connector.admin).readAccount(expectation);
  assertEquals(connectorAnswer.token, null);
  assertEquals(connectorAnswer.refused, "account_not_native_provider");
});

Deno.test("a disconnected account and a re-bound identity are refused", async () => {
  const disconnected = fakeAdmin(accountRow({ is_active: false }));
  const disconnectedAnswer = await createTikTokRecoveryPorts(disconnected.admin).readAccount(expectation);
  assertEquals(disconnectedAnswer.token, null);
  assertEquals(disconnectedAnswer.refused, "account_disconnected");

  const rebound = fakeAdmin(accountRow({ platform_user_id: "open-2" }));
  const reboundAnswer = await createTikTokRecoveryPorts(rebound.admin).readAccount(expectation);
  assertEquals(reboundAnswer.token, null);
  assertEquals(reboundAnswer.refused, "account_rebound");
});

Deno.test("a missing account is an observation, never a token", async () => {
  const { admin } = fakeAdmin(null);
  const answer = await createTikTokRecoveryPorts(admin).readAccount(expectation);
  assertEquals(answer.token, null);
  assertEquals(answer.refused, "account_missing");
});

Deno.test("the receipt-event claim hands back only real publish ids", async () => {
  const { admin, calls } = fakeAdmin(null, () =>
    Promise.resolve({
      data: [{ publish_id: "pub-1" }, { publish_id: null }, { publish_id: "" }, { publish_id: "pub-2" }],
      error: null,
    }));
  const publishIds = await createTikTokRecoveryPorts(admin).claimReceiptEvents(5);
  assertEquals(publishIds, ["pub-1", "pub-2"]);
  assertEquals(calls, ["rpc:claim_tiktok_publish_receipt_events"]);
});

Deno.test("a failed receipt-event claim is an error, never an empty answer", async () => {
  const { admin } = fakeAdmin(null, () => Promise.resolve({ data: [], error: { message: "boom" } }));
  await assertRejects(() => createTikTokRecoveryPorts(admin).claimReceiptEvents(5));
});

Deno.test("a malformed receipt-event claim is an error, never an empty answer", async () => {
  const { admin } = fakeAdmin(null, () => Promise.resolve({ data: null, error: null }));
  await assertRejects(() => createTikTokRecoveryPorts(admin).claimReceiptEvents(5));
});
