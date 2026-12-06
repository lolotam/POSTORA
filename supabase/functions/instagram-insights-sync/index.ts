import { sharedMetaBudgetFetch } from "../_shared/metaSharedBudget.ts";
/**
 * The composition root of `instagram-insights-sync`.
 *
 * WHAT THIS MODULE OWNS
 *
 *   The clients, the environment and the wiring. It builds the server
 *   controlled clients, hands the handler its narrow ports and registers the
 *   route. It holds no business rule and no validation.
 *
 * WHY THERE IS NO GLOBAL CLIENT OR USER CONTEXT
 *
 *   The two owner RPCs are granted to `authenticated` and explicitly revoked
 *   from `service_role`, and they derive the owner from `auth.uid()`. The
 *   JWT request therefore reaches PostgreSQL as the CALLER. The service
 *   enqueue entry uses a separate explicit-owner RPC that shares the same
 *   implementation and checks ownership in SQL; it never changes JWT claims.
 *
 *   The user-context client is built per request, from the PUBLIC project key
 *   and the SAME bearer that was verified, so the token that was checked is
 *   the token that runs the statement. Nothing is cached between requests:
 *   there is no module-level client, no module-level token and no per-user
 *   state, so one request can never run as another request's identity.
 *
 * WHY THE SERVICE CLIENT IS SO NARROW
 *
 *   The service client is used for exactly three things: reading the two
 *   server-controlled settings, writing the intake audit row, and writing the
 *   exception-path audit of an admission refusal the accepted SQL could not
 *   audit itself. It never runs an owner RPC, and it never carries a user
 *   id: the accepted SQL has no `service_role` EXECUTE on the two owner
 *   functions. The one additional service operation is the explicit-owner
 *   enqueue RPC: the shared auth helper verifies the service credential,
 *   SQL proves target ownership, and the existing gates and throttle still
 *   apply. The service client never invokes a browser owner RPC.
 *
 * WHY THE URL COMES FROM `SUPABASE_URL`
 *
 *   This stack is self-hosted. The runtime URL is `SUPABASE_URL`; the
 *   historical project reference is not a URL and is never used as one.
 *
 * WHY THE AUDIT WRITE IS ITS OWN BOUNDED SINK
 *
 *   The shared logger enriches every record with the caller's profile,
 *   subscription and plan, which is three unbounded reads that this endpoint
 *   neither needs nor can afford inside its budget. The shared redactor is
 *   still used for the metadata. The write is bounded by the handler's
 *   reserve, it never throws, and a failed write is never reported as a
 *   stored row.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

import { authenticateCaller } from "../_shared/auth-helper.ts";
import { redactSensitive } from "../_shared/logging.ts";

import {
  createInstagramInsightsSyncHandler,
  type InstagramInsightsSyncDeps,
  type OwnerIntakeAuditEvent,
} from "./handler.ts";
import { isPlainRecord, readOwnData } from "./receipts.ts";
import { ownerHttpRpcName } from "./httpRpc.ts";
import { createOwnerCollectionStore, type UserRpcCaller } from "./store.ts";
import { bootstrapInstagramCapability } from "../_shared/instagramCapabilityLifecycle.ts";
import { InstagramGraphProvider } from "./graphProvider.ts";
import {
  InstagramDirectGraphProvider,
  resolveDirectAppId,
} from "./directGraphProvider.ts";
import {
  createOwnerCollectionServiceStore,
  type OwnerServiceReadPort,
  type OwnerServiceRpcCaller,
  type OwnerServiceWritePort,
} from "./workerStore.ts";
import {
  createOwnerDailyEnqueueStore,
} from "./dailyEnqueueStore.ts";
import type { OwnerDailyEnqueuePorts } from "./dailyEnqueue.ts";
import type { OwnerWorkerPorts } from "./worker.ts";

interface ServerEnvironment {
  readonly url: string;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
}

/**
 * Reads the server-controlled configuration.
 *
 * A missing value is a missing value: the deployment is not usable and the
 * endpoint refuses. The configuration is never printed, never logged and
 * never echoed into a response.
 */
function currentEnvironment(): ServerEnvironment | null {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!url || !anonKey || !serviceRoleKey) return null;
  return { url, anonKey, serviceRoleKey };
}

/**
 * The login kind an account row already records.
 *
 * `ig_auth_type` is the column the Meta OAuth writers set when they connect
 * an Instagram account. It says which login the account uses and nothing
 * else, so reading it back is reading a fact that is already on the record.
 */
function loginKindOf(igAuthType: unknown): "direct" | "page_linked" | null {
  if (igAuthType === "business_login") return "direct";
  if (igAuthType === "facebook_page" || igAuthType === "facebook_business") return "page_linked";
  return null;
}

/**
 * The capability bootstrap for an account that was connected before the
 * capability record existed.
 *
 * The owner enqueue refuses an owner target without a capability row with
 * `reconnect_required`, and the refusal asks the owner to reconnect. That
 * does not help: the writer that produced the gap produces it again, so the
 * owner is stuck in a loop.
 *
 * The bootstrap writes the record from what the account row already says. No
 * permission, no scope and no credential is claimed, and an account that
 * already has a record is left exactly as it is.
 */
async function bootstrapCapabilityForAccount(input: {
  environment: ServerEnvironment;
  userId: string;
  socialAccountId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const client = createClient(input.environment.url, input.environment.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data: account, error: accountError } = await client
    .from("social_accounts")
    .select("id, user_id, ig_auth_type, is_active")
    .eq("id", input.socialAccountId)
    .eq("user_id", input.userId)
    .eq("platform", "instagram")
    .maybeSingle();
  if (accountError || !account) return;
  if (account.is_active === false) return;

  const loginKind = loginKindOf(account.ig_auth_type);
  if (!loginKind) return;

  const outcome = await bootstrapInstagramCapability({
    rpc: async (name, args) =>
      await client.rpc(name, args).abortSignal(input.signal ?? AbortSignal.timeout(5_000)),
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    loginKind,
  });

  if (outcome.refusal) {
    console.error("[instagram-insights-sync] capability bootstrap refused", {
      event: "instagram_capability_bootstrap_refused",
      social_account_id: input.socialAccountId,
      code: outcome.refusal.code,
      reason: outcome.refusal.reason,
    });
  }
}

/**
 * The capability bootstrap for accounts that were connected before the
 * capability record existed.
 *
 * The daily sweep SKIPS an account whose account row has no capability
 * record, so such an account is never picked up and never synced. The
 * bootstrap writes the record from what the account row already says: the
 * login kind comes from `social_accounts.ig_auth_type`, the column the Meta
 * OAuth writers set when they connect the account. No permission, no scope
 * and no credential is claimed, and an account whose login kind the account
 * row does not state is left alone.
 */
async function bootstrapAccountsWithoutCapability(
  environment: ServerEnvironment,
  signal: AbortSignal,
): Promise<number> {
  const client = createClient(environment.url, environment.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data: accounts, error: accountsError } = await client
    .from("social_accounts")
    .select("id, user_id, ig_auth_type")
    .eq("platform", "instagram")
    .eq("is_active", true);
  if (accountsError || !accounts) return 0;

  const { data: capabilities, error: capabilitiesError } = await client
    .from("instagram_account_capabilities")
    .select("social_account_id")
    .eq("platform", "instagram");
  if (capabilitiesError || !capabilities) return 0;

  const known = new Set(capabilities.map((row) => String(row.social_account_id)));
  let created = 0;
  for (const account of accounts) {
    const socialAccountId = String(account.id);
    if (known.has(socialAccountId)) continue;
    const loginKind = loginKindOf(account.ig_auth_type);
    if (!loginKind) continue;

    const outcome = await bootstrapInstagramCapability({
      rpc: async (name, args) => await client.rpc(name, args).abortSignal(signal),
      // The owner of the account, read from the account row itself. The
      // capability write does not check the owner, so the caller has to.
      userId: String(account.user_id),
      socialAccountId,
      loginKind,
    });
    if (outcome.created) {
      created += 1;
      continue;
    }
    if (outcome.refusal) {
      console.error("[instagram-insights-sync] capability bootstrap refused", {
        event: "instagram_capability_bootstrap_refused",
        social_account_id: socialAccountId,
        code: outcome.refusal.code,
        reason: outcome.refusal.reason,
      });
    }
  }
  return created;
}

/**
 * The user-context RPC caller.
 *
 * It runs the statement as the verified caller, so PostgreSQL derives the
 * owner from `auth.uid()` and the accepted structural ownership check is the
 * authority. The public key is the apikey; the caller's own bearer is the
 * Authorization header. PostgREST takes the role from that bearer.
 */
function createUserRpcCaller(
  environment: ServerEnvironment,
  verifiedToken: string,
): UserRpcCaller {
  return async (functionName, args, signal) => {
    const client = createClient(environment.url, environment.anonKey, {
      global: {
        headers: { Authorization: `Bearer ${verifiedToken}` },
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          fetch(input, { ...init, signal }),
      },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // The raw driver envelope. Destructuring it would run accessors and
    // would turn a missing or falsy error into an own null, which is the
    // completed-call signal. The store reads own descriptors before a
    // SQLSTATE is allowed to mean anything, and it never reads the message.
    return await client.rpc(functionName, args);
  };
}

/**
 * Whether the owner enqueue refused the account because it has no usable
 * capability record.
 *
 * The statement refuses BEFORE it spends the throttle, so a retry after the
 * bootstrap is not a second request against a spent window.
 */
function isReconnectRequiredRefusal(answer: unknown): boolean {
  if (!isPlainRecord(answer)) return false;
  const error = readOwnData(answer, "error");
  const data = readOwnData(answer, "data");
  if (!error.present || error.value !== null || !data.present) return false;
  if (!isPlainRecord(data.value)) return false;
  return readOwnData(data.value, "reason_code").value === "reconnect_required";
}

/**
 * The user-context caller with the capability bootstrap in front of the owner
 * enqueue.
 *
 * The bootstrap runs ONLY when the statement refused the account for a
 * missing capability record. An account that already has one is untouched:
 * the request is not delayed by an extra read and the refusal of the
 * statement is never masked.
 */
function createBootstrappingUserRpcCaller(
  environment: ServerEnvironment,
  verifiedToken: string,
  userId: string,
): UserRpcCaller {
  const caller = createUserRpcCaller(environment, verifiedToken);
  return async (functionName, args, signal) => {
    if (functionName !== "enqueue_instagram_collection_job") {
      return await caller(functionName, args, signal);
    }
    const answer = await caller(functionName, args, signal);
    const targetId = args.p_target_id;
    if (!isReconnectRequiredRefusal(answer)) return answer;
    if (typeof targetId !== "string" || args.p_target_kind !== "owner") return answer;

    try {
      await bootstrapCapabilityForAccount({
        environment,
        userId,
        socialAccountId: targetId,
        signal,
      });
      return await caller(functionName, args, signal);
    } catch {
      // A failed repair never destroys the statement's own answer. The
      // caller still receives the refusal the database published.
      console.error("[instagram-insights-sync] capability bootstrap failed", {
        event: "instagram_capability_bootstrap_failed",
        social_account_id: targetId,
      });
      return answer;
    }
  };
}

/**
 * The server-controlled settings reader.
 *
 * It uses the service client because the two switch keys are deliberately
 * not readable by a browser session. The envelope is returned whole: a
 * missing error is not an explicit null, and no error field is read here.
 * The handler's descriptor check is what decides unavailable versus absent.
 */
function createSettingReader(environment: ServerEnvironment) {
  return async (key: string): Promise<unknown> => {
    const client = createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    return await client
      .from("app_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
  };
}

/**
 * The bounded, sanitized audit sink.
 *
 * It records the action, the stable outcome, the verified caller and the
 * validated account. It never records the bearer, the request body, the
 * driver text or a credential-bearing URL.
 */
function createAuditSink(environment: ServerEnvironment) {
  return async (event: OwnerIntakeAuditEvent): Promise<void> => {
    try {
      const client = createClient(environment.url, environment.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      const { error } = await client.from("system_logs").insert({
        level: event.status >= 500 ? "error" : event.status >= 400 ? "warn" : "info",
        category: "edge",
        source: "instagram-insights-sync",
        message: `instagram insights sync ${event.action} ${event.outcome}`,
        user_id: event.userId ?? null,
        metadata: redactSensitive({
          action: event.action,
          outcome: event.outcome,
          status: event.status,
          social_account_id: event.socialAccountId ?? null,
        }) as Record<string, unknown>,
      });

      if (error) {
        // The row was not stored. It is never reported as stored, and the
        // work that produced this outcome is never repeated because of it.
        console.warn("[instagram-insights-sync] the audit write did not succeed");
      }
    } catch {
      console.warn("[instagram-insights-sync] the audit write did not succeed");
    }
  };
}

/**
 * The service RPC caller.
 *
 * It uses the service role and it runs only the service RPCs of the durable
 * collection job substrate, whose ownership checks live in SQL. The client is
 * built per call so the caller's abort signal reaches the transport.
 */
function createServiceRpcCaller(environment: ServerEnvironment): OwnerServiceRpcCaller {
  return async (functionName, args, signal) => {
    const client = createClient(environment.url, environment.serviceRoleKey, {
      global: {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          fetch(input, { ...init, signal: signal ?? init?.signal }),
      },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // The raw driver envelope. The store reads its own descriptors before a
    // SQLSTATE is allowed to mean anything.
    return await client.rpc(ownerHttpRpcName(functionName), args);
  };
}

/**
 * The service read port.
 *
 * The table name is a closed union in the store, so no dynamic table can be
 * smuggled in, and every read is owner-scoped by its filters.
 */
function createServiceReadPort(environment: ServerEnvironment): OwnerServiceReadPort {
  return {
    async readOne(table, columns, filters) {
      const client = createClient(environment.url, environment.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      let builder = client.from(table).select(columns);
      for (const [column, value] of Object.entries(filters)) {
        builder = builder.eq(column, value);
      }
      return await builder.maybeSingle();
    },

    async readMany(table, columns, filters, idColumn, ids) {
      if (ids.length === 0) return { data: [], error: null };

      const client = createClient(environment.url, environment.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      let builder = client.from(table).select(columns);
      for (const [column, value] of Object.entries(filters)) {
        builder = builder.eq(column, value);
      }
      builder = builder.in(idColumn, [...ids]);
      return await builder;
    },
  };
}

/**
 * The service write port.
 *
 * It writes ONE kind of row: the exception-path audit of an admission
 * refusal the accepted SQL could not audit itself, because the statement
 * never reached it. A normal refusal is audited by the accepted SQL in the
 * same committed transaction and never comes through here.
 *
 * The write answers whether the row COMMITTED. A failed write is false, and
 * the worker then stops the work and reports the audit failure: a row that
 * did not commit is never reported as a stored row.
 */
function createServiceWritePort(environment: ServerEnvironment): OwnerServiceWritePort {
  return {
    async insertSystemLog(row) {
      try {
        const client = createClient(environment.url, environment.serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });

        const { error } = await client.from("system_logs").insert({
          source: row.source,
          category: row.category,
          level: row.level,
          message: row.message,
          user_id: row.userId,
          metadata: redactSensitive(row.metadata) as Record<string, unknown>,
        });

        return error === null;
      } catch {
        return false;
      }
    },
  };
}

/**
 * The administrator check.
 *
 * A failed read is NOT an administrator. The check fails closed, so an
 * unreachable database locks the service path rather than opening it.
 */
function createAdminChecker(environment: ServerEnvironment) {
  return async (userId: string): Promise<boolean> => {
    try {
      const client = createClient(environment.url, environment.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      const envelope: unknown = await client
        .from("user_roles")
        .select("role")
        .eq("user_id", userId)
        .eq("role", "admin")
        .maybeSingle();

      // The envelope is read by its own data descriptors and accessors are
      // never run. Only an explicit null error with an own `admin` row is an
      // administrator; a missing error, a missing row, another role or any
      // malformed shape fails closed.
      if (!isPlainRecord(envelope)) return false;
      const error = readOwnData(envelope, "error");
      const data = readOwnData(envelope, "data");
      if (!error.present || error.value !== null || !data.present) return false;
      if (!isPlainRecord(data.value)) return false;
      return readOwnData(data.value, "role").value === "admin";
    } catch {
      return false;
    }
  };
}

/**
 * The Graph provider.
 *
 * The version is server configuration and it is validated. The app id is
 * only used to build the shared throttle bucket key, which is a digest of
 * two non-secret values.
 */
function createGraphProvider(environment: ServerEnvironment): InstagramGraphProvider {
  return new InstagramGraphProvider({
    apiVersion: Deno.env.get("FACEBOOK_GRAPH_API_VERSION") ?? undefined,
    appId: Deno.env.get("FACEBOOK_APP_ID") ?? null,
    fetchFn: sharedMetaBudgetFetch({ rpc: createServiceRpcCaller(environment), apps: { facebook: Deno.env.get("FACEBOOK_APP_ID") } }),
  });
}

/**
 * The Instagram-login provider.
 *
 * It is a DIFFERENT adapter and not the Facebook one with another host:
 * the Instagram API with Instagram Login answers on graph.instagram.com,
 * with an Instagram User token, and it does not return the Facebook-login
 * media fields. Its version is server configuration and it is validated
 * separately, so the two logins can be pinned apart.
 *
 * Its app id is the INSTAGRAM-LOGIN app (`INSTAGRAM_APP_ID`), the same app
 * the direct-login OAuth flow exchanges its code against - never the
 * Facebook-login app, which meters a different grant. When it is not
 * configured, the adapter keeps a stable unconfigured namespace.
 */
function createDirectGraphProvider(environment: ServerEnvironment): InstagramDirectGraphProvider {
  return new InstagramDirectGraphProvider({
    apiVersion: Deno.env.get("INSTAGRAM_GRAPH_API_VERSION") ?? undefined,
    appId: resolveDirectAppId((name) => Deno.env.get(name)),
    fetchFn: sharedMetaBudgetFetch({ rpc: createServiceRpcCaller(environment), apps: { instagram: Deno.env.get("INSTAGRAM_APP_ID") } }),
  });
}

/**
 * The daily enqueue ports.
 *
 * They run the accepted service RPC of the durable daily dispatch. The
 * dispatcher enqueues and returns: it makes no provider call, reads no
 * credential and touches no provider adapter.
 */
function createDailyEnqueuePorts(environment: ServerEnvironment): OwnerDailyEnqueuePorts {
  const store = createOwnerDailyEnqueueStore(createServiceRpcCaller(environment));
  return {
    store: {
      enqueueDailyPage: async (input) => {
        // The sweep skips an account without a capability record, so the
        // record is written first. The bootstrap claims no permission and no
        // credential; it only records the login kind the account row states.
        await bootstrapAccountsWithoutCapability(environment, input.signal);
        return await store.enqueueDailyPage(input);
      },
    },
    log: (event) => {
      console.log("[instagram-insights-sync]", JSON.stringify(event));
    },
  };
}

/**
 * The service worker ports.
 *
 * The worker runs with the service role: the accepted worker RPCs are
 * service-only and they re-derive the owner from the target row.
 */
function createOwnerWorkerPorts(environment: ServerEnvironment): OwnerWorkerPorts {
  const provider = createGraphProvider(environment);
  const directProvider = createDirectGraphProvider(environment);
  const store = createOwnerCollectionServiceStore({
    rpc: createServiceRpcCaller(environment),
    reads: createServiceReadPort(environment),
    writes: createServiceWritePort(environment),
  });

  return {
    store,
    provider,
    directProvider,
    // The shared bucket follows the credential that Meta meters: the app and
    // the protected credential id. The token is never part of it.
    bucketKeyFor: async (credentialId) => await provider.bucketKey(credentialId),
    now: () => Date.now(),
    // The daily enqueue RESUME. The drain runs it BEFORE it claims, so a
    // sweep larger than one page is finished by later ticks.
    dailyEnqueue: createDailyEnqueuePorts(environment),
    log: (event) => {
      console.log("[instagram-insights-sync]", JSON.stringify(event));
    },
  };
}

const deps: InstagramInsightsSyncDeps = {
  configuration: () => (currentEnvironment() ? "ready" : "unavailable"),

  verifyClaims: async (token, signal) => {
    const environment = currentEnvironment();
    if (!environment) throw new Error("the server configuration is not usable");

    const client = createClient(environment.url, environment.anonKey, {
      global: {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          fetch(input, { ...init, signal }),
      },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // The server-verified envelope, returned whole. The token is verified by
    // the project's own signing keys, never decoded on its own. Destructuring
    // data or error would run accessors and copy inherited fields into own
    // values before the handler's descriptor check.
    return await client.auth.getClaims(token);
  },

  readSetting: async (key) => {
    const environment = currentEnvironment();
    if (!environment) throw new Error("the server configuration is not usable");
    return await createSettingReader(environment)(key);
  },

  authenticateServiceOwner: async (request, userId) => {
    const caller = await authenticateCaller(request, userId);
    return caller.isServiceRole ? caller.userId : null;
  },

  createServiceOwnerStore: (userId) => {
    const environment = currentEnvironment();
    if (!environment) throw new Error("the server configuration is not usable");
    return createOwnerCollectionStore(async (name, args, signal) => {
      if (name !== "enqueue_instagram_collection_job") throw new Error("unsupported service operation");
      const client = createClient(environment.url, environment.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      return await client.rpc("enqueue_instagram_collection_job_for_user", { p_user_id: userId, ...args }).abortSignal(signal ?? AbortSignal.timeout(5_000));
    });
  },

  createOwnerStore: (verifiedToken, userId) => {
    const environment = currentEnvironment();
    if (!environment) throw new Error("the server configuration is not usable");
    return createOwnerCollectionStore(
      createBootstrappingUserRpcCaller(environment, verifiedToken, userId),
    );
  },

  service: {
    cronSecret: () => Deno.env.get("CRON_SECRET") ?? null,
    serviceRoleKey: () => Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? null,

    isAdmin: async (userId) => {
      const environment = currentEnvironment();
      if (!environment) return false;
      return await createAdminChecker(environment)(userId);
    },

    createServiceWorker: () => {
      const environment = currentEnvironment();
      if (!environment) throw new Error("the server configuration is not usable");
      return createOwnerWorkerPorts(environment);
    },

    createDailyEnqueue: () => {
      const environment = currentEnvironment();
      if (!environment) throw new Error("the server configuration is not usable");
      return createDailyEnqueuePorts(environment);
    },
  },

  audit: async (event) => {
    const environment = currentEnvironment();
    if (!environment) return;
    await createAuditSink(environment)(event);
  },
};

const handler = createInstagramInsightsSyncHandler(deps);

Deno.serve((request: Request) => handler(request));
