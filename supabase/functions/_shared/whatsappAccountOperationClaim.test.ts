// deno-lint-ignore-file no-import-prefix
import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  createWhatsAppAccountOperationClaim,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppClaimClient,
  WhatsAppClaimDeadlineError,
  type WhatsAppClaimScope,
} from "./whatsappAccountOperationClaim.ts";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE: WhatsAppClaimScope = {
  userId: "user-1",
  workspaceId: "ws-1",
  holderUserId: "user-1",
  holderSource: "whatsapp-oauth",
};

interface RpcCall {
  name: string;
  args: Record<string, unknown>;
}

interface RpcAnswer {
  data?: unknown;
  error?: unknown;
}

/** A client whose answers are per RPC name, and whose calls are recorded. */
function fakeClient(
  answers: Record<
    string,
    RpcAnswer | ((args: Record<string, unknown>) => RpcAnswer)
  >,
) {
  const calls: RpcCall[] = [];
  const client: WhatsAppClaimClient = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      const answer = answers[name];
      if (answer === undefined) {
        return Promise.resolve({ data: null, error: null });
      }
      if (typeof answer === "function") {
        const resolved = answer(args);
        return Promise.resolve({
          data: resolved.data,
          error: resolved.error ?? null,
        });
      }
      return Promise.resolve({
        data: answer.data,
        error: answer.error ?? null,
      });
    },
  };
  return { client, calls };
}

/** The wrapper under test, bound to the default scope unless a test says otherwise. */
function claimFor(
  client: WhatsAppClaimClient,
  options: { scope?: WhatsAppClaimScope; now?: () => number } = {},
) {
  return createWhatsAppAccountOperationClaim(client, {
    scope: options.scope ?? SCOPE,
    now: options.now,
  });
}

const ACQUIRED = {
  data: {
    ok: true,
    claim_token: "token-1",
    expires_at: "2026-11-30T00:03:00.000Z",
  },
  error: null,
};

Deno.test("acquire maps every refusal of the RPC to its typed result and never to a handle", async () => {
  const cases = [
    {
      data: {
        ok: false,
        reason: "claim_held",
        operation: "delete",
        expires_at: "2026-11-30T00:02:00.000Z",
      },
      reason: "claim_held",
    },
    {
      data: { ok: false, reason: "account_not_found" },
      reason: "account_not_found",
    },
    {
      data: { ok: false, reason: "invalid_request" },
      reason: "invalid_request",
    },
  ] as const;

  for (const testCase of cases) {
    const { client } = fakeClient({
      acquire_whatsapp_account_operation_claim: {
        data: testCase.data,
        error: null,
      },
    });
    const claim = claimFor(client);
    const result = await claim.acquire({
      accountId: ACCOUNT_ID,
      operation: "delete",
      ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertEquals(result.reason, testCase.reason);
      // The live holder's token is never part of a refusal.
      assertEquals("claimToken" in result, false);
    }
  }
});

Deno.test("a held refusal carries the held operation and its expiry, and no token", async () => {
  const { client } = fakeClient({
    acquire_whatsapp_account_operation_claim: {
      data: {
        ok: false,
        reason: "claim_held",
        operation: "pairing",
        expires_at: "2026-11-30T00:02:00.000Z",
      },
      error: null,
    },
  });
  const claim = claimFor(client);
  const result = await claim.acquire({
    accountId: ACCOUNT_ID,
    operation: "delete",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
  });
  assertEquals(result, {
    ok: false,
    reason: "claim_held",
    heldOperation: "pairing",
    heldExpiresAt: "2026-11-30T00:02:00.000Z",
  });
});

Deno.test("a failed acquire RPC is thrown, never read as free and never read as held", async () => {
  const failure = { code: "XX000", message: "connection reset" };
  const { client } = fakeClient({
    acquire_whatsapp_account_operation_claim: { data: null, error: failure },
  });
  const claim = claimFor(client);
  const thrown = await assertRejects(() =>
    claim.acquire({
      accountId: ACCOUNT_ID,
      operation: "delete",
      ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
    })
  );
  assertEquals(thrown, failure);
});

Deno.test("an acquire that answers neither ok nor a known reason is thrown, never read as free", async () => {
  const { client } = fakeClient({
    acquire_whatsapp_account_operation_claim: {
      data: { ok: false, reason: "something_new" },
      error: null,
    },
  });
  const claim = claimFor(client);
  await assertRejects(
    () =>
      claim.acquire({
        accountId: ACCOUNT_ID,
        operation: "delete",
        ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
      }),
    Error,
    "unknown reason",
  );
});

Deno.test("an acquire that answers without a claim token is thrown", async () => {
  const { client } = fakeClient({
    acquire_whatsapp_account_operation_claim: {
      data: { ok: true, expires_at: "x" },
      error: null,
    },
  });
  const claim = claimFor(client);
  await assertRejects(
    () =>
      claim.acquire({
        accountId: ACCOUNT_ID,
        operation: "delete",
        ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
      }),
    Error,
    "claim token",
  );
});

Deno.test("acquire calls the RPC with the scope, the operation, the source and the TTL", async () => {
  const { client, calls } = fakeClient({
    acquire_whatsapp_account_operation_claim: ACQUIRED,
  });
  const claim = claimFor(client, {
    scope: {
      userId: null,
      workspaceId: "ws-9",
      holderUserId: null,
      holderSource: "partner-api",
    },
  });
  await claim.acquire({
    accountId: ACCOUNT_ID,
    operation: "pairing",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
  });
  assertEquals(calls, [{
    name: "acquire_whatsapp_account_operation_claim",
    args: {
      p_account_id: ACCOUNT_ID,
      p_operation: "pairing",
      p_holder_source: "partner-api",
      p_ttl_seconds: 60,
      p_user_id: null,
      p_workspace_id: "ws-9",
      p_holder_user_id: null,
    },
  }]);
});

for (
  const [label, ttl] of [
    ["a 180 s claim", WHATSAPP_CLAIM_TTL_SECONDS.long],
    ["a 60 s claim", WHATSAPP_CLAIM_TTL_SECONDS.short],
  ] as const
) {
  Deno.test(`${label} refuses a provider call once ttl minus the 30 s provider guard has passed`, async () => {
    let clock = 1_000_000;
    const { client } = fakeClient({
      acquire_whatsapp_account_operation_claim: ACQUIRED,
    });
    const claim = claimFor(client, { now: () => clock });
    const acquired = await claim.acquire({
      accountId: ACCOUNT_ID,
      operation: "delete",
      ttlSeconds: ttl,
    });
    assertEquals(acquired.ok, true);
    if (!acquired.ok) return;
    const handle = acquired.handle;

    // The window is the whole TTL minus the 30 s provider guard.
    clock += (ttl - 30) * 1000 - 1;
    claim.beforeProviderCall(handle);

    clock += 1;
    const thrown = assertThrows(
      () => claim.beforeProviderCall(handle),
      WhatsAppClaimDeadlineError,
    );
    assertEquals(thrown.accountId, ACCOUNT_ID);
  });
}

Deno.test("release swallows and logs a failed release", async () => {
  const logs: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    const { client, calls } = fakeClient({
      release_whatsapp_account_operation_claim: {
        data: null,
        error: { message: "row is locked" },
      },
    });
    const claim = claimFor(client);
    await claim.release({
      accountId: ACCOUNT_ID,
      operation: "delete",
      claimToken: "token-1",
      deadlineAt: 0,
      consumed: false,
    });
    assertEquals(calls.length, 1);
    assertEquals(calls[0].args, {
      p_account_id: ACCOUNT_ID,
      p_claim_token: "token-1",
    });
    assertEquals(logs.length, 1);
    assertEquals(String(logs[0][0]).includes(ACCOUNT_ID), true);
  } finally {
    console.error = original;
  }
});

Deno.test("release swallows a thrown release call too", async () => {
  const logs: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    const client: WhatsAppClaimClient = {
      rpc() {
        return Promise.reject(new Error("connection reset"));
      },
    };
    const claim = claimFor(client);
    await claim.release({
      accountId: ACCOUNT_ID,
      operation: "delete",
      claimToken: "token-1",
      deadlineAt: 0,
      consumed: false,
    });
    assertEquals(logs.length, 1);
  } finally {
    console.error = original;
  }
});

Deno.test("a consumed claim is never released: the fenced write already removed the row", async () => {
  const { client, calls } = fakeClient({
    release_whatsapp_account_operation_claim: { data: true, error: null },
  });
  const claim = claimFor(client);
  await claim.release({
    accountId: ACCOUNT_ID,
    operation: "pairing",
    claimToken: "token-1",
    deadlineAt: 0,
    consumed: true,
  });
  assertEquals(calls, []);
});

Deno.test("the fenced save writes through the token and records that it consumed the claim", async () => {
  const { client, calls } = fakeClient({
    save_whatsapp_pairing_with_claim: { data: { ok: true }, error: null },
  });
  const claim = claimFor(client);
  const handle = {
    accountId: ACCOUNT_ID,
    operation: "pairing" as const,
    claimToken: "token-1",
    deadlineAt: 0,
    consumed: false,
  };
  const result = await claim.savePairing(handle, "qr-base64", "connecting");
  assertEquals(result, { ok: true });
  assertEquals(calls, [{
    name: "save_whatsapp_pairing_with_claim",
    args: {
      p_account_id: ACCOUNT_ID,
      p_claim_token: "token-1",
      p_qr: "qr-base64",
      p_state: "connecting",
    },
  }]);
  assertEquals(handle.consumed, true);
});

Deno.test("the fenced save maps every refusal to its typed reason and keeps the claim on instance_not_found", async () => {
  const reasons = [
    "claim_lost",
    "account_not_found",
    "instance_not_found",
    "invalid_request",
  ] as const;
  for (const reason of reasons) {
    const { client } = fakeClient({
      save_whatsapp_pairing_with_claim: {
        data: { ok: false, reason },
        error: null,
      },
    });
    const claim = claimFor(client);
    const handle = {
      accountId: ACCOUNT_ID,
      operation: "pairing" as const,
      claimToken: "token-1",
      deadlineAt: 0,
      consumed: false,
    };
    const result = await claim.savePairing(handle, null, null);
    assertEquals(result, { ok: false, reason });
    assertEquals(handle.consumed, false);
  }
});

Deno.test("a failed fenced save is thrown, never read as a successful write", async () => {
  const failure = { code: "XX000", message: "boom" };
  const { client } = fakeClient({
    save_whatsapp_pairing_with_claim: { data: null, error: failure },
  });
  const claim = claimFor(client);
  const thrown = await assertRejects(() =>
    claim.savePairing(
      {
        accountId: ACCOUNT_ID,
        operation: "pairing",
        claimToken: "t",
        deadlineAt: 0,
        consumed: false,
      },
      "qr",
      null,
    )
  );
  assertEquals(thrown, failure);
});

Deno.test("the fenced delete sends the mode, the scope and the inactive rule, and records the consumption", async () => {
  const { client, calls } = fakeClient({
    delete_whatsapp_account_with_claim: { data: { ok: true }, error: null },
  });
  const claim = claimFor(client);
  const handle = {
    accountId: ACCOUNT_ID,
    operation: "delete" as const,
    claimToken: "token-1",
    deadlineAt: 0,
    consumed: false,
  };
  const result = await claim.deleteAccount(handle, {
    userId: "user-1",
    workspaceId: "ws-1",
    connectionMode: null,
    requireInactive: true,
  });
  assertEquals(result, { ok: true });
  assertEquals(calls, [{
    name: "delete_whatsapp_account_with_claim",
    args: {
      p_account_id: ACCOUNT_ID,
      p_claim_token: "token-1",
      p_user_id: "user-1",
      p_workspace_id: "ws-1",
      p_connection_mode: null,
      p_require_inactive: true,
    },
  }]);
  assertEquals(handle.consumed, true);
});

Deno.test("the fenced delete maps every refusal to its typed reason and keeps the claim", async () => {
  const reasons = [
    "claim_lost",
    "not_deleted",
    "not_authorised",
    "invalid_request",
  ] as const;
  for (const reason of reasons) {
    const { client } = fakeClient({
      delete_whatsapp_account_with_claim: {
        data: { ok: false, reason },
        error: null,
      },
    });
    const claim = claimFor(client);
    const handle = {
      accountId: ACCOUNT_ID,
      operation: "delete" as const,
      claimToken: "token-1",
      deadlineAt: 0,
      consumed: false,
    };
    const result = await claim.deleteAccount(handle, {
      userId: "user-1",
      workspaceId: "ws-1",
      connectionMode: "evolution_qr",
      requireInactive: true,
    });
    assertEquals(result, { ok: false, reason });
    assertEquals(handle.consumed, false);
  }
});

Deno.test("a failed fenced delete is thrown, so a foreign-key violation reaches the caller", async () => {
  const failure = { code: "23503", message: "foreign key violation" };
  const { client } = fakeClient({
    delete_whatsapp_account_with_claim: { data: null, error: failure },
  });
  const claim = claimFor(client);
  const thrown = await assertRejects(() =>
    claim.deleteAccount(
      {
        accountId: ACCOUNT_ID,
        operation: "delete",
        claimToken: "t",
        deadlineAt: 0,
        consumed: false,
      },
      {
        userId: "user-1",
        workspaceId: "ws-1",
        connectionMode: "cloud_api",
        requireInactive: false,
      },
    )
  );
  assertEquals(thrown, failure);
  assertEquals((thrown as { code?: string }).code, "23503");
});
