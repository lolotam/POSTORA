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
 *  6. The write is fenced by the state the writer observed. A legacy writer
 *     captures the Instagram baseline of the owner BEFORE it talks to Meta,
 *     and the commit is conditioned on that capture. A writer that resumed
 *     after a newer commit is refused instead of advancing the newer
 *     generation with its own stale token or permission read.
 *  7. The token is never written before the fence is checked. The capability
 *     record is committed first, and the account row is written under the
 *     guard of the baseline, so a refused callback never overwrites the token
 *     of a newer one.
 *  8. The permission evidence is written against the generation that is bound
 *     now. The credential binding advances the generation, so the evidence is
 *     rewritten after the binding and before the enqueue.
 */

import {
  parseInstagramAccountCapability,
  type InstagramAccountCapability,
  type ServiceRpcCaller,
} from "./facebookUserCredentialStore.ts";
import {
  baselineAccountFor,
  captureOwnerAccountBaseline,
  writeFencedInstagramAccount,
  type InstagramAccountBaseline,
} from "./instagramAccountFence.ts";
import { readServiceEnvelope } from "./metaOAuthProtectedBoundary.ts";
import {
  isRecord,
  readServiceRow,
  readServiceRows,
  type ServiceTableClient,
} from "./serviceTableRead.ts";

/** The two login kinds the capability record accepts. */
export type InstagramLoginKind = "direct" | "page_linked";

/**
 * The capability state one writer observed BEFORE it changed anything.
 *
 * The generation is the fence. A writer that captured it may only commit
 * while the row still holds it, so a callback that resumed after a newer
 * commit is refused instead of attaching its own token or its own permission
 * read to the newer grant.
 *
 * The expected absence is the same fence for an account that had no row:
 * the write may only create the record while no record exists.
 */
export interface InstagramCapabilityBaseline {
  /** True when the account had a capability row at the time of the capture. */
  present: boolean;
  /** The credential generation that row held. Zero when there was no row. */
  credentialGeneration: number;
}

/**
 * The capability fences of one owner, keyed by social account id.
 *
 * A legacy writer does not know WHICH of the owner's accounts it is about to
 * write until the provider answers, so the fence is taken for all of them at
 * once and before the provider exchange.
 */
export type InstagramCapabilityFences = ReadonlyMap<string, InstagramCapabilityBaseline>;

/**
 * The Instagram state of one owner, captured at one moment.
 *
 * The capture happens before the provider is called. It holds the capability
 * generation of every account that had one AND the account rows themselves,
 * because both are written by the same callback: the generation fences the
 * capability record, the row fences the token.
 */
export interface OwnerInstagramBaseline {
  /** The capability fence of every account that had one, keyed by account id. */
  fences: InstagramCapabilityFences;
  /** The Instagram account rows of the owner at the time of the capture. */
  accounts: InstagramAccountBaseline;
}

/**
 * The fence of one account inside a captured fence map.
 *
 * An account that is not in the map had no capability row at the time of the
 * capture, so its fence is the expected absence.
 *
 * The three answers are three different facts:
 *
 *  - `undefined`: no fence was captured at all, so the write falls back to
 *    the live generation;
 *  - `null`: the capture FAILED, so the fence of the account is unknown and
 *    the write is refused;
 *  - a baseline: the generation the caller observed before it changed
 *    anything.
 */
export function capabilityFenceFor(
  fences: InstagramCapabilityFences | null | undefined,
  socialAccountId: string,
): InstagramCapabilityBaseline | null | undefined {
  if (fences === null) return null;
  if (fences === undefined) return undefined;
  return fences.get(socialAccountId) ?? { present: false, credentialGeneration: 0 };
}

/**
 * The capability rows of one owner, read through the service role.
 *
 * `public.instagram_account_capabilities` is service-role only, so this read
 * cannot be made by an account owner. The reader answers `null` when the read
 * failed and never an empty list for a failure: an empty list would look
 * exactly like the expected absence and would let a stale writer through.
 */
export type CapabilityFenceReader = (
  userId: string,
) => Promise<{ socialAccountId: string; credentialGeneration: number }[] | null>;

/**
 * The fence reader of the owner's capability rows.
 */
export function createCapabilityFenceReader(client: ServiceTableClient): CapabilityFenceReader {
  return async (userId) => {
    // The owner holds one row per Instagram account, so this is a LIST read.
    // A single-row read of it fails for every owner with more than one
    // account, and a fence that never captures is a fence that never holds.
    const answer = await readServiceRows(client, {
      table: "instagram_account_capabilities",
      columns: "social_account_id, credential_generation",
      filters: [["user_id", userId]],
    });
    if (answer.failed) return null;

    const rows: { socialAccountId: string; credentialGeneration: number }[] = [];
    for (const row of answer.rows) {
      if (!isRecord(row)) return null;
      const socialAccountId = row.social_account_id;
      const credentialGeneration = row.credential_generation;
      if (typeof socialAccountId !== "string" || typeof credentialGeneration !== "number") return null;
      if (!Number.isFinite(credentialGeneration) || credentialGeneration < 0) return null;
      rows.push({ socialAccountId, credentialGeneration });
    }
    return rows;
  };
}

/**
 * The login kind of one account, from server-owned provenance.
 *
 * `social_accounts.ig_auth_type` is a display column that the account owner
 * can edit from the browser, so it is never proof of a login kind. The
 * server-owned records are the ones the server wrote:
 *
 *  - the capability row, which holds the login kind the server recorded for
 *    the account;
 *  - the commit receipt, which holds the login kind the server recorded when
 *    it committed the connection;
 *  - the Facebook user credential binding, which exists only for a
 *    page-linked account.
 *
 * An account that none of them knows is an account the server never
 * described, and the caller certifies nothing for it: the owner reconnects,
 * and the OAuth writer records the login kind with the connection. That fresh
 * OAuth is the explicit rollout step for the legacy connections that predate
 * these records; the deployment alone does not activate them.
 *
 * A failed read is a refusal and never an absent kind: the two are different
 * facts and only one of them may be repaired.
 */
export async function readServerOwnedLoginKind(input: {
  client: ServiceTableClient;
  userId: string;
  socialAccountId: string;
}): Promise<{ loginKind: InstagramLoginKind | null; refusal: InstagramCapabilityRefusal | null }> {
  const ownerFilter: ReadonlyArray<readonly [string, string]> = [
    ["user_id", input.userId],
    ["social_account_id", input.socialAccountId],
  ];

  const capability = await readServiceRow(input.client, {
    table: "instagram_account_capabilities",
    columns: "login_kind",
    filters: ownerFilter,
  });
  if (capability.failed) return { loginKind: null, refusal: { code: null, reason: "read_failed" } };
  const capabilityKind = loginKindOfRow(capability.row);
  if (capabilityKind) return { loginKind: capabilityKind, refusal: null };

  // The commit receipt of the connection. The page-linked flow commits the
  // Page and its Instagram companion together, so the companion account is
  // named by its own column.
  const receipt = await newestReceiptLoginKind(input.client, input.userId, input.socialAccountId);
  if (receipt.refusal) return { loginKind: null, refusal: receipt.refusal };
  if (receipt.loginKind) return { loginKind: receipt.loginKind, refusal: null };

  // A Facebook user credential binding exists only for a page-linked
  // account: the binding RPC refuses a direct account. Its presence is
  // therefore proof of that login kind.
  const binding = await readServiceRow(input.client, {
    table: "facebook_user_credential_bindings",
    columns: "credential_id",
    filters: ownerFilter,
  });
  if (binding.failed) return { loginKind: null, refusal: { code: null, reason: "read_failed" } };
  if (binding.row) return { loginKind: "page_linked", refusal: null };

  return { loginKind: null, refusal: null };
}

/**
 * The login kind the newest commit receipt states.
 *
 * The receipt of a connection names the account it created, and the receipt
 * of a Page link also names the Instagram companion of that Page. The newest
 * receipt across BOTH columns is the one that describes the account now: an
 * account that was connected as the primary account once and as the
 * companion of a newer Page link describes itself with the newer receipt,
 * not with the older one.
 *
 * Both columns are read in ONE database query and the order is made by the
 * database. `committed_at` is a `timestamptz` with microsecond precision, and
 * the edge process only sees milliseconds: two receipts that differ below the
 * millisecond would compare equal here, and the newer companion receipt would
 * lose against the older direct one. The tie-breaker keeps the order
 * reproducible when the stamps are identical.
 *
 * A failed read is a refusal and never an absent kind.
 */
async function newestReceiptLoginKind(
  client: ServiceTableClient,
  userId: string,
  socialAccountId: string,
): Promise<{ loginKind: InstagramLoginKind | null; refusal: InstagramCapabilityRefusal | null }> {
  const receipt = await readServiceRow(client, {
    table: "meta_oauth_attempt_receipts",
    columns: "login_kind, committed_at, attempt_id",
    filters: [["user_id", userId]],
    // One read reaches both columns of the receipt.
    or: `social_account_id.eq.${socialAccountId},companion_social_account_id.eq.${socialAccountId}`,
    // One row per connection, so the newest one is the one that describes
    // the account now.
    orderBy: "committed_at",
    orderByTieBreak: "attempt_id",
  });
  if (receipt.failed) return { loginKind: null, refusal: { code: null, reason: "read_failed" } };
  const receiptKind = loginKindOfRow(receipt.row);
  if (!receiptKind) return { loginKind: null, refusal: null };
  if (committedAtOfRow(receipt.row) === null) return { loginKind: null, refusal: null };
  return { loginKind: receiptKind, refusal: null };
}

/**
 * The login kind a server-owned row states, when it states one.
 */
function loginKindOfRow(row: unknown): InstagramLoginKind | null {
  if (!isRecord(row)) return null;
  if (row.login_kind === "direct" || row.login_kind === "page_linked") return row.login_kind;
  return null;
}

/**
 * The commit time a server-owned row carries, when it carries one.
 *
 * The ORDER of the receipts is made by the database, which keeps the full
 * precision of `committed_at`. The value here is only read to prove that the
 * receipt is a committed one: a receipt without a commit time describes
 * nothing, so it certifies nothing.
 */
function committedAtOfRow(row: unknown): number | null {
  if (!isRecord(row)) return null;
  const committedAt = row.committed_at;
  if (typeof committedAt !== "string") return null;
  const parsed = Date.parse(committedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The Instagram baseline of one owner, captured through the service role.
 *
 * A legacy writer calls this BEFORE it talks to Meta and before it writes
 * anything, because until the provider answers the writer does not know which
 * of the owner's accounts it is about to write.
 *
 * The baseline holds two fences of the same moment:
 *
 *  - the capability generation of every account that has a capability row, so
 *    the commit can be conditioned on the generation the writer saw;
 *  - the account rows themselves, so the write of the row can be guarded
 *    against a callback that moved it in the meantime.
 *
 * A failed read is NOT an empty baseline: it is a refusal, and the caller
 * refuses the connection instead of writing against a state it never saw.
 */
export async function captureOwnerInstagramBaseline(
  client: ServiceTableClient,
  userId: string,
): Promise<OwnerInstagramBaseline | null> {
  const captured = await captureCapabilityFences(createCapabilityFenceReader(client), userId);
  if (captured.refusal || !captured.fences) {
    console.error("instagram capability fence refused:", {
      event: "instagram_capability_fence_refused",
      reason: captured.refusal?.reason ?? "read_failed",
    });
    return null;
  }
  const accounts = await captureOwnerAccountBaseline(client, userId);
  if (!accounts) {
    console.error("instagram account fence refused:", {
      event: "instagram_account_fence_refused",
    });
    return null;
  }
  return { fences: captured.fences, accounts };
}

/**
 * The capability fences of one owner.
 *
 * A failed read is a refusal and never an empty fence map. The caller then
 * keeps the fallback of the module, which conditions the write on the live
 * generation: that is the protection the project had before the fences
 * existed, and it is never reported as a captured fence.
 */
export async function captureCapabilityFences(
  readFences: CapabilityFenceReader,
  userId: string,
): Promise<{ fences: InstagramCapabilityFences | null; refusal: InstagramCapabilityRefusal | null }> {
  const rows = await readFences(userId);
  if (rows === null) {
    return { fences: null, refusal: { code: null, reason: "read_failed" } };
  }
  const fences = new Map<string, InstagramCapabilityBaseline>();
  for (const row of rows) {
    fences.set(row.socialAccountId, {
      present: true,
      credentialGeneration: row.credentialGeneration,
    });
  }
  return { fences, refusal: null };
}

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
  /**
   * The capability state the caller observed BEFORE it changed anything.
   *
   * When it is present the write is conditioned on that observation, so a
   * writer that resumed after a newer commit is refused instead of advancing
   * the newer generation with its own stale token or permission read. When it
   * is absent the module reads the live generation instead, which protects
   * only the short interval between the RPCs.
   */
  baseline?: InstagramCapabilityBaseline | null;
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

/**
 * The whole write of one Instagram connection.
 *
 * The order is fixed and it is not negotiable:
 *
 *  1. the capability row, because a Facebook user credential may only be
 *     bound to an account whose capability says `page_linked`, and because the
 *     capability row is the fence of the generation. It is committed BEFORE
 *     the token is written, so a callback that resumed after a newer commit is
 *     refused while the newer token is still intact;
 *  2. the account row, under the fence of the baseline. A row that moved in
 *     the meantime is refused instead of overwritten;
 *  3. the credential binding, because it advances the credential generation;
 *  4. the permission evidence, against the generation the binding left
 *     behind. The binding replaces the credential and moves the generation,
 *     so evidence that describes the previous generation no longer describes
 *     the credential that is bound now;
 *  5. the enqueue, because the collection RPC refuses an owner target
 *     without a capability row and without current permission evidence, and
 *     because the job captures the credential generation that the binding left
 *     behind.
 *
 * A refusal here never fails the connection: the account is connected, the
 * owner can ask for a sync again, and the reason is logged.
 */
export interface FencedInstagramConnectionInput {
  rpc: ServiceRpcCaller;
  /** The service client the account row is written with. */
  client: ServiceTableClient;
  userId: string;
  /** The baseline captured before the provider was called. */
  baseline: OwnerInstagramBaseline;
  /** The account the flow writes. */
  target: { platformUserId: string; normalizedUsername: string };
  /** The complete row the flow writes. */
  accountData: Record<string, unknown>;
  loginKind: InstagramLoginKind;
  evidence: InstagramPermissionEvidence;
  /**
   * The Facebook user token of the grant, when the flow holds one. A page
   * token is not a user credential: it is never bound as one.
   */
  facebookUserToken?: string | null;
  facebookUserTokenExpiresAt?: string | null;
  /** The reason the capability record carries. */
  reason: string;
  now?: () => Date;
  /**
   * Rewrites the permission evidence against the generation the binding left
   * behind.
   *
   * It is REQUIRED when the flow binds a Facebook user credential: without it
   * the account would carry the permission evidence of a generation that is
   * no longer bound, and the collection fence would refuse the job.
   */
  refreshEvidence?: (input: {
    generation: number;
    socialAccountId: string;
  }) => Promise<InstagramEvidenceRefresh>;
}

/** The outcome of one permission evidence rewrite. */
export interface InstagramEvidenceRefresh {
  /** True when the evidence was written against the generation. */
  refreshed: boolean;
  /** The refusal, when the write did not land. */
  refusal: InstagramCapabilityRefusal | null;
}

/**
 * The outcome of one fenced connection write.
 */
export interface FencedInstagramConnectionOutcome {
  /**
   * `committed` - the account row and the capability record are written.
   * `superseded` - another callback moved the account first, so this one
   * wrote nothing.
   * `refused` - the database refused a step, so nothing is claimed.
   */
  status: "committed" | "superseded" | "refused";
  /** The account id the flow wrote, when it wrote one. */
  socialAccountId: string | null;
  capability: InstagramCapabilityCommit | null;
  binding: InstagramCredentialBinding | null;
  evidence: InstagramEvidenceRefresh | null;
  enqueue: InstagramCollectionEnqueue | null;
  /** The refusal that stopped the write, when one did. */
  refusal: InstagramCapabilityRefusal | null;
}

export interface BootstrapInstagramCapabilityInput {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  loginKind: InstagramLoginKind;
}

export interface InstagramCapabilityBootstrap {
  /**
   * True when this call left the account with an open credential generation.
   *
   * That is the case when this call wrote the record and when this call
   * opened the generation of a record that a previous call left at zero.
   */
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
    // A row that never got its generation opened is NOT a finished record:
    // the collection worker refuses a generation that is not above zero, so
    // the account would stay unusable and every repair would skip it. The
    // generation that the row holds is the fence of the repair, so a row
    // that moved in between is refused instead of being reopened blindly.
    if (current.credentialGeneration > 0) {
      return { created: false, generation: current.credentialGeneration, refusal: null };
    }
    const opened = await recordReconnect({
      rpc: input.rpc,
      userId: input.userId,
      socialAccountId: input.socialAccountId,
      loginKind: input.loginKind,
      reason: "capability_bootstrap",
      expectedCredentialGeneration: current.credentialGeneration,
    });
    if (opened.refusal) {
      return { created: false, generation: current.credentialGeneration, refusal: opened.refusal };
    }
    return {
      created: true,
      generation: opened.capability?.credentialGeneration ?? current.credentialGeneration,
      refusal: null,
    };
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
  const opened = await recordReconnect({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    loginKind: input.loginKind,
    reason: "capability_bootstrap",
    expectedCredentialGeneration: created.capability.credentialGeneration,
  });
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
 * account row, the Facebook user credential binding when the flow holds a user
 * token, the permission evidence of the bound generation, and the first owner
 * collection job.
 *
 * The order is fixed and it is not negotiable. It is documented on
 * `FencedInstagramConnectionInput`.
 */
export async function commitFencedInstagramConnection(
  input: FencedInstagramConnectionInput,
): Promise<FencedInstagramConnectionOutcome> {
  const existing = baselineAccountFor(input.baseline.accounts, input.target);

  // 1. The capability record. It is committed BEFORE the token is written, so
  //    a callback that resumed after a newer commit is refused while the
  //    newer token is still intact.
  let capability: InstagramCapabilityCommit | null = null;
  if (existing) {
    capability = await commitCapabilityOfAccount(input, existing.socialAccountId);
    if (!capability.committed) {
      console.error("instagram capability commit refused before the account write:", {
        event: "instagram_capability_commit_refused",
        reason: capability.refusal?.reason ?? "contract_unproven",
      });
      return refusedOutcome("refused", capability.refusal, null, capability);
    }
  }

  // 2. The account row, under the fence of the baseline.
  const write = await writeFencedInstagramAccount({
    client: input.client,
    baseline: input.baseline.accounts,
    target: input.target,
    data: input.accountData,
  });
  if (write.status === "superseded") {
    console.error("instagram account write superseded:", {
      event: "instagram_account_write_superseded",
    });
    return refusedOutcome("superseded", null, null, capability);
  }
  if (write.status === "failed") {
    console.error("instagram account write failed:", {
      event: "instagram_account_write_failed",
    });
    return refusedOutcome("refused", { code: null, reason: "read_failed" }, null, capability);
  }
  const socialAccountId = write.socialAccountId;

  // 3. The capability record of an account that did not exist at the
  //    baseline. It can only be written after the row exists, because the
  //    record references the row.
  if (!existing) {
    capability = await commitCapabilityOfAccount(input, socialAccountId);
    if (!capability.committed) {
      console.error("instagram capability commit refused:", {
        event: "instagram_capability_commit_refused",
        reason: capability.refusal?.reason ?? "contract_unproven",
      });
      return refusedOutcome("refused", capability.refusal, socialAccountId, capability);
    }
  }

  if (!capability || capability.generation === null) {
    return refusedOutcome("refused", { code: null, reason: "contract_unproven" }, socialAccountId, capability);
  }

  // 4. The credential binding. It advances the generation, so the evidence
  //    that was written against the previous generation is rewritten after
  //    it, against the generation that is bound now.
  const bound = await bindCredentialAndRefreshEvidence(input, capability.generation, socialAccountId);
  if (bound.refusal) {
    return {
      status: "refused",
      socialAccountId,
      capability,
      binding: bound.binding,
      evidence: bound.evidence,
      enqueue: null,
      refusal: bound.refusal,
    };
  }

  // 5. The first owner collection job.
  const enqueue = await enqueueOwnerCollection({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId,
    // The forced enqueue is the one of a RECONNECT, and the reconnect is the
    // decision of the database: only the callback that opened the generation
    // commits, and the callback that lost it is refused before it reaches
    // this point. Two callbacks can therefore never force the same day.
    mode: capability.reconnect ? "force" : "normal",
  });

  return {
    status: "committed",
    socialAccountId,
    capability,
    binding: bound.binding,
    evidence: bound.evidence,
    enqueue,
    refusal: null,
  };
}

/**
 * The outcome of a connection that was refused.
 */
function refusedOutcome(
  status: "superseded" | "refused",
  refusal: InstagramCapabilityRefusal | null,
  socialAccountId: string | null,
  capability: InstagramCapabilityCommit | null = null,
): FencedInstagramConnectionOutcome {
  return {
    status,
    socialAccountId,
    capability,
    binding: null,
    evidence: null,
    enqueue: null,
    refusal,
  };
}

/**
 * The capability record of one account, committed under the fence of the
 * baseline.
 *
 * The fence of the account is the generation the caller observed, so a
 * callback that resumed after a newer commit is refused by the database.
 */
async function commitCapabilityOfAccount(
  input: FencedInstagramConnectionInput,
  socialAccountId: string,
): Promise<InstagramCapabilityCommit> {
  return await commitInstagramCapability({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId,
    loginKind: input.loginKind,
    evidence: input.evidence,
    baseline: capabilityFenceFor(input.baseline.fences, socialAccountId),
    reason: input.reason,
    now: input.now,
  });
}

/**
 * The Facebook user credential of a page-linked account, and the permission
 * evidence of the generation it leaves behind.
 *
 * The binding replaces the credential and advances the generation, so the
 * evidence that was written against the previous generation is rewritten
 * against the generation that is bound now. A flow without a refresh cannot
 * write it, and it is refused instead.
 */
async function bindCredentialAndRefreshEvidence(
  input: FencedInstagramConnectionInput,
  generation: number,
  socialAccountId: string,
): Promise<{
  binding: InstagramCredentialBinding | null;
  evidence: InstagramEvidenceRefresh | null;
  refusal: InstagramCapabilityRefusal | null;
}> {
  if (input.loginKind !== "page_linked" || !input.facebookUserToken) {
    return { binding: null, evidence: null, refusal: null };
  }

  const binding = await bindFacebookUserCredential({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId,
    token: input.facebookUserToken,
    tokenExpiresAt: input.facebookUserTokenExpiresAt ?? null,
    expectedCredentialGeneration: generation,
  });
  if (!binding.bound || binding.generation === null || binding.generation === generation) {
    // The credential was not replaced, so the generation did not move and the
    // evidence of the committed generation still describes it.
    return { binding, evidence: null, refusal: null };
  }
  if (!input.refreshEvidence) {
    console.error("instagram permission evidence was not refreshed:", {
      event: "instagram_permission_evidence_not_refreshed",
    });
    return { binding: null, evidence: null, refusal: { code: null, reason: "contract_unproven" } };
  }

  const evidence = await input.refreshEvidence({ generation: binding.generation, socialAccountId });
  if (!evidence.refreshed) {
    console.error("instagram permission evidence refresh refused:", {
      event: "instagram_permission_evidence_refresh_refused",
      reason: evidence.refusal?.reason ?? "contract_unproven",
    });
    return { binding, evidence, refusal: evidence.refusal };
  }
  return { binding, evidence, refusal: null };
}

const READ_RPC = "read_instagram_account_capability";
const WRITE_RPC = "write_instagram_account_capability";
const RECONNECT_RPC = "record_instagram_account_reconnect";
const ENQUEUE_RPC = "enqueue_instagram_collection_job_for_user";
const REPLACE_CREDENTIAL_RPC = "replace_instagram_account_credential";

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
 * not newer than the credential generation, and evidence that is not newer
 * than the read that is already stored, so the stamp never predates either of
 * them.
 */
function evidenceStamp(capability: InstagramAccountCapability | null, now: () => Date): string {
  const current = now().getTime();
  const floors = [
    capability?.credentialUpdatedAt,
    capability?.scopesReadAt,
    capability?.lastReadFailedAt,
  ]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  const floor = floors.length > 0 ? Math.max(...floors) : Number.NaN;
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
async function recordReconnect(input: {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  loginKind: InstagramLoginKind;
  reason: string;
  expectedCredentialGeneration: number;
}): Promise<{ capability: InstagramAccountCapability | null; refusal: InstagramCapabilityRefusal | null }> {
  let answer: unknown;
  try {
    answer = await input.rpc(RECONNECT_RPC, {
      p_user_id: input.userId,
      p_social_account_id: input.socialAccountId,
      p_payload: {
        login_kind: input.loginKind,
        reason: input.reason,
        expected_credential_generation: input.expectedCredentialGeneration,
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
 *
 * THE FENCE
 *
 * When the caller captured the capability state before it changed anything,
 * the write is conditioned on that capture and the live generation is never
 * read here. A writer that resumed after a newer commit is then refused by
 * the database instead of advancing the newer generation with its own stale
 * token or permission read.
 *
 * Without a capture the live generation is read here, which protects only
 * the short interval between the RPCs.
 */
async function openCapabilityRow(input: CommitInstagramCapabilityInput): Promise<{
  capability: InstagramAccountCapability | null;
  refusal: InstagramCapabilityRefusal | null;
  reconnect: boolean;
}> {
  // A captured fence that saw a row: the write is conditioned on the
  // generation the caller observed.
  if (input.baseline?.present) {
    return await reconnectCapabilityRow(input, input.baseline.credentialGeneration);
  }

  // The capture FAILED. The fence of the account is unknown, so the write is
  // refused: reading the live generation now would adopt the generation of a
  // NEWER callback that committed while this one was away.
  if (input.baseline === null) {
    return {
      capability: null,
      refusal: { code: null, reason: "read_failed" },
      reconnect: false,
    };
  }

  // Without a captured fence the live row is the fence, and it protects only
  // the short interval between the RPCs.
  if (input.baseline === undefined) {
    const { capability: current, refusal: readRefusal } = await readCapability(
      input.rpc,
      input.userId,
      input.socialAccountId,
    );
    if (readRefusal) return { capability: null, refusal: readRefusal, reconnect: false };
    if (current) return await reconnectCapabilityRow(input, current.credentialGeneration);
  }

  // The expected absence: the record may only be created while no record
  // exists.
  const created = await writeCapability(input.rpc, input.userId, input.socialAccountId, {
    login_kind: input.loginKind,
    expected_credential_generation: 0,
  });
  if (created.refusal || !created.capability) {
    return { capability: created.capability, refusal: created.refusal, reconnect: false };
  }
  const opened = await recordReconnect({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    loginKind: input.loginKind,
    reason: input.reason,
    expectedCredentialGeneration: created.capability.credentialGeneration,
  });
  return {
    capability: opened.capability ?? created.capability,
    refusal: opened.refusal,
    reconnect: false,
  };
}

/**
 * Opens the next generation of a capability row that already exists.
 */
async function reconnectCapabilityRow(
  input: CommitInstagramCapabilityInput,
  expectedCredentialGeneration: number,
): Promise<{
  capability: InstagramAccountCapability | null;
  refusal: InstagramCapabilityRefusal | null;
  reconnect: boolean;
}> {
  const reconnected = await recordReconnect({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    loginKind: input.loginKind,
    reason: input.reason,
    expectedCredentialGeneration,
  });
  return {
    capability: reconnected.capability,
    refusal: reconnected.refusal,
    reconnect: true,
  };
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
 * Rewrites the permission evidence against a generation that is already bound.
 *
 * WHY THIS EXISTS
 *
 * The credential binding replaces the credential of the account and advances
 * the credential generation. Permission evidence that was read before the
 * binding describes the credential that was replaced, so the collection fence
 * - which asks for the permission evidence of the generation that is bound now
 * - refuses the account. The evidence is therefore written again AFTER the
 * binding, against the generation the binding left behind.
 *
 * The generation is read back first. A generation that moved again in the
 * meantime means that another callback is writing the same account, and the
 * evidence of this callback is not written at all.
 */
export async function refreshPermissionEvidenceAtGeneration(input: {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  /** The generation the credential binding left behind. */
  generation: number;
  evidence: InstagramPermissionEvidence;
  now?: () => Date;
}): Promise<InstagramEvidenceRefresh> {
  const current = await readCapability(input.rpc, input.userId, input.socialAccountId);
  if (current.refusal) return { refreshed: false, refusal: current.refusal };
  if (!current.capability) {
    return { refreshed: false, refusal: { code: null, reason: "contract_unproven" } };
  }
  if (current.capability.credentialGeneration !== input.generation) {
    return { refreshed: false, refusal: { code: null, reason: "stale_generation" } };
  }

  const written = await writePermissionEvidence({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    generation: input.generation,
    evidence: input.evidence,
    stamp: evidenceStamp(current.capability, input.now ?? (() => new Date())),
  });
  if (written.refusal) return { refreshed: false, refusal: written.refusal };
  return { refreshed: true, refusal: null };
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
