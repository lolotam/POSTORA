/**
 * The Instagram capability lifecycle for the OAuth writers that do not commit
 * through the protected SQL transaction.
 *
 * WHY THIS EXISTS
 *
 * The protected Meta OAuth flow commits the Instagram capability row inside
 * `commit_meta_oauth_selection`, which calls
 * `meta_oauth_attempt_bump_instagram_capability`. Every other writer - the
 * legacy direct login in `instagram-oauth`, the legacy page link in
 * `instagram-business-oauth` and the page link in `facebook-oauth` - writes
 * only `public.social_accounts`. An account connected that way has no row in
 * `public.instagram_account_capabilities`, so:
 *
 *   - `enqueue_instagram_collection_job_for_user` refuses it with
 *     `reconnect_required`, and the owner never gets an initial collection
 *     job at all;
 *   - `resolveDiscoveryAuthority` cannot classify the account, so the
 *     competitor tab keeps asking for a "reconnect" that changes nothing.
 *
 * This module closes that gap with the deployed SQL RPCs. It is the only
 * place that is allowed to write the capability row or to enqueue the first
 * owner collection job for those writers.
 *
 * THE OWNER INVARIANT IS THE CALLER'S
 *
 * `write_instagram_account_capability` and
 * `record_instagram_account_reconnect` are service-role only and they do NOT
 * check that `p_user_id` owns `p_social_account_id`; the ownership of the
 * target account is established by the caller. Every call site in this
 * project passes the owner of the account it writes:
 *
 *   - the OAuth writers pass the verified owner of the account they just
 *     saved;
 *   - the owner repair reads the account row with the caller's own id, so an
 *     account that belongs to somebody else is never read and never written;
 *   - the daily repair reads the account rows and passes each row's own
 *     owner.
 *
 * `replace_instagram_account_credential` does check the ownership itself and
 * refuses a login kind that is not `page_linked`.
 *
 * THE RULES THIS MODULE KEEPS
 *
 *  1. It never invents a permission. `granted_scopes` is written only when
 *     Meta actually answered the permission read. A failed read is recorded
 *     as `permission_read_state = 'failed'` with the failure time and code,
 *     and it never widens the recorded state.
 *  2. A failed permission read never replaces a good one. The write only
 *     moves the state forward: `unknown` -> `ok` | `failed`.
 *  3. The evidence timestamp is taken after the commit. The database refuses
 *     evidence that predates the credential generation, so the evidence is
 *     stamped once the generation is open.
 *  4. The owner is bound on every call. Every RPC is owner scoped, and the
 *     module never widens the target of an enqueue.
 *  5. The enqueue never runs before the capability row exists. The enqueue
 *     RPC refuses an owner target without a capability row, so the commit
 *     always comes first.
 */

import {
  parseInstagramAccountCapability,
  type InstagramAccountCapability,
  type ServiceRpcCaller,
} from "./facebookUserCredentialStore.ts";
import { readServiceEnvelope } from "./metaOAuthProtectedBoundary.ts";

/** The two login kinds the capability record accepts. */
export type InstagramLoginKind = "direct" | "page_linked";

/**
 * What Meta actually said about the permissions of the token we just
 * obtained.
 *
 * `ok`      - Meta answered with a permission list. `grantedScopes` is what
 *             it returned, possibly empty because nothing was granted.
 * `failed`  - Meta did not answer with a permission list. Nothing is claimed.
 * `unknown` - No permission read was attempted. Nothing is claimed.
 */
export type InstagramPermissionEvidence =
  | { state: "ok"; grantedScopes: readonly string[] }
  | { state: "failed"; errorCode: string }
  | { state: "unknown" };

/** The refusal codes the capability writes can answer with. */
export interface InstagramCapabilityRefusal {
  /** The SQLSTATE the database raised, when it raised one. */
  code: string | null;
  /** A stable, log-safe reason. Never a driver message. */
  reason:
    | "stale_generation"
    | "invalid_payload"
    | "login_kind_change_requires_reconnect"
    | "evidence_not_newer_than_credential"
    | "evidence_cannot_return_to_unknown"
    | "read_failed"
    | "contract_unproven";
}

export interface InstagramCapabilityCommit {
  /** True when the capability row holds the login kind we asked for. */
  committed: boolean;
  /** The live credential generation after the commit, when it is known. */
  generation: number | null;
  /** The login kind now stored, when the row could be read back. */
  loginKind: InstagramLoginKind | null;
  /** True when an existing account was reconnected rather than created. */
  reconnect: boolean;
  /** The refusal, when the commit did not land. */
  refusal: InstagramCapabilityRefusal | null;
}

export interface InstagramCollectionEnqueue {
  /** True when a job is queued or was already queued. */
  accepted: boolean;
  /** The RPC answer: `enqueued`, `forced`, `already_enqueued`, ... */
  reason: string | null;
  /** The machine reason when the RPC refused. */
  reasonCode: string | null;
  /** The job id, when the RPC returned one. */
  jobId: string | null;
}

export interface CommitInstagramCapabilityInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  loginKind: InstagramLoginKind;
  evidence: InstagramPermissionEvidence;
  /** The generation reason recorded on the reconnect. */
  reason: string;
  now?: () => Date;
}

export interface EnqueueOwnerCollectionInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  /** `force` re-runs a job that already exists for the day. */
  mode?: "normal" | "force";
}

export interface BindFacebookUserCredentialInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  /** The Facebook user token the grant produced. */
  token: string;
  tokenExpiresAt: string | null;
  /** The live credential generation the capability holds right now. */
  expectedCredentialGeneration: number;
}

export interface InstagramCredentialBinding {
  bound: boolean;
  /** The live credential generation after the binding. */
  generation: number | null;
  refusal: InstagramCapabilityRefusal | null;
}

export interface CommitAndEnqueueOwnerCollectionInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  loginKind: InstagramLoginKind;
  evidence: InstagramPermissionEvidence;
  /**
   * The Facebook user token of the grant, when the flow holds one. A page
   * token is not a user credential: it is never bound as one.
   */
  facebookUserToken?: string | null;
  facebookUserTokenExpiresAt?: string | null;
  reason: string;
  now?: () => Date;
}

export interface OwnerCollectionOutcome {
  capability: InstagramCapabilityCommit;
  binding: InstagramCredentialBinding | null;
  enqueue: InstagramCollectionEnqueue | null;
}

export interface BootstrapInstagramCapabilityInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  loginKind: InstagramLoginKind;
}

export interface InstagramCapabilityBootstrap {
  /** True when this call wrote the record. */
  created: boolean;
  /** The live credential generation after the write. */
  generation: number | null;
  refusal: InstagramCapabilityRefusal | null;
}

/**
 * Writes the capability record of an account that has none.
 *
 * An account connected before the capability record existed has no row in
 * `public.instagram_account_capabilities`. The owner enqueue refuses such an
 * account with `reconnect_required`, and the refusal asks the owner to
 * reconnect, which does not help: the writer that produced the gap produces
 * it again.
 *
 * This writes the record from what the account row already says and claims
 * nothing else: no permission, no scope, no credential. It is used for
 * accounts that are already connected, never for a fresh connection, where
 * the OAuth writer commits the record together with the permission evidence.
 *
 * An account that already has a record is left exactly as it is. A reconnect
 * would reset a permission read that is still valid.
 */
export async function bootstrapInstagramCapability(
  input: BootstrapInstagramCapabilityInput,
): Promise<InstagramCapabilityBootstrap> {
  const { capability: current, refusal: readRefusal } = await readCapability(
    input.rpc,
    input.userId,
    input.socialAccountId,
  );
  if (readRefusal) {
    return { created: false, generation: null, refusal: readRefusal };
  }
  if (current) {
    return { created: false, generation: current.credentialGeneration, refusal: null };
  }

  const created = await writeCapability(input.rpc, input.userId, input.socialAccountId, {
    login_kind: input.loginKind,
    expected_credential_generation: 0,
  });
  if (created.refusal || !created.capability) {
    return {
      created: false,
      generation: created.capability?.credentialGeneration ?? null,
      refusal: created.refusal ?? { code: null, reason: "contract_unproven" },
    };
  }

  // A created row starts at generation zero and the collection worker
  // refuses a generation that is not above zero, so the new row is opened
  // once. This is what the protected commit does as well.
  const opened = await recordReconnect(
    input.rpc,
    input.userId,
    input.socialAccountId,
    input.loginKind,
    "capability_bootstrap",
    created.capability.credentialGeneration,
  );
  if (opened.refusal) {
    return { created: false, generation: created.capability.credentialGeneration, refusal: opened.refusal };
  }

  return {
    created: true,
    generation: opened.capability?.credentialGeneration ?? created.capability.credentialGeneration,
    refusal: null,
  };
}

/**
 * The whole write of one Instagram connection: the capability record, the
 * Facebook user credential binding when the flow holds a user token, and the
 * first owner collection job.
 *
 * The order is fixed and it is not negotiable:
 *
 *  1. the capability row, because a Facebook user credential may only be
 *     bound to an account whose capability says `page_linked`;
 *  2. the credential binding, because it advances the credential generation;
 *  3. the enqueue, because the collection RPC refuses an owner target
 *     without a capability row, and because the job captures the credential
 *     generation that the binding left behind.
 *
 * A refusal here never fails the connection: the account is connected, the
 * owner can ask for a sync again, and the reason is logged.
 */
export async function commitAndEnqueueOwnerCollection(
  input: CommitAndEnqueueOwnerCollectionInput,
): Promise<OwnerCollectionOutcome> {
  const capability = await commitInstagramCapability({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    loginKind: input.loginKind,
    evidence: input.evidence,
    reason: input.reason,
    now: input.now,
  });

  if (!capability.committed || capability.generation === null) {
    return { capability, binding: null, enqueue: null };
  }

  let binding: InstagramCredentialBinding | null = null;
  if (input.loginKind === "page_linked" && input.facebookUserToken) {
    binding = await bindFacebookUserCredential({
      rpc: input.rpc,
      userId: input.userId,
      socialAccountId: input.socialAccountId,
      token: input.facebookUserToken,
      tokenExpiresAt: input.facebookUserTokenExpiresAt ?? null,
      expectedCredentialGeneration: capability.generation,
    });
  }

  const enqueue = await enqueueOwnerCollection({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    mode: capability.reconnect ? "force" : "normal",
  });

  return { capability, binding, enqueue };
}

const READ_RPC = "read_instagram_account_capability";
const WRITE_RPC = "write_instagram_account_capability";
const RECONNECT_RPC = "record_instagram_account_reconnect";
const ENQUEUE_RPC = "enqueue_instagram_collection_job_for_user";
const REPLACE_CREDENTIAL_RPC = "replace_instagram_account_credential";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The SQLSTATE the database raised, when the driver reported one. The driver
 * message is never read: it can carry provider or schema detail.
 */
function refusalCodeOf(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const code = error.code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

function refusalReasonOf(code: string | null): InstagramCapabilityRefusal["reason"] {
  switch (code) {
    case "ICG01":
      return "stale_generation";
    case "ICG02":
      return "evidence_not_newer_than_credential";
    case "ICG03":
      return "login_kind_change_requires_reconnect";
    case "ICG04":
      return "invalid_payload";
    case "ICG05":
      return "evidence_cannot_return_to_unknown";
    default:
      return "read_failed";
  }
}

/**
 * The SQLSTATE of a refused call, read from the raw driver envelope.
 * `readServiceEnvelope` drops the driver error, so the refusal code has to be
 * taken from the envelope itself. The driver message is never read: it can
 * carry provider or schema detail.
 */
function refusalOf(answer: unknown): InstagramCapabilityRefusal | null {
  if (!isRecord(answer)) return { code: null, reason: "read_failed" };
  const error = answer.error;
  if (error === null || error === undefined) return null;
  const code = refusalCodeOf(error);
  return { code, reason: refusalReasonOf(code) };
}

/**
 * The projection of one account, or null when the account has no capability
 * row yet. A row that cannot be parsed is a refusal, never a silent null.
 */
async function readCapability(
  rpc: ServiceRpcCaller,
  userId: string,
  socialAccountId: string,
): Promise<{ capability: InstagramAccountCapability | null; refusal: InstagramCapabilityRefusal | null }> {
  let answer: unknown;
  try {
    answer = await rpc(READ_RPC, {
      p_user_id: userId,
      p_social_account_id: socialAccountId,
    });
  } catch {
    return { capability: null, refusal: { code: null, reason: "read_failed" } };
  }
  const refusal = refusalOf(answer);
  if (refusal) return { capability: null, refusal };
  const envelope = readServiceEnvelope(answer);
  if (envelope.status !== "row") {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
  try {
    const capability = parseInstagramAccountCapability(READ_RPC, envelope.row);
    if (!capability.capabilityPresent) return { capability: null, refusal: null };
    return { capability, refusal: null };
  } catch {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
}

/**
 * The moment the evidence is stamped. The database refuses evidence that is
 * not newer than the credential generation, so the stamp never predates the
 * generation that the commit just opened.
 */
function evidenceStamp(capability: InstagramAccountCapability | null, now: () => Date): string {
  const current = now().getTime();
  const floor = capability?.credentialUpdatedAt
    ? Date.parse(capability.credentialUpdatedAt)
    : Number.NaN;
  const stamp = Number.isFinite(floor) && floor >= current ? floor + 1 : current;
  return new Date(stamp).toISOString();
}

/**
 * Writes the capability row once and reads the projection back. The answer
 * has to prove the write landed, otherwise the commit is unconfirmed.
 */
async function writeCapability(
  rpc: ServiceRpcCaller,
  userId: string,
  socialAccountId: string,
  payload: Record<string, unknown>,
): Promise<{ capability: InstagramAccountCapability | null; refusal: InstagramCapabilityRefusal | null }> {
  let answer: unknown;
  try {
    answer = await rpc(WRITE_RPC, {
      p_user_id: userId,
      p_social_account_id: socialAccountId,
      p_payload: payload,
    });
  } catch {
    return { capability: null, refusal: { code: null, reason: "read_failed" } };
  }
  const refusal = refusalOf(answer);
  if (refusal) return { capability: null, refusal };
  const envelope = readServiceEnvelope(answer);
  if (envelope.status !== "row") {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
  try {
    return { capability: parseInstagramAccountCapability(WRITE_RPC, envelope.row), refusal: null };
  } catch {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
}

/**
 * The reconnect RPC. It opens a new credential generation and resets the
 * permission state to `unknown`, which is what makes a later permission
 * write legal.
 */
async function recordReconnect(
  rpc: ServiceRpcCaller,
  userId: string,
  socialAccountId: string,
  loginKind: InstagramLoginKind,
  reason: string,
  expectedCredentialGeneration: number,
): Promise<{ capability: InstagramAccountCapability | null; refusal: InstagramCapabilityRefusal | null }> {
  let answer: unknown;
  try {
    answer = await rpc(RECONNECT_RPC, {
      p_user_id: userId,
      p_social_account_id: socialAccountId,
      p_payload: {
        login_kind: loginKind,
        reason,
        expected_credential_generation: expectedCredentialGeneration,
      },
    });
  } catch {
    return { capability: null, refusal: { code: null, reason: "read_failed" } };
  }
  const refusal = refusalOf(answer);
  if (refusal) return { capability: null, refusal };
  const envelope = readServiceEnvelope(answer);
  if (envelope.status !== "row") {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
  try {
    return { capability: parseInstagramAccountCapability(RECONNECT_RPC, envelope.row), refusal: null };
  } catch {
    return { capability: null, refusal: { code: null, reason: "contract_unproven" } };
  }
}

/**
 * Opens the capability row of one account.
 *
 * An account that has no row gets one, and the new row is opened once right
 * after: a created row starts at generation zero and the collection worker
 * refuses a generation that is not above zero. An account that already has a
 * row is reconnected, which opens a new generation and resets the permission
 * state, so a later permission write is legal.
 */
async function openCapabilityRow(input: CommitInstagramCapabilityInput): Promise<{
  capability: InstagramAccountCapability | null;
  refusal: InstagramCapabilityRefusal | null;
  reconnect: boolean;
}> {
  const { capability: current, refusal: readRefusal } = await readCapability(
    input.rpc,
    input.userId,
    input.socialAccountId,
  );
  if (readRefusal) return { capability: null, refusal: readRefusal, reconnect: false };

  if (!current) {
    const created = await writeCapability(input.rpc, input.userId, input.socialAccountId, {
      login_kind: input.loginKind,
      expected_credential_generation: 0,
    });
    if (created.refusal || !created.capability) {
      return { capability: created.capability, refusal: created.refusal, reconnect: false };
    }
    const opened = await recordReconnect(
      input.rpc,
      input.userId,
      input.socialAccountId,
      input.loginKind,
      input.reason,
      created.capability.credentialGeneration,
    );
    return {
      capability: opened.capability ?? created.capability,
      refusal: opened.refusal,
      reconnect: false,
    };
  }

  const reconnected = await recordReconnect(
    input.rpc,
    input.userId,
    input.socialAccountId,
    input.loginKind,
    input.reason,
    current.credentialGeneration,
  );
  return { capability: reconnected.capability, refusal: reconnected.refusal, reconnect: true };
}

/**
 * Records what Meta actually answered about the permissions.
 *
 * `ok` publishes the granted scopes. `failed` publishes the failure and
 * claims no scope. `unknown` publishes nothing at all: the row keeps the
 * state the commit gave it.
 */
async function writePermissionEvidence(input: {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  generation: number;
  evidence: InstagramPermissionEvidence;
  stamp: string;
}): Promise<{ capability: InstagramAccountCapability | null; refusal: InstagramCapabilityRefusal | null }> {
  if (input.evidence.state === "unknown") {
    return { capability: null, refusal: null };
  }
  const payload = input.evidence.state === "ok"
    ? {
      permission_read_state: "ok",
      granted_scopes: [...input.evidence.grantedScopes],
      scopes_read_at: input.stamp,
      expected_credential_generation: input.generation,
    }
    : {
      permission_read_state: "failed",
      read_failed_at: input.stamp,
      read_error_code: input.evidence.errorCode,
      expected_credential_generation: input.generation,
    };
  return await writeCapability(input.rpc, input.userId, input.socialAccountId, payload);
}

/**
 * Commits the Instagram capability row for one account and records what Meta
 * said about the permissions.
 *
 * The order is fixed: the capability row is committed first, because the
 * database only accepts permission evidence for a generation that is already
 * open. The permission evidence is written second, and only when Meta
 * actually answered.
 */
export async function commitInstagramCapability(
  input: CommitInstagramCapabilityInput,
): Promise<InstagramCapabilityCommit> {
  const opened = await openCapabilityRow(input);
  const { capability, refusal, reconnect } = opened;
  if (refusal || !capability) {
    return {
      committed: false,
      generation: capability?.credentialGeneration ?? null,
      loginKind: capability?.loginKind ?? null,
      reconnect,
      refusal: refusal ?? { code: null, reason: "contract_unproven" },
    };
  }

  const generation = capability.credentialGeneration;
  const evidence = await writePermissionEvidence({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    generation,
    evidence: input.evidence,
    stamp: evidenceStamp(capability, input.now ?? (() => new Date())),
  });

  if (evidence.refusal) {
    return { committed: false, generation, loginKind: capability.loginKind, reconnect, refusal: evidence.refusal };
  }
  return {
    committed: true,
    generation,
    loginKind: evidence.capability?.loginKind ?? capability.loginKind,
    reconnect,
    refusal: null,
  };
}

/**
 * Binds the Facebook user credential of a page-linked account.
 *
 * The binding is what lets the official Meta competitor discovery read
 * through `business_discovery`, which a direct Instagram login cannot do.
 * The token has to come from a Facebook user grant: a page token is not a
 * user credential and is never bound as one.
 *
 * The capability row has to exist with `login_kind = 'page_linked'` before
 * this call, and the binding advances the credential generation.
 */
export async function bindFacebookUserCredential(
  input: BindFacebookUserCredentialInput,
): Promise<InstagramCredentialBinding> {
  let answer: unknown;
  try {
    answer = await input.rpc(REPLACE_CREDENTIAL_RPC, {
      p_user_id: input.userId,
      p_social_account_id: input.socialAccountId,
      p_payload: {
        credential_kind: "facebook_user",
        token: input.token,
        token_expires_at: input.tokenExpiresAt,
        expected_credential_generation: input.expectedCredentialGeneration,
      },
    });
  } catch {
    return { bound: false, generation: null, refusal: { code: null, reason: "read_failed" } };
  }
  const refusal = refusalOf(answer);
  if (refusal) return { bound: false, generation: null, refusal };
  const envelope = readServiceEnvelope(answer);
  if (envelope.status !== "row") {
    return { bound: false, generation: null, refusal: { code: null, reason: "contract_unproven" } };
  }
  try {
    const capability = parseInstagramAccountCapability(REPLACE_CREDENTIAL_RPC, envelope.row);
    return { bound: true, generation: capability.credentialGeneration, refusal: null };
  } catch {
    return { bound: false, generation: null, refusal: { code: null, reason: "contract_unproven" } };
  }
}

/**
 * Enqueues the owner collection job for one account, so a fresh connection
 * does not wait for the daily sweep.
 *
 * The RPC refuses an owner target without a capability row, so this must run
 * after `commitInstagramCapability`. It is owner bound: the target id and
 * the owner id travel together.
 */
export async function enqueueOwnerCollection(
  input: EnqueueOwnerCollectionInput,
): Promise<InstagramCollectionEnqueue> {
  let answer: unknown;
  try {
    answer = await input.rpc(ENQUEUE_RPC, {
      p_user_id: input.userId,
      p_target_kind: "owner",
      p_target_id: input.socialAccountId,
      p_mode: input.mode ?? "normal",
    });
  } catch {
    return { accepted: false, reason: null, reasonCode: "enqueue_failed", jobId: null };
  }
  if (!isRecord(answer)) {
    return { accepted: false, reason: null, reasonCode: "enqueue_failed", jobId: null };
  }
  const error = answer.error;
  if (error !== null && error !== undefined) {
    return { accepted: false, reason: null, reasonCode: refusalCodeOf(error) ?? "enqueue_failed", jobId: null };
  }
  const data = answer.data;
  if (!isRecord(data)) {
    return { accepted: false, reason: null, reasonCode: "enqueue_failed", jobId: null };
  }
  const accepted = data.accepted === true;
  const reason = typeof data.reason === "string" ? data.reason : null;
  const reasonCode = typeof data.reason_code === "string" ? data.reason_code : null;
  const jobId = typeof data.job_id === "string" ? data.job_id : null;
  return { accepted, reason, reasonCode, jobId };
}
