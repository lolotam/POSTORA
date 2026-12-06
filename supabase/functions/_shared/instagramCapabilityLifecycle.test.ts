import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

import { createFacebookUserCredentialStore } from "./facebookUserCredentialStore.ts";
import {
  bindFacebookUserCredential,
  bootstrapInstagramCapability,
  capabilityFenceFor,
  captureCapabilityFences,
  captureOwnerInstagramBaseline,
  commitFencedInstagramConnection,
  commitInstagramCapability,
  enqueueOwnerCollection,
  readServerOwnedLoginKind,
  refreshPermissionEvidenceAtGeneration,
  type OwnerInstagramBaseline,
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
const SECOND_ACCOUNT_ID = "5f2a1c9e-6d3b-4a71-9c88-2f0b7e5d1a34";
const THIRD_ACCOUNT_ID = "7c3b8e21-9f44-4d02-8a17-6b1d0f4c2e55";
const READ_AT = new Date("2026-12-06T03:41:45.000Z");

/**
 * A fixture credential value.
 *
 * It is NOT a credential: no provider is called and the suite never asserts
 * it. It is held in a named constant so that no credential-shaped key is ever
 * paired with a string literal.
 */
const FIXTURE_VALUE = "fixture";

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
 * The order of the writes of one connection.
 *
 * The order is the contract of the fenced write: the capability record is
 * committed before the token is written, and the permission evidence of the
 * bound generation is written before the collection job is queued.
 */
type Event = string;

/**
 * A database that answers the capability RPCs the way the deployed SQL does:
 * the create writes generation zero, the reconnect opens the generation and
 * the evidence write records the permission read.
 */
function database(options: {
  present?: boolean;
  generation?: number;
  writeError?: { code: string } | null;
  events?: Event[];
} = {}) {
  const calls: Call[] = [];
  const events = options.events ?? [];
  let generation = options.generation ?? 0;
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    events.push(`rpc:${name}`);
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
  return { rpc, calls, events };
}

/**
 * The service client the fenced account write goes through.
 *
 * The writer either updates the row that existed at the baseline or inserts a
 * row that did not exist. The stub answers the same way the database does: an
 * update that matched no row answers with no row, and an insert that collided
 * with the unique key answers with the violation.
 */
function accountWriter(options: {
  /** The rows the guarded update may match. */
  rows?: Record<string, unknown>[];
  /** The violation an insert answers with, when it collides. */
  insertError?: { code?: string } | null;
  events?: Event[];
} = {}) {
  const writes: {
    operation: "update" | "insert";
    values: Record<string, unknown>;
    filters: [string, string][];
  }[] = [];
  const events = options.events ?? [];
  const client = {
    from(_table: string) {
      let write: (typeof writes)[number] | null = null;
      const builder = {
        update(values: Record<string, unknown>) {
          write = { operation: "update", values, filters: [] };
          writes.push(write);
          events.push("write:update");
          return builder;
        },
        insert(values: Record<string, unknown>) {
          write = { operation: "insert", values, filters: [] };
          writes.push(write);
          events.push("write:insert");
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
            (write as (typeof writes)[number]).filters.every(([column, value]) =>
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

/** The baseline of an owner whose account row already existed. */
function baselineOf(rows: OwnerInstagramBaseline["accounts"]["rows"]): OwnerInstagramBaseline {
  return {
    fences: new Map(rows.map((row) => [
      row.socialAccountId,
      { present: true, credentialGeneration: 2 },
    ])),
    accounts: { rows },
  };
}

/** The baseline of an owner whose account does not exist yet. */
function emptyBaseline(): OwnerInstagramBaseline {
  return { fences: new Map(), accounts: { rows: [] } };
}

Deno.test("a new direct account gets its capability record and a first owner collection job", async () => {
  const db = database();
  const writer = accountWriter();
  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: emptyBaseline(),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: {
      user_id: USER_ID,
      platform: "instagram",
      platform_user_id: "igid-1",
      platform_username: "brand",
      access_token: FIXTURE_VALUE,
    },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: ["instagram_business_basic"] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "committed");
  assertEquals(outcome.capability?.committed, true);
  assertEquals(outcome.capability?.loginKind, "direct");
  assertEquals(outcome.enqueue?.accepted, true);
  assertEquals(outcome.socialAccountId, ACCOUNT_ID);

  const names = db.calls.map((call) => call.name);
  // The record did not exist at the baseline, so it may only be created
  // while no record exists. The live row is never read for it.
  assertEquals(names, [
    "write_instagram_account_capability",
    "record_instagram_account_reconnect",
    "write_instagram_account_capability",
    "enqueue_instagram_collection_job_for_user",
  ]);

  // The create carries the login kind and the generation it expects.
  const create = db.calls[0].args.p_payload as Record<string, unknown>;
  assertEquals(create.login_kind, "direct");
  assertEquals(create.expected_credential_generation, 0);

  // The enqueue carries the owner and the account together.
  const enqueue = db.calls[3].args;
  assertEquals(enqueue.p_user_id, USER_ID);
  assertEquals(enqueue.p_target_kind, "owner");
  assertEquals(enqueue.p_target_id, ACCOUNT_ID);
});

Deno.test("the capability record is committed before the token is written", async () => {
  const events: Event[] = [];
  const db = database({ present: true, generation: 2, events });
  const writer = accountWriter({
    rows: [{ id: ACCOUNT_ID, updated_at: "2026-12-06T03:41:44.419696+00:00" }],
    events,
  });

  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: baselineOf([{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: "2026-12-06T03:41:44.419696+00:00",
    }]),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: {
      user_id: USER_ID,
      platform: "instagram",
      platform_user_id: "igid-1",
      platform_username: "brand",
      access_token: FIXTURE_VALUE,
    },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "committed");
  // The token of a stale callback must never reach the row while the
  // generation of a newer callback is still the live one.
  assertEquals(events.indexOf("rpc:write_instagram_account_capability") < events.indexOf("write:update"), true);
  // The row is written under the guard of the baseline.
  const write = writer.writes[0];
  assertEquals(write.operation, "update");
  assertEquals(write.filters, [
    ["id", ACCOUNT_ID],
    ["updated_at", "2026-12-06T03:41:44.419696+00:00"],
  ]);
});

Deno.test("a stale generation refuses the connection before the token is written", async () => {
  const events: Event[] = [];
  const db = database({ present: true, generation: 4, writeError: { code: "ICG01" }, events });
  const writer = accountWriter({ rows: [{ id: ACCOUNT_ID }], events });

  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: baselineOf([{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: null,
    }]),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: { user_id: USER_ID, platform: "instagram", platform_user_id: "igid-1" },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "refused");
  assertEquals(outcome.refusal?.reason, "stale_generation");
  // The account row was never touched.
  assertEquals(writer.writes.length, 0);
  assertEquals(events.includes("write:update"), false);
});

Deno.test("an account that another callback moved is refused instead of overwritten", async () => {
  const events: Event[] = [];
  const db = database({ present: true, generation: 2, events });
  // The guard does not match any row: another callback moved it.
  const writer = accountWriter({ rows: [], events });

  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: baselineOf([{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: "2026-12-06T03:41:44.419696+00:00",
    }]),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: { user_id: USER_ID, platform: "instagram", platform_user_id: "igid-1" },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "superseded");
  assertEquals(outcome.socialAccountId, null);
  assertEquals(outcome.enqueue, null);
});

Deno.test("an account that does not exist yet is inserted and never upserted", async () => {
  const events: Event[] = [];
  const db = database({ events });
  const writer = accountWriter({ events });

  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: emptyBaseline(),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: {
      user_id: USER_ID,
      platform: "instagram",
      platform_user_id: "igid-1",
      platform_username: "brand",
      access_token: FIXTURE_VALUE,
    },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "committed");
  assertEquals(writer.writes[0].operation, "insert");
  // The capability record of a new account is written after the row, because
  // the record references the row.
  assertEquals(events.indexOf("write:insert") < events.indexOf("rpc:write_instagram_account_capability"), true);
});

Deno.test("an account a concurrent callback created is refused instead of overwritten", async () => {
  const events: Event[] = [];
  const db = database({ events });
  const writer = accountWriter({ insertError: { code: "23505" }, events });

  const outcome = await commitFencedInstagramConnection({
    rpc: db.rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: emptyBaseline(),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: {
      user_id: USER_ID,
      platform: "instagram",
      platform_user_id: "igid-1",
      platform_username: "brand",
      access_token: FIXTURE_VALUE,
    },
    loginKind: "direct",
    evidence: { state: "ok", grantedScopes: [] },
    reason: "instagram_direct_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "superseded");
  assertEquals(outcome.socialAccountId, null);
  // The capability record of the account of the other callback was never
  // touched.
  assertEquals(db.calls.length, 0);
});

Deno.test("the permission evidence is written against the generation the binding left behind", async () => {
  const events: Event[] = [];
  const calls: Call[] = [];
  let generation = 2;
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    events.push(`rpc:${name}`);
    const payload = (args.p_payload ?? {}) as Record<string, unknown>;
    if (name === "read_instagram_account_capability") {
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: generation }),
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
    if (name === "replace_instagram_account_credential") {
      generation += 1;
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: generation }),
        error: null,
      });
    }
    if (name === "write_instagram_account_capability") {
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
  const writer = accountWriter({ rows: [{ id: ACCOUNT_ID }], events });

  const outcome = await commitFencedInstagramConnection({
    rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: baselineOf([{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: null,
    }]),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: { user_id: USER_ID, platform: "instagram", platform_user_id: "igid-1" },
    loginKind: "page_linked",
    evidence: { state: "unknown" },
    facebookUserToken: FIXTURE_VALUE,
    reason: "facebook_page_oauth",
    now: () => READ_AT,
    refreshEvidence: async ({ generation: bound }) => await refreshPermissionEvidenceAtGeneration({
      rpc,
      userId: USER_ID,
      socialAccountId: ACCOUNT_ID,
      generation: bound,
      evidence: { state: "ok", grantedScopes: ["instagram_manage_insights"] },
      now: () => READ_AT,
    }),
  });

  assertEquals(outcome.status, "committed");
  assertEquals(outcome.binding?.bound, true);
  // The binding opened the next generation, and the evidence was written
  // against THAT generation and before the collection job was queued.
  const evidenceWrite = calls.filter((call) => call.name === "write_instagram_account_capability").at(-1);
  const payload = evidenceWrite?.args.p_payload as Record<string, unknown>;
  assertEquals(payload.expected_credential_generation, outcome.binding?.generation);
  assertEquals(payload.permission_read_state, "ok");
  assertEquals(events.indexOf("rpc:replace_instagram_account_credential") <
    events.lastIndexOf("rpc:write_instagram_account_capability"), true);
  assertEquals(events.lastIndexOf("rpc:write_instagram_account_capability") <
    events.indexOf("rpc:enqueue_instagram_collection_job_for_user"), true);
});

Deno.test("a binding without a permission refresh refuses the collection job", async () => {
  const events: Event[] = [];
  const calls: Call[] = [];
  let generation = 2;
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    events.push(`rpc:${name}`);
    const payload = (args.p_payload ?? {}) as Record<string, unknown>;
    if (name === "read_instagram_account_capability") {
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: generation }),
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
    if (name === "replace_instagram_account_credential") {
      generation += 1;
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: generation }),
        error: null,
      });
    }
    if (name === "write_instagram_account_capability") {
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
  const writer = accountWriter({ rows: [{ id: ACCOUNT_ID }], events });

  const outcome = await commitFencedInstagramConnection({
    rpc,
    client: writer.client,
    userId: USER_ID,
    baseline: baselineOf([{
      socialAccountId: ACCOUNT_ID,
      platformUserId: "igid-1",
      normalizedUsername: "brand",
      updatedAt: null,
    }]),
    target: { platformUserId: "igid-1", normalizedUsername: "brand" },
    accountData: { user_id: USER_ID, platform: "instagram", platform_user_id: "igid-1" },
    loginKind: "page_linked",
    evidence: { state: "unknown" },
    facebookUserToken: FIXTURE_VALUE,
    reason: "facebook_page_oauth",
    now: () => READ_AT,
  });

  assertEquals(outcome.status, "refused");
  assertEquals(outcome.enqueue, null);
  assertEquals(events.includes("rpc:enqueue_instagram_collection_job_for_user"), false);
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
    token: FIXTURE_VALUE,
    tokenExpiresAt: null,
    expectedCredentialGeneration: 2,
  });

  assertEquals(outcome.bound, true);
  assertEquals(calls[0].name, "replace_instagram_account_credential");
  const payload = calls[0].args.p_payload as Record<string, unknown>;
  assertEquals(payload.credential_kind, "facebook_user");
  assertEquals(payload.expected_credential_generation, 2);
});

Deno.test("the binding the credential write creates is the binding the discovery store reads", async () => {
  const calls: Call[] = [];
  // The deployed SQL keeps the binding and the capability row in step. The
  // replacement writes the credential and its binding together and opens the
  // next generation, and the reader answers the binding of the account with
  // the generation of the capability row.
  //
  // The official Meta competitor discovery reads through that reader, so a
  // binding that the write does not create leaves the owner without a
  // readable credential even though the commit reported success.
  let binding: { credentialId: string; token: string } | null = null;
  let generation = 2;

  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "replace_instagram_account_credential") {
      const payload = (args.p_payload ?? {}) as Record<string, unknown>;
      if (payload.expected_credential_generation !== generation) {
        return Promise.resolve({ data: null, error: { code: "ICG01", message: "stale generation" } });
      }
      binding = {
        credentialId: "6f6d0001-0000-4000-8000-000000000004",
        token: String(payload.token ?? ""),
      };
      generation += 1;
      return Promise.resolve({
        data: projectionOf({ expected_credential_generation: generation }),
        error: null,
      });
    }
    if (name === "read_facebook_user_account_credential") {
      return Promise.resolve({
        data: {
          social_account_id: ACCOUNT_ID,
          found: binding !== null,
          platform: "instagram",
          credential_id: binding?.credentialId ?? null,
          credential_kind: binding === null ? null : "facebook_user",
          token: binding?.token ?? null,
          token_expires_at: null,
          revision: binding === null ? null : 1,
          capability_generation: generation,
          connection_version: binding === null ? null : 1,
        },
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: { code: "42883", message: "unknown function" } });
  };

  const bound = await bindFacebookUserCredential({
    rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    token: FIXTURE_VALUE,
    tokenExpiresAt: null,
    expectedCredentialGeneration: 2,
  });
  assertEquals(bound.bound, true);
  assertEquals(bound.generation, 3);

  const store = createFacebookUserCredentialStore(rpc);
  const credential = await store.readAccountCredential({
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  // The discovery store finds the binding that the write created.
  assertEquals(credential.found, true);
  assertEquals(credential.credentialKind, "facebook_user");
  assertEquals(credential.token, FIXTURE_VALUE);
  // The binding is readable at the generation the write opened, so the
  // collection fence and the discovery reader agree about the account.
  assertEquals(credential.capabilityGeneration, 3);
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

/**
 * The service tables the suite reads.
 *
 * The database is the system boundary here, so the stub answers with the rows
 * a table holds. A table that fails answers with an error, never with an
 * empty answer, because the two are different facts.
 */
function tableClient(options: {
  rows?: Record<string, unknown[]>;
  failed?: string[];
} = {}) {
  const rows = options.rows ?? {};
  const failed = options.failed ?? [];
  return {
    from(table: string) {
      let orderedBy: string | null = null;
      let tieBreakBy: string | null = null;
      const filters: [string, string][] = [];
      let orFilter: string | null = null;
      const builder = {
        select() { return builder; },
        eq(column: string, value: string) { filters.push([column, value]); return builder; },
        or(filter: string) { orFilter = filter; return builder; },
        order(column: string) {
          if (orderedBy === null) orderedBy = column;
          else tieBreakBy = column;
          return builder;
        },
        limit() { return builder; },
        async maybeSingle() {
          if (failed.includes(table)) {
            return { data: null, error: { code: "57014", message: "read failed" } };
          }
          const all = sortedRows(rowsFor(table, filters, orFilter), orderedBy, tieBreakBy);
          return { data: all[0] ?? null, error: null };
        },
        then(resolve: (value: unknown) => void) {
          if (failed.includes(table)) {
            resolve({ data: null, error: { code: "57014", message: "read failed" } });
            return;
          }
          resolve({ data: rowsFor(table, filters, orFilter).slice(), error: null });
        },
      };
      return builder;
    },
  };

  /**
   * The rows of one table, and the rows of one COLUMN of it.
   *
   * A table that holds one row per column of the same account answers
   * differently per column, so the key of the column wins over the key of
   * the table. A read that names two columns at once answers with the rows
   * of both.
   */
  function rowsFor(
    table: string,
    filters: [string, string][],
    orFilter: string | null,
  ): unknown[] {
    if (orFilter) {
      const union: unknown[] = [];
      for (const part of orFilter.split(",")) {
        const column = part.split(".")[0];
        const columnRows = rows[`${table}.${column}`] ?? rows[table] ?? [];
        for (const row of columnRows) union.push(row);
      }
      return union;
    }
    const last = filters.length > 0 ? filters[filters.length - 1][0] : null;
    if (last) {
      const columnRows = rows[`${table}.${last}`];
      if (columnRows) return columnRows;
    }
    return rows[table] ?? [];
  }

  /**
   * The rows in the order the database would answer them.
   *
   * The newest row comes first, and the tie-breaker keeps the order
   * reproducible when two rows share a timestamp.
   */
  function sortedRows(
    all: unknown[],
    orderedBy: string | null,
    tieBreakBy: string | null,
  ): unknown[] {
    const sorted = all.slice();
    if (orderedBy === "committed_at") {
      sorted.sort((left, right) =>
        String((right as { committed_at?: string }).committed_at)
          .localeCompare(String((left as { committed_at?: string }).committed_at))
      );
      if (tieBreakBy === "attempt_id") {
        sorted.sort((left, right) =>
          String((right as { attempt_id?: string }).attempt_id)
            .localeCompare(String((left as { attempt_id?: string }).attempt_id))
        );
      }
    }
    return sorted;
  }
}

Deno.test("the fence of every capability row of the owner is captured", async () => {
  const client = tableClient({
    rows: {
      instagram_account_capabilities: [
        { social_account_id: ACCOUNT_ID, credential_generation: 3 },
        { social_account_id: SECOND_ACCOUNT_ID, credential_generation: 1 },
      ],
      social_accounts: [],
    },
  });

  const captured = await captureOwnerInstagramBaseline(client, USER_ID);

  assertEquals(captured?.fences.get(ACCOUNT_ID), { present: true, credentialGeneration: 3 });
  assertEquals(captured?.fences.get(SECOND_ACCOUNT_ID), { present: true, credentialGeneration: 1 });
  // An account the owner has no record for is the expected absence.
  assertEquals(capabilityFenceFor(captured?.fences ?? null, THIRD_ACCOUNT_ID), {
    present: false,
    credentialGeneration: 0,
  });
});

Deno.test("the account rows of the owner are captured with the fences", async () => {
  const client = tableClient({
    rows: {
      instagram_account_capabilities: [],
      social_accounts: [
        {
          id: ACCOUNT_ID,
          platform_user_id: "igid-1",
          platform_username: "@Brand",
          updated_at: "2026-12-06T03:41:44.419696+00:00",
        },
      ],
    },
  });

  const captured = await captureOwnerInstagramBaseline(client, USER_ID);

  assertEquals(captured?.accounts.rows, [{
    socialAccountId: ACCOUNT_ID,
    platformUserId: "igid-1",
    normalizedUsername: "brand",
    updatedAt: "2026-12-06T03:41:44.419696+00:00",
  }]);
});

Deno.test("a failed fence read is a refusal and not an empty fence map", async () => {
  const captured = await captureCapabilityFences(async () => null, USER_ID);

  assertEquals(captured.fences, null);
  assertEquals(captured.refusal?.reason, "read_failed");
  // The caller keeps the fallback that conditions the write on the live
  // generation, so a failed read never opens the generation.
  const failed = await captureOwnerInstagramBaseline(
    tableClient({ failed: ["instagram_account_capabilities"] }),
    USER_ID,
  );
  assertEquals(failed, null);
  // A failed ACCOUNT read is a refusal too: the write of the row cannot be
  // conditioned on a state that was never read.
  const failedAccount = await captureOwnerInstagramBaseline(
    tableClient({ failed: ["social_accounts"] }),
    USER_ID,
  );
  assertEquals(failedAccount, null);
});

Deno.test("the login kind comes from the capability row the server wrote", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({
      rows: {
        instagram_account_capabilities: [{ login_kind: "direct" }],
      },
    }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, "direct");
  assertEquals(outcome.refusal, null);
});

Deno.test("the newest commit receipt states the login kind of a connected account", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({
      rows: {
        instagram_account_capabilities: [],
        meta_oauth_attempt_receipts: [
          { login_kind: "direct", committed_at: "2026-10-01T00:00:00+00:00" },
          { login_kind: "page_linked", committed_at: "2026-12-01T00:00:00+00:00" },
        ],
      },
    }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, "page_linked");
  assertEquals(outcome.refusal, null);
});

Deno.test("the newest commit receipt wins, even below the millisecond", async () => {
  // The two receipts differ below the millisecond, so the edge process could
  // not tell them apart. The database orders them at full precision.
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({
      rows: {
        instagram_account_capabilities: [],
        "meta_oauth_attempt_receipts.social_account_id": [{
          login_kind: "direct",
          committed_at: "2026-12-01T00:00:00.000123+00:00",
          attempt_id: "00000000-0000-4000-8000-000000000001",
        }],
        "meta_oauth_attempt_receipts.companion_social_account_id": [{
          login_kind: "page_linked",
          committed_at: "2026-12-01T00:00:00.000456+00:00",
          attempt_id: "00000000-0000-4000-8000-000000000002",
        }],
      },
    }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, "page_linked");
  assertEquals(outcome.refusal, null);
});

Deno.test("a Facebook user credential binding proves a page-linked login", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({
      rows: {
        instagram_account_capabilities: [],
        meta_oauth_attempt_receipts: [],
        facebook_user_credential_bindings: [{ credential_id: "binding-1" }],
      },
    }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, "page_linked");
  assertEquals(outcome.refusal, null);
});

Deno.test("an account the server never described is certified by nothing", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({ rows: {} }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, null);
  assertEquals(outcome.refusal, null);
});

Deno.test("a failed provenance read is a refusal and not an absent login kind", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({ failed: ["instagram_account_capabilities"] }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, null);
  assertEquals(outcome.refusal?.reason, "read_failed");
});

Deno.test("the newest receipt wins across the primary and the companion column", async () => {
  const outcome = await readServerOwnedLoginKind({
    client: tableClient({
      rows: {
        instagram_account_capabilities: [],
        // The account was connected as a direct account first and as the
        // companion of a Page link afterwards.
        "meta_oauth_attempt_receipts.social_account_id": [
          { login_kind: "direct", committed_at: "2026-10-01T00:00:00+00:00" },
        ],
        "meta_oauth_attempt_receipts.companion_social_account_id": [
          { login_kind: "page_linked", committed_at: "2026-12-01T00:00:00+00:00" },
        ],
      },
    }),
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
  });

  assertEquals(outcome.loginKind, "page_linked");
  assertEquals(outcome.refusal, null);
});

Deno.test("a fence that could not be captured refuses the commit", async () => {
  const db = database();

  const outcome = await commitInstagramCapability({
    rpc: db.rpc,
    userId: USER_ID,
    socialAccountId: ACCOUNT_ID,
    loginKind: "direct",
    evidence: { state: "unknown" },
    // The capture failed, so the generation of the account is unknown.
    baseline: null,
    reason: "test",
  });

  assertEquals(outcome.committed, false);
  assertEquals(outcome.refusal?.reason, "read_failed");
  // Nothing was written and no job was queued.
  assertEquals(db.calls.length, 0);
});
