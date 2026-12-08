// The bridge's get_qr_status decision tree, extracted from index.ts so the ordering
// contract is testable on its own: a durable mismatch is answered before any provider
// call, a just-detected one never reaches the history import, and only a genuinely
// open session starts one.
import { extractQr, extractState } from "./qr.ts";
import {
  mismatchStatus,
  reconcileAccountConnection,
  type ReconcileAdmin,
  type ReconcileResult,
} from "./reconcile.ts";
import type { EvolutionApi } from "../_shared/evolutionApi.ts";
import {
  createWhatsAppAccountOperationClaim,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppAccountOperationClaim,
  type WhatsAppClaimSaveRefusalReason,
} from "../_shared/whatsappAccountOperationClaim.ts";
import { logTheAccountOperationRefusal } from "../_shared/whatsappOperationRefusalLog.ts";

export interface QrStatusAccount {
  id: string;
  platform_user_id: string;
  account_metadata?: Record<string, unknown> | null;
}

export interface QrStatusInstance {
  instance_name: string;
  last_qr: string | null;
  /** The pairing row's remaining columns, kept so the history import sees the real
   * snapshot: `last_sync_at` is what stops the poll from re-importing forever. */
  social_account_id?: string;
  jwt_key?: string;
  last_sync_at?: string | null;
  sync_started_at?: string | null;
  last_sync_outcome?: Record<string, unknown> | null;
}

/**
 * A refusal the bridge must answer with a status instead of a 500.
 *
 * The poll path answers 200 for everything the scanner can act on, so a refusal
 * here means the account itself is gone.
 */
export class QrStatusError extends Error {
  constructor(message: string, public readonly status: 404 | 500) {
    super(message);
    this.name = "QrStatusError";
  }
}

export interface QrStatusDeps {
  api: {
    connect(instanceName: string): Promise<unknown>;
    connectionState(instanceName: string): Promise<unknown>;
    /** Removes an instance whose account was deleted under the poll. */
    deleteInstance(instanceName: string): Promise<unknown>;
  };
  readStoredQr(socialAccountId: string): Promise<{ found: boolean; lastQr: string | null }>;
  saveConnectionState(socialAccountId: string, state: string): Promise<void>;
  reconcile(input: {
    api: QrStatusDeps["api"];
    account: QrStatusAccount & { is_active: boolean };
    instanceName: string;
    state: string;
  }): Promise<ReconcileResult>;
  autoImport(account: QrStatusAccount, instance: QrStatusInstance): Promise<unknown> | unknown;
  /** Records an operator-visible refusal log row when activation is refused (AGENTS.md rule 4). */
  logMissingInstance?: (accountId: string) => Promise<void>;
  /** The account's operation claim. The refresh and the activation both hold it. */
  claim: WhatsAppAccountOperationClaim;
}

export interface QrStatusInput {
  account: QrStatusAccount & { is_active: boolean };
  /** `null` when the account exists but its pairing row is gone (issue #663). */
  instance: QrStatusInstance | null;
  refreshQr: boolean;
}

interface QrStatusSelect {
  eq(column: string, value: unknown): QrStatusSelect;
  maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
}

// The admin seam is the Supabase service client, spelled structurally like the other
// seams in this file so the module neither takes an explicit-any nor imports its
// callers' types.
export interface QrStatusAdmin {
  rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }>;
  from(table: string): {
    select(columns: string): QrStatusSelect;
    update(values: Record<string, unknown>): {
      eq(column: string, value: unknown): Promise<{ error: unknown }>;
    };
  };
}

type BuiltQrStatusDeps = Omit<QrStatusDeps, "autoImport">;

const MISSING_INSTANCE_LOG_TIMEOUT_MS = 250;

/**
 * The provider client is built on the first provider call, not when the request
 * starts.
 *
 * `createEvolutionApi()` reads the Evolution configuration and throws when it is
 * missing, so building it eagerly turned every database-only answer -- a missing
 * pairing row, a durable number mismatch -- into a 500. The proxy resolves the
 * client only when a method is actually reached, and the client is built once.
 */
function lazyEvolutionApi(resolve: () => EvolutionApi): EvolutionApi {
  return new Proxy({} as EvolutionApi, {
    get(_target, property) {
      // Ignore promise/serialization/symbol inspection so destructuring or
      // awaiting around deps.api never builds the Evolution client eagerly.
      if (typeof property === "symbol" || property === "then" || property === "toJSON") {
        return undefined;
      }
      return (...args: unknown[]) => {
        const api = resolve();
        const value = Reflect.get(api, property);
        if (typeof value !== "function") {
          throw new TypeError(`EvolutionApi.${String(property)} is not a function`);
        }
        return Reflect.apply(value, api, args);
      };
    },
  });
}

/** The account and its pairing row, read together. */
export interface OwnedQrAccountWithInstance {
  account: QrStatusAccount & { is_active: boolean };
  /** `null` when the account exists but its pairing row is gone (issue #663). */
  instance: QrStatusInstance | null;
}

// The account and its pairing row come from one query: `whatsapp_evolution_instances`
// is keyed by the account id, so PostgREST embeds it without a second round trip.
// Two separate reads could straddle a concurrent delete -- the account row gone,
// the pairing row gone with it -- and report a live account as merely unpaired.
const QR_STATUS_ACCOUNT_COLUMNS =
  "id, user_id, workspace_id, platform, connection_mode, platform_user_id, platform_username, is_active, account_metadata, whatsapp_evolution_instances(social_account_id, instance_name, jwt_key, last_qr, last_sync_at, sync_started_at, last_sync_outcome)";

interface QrStatusAccountRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  platform: string;
  connection_mode: string | null;
  platform_user_id: string;
  platform_username: string | null;
  is_active: boolean;
  account_metadata: Record<string, unknown> | null;
  whatsapp_evolution_instances?: unknown;
}

/** The pairing row, as the embed answers it. */
interface EmbeddedInstanceRow {
  instance_name?: string | null;
  last_qr?: string | null;
  social_account_id?: string | null;
  jwt_key?: string | null;
  last_sync_at?: string | null;
  sync_started_at?: string | null;
  last_sync_outcome?: Record<string, unknown> | null;
}

/**
 * The embedded pairing row, whatever shape PostgREST answered with.
 *
 * `null`, `undefined`, or `[]` means the account currently has no pairing row
 * (`instance_not_found`). A malformed non-empty embed or >1 row throws so data
 * corruption never silently looks like an unpaired account (AGENTS.md rule 3).
 */
function normalizeEmbeddedInstance(raw: unknown): QrStatusInstance | null {
  if (raw === null || raw === undefined) return null;
  let candidate: unknown = raw;
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    if (raw.length > 1) {
      throw new Error("Multiple Evolution instances returned for social account");
    }
    candidate = raw[0];
  }
  if (candidate === null || candidate === undefined || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Invalid Evolution instance payload");
  }
  const embedded = candidate as EmbeddedInstanceRow;
  if (typeof embedded.instance_name !== "string" || embedded.instance_name.trim().length === 0) {
    throw new Error("Invalid Evolution instance payload");
  }
  return {
    instance_name: embedded.instance_name,
    last_qr: embedded.last_qr ?? null,
    social_account_id: embedded.social_account_id ?? undefined,
    jwt_key: embedded.jwt_key ?? undefined,
    last_sync_at: embedded.last_sync_at ?? null,
    sync_started_at: embedded.sync_started_at ?? null,
    last_sync_outcome: embedded.last_sync_outcome ?? null,
  };
}

/**
 * The owner's account and its pairing row, read in one owner-scoped query.
 *
 * The `user_id` term in the query IS the tenant boundary: an account id belonging to
 * another user resolves to nothing, so no poll can name its way into someone else's
 * account. A failed read throws instead of answering as an empty account
 * (AGENTS.md rule 3), and an account that is not a Direct QR account is a 404 rather
 * than a state the scanner would poll on.
 */
export async function loadOwnedQrAccountWithInstance(
  admin: QrStatusAdmin,
  userId: string,
  socialAccountId: string,
): Promise<OwnedQrAccountWithInstance> {
  const { data, error } = await admin
    .from("social_accounts")
    .select(QR_STATUS_ACCOUNT_COLUMNS)
    .eq("id", socialAccountId)
    .eq("user_id", userId)
    .eq("platform", "whatsapp")
    .maybeSingle();
  if (error) throw error;
  const row = (data ?? null) as QrStatusAccountRow | null;
  if (!row || row.connection_mode !== "evolution_qr") {
    throw new QrStatusError("WhatsApp Direct QR account not found", 404);
  }
  const instance = normalizeEmbeddedInstance(row.whatsapp_evolution_instances);
  // The embedded pairing row is not part of the account: the decision tree and the
  // history import read the account and the pairing row as two facts.
  const { whatsapp_evolution_instances: _embedded, ...account } = row;
  return { account, instance };
}

/**
 * Records the missing-instance refusal within a short race budget so a slow
 * `system_logs` write never delays the `instance_not_found` response.
 */
async function recordMissingInstanceRefusal(
  logMissingInstance: QrStatusDeps["logMissingInstance"],
  accountId: string,
): Promise<void> {
  if (!logMissingInstance) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const logWrite = Promise.resolve()
    .then(() => logMissingInstance(accountId))
    .catch((err) => {
      console.error(
        `[whatsapp-evolution-bridge] account ${accountId}: missing-instance refusal log failed:`,
        err instanceof Error ? err.message : "unknown error",
      );
    });
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, MISSING_INSTANCE_LOG_TIMEOUT_MS);
  });
  try {
    await Promise.race([logWrite, timeout]);
    if (timedOut) {
      console.warn(
        `[whatsapp-evolution-bridge] account ${accountId}: missing-instance refusal log exceeded ${MISSING_INSTANCE_LOG_TIMEOUT_MS}ms`,
      );
      const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } })
        .EdgeRuntime;
      if (typeof edgeRuntime?.waitUntil === "function") {
        edgeRuntime.waitUntil(logWrite);
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Removes an Evolution instance whose account was deleted under the poll.
 *
 * Nothing manages the instance any more, so a failed removal is logged, never
 * raised: the account itself is the fact the caller needs. */
async function deleteInstanceBestEffort(
  deps: QrStatusDeps,
  accountId: string,
  instanceName: string,
): Promise<void> {
  try {
    await deps.api.deleteInstance(instanceName);
  } catch {
    console.error(`[whatsapp-evolution-bridge] account ${accountId}: the orphaned Evolution instance could not be removed`);
  }
}

// Everything the poller's decision tree needs that the admin client and the caller's
// user id can construct; index.ts adds only the background autoImport wiring. Every
// write goes through a SECURITY DEFINER RPC scoped by ctx.userId, so a guessed account
// id cannot store a state or QR into another user's instance even though this module
// runs under the service role.
export function buildQrStatusDeps(
  admin: QrStatusAdmin,
  ctx: { userId: string },
  apiOrFactory: EvolutionApi | (() => EvolutionApi),
): BuiltQrStatusDeps {
  // The client is built once, on the first provider call. A caller that only reads
  // the database -- a missing pairing row, a durable number mismatch -- must never
  // depend on the Evolution configuration being present.
  let cachedApi: EvolutionApi | undefined;
  const getApi = (): EvolutionApi =>
    (cachedApi ??= typeof apiOrFactory === "function" ? apiOrFactory() : apiOrFactory);
  const api = lazyEvolutionApi(getApi);
  // One claim for the whole request: the refresh and the activation of the same
  // account must not both hold one.
  const claim = createWhatsAppAccountOperationClaim(admin, {
    scope: {
      userId: ctx.userId,
      workspaceId: null,
      holderUserId: ctx.userId,
      holderSource: "whatsapp-evolution-bridge",
    },
  });
  return {
    api,
    claim,
    readStoredQr: async (socialAccountId) => {
      // Join social_accounts so the read stays owner- and platform-scoped under service role.
      const { data, error } = await admin
        .from("whatsapp_evolution_instances")
        .select("last_qr, social_accounts!inner(user_id, platform)")
        .eq("social_account_id", socialAccountId)
        .eq("social_accounts.user_id", ctx.userId)
        .eq("social_accounts.platform", "whatsapp")
        .maybeSingle();
      if (error) throw error;
      if (!data) return { found: false, lastQr: null };
      const row = data as { last_qr?: string | null };
      return { found: true, lastQr: row.last_qr ?? null };
    },
    saveConnectionState: async (socialAccountId, state) => {
      const { data, error } = await admin.rpc("save_owned_evolution_state", {
        p_account_id: socialAccountId,
        p_user_id: ctx.userId,
        p_state: state,
      });
      if (error) throw error;
      // The RPC returns false when the tenant-scoped update matched nothing: treating
      // that as success would report a state this request never actually stored.
      if (data === false) throw new Error("instance not found for owner");
    },
    reconcile: ({ account, instanceName, state }) =>
      reconcileAccountConnection({
        // The reconciler is typed against the Supabase client, whose query builder no
        // structural fake can match. The admin seam here is that same client in
        // production, so the narrowing happens once, at this boundary.
        admin: admin as unknown as ReconcileAdmin,
        api,
        account,
        instanceName,
        state,
        userId: ctx.userId,
        claim,
      }),
    logMissingInstance: (accountId) =>
      logTheAccountOperationRefusal(admin, "whatsapp-evolution-bridge", {
        accountId,
        operation: "pairing",
        reason: "instance_not_found",
        actorId: ctx.userId,
      }),
  };
}

/**
 * Where the code in an answer came from.
 *
 * `stored` is the code already in the pairing row, which nobody can scan any more once
 * the provider has moved on. `issued` is the code `connect()` returned for this request:
 * it is the only one the owner can scan, whether or not the fenced save could store it.
 */
type QrSource = "stored" | "issued";

export type QrStatusResult =
  | NonNullable<ReturnType<typeof mismatchStatus>>
  | {
      success: true;
      social_account_id: string;
      qr: string | null;
      state: string | null;
      qr_refresh_skipped?: boolean;
      qr_source?: QrSource;
      qr_stored?: string | null;
    };

interface RefreshedQr {
  qr: string | null;
  skipped: boolean;
  source: QrSource;
  storedQr?: string | null;
  refusalReason?: WhatsAppClaimSaveRefusalReason;
}

/** The refresh: a fresh QR from the provider, written through the fenced save.
 *
 * The stored QR is returned when the refresh could not take the claim, and the
 * caller learns it through `skipped`: the scanner polls every two seconds and
 * must never see an error for losing a race it did not start.
 *
 * `skipped` alone does not say which of the two codes the answer carries, and the
 * scanner used to guess by comparing the code with the stored one — a guess that is
 * wrong when it has no stored code to compare against. `source` states it. */
async function refreshTheStoredQr(
  deps: QrStatusDeps,
  account: QrStatusAccount,
  instance: QrStatusInstance,
): Promise<RefreshedQr> {
  const acquired = await deps.claim.acquire({
    accountId: account.id,
    operation: "pairing",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
  });
  if (!acquired.ok) {
    if (acquired.reason === "claim_held") {
      console.log(
        `[whatsapp-evolution-bridge] account ${account.id}: the QR refresh was skipped, another operation holds the claim`,
      );
      return { qr: instance.last_qr, skipped: true, source: "stored" };
    }
    if (acquired.reason === "account_not_found") {
      throw new QrStatusError("WhatsApp Direct QR account not found", 404);
    }
    console.error("[whatsapp-evolution-bridge] the QR refresh claim request was refused as invalid");
    throw new QrStatusError("The QR refresh could not be started", 500);
  }
  const handle = acquired.handle;
  try {
    // Re-read after acquiring the claim so qr_stored captures any write that landed
    // between loading the request's initial snapshot and locking the account.
    const current = await deps.readStoredQr(account.id);
    const storedQr = current.found ? current.lastQr : (instance.last_qr ?? null);
    deps.claim.beforeProviderCall(handle);
    const qr = extractQr(await deps.api.connect(instance.instance_name));
    // The fenced save: it writes the QR only while this request still holds
    // the claim, and it releases the claim in the same transaction.
    const saved = await deps.claim.savePairing(handle, qr, null);
    if (saved.ok) return { qr, skipped: false, source: "issued", storedQr };
    if (saved.reason === "account_not_found") {
      // The row was deleted during this request, so the instance is orphaned.
      await deleteInstanceBestEffort(deps, account.id, instance.instance_name);
      throw new QrStatusError("WhatsApp Direct QR account not found", 404);
    }
    // Another operation owns the account, or the pairing row is gone: the
    // refresh did not store a QR, and the next poll tries again. The FRESH QR
    // is returned: it is the code the provider issued, and it is the only one
    // the owner can scan. Preserve the refusal reason so callers can skip
    // follow-up instance writes when the pairing row is absent.
    console.error(
      `[whatsapp-evolution-bridge] account ${account.id}: the QR refresh was not stored (${saved.reason})`,
    );
    return { qr, skipped: true, source: "issued", storedQr, refusalReason: saved.reason };
  } finally {
    await deps.claim.release(handle);
  }
}

export async function getQrStatusResult(
  deps: QrStatusDeps,
  input: QrStatusInput,
): Promise<QrStatusResult> {
  const { account, instance } = input;
  // Issue #663: the owner's account exists but its pairing row was removed before
  // this request could read it. No provider call is possible without an instance
  // name, and reconnect_qr refuses the same account (reconnect.ts answers
  // reconnect_unavailable), so restarting setup is the only action that works.
  // That is why this is answered before a durable number_mismatch, whose card
  // offers a reconnect.
  if (!instance) {
    await recordMissingInstanceRefusal(deps.logMissingInstance, account.id);
    return {
      success: true,
      social_account_id: account.id,
      qr: null,
      state: "instance_not_found",
    };
  }
  // A durable mismatch from an earlier refusal is answered before any provider call:
  // the session was already logged out, so polling would only see a closed instance
  // and could never clear the flag that must reach the owner.
  const durable = mismatchStatus(account);
  if (durable) return durable;

  const refreshed = input.refreshQr
    ? await refreshTheStoredQr(deps, account, instance)
    : null;
  const qr = refreshed ? refreshed.qr : instance.last_qr;
  const missingInstanceRow = refreshed?.refusalReason === "instance_not_found";
  // The flags travel with the answer: the scanner keeps its own countdown. `qr_source`
  // is what tells the two skipped answers apart, so the scanner never has to guess
  // which code it is holding. When an issued code was not stored, `qr_stored` carries
  // the post-claim, pre-issuance stored QR snapshot so the scanner distinguishes a
  // confirmed null baseline from a newer stored code. A refresh that stored its code
  // answers without any skip flags, exactly as before.
  const refreshFlag: {
    qr_refresh_skipped?: boolean;
    qr_source?: QrSource;
    qr_stored?: string | null;
  } = refreshed?.skipped === true
    ? {
        qr_refresh_skipped: true,
        qr_source: refreshed.source,
        ...(refreshed.source === "issued" ? { qr_stored: refreshed.storedQr ?? null } : {}),
      }
    : {};
  const state = extractState(await deps.api.connectionState(instance.instance_name));
  if (missingInstanceRow && state?.toLowerCase() === "open") {
    // Without a pairing instance row, an open session cannot be activated or synced safely;
    // refuse activation, write a refusal log row (AGENTS.md rule 4), and return an explicit
    // status so the scanner stops waiting immediately instead of polling until 404.
    await recordMissingInstanceRefusal(deps.logMissingInstance, account.id);
    return {
      success: true,
      social_account_id: account.id,
      qr,
      state: "instance_not_found",
      ...refreshFlag,
    };
  }
  if (state) {
    // The reconciler deactivates the account when the remote session closed; it must
    // run before the observed state is persisted, so a failed reconcile never stores a
    // state this request could not actually verify.
    const result = await deps.reconcile({ api: deps.api, account, instanceName: instance.instance_name, state });
    // Reconciliation may have just replaced the provisional owner id, and conversation
    // ids are built from it, so the sweep uses the value the reconciler returns rather
    // than the one loaded at the top of this request.
    if (result.skipped === "account_not_found") {
      // The account is gone: the poll answers 404 rather than reporting a
      // number that no longer exists as still connecting.
      throw new QrStatusError("WhatsApp Direct QR account not found", 404);
    }
    if (result.skipped) {
      // The activation was skipped, so no state is stored and no history import
      // starts: the session belongs to an operation that is replacing it.
      return {
        success: true,
        social_account_id: account.id,
        qr,
        state: "connecting",
        ...refreshFlag,
      };
    }
    if (result.mismatch) {
      // On a mismatch the scoped flag RPC already stored 'number_mismatch' on the
      // instance, so saving the observed provider state here would overwrite the very
      // flag that must reach the owner. This request's account snapshot predates that
      // flag, so the payload shape is rebuilt from it instead.
      const mismatch = mismatchStatus({
        ...account,
        account_metadata: { ...account.account_metadata, number_mismatch: true },
      });
      if (mismatch) return mismatch;
    }
    if (!missingInstanceRow) {
      await deps.saveConnectionState(account.id, state);
    }
    if (state.toLowerCase() === "open") {
      await deps.autoImport({ ...account, platform_user_id: result.ownerNumber }, instance);
    }
  }
  return {
    success: true,
    social_account_id: account.id,
    qr,
    state,
    ...refreshFlag,
  };
}

/**
 * The whole poll: the owner's account and its pairing row, then the decision tree.
 *
 * The account and the pairing row are read together, so a delete that lands between
 * two reads cannot turn a deleted account into an "unpaired account" answer.
 */
export async function runGetQrStatus(
  admin: QrStatusAdmin,
  deps: QrStatusDeps,
  input: { userId: string; socialAccountId: string; refreshQr: boolean },
): Promise<QrStatusResult> {
  const { account, instance } = await loadOwnedQrAccountWithInstance(
    admin,
    input.userId,
    input.socialAccountId,
  );
  return await getQrStatusResult(deps, { account, instance, refreshQr: input.refreshQr });
}
