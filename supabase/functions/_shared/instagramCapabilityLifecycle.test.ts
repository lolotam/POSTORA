import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  bindFacebookUserCredential,
  bootstrapInstagramCapability,
  commitAndEnqueueOwnerCollection,
  commitInstagramCapability,
  enqueueOwnerCollection,
} from "./instagramCapabilityLifecycle.ts";

/**
 * The capability record and the first owner collection job of one Instagram
 * connection.
 *
 * Issue #694: the OAuth writers only wrote `public.social_accounts`, so a
 * connected account had no capability record. The collection enqueue refused
 * it with `reconnect_required`, the daily sweep skipped it, and the owner was
 * asked to reconnect a connection that was already there.
 *
 * The database is the system boundary here, so the RPC payloads ARE the
 * contract under test: the deployed SQL decides what a capability row means.
 */

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "40e7f6d0-e762-4a00-b83e-aa8b56065458";
const READ_AT = new Date("2026-12-06T03:41:45.000Z");

/** The projection of an account that has no capability row yet. */
const ABSENT = {
  social_account_id: ACCOUNT_ID,
  capability_present: false,
  login_kind: null,
  permission_read_state: "unknown",
  scopes_authoritative: false,
  granted_scopes: [],
  scopes_read_at: null,
  last_read_failed_at: null,
  last_read_error_code: null,
  credential_generation: 0,
  credential_updated_at: null,
  generation_reason: null,
  reconnected_at: null,
  has_protected_credential: false,
  updated_at: null,
};

/** The projection the capability writes answer with. */
function projectionOf(payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    ...ABSENT,
    capability_present: true,
    login_kind: payload.login_kind ?? "direct",
    permission_read_state: payload.permission_read_state ?? "unknown",
    scopes_authoritative: payload.permission_read_state === "ok",
    granted_scopes: payload.granted_scopes ?? [],
    scopes_read_at: payload.scopes_read_at ?? null,
    last_read_failed_at: payload.read_failed_at ?? null,
    last_read_error_code: payload.read_error_code ?? null,
    credential_generation: payload.expected_credential_generation ?? 1,
    credential_updated_at: "2026-12-06T03:41:44.419696+00:00",
    generation_reason: "reconnect",
    reconnected_at: "2026-12-06T03:41:44.419696+00:00",
    ...overrides,
  };
}

type Call = { name: string; args: Record<string, unknown> };

/**
 * A database that answers the capability RPCs the way the deployed SQL does:
 * the create writes generation zero, the reconnect opens the generation and
 * the evidence write records the permission read.
 */
function database(options: {
  present?: boolean;
  generation?: number;
  writeError?: { code: string } | null;
} = {}) {
  const calls: Call[] = [];
  let generation = options.generation ?? 0;
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    const payload = (args.p_payload ?? {}) as Record<string, unknown>;
    if (name === "read_instagram_account_capability") {
      return Promise.resolve({
        data: options.present ? projectionOf({ expected_credential_generation: generation }) : ABSENT,
        error: null,
      });
    }
    if (name === "record_instagram_account_reconnect") {
      generation += 1;
      return Promise.resolve({
        data: projectionOf({ ...payload, expected_credential_generation: generation }),
        error: null,
      });
    }
    if (name === "write_instagram_account_capability") {
      if (options.writeError) {
        return Promise.resolve({ data: null, error: { code: options.writeError.code, message: "refused" } });
      }
      if (payload.expected_credential_generation !== undefined &&
        payload.expected_credential_generation !== generation) {
        return Promise.resolve({ data: null, error: { code: "ICG01", message: "stale generation" } });
      }
      return Promise.resolve({ data: projectionOf(payload), error: null });
    }
    if (name === "enqueue_instagram_collection_job_for_user") {
      return Promise.resolve({
        data: { accepted: true, reason: "enqueued", reason_code: null, job_id: "job-1" },
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: { code: "42883", message: "unknown function" } });
  };
  return { rpc, calls };
}

Deno.test("a new direct account gets its capability record and a first owner collection job", async () => {
  const db = database();
  const outcome = await commitAndEnqueueOwnerCollection({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: ["instagram_business_basic"] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.capability.committed, true);
  assertEquals(outcome.capability.loginKind, "direct");
  assertEquals(outcome.enqueue?.accepted, true);

  const names = db.calls.map((call) => call.name);
  assertEquals(names, [
    "read_instagram_account_capability",
    "write_instagram_account_capability",
    "record_instagram_account_reconnect",
    "write_instagram_account_capability",
    "enqueue_instagram_collection_job_for_user",
  ]);

  // The create carries the login kind and the generation it expects.
  const create = db.calls[1].args.p_payload as Record<string, unknown>;
  assertEquals(create.login_kind, "direct");
  assertEquals(create.expected_credential_generation, 0);

  // The enqueue carries the owner and the account together.
  const enqueue = db.calls[4].args;
  assertEquals(enqueue.p_user_id, USER_ID);
  assertEquals(enqueue.p_target_kind, "owner");
  assertEquals(enqueue.p_target_id, ACCOUNT_ID);
});

Deno.test("the granted scopes are written only when Meta answered with them", async () => {
  const db = database();
  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: ["instagram_business_basic", "instagram_business_manage_insights"] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.committed, true);
  const evidenceWrite = db.calls[3].args.p_payload as Record<string, unknown>;
  assertEquals(evidenceWrite.permission_read_state, "ok");
  assertEquals(evidenceWrite.granted_scopes, ["instagram_business_basic", "instagram_business_manage_insights"]);
  assertStringIncludes(String(evidenceWrite.scopes_read_at), "2026-12-06");
});

Deno.test("a failed permission read claims no scope and records the failure", async () => {
  const db = database();
  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "failed", errorCode: "permissions_request_failed" },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.committed, true);
  const evidenceWrite = db.calls[3].args.p_payload as Record<string, unknown>;
  assertEquals(evidenceWrite.permission_read_state, "failed");
  assertEquals(evidenceWrite.read_error_code, "permissions_request_failed");
  assertEquals("granted_scopes" in evidenceWrite, false);
});

Deno.test("no permission read leaves the record in the unknown state and claims nothing", async () => {
  const db = database();
  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "page_linked",
    evidence: { state: "unknown" },
    reason: "facebook_page_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.committed, true);
  assertEquals(db.calls.length, 3);
  const create = db.calls[1].args.p_payload as Record<string, unknown>;
  assertEquals(create.login_kind, "page_linked");
  assertEquals("granted_scopes" in create, false);
  assertEquals("permission_read_state" in create, false);
});

Deno.test("a stale generation is refused and reported instead of being retried blindly", async () => {
  const db = database({ present: true, generation: 4, writeError: { code: "ICG01" } });
  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.committed, false);
  assertEquals(outcome.refusal?.code, "ICG01");
  assertEquals(outcome.refusal?.reason, "stale_generation");
});

Deno.test("a reconnect re-opens the generation of an account that already has one", async () => {
  const db = database({ present: true, generation: 2 });
  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.committed, true);
  assertEquals(outcome.reconnect, true);
  const reconnect = db.calls[1].args.p_payload as Record<string, unknown>;
  assertEquals(reconnect.expected_credential_generation, 2);
  assertEquals(reconnect.login_kind, "direct");
  // A reconnect never writes the create shape.
  assertEquals(db.calls.filter((call) => call.name === "write_instagram_account_capability").length, 1);
});

Deno.test("the Facebook user credential is bound to a page-linked account", async () => {
  const calls: Call[] = [];
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "replace_instagram_account_credential") {
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: 3 }),
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: { code: "42883", message: "unknown function" } });
  };

  const outcome = await bindFacebookUserCredential({
    rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    token: "facebook-user-token",
    tokenExpiresAt: null,
    expectedCredentialGeneration: 2,
  });

  assertEquals(outcome.bound, true);
  assertEquals(calls[0].name, "replace_instagram_account_credential");
  const payload = calls[0].args.p_payload as Record<string, unknown>;
  assertEquals(payload.credential_kind, "facebook_user");
  assertEquals(payload.expected_credential_generation, 2);
});

Deno.test("the owner enqueue reports the refusal of the database", async () => {
  const rpc = () => Promise.resolve({
    data: { accepted: false, reason: null, reason_code: "reconnect_required", job_id: null },
    error: null,
  });

  const outcome = await enqueueOwnerCollection({
    rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.accepted, false);
  assertEquals(outcome.reasonCode, "reconnect_required");
});

Deno.test("the bootstrap writes the record of an account that has none", async () => {
  const db = database();
  const outcome = await bootstrapInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
  });

  assertEquals(outcome.created, true);
  assertEquals(outcome.refusal, null);
  // The new row is opened once, so the worker sees a generation above zero.
  assertEquals(db.calls.filter((call) => call.name === "record_instagram_account_reconnect").length, 1);
});

Deno.test("the bootstrap leaves an account that already has a record exactly as it is", async () => {
  const db = database({ present: true, generation: 5 });
  const outcome = await bootstrapInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
  });

  assertEquals(outcome.created, false);
  assertEquals(outcome.generation, 5);
  // Nothing was written.
  assertEquals(db.calls.filter((call) => call.name !== "read_instagram_account_capability").length, 0);
});
