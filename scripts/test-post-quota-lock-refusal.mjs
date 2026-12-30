#!/usr/bin/env node
/**
 * Transport proof for #760: verifies whether a PostgREST 12.2.11 caller sees
 * POST_QUOTA_LOCK_UNAVAILABLE as a single HTTP 409/PT409 conflict or whether
 * PostgREST retries the 40001 transaction in a loop.
 *
 * Uses only Node 22 built-ins. Never creates or drops databases.
 * Run `--selftest` to verify pure helpers without Docker.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const REQUIRED_ENV = [
  "PROOF_REST_URL",
  "PROOF_JWT_SECRET",
  "PROOF_PG_CONTAINER",
  "PROOF_DB_NAME",
  "PROOF_EXPECT",
];
const VALID_EXPECT = new Set(["retry", "conflict"]);
const PROD_PREFIX = "postorasupabase-supabase-j8axyh";
const REQUIRED_CONTAINER_LABEL = "postora.task";
const REQUIRED_CONTAINER_LABEL_VALUE = "postora-transport-proof";
const ISOLATED_DB_NAME = "website_setup_test";
const ATTEMPT_SEQ = "public.post_quota_proof_attempts";
const PRE_REQUEST_FN = "public.post_quota_proof_pre_request";
const LOCK_TOKEN = "POST_QUOTA_LOCK_UNAVAILABLE";
const LOCK_PREFIX = `${LOCK_TOKEN}:`;
const EXPECTED_CONFLICT_STATUS = 409;
const EXPECTED_CONFLICT_CODE = "PT409";
const CONFLICT_QUIET_MS = 5000;
const RETRY_QUIET_MS = 2000;
const RETRY_QUIET_MAX_WAIT_MS = 15000;
const DRAIN_QUIET_MS = 1000;
const DRAIN_MAX_WAIT_MS = 15000;

function base64Url(input) {
  return Buffer.from(input).toString("base64url");
}

/**
 * Signs an HS256 JWT for the PostgREST `service_role`.
 */
export function signServiceRoleJwt(secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("JWT secret must be a non-empty string");
  }
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      role: "service_role",
      iss: "postora-transport-proof",
      iat: nowSeconds,
      exp: nowSeconds + 600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

export function isProdLike(name) {
  const lower = String(name).toLowerCase();
  return lower.includes("prod") || lower.includes("live") || lower.includes("primary");
}

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

const ADMISSION_RESERVATIONS_SIG = "public.posts_admit_reservations()";
const ADMISSION_RETRY_SIG = "public.post_admit_retry_targets(uuid,uuid,uuid[])";
const HISTORICAL_MIGRATION_REL = "supabase/migrations/20261219185000_post_quota_reservation_races_731.sql";
const HISTORICAL_MIGRATION_SHA256 = "5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145";
const HISTORICAL_PROOF_DB_NAME = "post_quota_proof_harness";
function validateTargetEnv(env) {
  const dockerKeys = Object.keys(env).filter((k) => k.startsWith("DOCKER_") && String(env[k] ?? "").trim() !== "");
  if (dockerKeys.length > 0) {
    throw new Error(`Refusing: DOCKER_* environment variables are set (${dockerKeys.sort().join(", ")})`);
  }
  const composeKeys = Object.keys(env).filter((k) => k.startsWith("COMPOSE_") && String(env[k] ?? "").trim() !== "");
  if (composeKeys.length > 0) {
    throw new Error(`Refusing: COMPOSE_* environment variables are set (${composeKeys.sort().join(", ")})`);
  }

  for (const key of ["PROOF_PG_CONTAINER", "PROOF_DB_NAME"]) {
    if (!env[key] || String(env[key]).trim() === "") {
      throw new Error(`Refusing: missing required environment variable ${key}`);
    }
  }

  const container = String(env.PROOF_PG_CONTAINER).trim();
  if (container.startsWith(PROD_PREFIX)) {
    throw new Error(`Refusing: container name '${container}' starts with production prefix '${PROD_PREFIX}'`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
    throw new Error(`Refusing: container name '${container}' is not a valid plain container name`);
  }

  const dbName = String(env.PROOF_DB_NAME).trim();
  if (dbName.startsWith(PROD_PREFIX)) {
    throw new Error(`Refusing: database name '${dbName}' starts with production prefix '${PROD_PREFIX}'`);
  }
  if (!/^[a-z][a-z0-9_]*_harness$/.test(dbName)) {
    throw new Error(
      `Refusing: PROOF_DB_NAME='${dbName}' does not match the disposable naming contract (^[a-z][a-z0-9_]*_harness$)`,
    );
  }
  if (isProdLike(dbName)) {
    throw new Error(`Refusing: PROOF_DB_NAME='${dbName}' looks production-like`);
  }
  if (dbName === ISOLATED_DB_NAME) {
    throw new Error(`Refusing: PROOF_DB_NAME='${dbName}' is reserved for the isolated SQL suite`);
  }

  const psqlUser = env.PROOF_PSQL_USER ? String(env.PROOF_PSQL_USER).trim() : "supabase_admin";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(psqlUser)) {
    throw new Error(`Refusing: PROOF_PSQL_USER '${psqlUser}' is not a valid identifier`);
  }

  return { container, dbName, psqlUser };
}

/**
 * Validates environment strictly before any Docker, SQL, or HTTP call.
 * Throws an Error describing the refusal (caller exits 2).
 */
export function validateEnv(env) {
  const { container, dbName, psqlUser } = validateTargetEnv(env);

  for (const key of REQUIRED_ENV) {
    if (!env[key] || String(env[key]).trim() === "") {
      throw new Error(`Refusing: missing required environment variable ${key}`);
    }
  }

  const expect = String(env.PROOF_EXPECT).trim();
  if (!VALID_EXPECT.has(expect)) {
    throw new Error(`Refusing: PROOF_EXPECT must be 'retry' or 'conflict', got '${expect}'`);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(String(env.PROOF_REST_URL).trim());
  } catch {
    throw new Error(`Refusing: PROOF_REST_URL is not a valid URL`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Refusing: PROOF_REST_URL must use http or https protocol`);
  }
  if (!isLoopbackHost(parsedUrl.hostname)) {
    throw new Error(`Refusing: PROOF_REST_URL must target loopback (got '${parsedUrl.hostname}')`);
  }

  const holdSeconds = env.PROOF_HOLD_SECONDS ? Number(env.PROOF_HOLD_SECONDS) : 40;
  if (!Number.isFinite(holdSeconds) || holdSeconds < 5 || holdSeconds > 300) {
    throw new Error(`Refusing: PROOF_HOLD_SECONDS must be between 5 and 300 (got '${env.PROOF_HOLD_SECONDS}')`);
  }

  const deadlineMs = env.PROOF_DEADLINE_MS ? Number(env.PROOF_DEADLINE_MS) : 12000;
  if (!Number.isFinite(deadlineMs) || deadlineMs < 1000 || deadlineMs > 120000) {
    throw new Error(`Refusing: PROOF_DEADLINE_MS must be between 1000 and 120000 (got '${env.PROOF_DEADLINE_MS}')`);
  }

  return {
    restUrl: parsedUrl.origin,
    jwtSecret: String(env.PROOF_JWT_SECRET),
    container,
    dbName,
    expect,
    holdSeconds: Math.trunc(holdSeconds),
    deadlineMs: Math.trunc(deadlineMs),
    psqlUser,
    postgrestImageId: env.PROOF_POSTGREST_IMAGE_ID ? String(env.PROOF_POSTGREST_IMAGE_ID).trim() : null,
  };
}

export function buildRpcUrl(restUrl, rpcName) {
  return `${restUrl}/rpc/${encodeURIComponent(rpcName)}`;
}

export function buildDirectInsertUrl(restUrl) {
  return `${restUrl}/posts`;
}

/**
 * Body of a direct growing INSERT into public.posts as service_role.
 * status='pending' with no scheduled_at makes posts_compute_reservation set
 * reservation_at = now() (Rule 4), so posts_admit_reservations takes the quota lock.
 */
export function buildDirectInsertBody(ids) {
  return {
    user_id: ids.userId,
    caption: "transport proof direct insert",
    platforms: ["tiktok"],
    media_file_ids: [ids.originalMediaId],
    status: "pending",
    metadata: { selected_account_ids: [ids.retryAccountId] },
  };
}

/**
 * Derives expected wire behavior from per-function ERRCODE counts (with `--`
 * comments stripped). The #731 migration fixes two raises in
 * posts_admit_reservations and one in post_admit_retry_targets.
 */
export function deriveExpectedFromFunctionCounts(rows) {
  const bySig = new Map(Array.isArray(rows) ? rows.map((r) => [r?.signature, r]) : []);
  const res = bySig.get(ADMISSION_RESERVATIONS_SIG);
  const retry = bySig.get(ADMISSION_RETRY_SIG);
  const fmt = (sig, r) =>
    !r || r.exists !== true ? `${sig}=missing` : `${sig}=PT409:${r.pt409}|40001:${r.sql40001}`;
  const detail = `${fmt(ADMISSION_RESERVATIONS_SIG, res)}, ${fmt(ADMISSION_RETRY_SIG, retry)}`;

  if (
    res?.exists === true &&
    retry?.exists === true &&
    res.pt409 === 2 &&
    res.sql40001 === 0 &&
    retry.pt409 === 1 &&
    retry.sql40001 === 0
  ) {
    return "conflict";
  }
  if (
    res?.exists === true &&
    retry?.exists === true &&
    res.pt409 === 0 &&
    res.sql40001 === 2 &&
    retry.pt409 === 0 &&
    retry.sql40001 === 1
  ) {
    return "retry";
  }
  throw new Error(
    `Unexpected admission ERRCODE counts (${detail}); expected 2|0 and 1|0 (conflict) or 0|2 and 0|1 (retry)`,
  );
}

/**
 * Throws if draining an aborted probe did not succeed so no later probe runs.
 */
export function assertDrainSucceeded(drain, afterRpc) {
  if (!drain || drain.drained !== true) {
    throw new Error(
      `Drain failed after ${afterRpc}: drained=${drain?.drained}, rounds=${drain?.rounds ?? 0}, remainingInTx=${drain?.remainingInTx ?? "unknown"}, waitedMs=${drain?.waitedMs ?? 0}`,
    );
  }
}

/**
 * Pure step function for draining aborted PostgREST backends.
 * 'drained' only when the sequence is unchanged, no active authenticator
 * transaction remains and the quiet window elapsed. Otherwise the deadline
 * wins over a reset, then 'reset' if the sequence moved, else 'wait'.
 * lastChangeAtMs moves to nowMs after a reset or after another termination of
 * a still-active transaction, so a lingering backend restarts the full quiet
 * window.
 */
export function evaluateDrainStep({
  currentSeq,
  lastSeq,
  activeTxCount,
  nowMs,
  lastChangeAtMs,
  quietMs,
  startMs,
  maxWaitMs,
}) {
  const seqMoved = currentSeq !== lastSeq;
  let decision;
  if (!seqMoved && activeTxCount === 0 && nowMs - lastChangeAtMs >= quietMs) {
    decision = "drained";
  } else if (nowMs - startMs >= maxWaitMs) {
    decision = "timeout";
  } else if (seqMoved) {
    decision = "reset";
  } else {
    decision = "wait";
  }
  const restartedQuietWindow = decision === "reset" || (decision === "wait" && activeTxCount > 0);
  return {
    decision,
    lastChangeAtMs: restartedQuietWindow ? nowMs : lastChangeAtMs,
  };
}

/**
 * Pure decision function for draining aborted PostgREST backends.
 * Returns 'reset' if the sequence moved, 'drained' if quiet for quietMs with no
 * active authenticator transaction, 'timeout' if maxWaitMs elapsed, else 'wait'.
 */
export function evaluateDrainWait(input) {
  return evaluateDrainStep(input).decision;
}

/**
 * The body of the attempt-counter calibration: the RPC under test, called for
 * a post that does not exist. It is refused at once, takes no quota lock, and
 * costs one transaction attempt.
 */
export function buildCalibrationBody(missingPostId, missingUserId) {
  return {
    p_post_id: missingPostId,
    p_user_id: missingUserId,
    p_account_ids: [],
  };
}

export function formatReceiptLine(type, data = {}) {
  const payload = {
    type,
    at: new Date().toISOString(),
    ...data,
  };
  return `PROOF ${JSON.stringify(payload)}`;
}

export function formatResultLine(observed, expected) {
  return `PROOF RESULT ${observed} ${expected}`;
}

function isConflictResponse(r) {
  return (
    r.status === EXPECTED_CONFLICT_STATUS &&
    r.code === EXPECTED_CONFLICT_CODE &&
    typeof r.message === "string" &&
    r.message.startsWith(LOCK_PREFIX) &&
    r.seqDelta === 1 &&
    r.answeredBeforeHolderEnded === true &&
    r.aborted === false &&
    r.sawHolderBlocking === true
  );
}

function isRetryResponse(r) {
  return typeof r.seqDelta === "number" && r.seqDelta >= 2 && r.sawHolderBlocking === true;
}

/**
 * Classifies the observed wire behavior into 'conflict', 'retry', or 'inconclusive'.
 */
export function classifyOutcome({ requests, afterChecks, freshChecks }) {
  const hasRequests = Array.isArray(requests) && requests.length > 0;
  const lastHeldSeqAfter = hasRequests ? requests[requests.length - 1].seqAfter : null;
  const allConflict =
    hasRequests &&
    requests.every(isConflictResponse) &&
    afterChecks?.quietForFullWindow === true &&
    afterChecks?.finalSeq === lastHeldSeqAfter &&
    afterChecks?.postStatus === "failed" &&
    afterChecks?.pendingResultCount === 0 &&
    afterChecks?.failedResultCount >= 1 &&
    afterChecks?.retryAdditionsCount === 0 &&
    afterChecks?.extraPostCount === 0 &&
    Array.isArray(afterChecks?.refusals) &&
    afterChecks.refusals.length === 0 &&
    Array.isArray(freshChecks) &&
    freshChecks.length === requests.length &&
    freshChecks.every((f) => f.ok === true && f.seqDelta === 1);

  if (allConflict) {
    return {
      observed: "conflict",
      reason: "all held probes returned 409/PT409 once with blocking proven and post-release checks passed",
    };
  }

  const allRetried = hasRequests && requests.every(isRetryResponse);
  if (allRetried) {
    return {
      observed: "retry",
      reason: "every held probe caused multiple transaction attempts (seqDelta >= 2) with blocking proven",
    };
  }

  const sawTimeout = Array.isArray(requests) && requests.some((r) => r.aborted === true);
  if (sawTimeout) {
    return {
      observed: "inconclusive",
      reason: "request timed out/aborted without every probe proving seqDelta >= 2 and holder blocking; timeout alone is inconclusive",
    };
  }

  return { observed: "inconclusive", reason: "observed behavior matched neither conflict nor multi-attempt retry" };
}

function emit(type, data = {}) {
  console.log(formatReceiptLine(type, data));
}

function dockerExec(args, { input } = {}) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  });
}

function assertContainerLabel(container) {
  let label;
  try {
    label = dockerExec([
      "inspect",
      "-f",
      `{{index .Config.Labels "${REQUIRED_CONTAINER_LABEL}"}}`,
      container,
    ]).trim();
  } catch (error) {
    throw new Error(`Refusing: could not inspect container '${container}': ${error.message.split("\n")[0]}`);
  }
  if (label !== REQUIRED_CONTAINER_LABEL_VALUE) {
    throw new Error(
      `Refusing: container '${container}' label ${REQUIRED_CONTAINER_LABEL}='${label || "<missing>"}', expected '${REQUIRED_CONTAINER_LABEL_VALUE}'`,
    );
  }
}

function psql(config, sql, { tuplesOnly = true, pgOptions = null } = {}) {
  const args = ["exec", "-i"];
  if (pgOptions) {
    args.push("-e", `PGOPTIONS=${pgOptions}`);
  }
  args.push(
    config.container,
    "psql",
    "-U",
    config.psqlUser,
    "-d",
    config.dbName,
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
  );
  if (tuplesOnly) {
    args.push("-A", "-t");
  }
  return dockerExec(args, { input: sql }).trim();
}

function readAttemptSeq(config) {
  const raw = psql(
    config,
    `SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM ${ATTEMPT_SEQ};`,
  );
  const val = Number(raw);
  if (!Number.isFinite(val)) {
    throw new Error(`Failed to read attempt sequence ${ATTEMPT_SEQ}: got '${raw}'`);
  }
  return val;
}

function checkPreconditions(config) {
  const checkSql = `
    SELECT json_build_object(
      'post_admit_retry_targets_exists', to_regprocedure('public.post_admit_retry_targets(uuid,uuid,uuid[])') IS NOT NULL,
      'post_admit_retry_targets_has_token', COALESCE(
        pg_get_functiondef(to_regprocedure('public.post_admit_retry_targets(uuid,uuid,uuid[])')) LIKE '%${LOCK_TOKEN}%',
        false
      ),
      'posts_admit_reservations_exists', to_regprocedure('public.posts_admit_reservations()') IS NOT NULL,
      'posts_admit_reservations_has_token', COALESCE(
        pg_get_functiondef(to_regprocedure('public.posts_admit_reservations()')) LIKE '%${LOCK_TOKEN}%',
        false
      ),
      'request_post_retry_exists', to_regprocedure('public.request_post_retry(uuid,uuid,uuid[])') IS NOT NULL,
      'request_post_retry_with_media_exists', to_regprocedure('public.request_post_retry_with_media(uuid,uuid,uuid[],uuid[])') IS NOT NULL,
      'attempt_seq_exists', to_regclass('${ATTEMPT_SEQ}') IS NOT NULL,
      'pre_request_fn_exists', to_regprocedure('${PRE_REQUEST_FN}()') IS NOT NULL
    )::text;
  `;
  const result = JSON.parse(psql(config, checkSql));
  emit("preconditions", result);
  const missing = Object.entries(result)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`Precondition check failed; missing/invalid: ${missing.join(", ")}`);
  }
}

function sqlLit(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * One failed TikTok post of the fixture user, with its one failed result. The
 * post names its one TikTok destination, so the second account of the user
 * stays a new destination and a retry onto it takes the quota row.
 */
function failedPostRows(ids, postId, platformPostId) {
  return `
    INSERT INTO public.posts (id, user_id, caption, platforms, media_file_ids, status, reservation_rule_version, tiktok_reserved_account_ids, metadata)
    VALUES (
      ${sqlLit(postId)},
      ${sqlLit(ids.userId)},
      'transport proof fixture',
      ARRAY['tiktok'],
      ARRAY[${sqlLit(ids.originalMediaId)}::uuid],
      'failed',
      1,
      ARRAY[]::uuid[],
      ${sqlLit(JSON.stringify({ selected_account_ids: [ids.accountId] }))}::jsonb
    );

    INSERT INTO public.platform_posts (id, post_id, social_account_id, platform, status, error_message)
    VALUES (
      ${sqlLit(platformPostId)},
      ${sqlLit(postId)},
      ${sqlLit(ids.accountId)},
      'tiktok',
      'failed',
      'fixture initial failure'
    );`;
}

function setupFixture(config, ids) {
  const priorRaw = psql(
    config,
    `SELECT json_build_object(
      'post_quota_rollout', (SELECT value FROM public.app_settings WHERE key = 'post_quota_rollout'),
      'tiktok_daily_post_cap', (SELECT value FROM public.app_settings WHERE key = 'tiktok_daily_post_cap')
    )::text;`,
  );
  const priorSettings = JSON.parse(priorRaw);

  const setupSql = `
    UPDATE public.app_settings
       SET value = '{"mode":"reservation","public_guard":true}'::jsonb
     WHERE key = 'post_quota_rollout';
    UPDATE public.app_settings
       SET value = '{"enabled":false,"limit":10}'::jsonb
     WHERE key = 'tiktok_daily_post_cap';

    INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
    VALUES (${sqlLit(ids.userId)}, ${sqlLit(`proof-${ids.userId}@example.invalid`)}, 'authenticated', 'authenticated', now(), now());

    INSERT INTO public.profiles (id, email, full_name, preferred_timezone)
    VALUES (${sqlLit(ids.userId)}, ${sqlLit(`proof-${ids.userId}@example.invalid`)}, 'Transport Proof Fixture', 'UTC')
    ON CONFLICT (id) DO UPDATE SET preferred_timezone = 'UTC';

    INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
    VALUES (${sqlLit(ids.userId)}, 10, -1, -1)
    ON CONFLICT (user_id) DO UPDATE
      SET max_posts_per_day = 10, max_posts_per_month = -1, max_media_uploads_per_day = -1;

    INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
    VALUES (${sqlLit(ids.accountId)}, ${sqlLit(ids.userId)}, 'tiktok', ${sqlLit(`tt-proof-${ids.accountId}`)}, 'proof_tiktok', 'fixture-token', true);

    -- The destination of the retry. It has no platform_posts row, so the
    -- admission reads it as a NEW destination of the user, which is what
    -- takes the quota row. A retry onto the original destination takes no
    -- lock: the third CI run answered it with 200 in one attempt while the
    -- row was held.
    INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
    VALUES (${sqlLit(ids.retryAccountId)}, ${sqlLit(ids.userId)}, 'tiktok', ${sqlLit(`tt-proof-${ids.retryAccountId}`)}, 'proof_tiktok_retry', 'fixture-token', true);

    INSERT INTO public.media_files (id, user_id, file_path, file_type, mime_type)
    VALUES
      (${sqlLit(ids.originalMediaId)}, ${sqlLit(ids.userId)}, ${sqlLit(`proof/${ids.originalMediaId}.jpg`)}, 'image', 'image/jpeg'),
      (${sqlLit(ids.replacementMediaId)}, ${sqlLit(ids.userId)}, ${sqlLit(`proof/${ids.replacementMediaId}.jpg`)}, 'image', 'image/jpeg');

    -- The post names its one TikTok destination in metadata.selected_account_ids.
    -- The compute trigger of the insert stores that account as the TikTok
    -- target of the row, whatever the two columns below hold, and it sets the
    -- rule version to 2. The fifth CI run stored BOTH accounts when the post
    -- named none: the second account then counted as an original destination,
    -- and the retry took no quota lock.
    ${failedPostRows(ids, ids.postId, ids.platformPostId)}

    ${failedPostRows(ids, ids.secondPostId, ids.secondPlatformPostId)}
  `;
  psql(config, setupSql);
  return priorSettings;
}


function cleanupFixture(config, ids, priorSettings) {
  const statements = [
    `DELETE FROM public.post_tiktok_retry_additions WHERE post_id IN (SELECT id FROM public.posts WHERE user_id = ${sqlLit(ids.userId)});`,
    `DELETE FROM public.platform_posts WHERE post_id IN (SELECT id FROM public.posts WHERE user_id = ${sqlLit(ids.userId)});`,
    `DELETE FROM public.posts WHERE user_id = ${sqlLit(ids.userId)};`,
    `DELETE FROM public.media_files WHERE id IN (${sqlLit(ids.originalMediaId)}, ${sqlLit(ids.replacementMediaId)}) AND user_id = ${sqlLit(ids.userId)};`,
    `DELETE FROM public.social_accounts WHERE id IN (${sqlLit(ids.accountId)}, ${sqlLit(ids.retryAccountId)}) AND user_id = ${sqlLit(ids.userId)};`,
    `DELETE FROM public.system_logs WHERE user_id = ${sqlLit(ids.userId)} OR (metadata ->> 'post_id') IN (${sqlLit(ids.postId)}, ${sqlLit(ids.secondPostId)});`,
    `DELETE FROM public.user_quotas WHERE user_id = ${sqlLit(ids.userId)};`,
    `DELETE FROM public.profiles WHERE id = ${sqlLit(ids.userId)};`,
    `DELETE FROM auth.users WHERE id = ${sqlLit(ids.userId)};`,
  ];
  if (priorSettings?.post_quota_rollout !== null && priorSettings?.post_quota_rollout !== undefined) {
    statements.push(
      `UPDATE public.app_settings SET value = ${sqlLit(JSON.stringify(priorSettings.post_quota_rollout))}::jsonb WHERE key = 'post_quota_rollout';`,
    );
  }
  if (priorSettings?.tiktok_daily_post_cap !== null && priorSettings?.tiktok_daily_post_cap !== undefined) {
    statements.push(
      `UPDATE public.app_settings SET value = ${sqlLit(JSON.stringify(priorSettings.tiktok_daily_post_cap))}::jsonb WHERE key = 'tiktok_daily_post_cap';`,
    );
  }
  psql(config, statements.join("\n"));
}

async function startHolder(config, ids, holderApp) {
  const child = spawn(
    "docker",
    ["exec", "-i", config.container, "psql", "-U", config.psqlUser, "-d", config.dbName, "-X", "-v", "ON_ERROR_STOP=1"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  let exited = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.on("exit", () => {
    exited = true;
  });

  const holdScript = [
    `SET application_name = ${sqlLit(holderApp)};`,
    `BEGIN;`,
    `SELECT user_id FROM public.user_quotas WHERE user_id = ${sqlLit(ids.userId)} FOR UPDATE;`,
    `\\echo HOLDER_LOCKED`,
    `SELECT pg_sleep(${config.holdSeconds});`,
    `ROLLBACK;`,
    "",
  ].join("\n");
  child.stdin.write(holdScript);
  child.stdin.end();

  const waitStart = Date.now();
  while (Date.now() - waitStart < 10000) {
    if (stdout.includes("HOLDER_LOCKED")) {
      const pidRaw = psql(
        config,
        `SELECT pid FROM pg_catalog.pg_stat_activity WHERE application_name = ${sqlLit(holderApp)} LIMIT 1;`,
      );
      const pid = Number(pidRaw);
      if (Number.isInteger(pid) && pid > 0) {
        return { child, pid, isExited: () => exited, getStderr: () => stderr };
      }
    }
    if (exited) {
      throw new Error(`Holder psql exited before locking row: ${stderr.trim()}`);
    }
    await delay(50);
  }
  child.kill("SIGTERM");
  throw new Error(`Timed out waiting for holder to lock quota row: ${stderr.trim()}`);
}

/**
 * Deterministic blocker proof in the style of post_quota_race_wait_lock:
 * starts a short-lived probe contender against the exact quota row and verifies
 * pg_blocking_pids(contender) contains holderPid.
 */
async function proveHolderBlocksRow(config, ids, holderApp, holderPid, probeApp = `${holderApp}_probe`) {
  const probe = spawn(
    "docker",
    ["exec", "-i", config.container, "psql", "-U", config.psqlUser, "-d", config.dbName, "-X"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  probe.stdin.write(
    [
      `SET application_name = ${sqlLit(probeApp)};`,
      `SET lock_timeout = '3000ms';`,
      `BEGIN;`,
      `SELECT 1 FROM public.user_quotas WHERE user_id = ${sqlLit(ids.userId)} FOR UPDATE;`,
      `ROLLBACK;`,
      "",
    ].join("\n"),
  );
  probe.stdin.end();

  let proven = false;
  let blockerPid = null;
  let probePid = null;
  const start = Date.now();
  try {
    while (Date.now() - start < 4000) {
      const raw = psql(
        config,
        `SELECT COALESCE(
          (SELECT json_build_object(
             'probe_pid', c.pid,
             'holder_blocks', ${holderPid} = ANY (pg_catalog.pg_blocking_pids(c.pid)),
             'blocking_pids', pg_catalog.pg_blocking_pids(c.pid)
           )::text
           FROM pg_catalog.pg_stat_activity c
           WHERE c.application_name = ${sqlLit(probeApp)}
           LIMIT 1),
          '{}'
        );`,
      );
      const info = JSON.parse(raw);
      if (info.probe_pid) probePid = info.probe_pid;
      if (info.holder_blocks === true) {
        proven = true;
        blockerPid = holderPid;
        break;
      }
      await delay(50);
    }
  } finally {
    probe.kill("SIGTERM");
    try {
      psql(
        config,
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE application_name = ${sqlLit(probeApp)} AND pid <> pg_backend_pid();`,
      );
    } catch {
      // ignore if probe already exited
    }
  }
  return { proven, holderPid, blockerPid, probePid };
}

async function stopHolderAndConfirmGone(config, holder, holderApp) {
  if (holder && !holder.isExited()) {
    holder.child.kill("SIGTERM");
  }
  try {
    psql(
      config,
      `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE application_name = ${sqlLit(holderApp)} AND pid <> pg_backend_pid();`,
    );
  } catch {
    // ignore if already gone
  }
  const start = Date.now();
  while (Date.now() - start < 10000) {
    const remaining = Number(
      psql(
        config,
        `SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name = ${sqlLit(holderApp)};`,
      ),
    );
    if (remaining === 0) {
      return { gone: true, waitedMs: Date.now() - start };
    }
    await delay(100);
  }
  return { gone: false, waitedMs: Date.now() - start };
}

function checkHolderStillActive(config, holderApp) {
  const count = Number(
    psql(
      config,
      `SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name = ${sqlLit(holderApp)} AND state IN ('active', 'idle in transaction');`,
    ),
  );
  return count > 0;
}

function countAuthenticatorInTransaction(config) {
  return Number(
    psql(
      config,
      `SELECT count(*) FROM pg_catalog.pg_stat_activity
        WHERE pid <> pg_backend_pid()
          AND usename = 'authenticator'
          AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)');`,
    ),
  );
}

function terminateActiveAuthenticatorBackends(config) {
  try {
    const raw = psql(
      config,
      `SELECT count(*) FROM (
        SELECT pg_catalog.pg_terminate_backend(pid)
          FROM pg_catalog.pg_stat_activity
         WHERE pid <> pg_backend_pid()
           AND usename = 'authenticator'
           AND (xact_start IS NOT NULL OR state <> 'idle')
      ) t;`,
    );
    return Number(raw) || 0;
  } catch {
    return 0;
  }
}

/**
 * Terminates only active/in-transaction authenticator backends (leaving idle
 * listeners alive), re-terminating inside the loop whenever the sequence moves
 * or an authenticator backend is still in a transaction.
 */
async function drainAuthenticatorBackends(
  config,
  quietMs = DRAIN_QUIET_MS,
  maxWaitMs = DRAIN_MAX_WAIT_MS,
  io = {
    now: () => Date.now(),
    delay,
    readAttemptSeq,
    countAuthenticatorInTransaction,
    terminateActiveAuthenticatorBackends,
  },
) {
  const start = io.now();
  let rounds = 1;
  let terminated = io.terminateActiveAuthenticatorBackends(config);

  let lastSeq = io.readAttemptSeq(config);
  let lastChangeAt = io.now();
  let activeTxCount = io.countAuthenticatorInTransaction(config);
  while (true) {
    await io.delay(200);
    const currentSeq = io.readAttemptSeq(config);
    activeTxCount = io.countAuthenticatorInTransaction(config);
    const now = io.now();
    const step = evaluateDrainStep({
      currentSeq,
      lastSeq,
      activeTxCount,
      nowMs: now,
      lastChangeAtMs: lastChangeAt,
      quietMs,
      startMs: start,
      maxWaitMs,
    });
    lastChangeAt = step.lastChangeAtMs;
    const decision = step.decision;
    if (decision === "reset" || (decision === "wait" && activeTxCount > 0)) {
      rounds += 1;
      terminated += io.terminateActiveAuthenticatorBackends(config);
      const afterTermination = io.now();
      lastChangeAt = afterTermination;
      lastSeq = currentSeq;
      if (afterTermination - start >= maxWaitMs) {
        return {
          drained: false,
          rounds,
          terminated,
          waitedMs: afterTermination - start,
          quietMs: 0,
          finalSeq: currentSeq,
          remainingInTx: activeTxCount,
        };
      }
      continue;
    }
    if (decision === "drained") {
      return {
        drained: true,
        rounds,
        terminated,
        waitedMs: now - start,
        quietMs: now - lastChangeAt,
        finalSeq: currentSeq,
        remainingInTx: activeTxCount,
      };
    }
    if (decision === "timeout") {
      return {
        drained: false,
        rounds,
        terminated,
        waitedMs: now - start,
        quietMs: now - lastChangeAt,
        finalSeq: currentSeq,
        remainingInTx: activeTxCount,
      };
    }
  }
}

async function waitForSequenceQuiet(config, quietMs, maxWaitMs, expectedSeq = null) {
  const start = Date.now();
  let lastVal = readAttemptSeq(config);
  if (expectedSeq !== null && lastVal !== expectedSeq) {
    return {
      quiet: false,
      changedAfterRelease: true,
      expectedSeq,
      finalSeq: lastVal,
      totalWaitedMs: Date.now() - start,
      quietMs: 0,
    };
  }
  let lastChangeAt = start;
  while (Date.now() - start < maxWaitMs) {
    await delay(250);
    const current = readAttemptSeq(config);
    if (expectedSeq !== null && current !== expectedSeq) {
      return {
        quiet: false,
        changedAfterRelease: true,
        expectedSeq,
        finalSeq: current,
        totalWaitedMs: Date.now() - start,
        quietMs: Date.now() - lastChangeAt,
      };
    }
    if (current !== lastVal) {
      lastVal = current;
      lastChangeAt = Date.now();
    } else if (Date.now() - lastChangeAt >= quietMs) {
      return {
        quiet: true,
        changedAfterRelease: false,
        expectedSeq,
        finalSeq: current,
        totalWaitedMs: Date.now() - start,
        quietMs: Date.now() - lastChangeAt,
      };
    }
  }
  return {
    quiet: false,
    changedAfterRelease: expectedSeq !== null && lastVal !== expectedSeq,
    expectedSeq,
    finalSeq: lastVal,
    totalWaitedMs: Date.now() - start,
    quietMs: Date.now() - lastChangeAt,
  };
}

async function runProbe(config, jwt, label, url, body, holderApp, { abortOnSecondIncrement, isOk }) {
  const seqBefore = readAttemptSeq(config);
  const controller = new AbortController();
  const startedAt = Date.now();
  let aborted = false;
  let abortReason = null;
  let done = false;
  let sawHolderBlocking = false;

  const deadlineTimer = setTimeout(() => {
    if (!done) {
      aborted = true;
      abortReason = "deadline";
      controller.abort();
    }
  }, config.deadlineMs);

  const pollPromise = (async () => {
    while (!done) {
      await delay(200);
      if (done) break;
      try {
        const currentSeq = readAttemptSeq(config);
        if (abortOnSecondIncrement && currentSeq - seqBefore >= 2) {
          aborted = true;
          abortReason = "second_increment";
          controller.abort();
          break;
        }
        const blocking = psql(
          config,
          `SELECT count(*) FROM pg_catalog.pg_stat_activity c
            WHERE c.pid <> pg_backend_pid()
              AND c.usename = 'authenticator'
              AND EXISTS (
                SELECT 1 FROM pg_catalog.pg_stat_activity h
                 WHERE h.application_name = ${sqlLit(holderApp)}
                   AND h.pid = ANY (pg_catalog.pg_blocking_pids(c.pid))
              );`,
        );
        if (Number(blocking) > 0) sawHolderBlocking = true;
      } catch {
        // Ignore transient poll errors while aborting.
      }
    }
  })();

  let status = null;
  let code = null;
  let message = null;
  let responseBody = null;
  let fetchError = null;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    status = res.status;
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      responseBody = parsed;
      code = typeof parsed?.code === "string" ? parsed.code : null;
      message = typeof parsed?.message === "string" ? parsed.message : null;
    } catch {
      message = text.slice(0, 200);
    }
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      aborted = true;
      abortReason = abortReason ?? "aborted";
    } else {
      fetchError = err?.message ?? String(err);
    }
  } finally {
    done = true;
    clearTimeout(deadlineTimer);
    await pollPromise;
  }

  const elapsedMs = Date.now() - startedAt;
  const seqAfter = readAttemptSeq(config);
  const holderStillActive = checkHolderStillActive(config, holderApp);

  return {
    rpc: label,
    status,
    code,
    message,
    answerStatus: typeof responseBody?.status === "string" ? responseBody.status : null,
    answerReason: typeof responseBody?.reason === "string" ? responseBody.reason : null,
    elapsedMs,
    seqBefore,
    seqAfter,
    seqDelta: seqAfter - seqBefore,
    answeredBeforeHolderEnded: !aborted && status !== null && holderStillActive,
    aborted,
    abortReason,
    fetchError,
    sawHolderBlocking,
    ok: isOk
      ? isOk(status, responseBody)
      : status !== null && status >= 200 && status < 300 && responseBody?.status === "accepted",
  };
}

/**
 * Calibrates the attempt counter with one RPC call that takes no lock.
 *
 * PostgREST runs a GET in a read-only transaction. The pre-request function
 * advances a sequence, which a read-only transaction refuses with SQLSTATE
 * 25006, and PostgREST answers that as HTTP 405. So the calibration is a POST,
 * the verb of every request this proof counts.
 */
async function runCalibration(config, jwt) {
  const seqBefore = readAttemptSeq(config);
  let status = null;
  let answer = null;
  let fetchError = null;
  try {
    const res = await fetch(buildRpcUrl(config.restUrl, "request_post_retry"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildCalibrationBody(randomUUID(), randomUUID())),
      signal: AbortSignal.timeout(5000),
    });
    status = res.status;
    const text = await res.text();
    try {
      answer = JSON.parse(text);
    } catch {
      answer = null;
    }
  } catch (error) {
    fetchError = String(error?.message ?? error).slice(0, 200);
  }
  const seqAfter = readAttemptSeq(config);
  const delta = seqAfter - seqBefore;
  emit("calibration", {
    status,
    answerStatus: typeof answer?.status === "string" ? answer.status : null,
    answerReason: typeof answer?.reason === "string" ? answer.reason : null,
    code: typeof answer?.code === "string" ? answer.code : null,
    message: typeof answer?.message === "string" ? answer.message.slice(0, 200) : null,
    seqBefore,
    seqAfter,
    seqDelta: delta,
    fetchError,
  });
  if (status !== 200 || delta !== 1) {
    throw new Error(`Attempt counter calibration failed: HTTP ${status}, seqDelta=${delta} (expected 1)`);
  }
}

async function runProof() {
  let config;
  try {
    config = validateEnv(process.env);
    assertContainerLabel(config.container);
  } catch (error) {
    emit("refusal", { reason: error.message });
    console.log(formatResultLine("inconclusive", process.env.PROOF_EXPECT ?? "unknown"));
    return 2;
  }

  emit("config", {
    restUrl: config.restUrl,
    container: config.container,
    dbName: config.dbName,
    expect: config.expect,
    holdSeconds: config.holdSeconds,
    deadlineMs: config.deadlineMs,
    psqlUser: config.psqlUser,
    postgrestImageId: config.postgrestImageId,
    attemptSequence: ATTEMPT_SEQ,
    preRequestFunction: PRE_REQUEST_FN,
  });

  try {
    checkPreconditions(config);
  } catch (error) {
    emit("precondition_error", { reason: error.message });
    console.log(formatResultLine("inconclusive", config.expect));
    return 2;
  }

  const ids = {
    userId: randomUUID(),
    accountId: randomUUID(),
    retryAccountId: randomUUID(),
    originalMediaId: randomUUID(),
    replacementMediaId: randomUUID(),
    postId: randomUUID(),
    platformPostId: randomUUID(),
    secondPostId: randomUUID(),
    secondPlatformPostId: randomUUID(),
  };
  const holderApp = `post_quota_proof_holder_${ids.postId.slice(0, 8)}`;
  const jwt = signServiceRoleJwt(config.jwtSecret);
  let priorSettings = null;
  let holder = null;

  try {
    priorSettings = setupFixture(config, ids);
    emit("fixture", { ids, mode: "reservation", tiktokDailyCapEnabled: false });

    // Read back what the fixture really holds. The mode and the target decide
    // whether the admission takes the quota row at all.
    const fixtureState = JSON.parse(
      psql(
        config,
        `SELECT json_build_object(
          'mode', public.post_quota_mode(),
          'postStatus', (SELECT status FROM public.posts WHERE id = ${sqlLit(ids.postId)}),
          'quotaRows', (SELECT count(*) FROM public.user_quotas WHERE user_id = ${sqlLit(ids.userId)}),
          'retryTargets', (SELECT count(*) FROM public.social_accounts a
                                  WHERE a.id = ${sqlLit(ids.retryAccountId)} AND a.user_id = ${sqlLit(ids.userId)}
                                    AND a.platform = 'tiktok' AND a.is_active),
          'replacementMediaOwned', (SELECT count(*) FROM public.media_files m
                                            WHERE m.id = ${sqlLit(ids.replacementMediaId)} AND m.user_id = ${sqlLit(ids.userId)}),
          'retryBlockReason', public.post_retry_block_reason(${sqlLit(ids.postId)}, ${sqlLit(ids.retryAccountId)}),
          'ruleVersion', (SELECT reservation_rule_version FROM public.posts WHERE id = ${sqlLit(ids.postId)}),
          'reservedCount', (SELECT coalesce(cardinality(tiktok_reserved_account_ids), 0)
                                    FROM public.posts WHERE id = ${sqlLit(ids.postId)}),
          'retryDestinationStored', (SELECT coalesce(${sqlLit(ids.retryAccountId)}::uuid = ANY(tiktok_reserved_account_ids), false)
                                           FROM public.posts WHERE id = ${sqlLit(ids.postId)})
        )::text;`,
      ),
    );
    emit("fixture_state", fixtureState);
    if (
      fixtureState.mode !== "reservation" ||
      fixtureState.postStatus !== "failed" ||
      fixtureState.quotaRows !== 1 ||
      fixtureState.retryTargets !== 1 ||
      fixtureState.replacementMediaOwned !== 1 ||
      fixtureState.retryBlockReason !== null ||
      fixtureState.retryDestinationStored !== false
    ) {
      throw new Error(
        "Refusing: the fixture does not put the admission on the quota row. The mode must be reservation, " +
          "the post must be failed, the quota row must be exactly one, the retry destination must be one active " +
          "TikTok account of the user, the replacement media must belong to the user, post_retry_block_reason must " +
          "be NULL, and the retry destination must not be stored as an original destination of the post: " +
          JSON.stringify(fixtureState),
      );
    }

    await runCalibration(config, jwt);

    holder = await startHolder(config, ids, holderApp);

    const abortOnSecondIncrement = config.expect === "retry";
    const directInsertOk = (status, body) =>
      status === 201 && Array.isArray(body) && body.length === 1 && typeof body[0]?.id === "string";
    const probeDefs = [
      {
        label: "request_post_retry",
        url: buildRpcUrl(config.restUrl, "request_post_retry"),
        body: { p_post_id: ids.postId, p_user_id: ids.userId, p_account_ids: [ids.retryAccountId] },
      },
      {
        label: "request_post_retry_with_media",
        url: buildRpcUrl(config.restUrl, "request_post_retry_with_media"),
        body: {
          p_post_id: ids.postId,
          p_user_id: ids.userId,
          p_media_ids: [ids.replacementMediaId],
          p_account_ids: [ids.retryAccountId],
        },
      },
      {
        label: "POST /posts",
        url: buildDirectInsertUrl(config.restUrl),
        body: buildDirectInsertBody(ids),
        isOk: directInsertOk,
      },
    ];
    const heldRequests = [];

    for (let i = 0; i < probeDefs.length; i += 1) {
      const def = probeDefs[i];
      const probeApp = `${holderApp}_probe_${i + 1}`;
      const blockerProof = await proveHolderBlocksRow(config, ids, holderApp, holder.pid, probeApp);
      emit("holder_proven", { probeIndex: i + 1, rpc: def.label, probeApp, ...blockerProof });
      if (!blockerProof.proven) {
        throw new Error(
          `Could not prove holder pid ${holder.pid} blocks quota row for user ${ids.userId} before ${def.label}`,
        );
      }

      const res = await runProbe(config, jwt, def.label, def.url, def.body, holderApp, {
        abortOnSecondIncrement,
        isOk: def.isOk,
      });
      emit("request", { phase: "held", ...res });
      heldRequests.push(res);

      if (res.aborted) {
        const drain = await drainAuthenticatorBackends(config);
        emit("drained", { afterRpc: def.label, ...drain });
        assertDrainSucceeded(drain, def.label);
      }
    }

    const lastHeldSeqAfter = heldRequests[heldRequests.length - 1].seqAfter;
    const holderStop = await stopHolderAndConfirmGone(config, holder, holderApp);
    holder = null;
    emit("holder_stopped", holderStop);

    const quiet =
      config.expect === "conflict"
        ? await waitForSequenceQuiet(config, CONFLICT_QUIET_MS, CONFLICT_QUIET_MS + 2000, lastHeldSeqAfter)
        : await waitForSequenceQuiet(config, RETRY_QUIET_MS, RETRY_QUIET_MAX_WAIT_MS);

    const stateRaw = psql(
      config,
      `SELECT json_build_object(
        'post_status', (SELECT status FROM public.posts WHERE id = ${sqlLit(ids.postId)}),
        'pending_result_count', (SELECT count(*) FROM public.platform_posts WHERE post_id = ${sqlLit(ids.postId)} AND status = 'pending'),
        'failed_result_count', (SELECT count(*) FROM public.platform_posts WHERE post_id = ${sqlLit(ids.postId)} AND status = 'failed'),
        'retry_additions_count', (SELECT count(*) FROM public.post_tiktok_retry_additions WHERE post_id = ${sqlLit(ids.postId)}),
        'extra_post_count', (SELECT count(*) FROM public.posts
                                     WHERE user_id = ${sqlLit(ids.userId)}
                                       AND id NOT IN (${sqlLit(ids.postId)}, ${sqlLit(ids.secondPostId)})),
        'refusals', (SELECT coalesce(json_agg(json_build_object('source', source, 'reason', metadata ->> 'reason', 'message', left(message, 160))
                                               ORDER BY created_at), '[]'::json)
                            FROM public.system_logs
                             WHERE user_id = ${sqlLit(ids.userId)} AND created_at > now() - interval '5 minutes')
      )::text;`,
    );
    const state = JSON.parse(stateRaw);
    const afterChecks = {
      quietForFullWindow: quiet.quiet,
      changedAfterRelease: quiet.changedAfterRelease,
      quietMs: quiet.quietMs,
      totalWaitedMs: quiet.totalWaitedMs,
      expectedFinalSeq: lastHeldSeqAfter,
      finalSeq: quiet.finalSeq,
      postStatus: state.post_status,
      pendingResultCount: state.pending_result_count,
      failedResultCount: state.failed_result_count,
      retryAdditionsCount: state.retry_additions_count,
      extraPostCount: state.extra_post_count,
      refusals: state.refusals,
    };
    emit("after_checks", afterChecks);

    const freshChecks = [];
    if (config.expect === "conflict") {
      const fresh1 = await runProbe(
        config,
        jwt,
        "request_post_retry",
        buildRpcUrl(config.restUrl, "request_post_retry"),
        { p_post_id: ids.postId, p_user_id: ids.userId, p_account_ids: [ids.retryAccountId] },
        holderApp,
        { abortOnSecondIncrement: false },
      );
      emit("request", { phase: "fresh", ...fresh1 });
      freshChecks.push(fresh1);

      // A queued retry freezes its post: the guard posts_guard_public_write
      // refuses any change of it until the retry is claimed and settled, with
      // POST_RETRY_PENDING. The first run of this half of the proof failed
      // there. So the second post is not the first one reset: the fixture
      // holds two failed posts from the start.
      const fresh2 = await runProbe(
        config,
        jwt,
        "request_post_retry_with_media",
        buildRpcUrl(config.restUrl, "request_post_retry_with_media"),
        {
          p_post_id: ids.secondPostId,
          p_user_id: ids.userId,
          p_media_ids: [ids.replacementMediaId],
          p_account_ids: [ids.retryAccountId],
        },
        holderApp,
        { abortOnSecondIncrement: false },
      );
      emit("request", { phase: "fresh", ...fresh2 });
      freshChecks.push(fresh2);

      const fresh3 = await runProbe(
        config,
        jwt,
        "POST /posts",
        buildDirectInsertUrl(config.restUrl),
        buildDirectInsertBody(ids),
        holderApp,
        { abortOnSecondIncrement: false, isOk: directInsertOk },
      );
      emit("request", { phase: "fresh", ...fresh3 });
      freshChecks.push(fresh3);

      const freshState = JSON.parse(
        psql(
          config,
          `SELECT json_build_object(
            'postStatus', (SELECT status FROM public.posts WHERE id = ${sqlLit(ids.postId)}),
            'secondPostStatus', (SELECT status FROM public.posts WHERE id = ${sqlLit(ids.secondPostId)}),
            'secondPostMediaIds', (SELECT coalesce(to_json(media_file_ids), '[]'::json)
                                          FROM public.posts WHERE id = ${sqlLit(ids.secondPostId)}),
            'extraPostCount', (SELECT count(*) FROM public.posts
                                      WHERE user_id = ${sqlLit(ids.userId)}
                                        AND id NOT IN (${sqlLit(ids.postId)}, ${sqlLit(ids.secondPostId)})),
            'additions', (SELECT count(*) FROM public.post_tiktok_retry_additions
                                WHERE post_id IN (${sqlLit(ids.postId)}, ${sqlLit(ids.secondPostId)}))
          )::text;`,
        ),
      );
      emit("fresh_state", freshState);
      const secondMediaReplaced =
        Array.isArray(freshState.secondPostMediaIds) &&
        freshState.secondPostMediaIds.length === 1 &&
        freshState.secondPostMediaIds[0] === ids.replacementMediaId;
      if (!secondMediaReplaced) {
        throw new Error(
          `Expected secondPostMediaIds to be [${ids.replacementMediaId}], got ${JSON.stringify(freshState.secondPostMediaIds)}`,
        );
      }
    }

    const verdict = classifyOutcome({ requests: heldRequests, afterChecks, freshChecks });
    emit("verdict", verdict);
    console.log(formatResultLine(verdict.observed, config.expect));
    return verdict.observed === config.expect ? 0 : 1;
  } catch (error) {
    emit("error", { reason: error.message });
    console.log(formatResultLine("inconclusive", config.expect));
    return 2;
  } finally {
    if (holder) {
      try {
        await stopHolderAndConfirmGone(config, holder, holderApp);
      } catch (err) {
        emit("holder_cleanup_error", { reason: err.message });
      }
    }
    try {
      cleanupFixture(config, ids, priorSettings);
      emit("cleanup", { ok: true, postId: ids.postId, userId: ids.userId });
    } catch (err) {
      emit("cleanup", { ok: false, reason: err.message });
    }
  }
}

async function runSelfTest() {
  const checks = [];
  const check = (name, fn) => {
    fn();
    checks.push(name);
  };

  check("jwt-hs256-vector", () => {
    const secret = "test-secret-vector-760";
    const fixedNow = 1766500000;
    const token = signServiceRoleJwt(secret, fixedNow);
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const expectedSig = createHmac("sha256", secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest("base64url");
    assert.equal(parts[2], expectedSig);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
    assert.equal(payload.role, "service_role");
    assert.equal(payload.iat, fixedNow);
    assert.equal(payload.exp, fixedNow + 600);
  });

  const baseEnv = {
    PROOF_REST_URL: "http://127.0.0.1:15436",
    PROOF_JWT_SECRET: "ephemeral-selftest-secret",
    PROOF_PG_CONTAINER: "pg-post-quota-proof",
    PROOF_DB_NAME: "post_quota_proof_harness",
    PROOF_EXPECT: "retry",
  };

  check("validate-env-accepts-valid", () => {
    const cfg = validateEnv(baseEnv);
    assert.equal(cfg.expect, "retry");
    assert.equal(cfg.holdSeconds, 40);
    assert.equal(cfg.deadlineMs, 12000);
    assert.equal(cfg.psqlUser, "supabase_admin");
  });

  check("refuse-docker-env", () => {
    assert.throws(() => validateEnv({ ...baseEnv, DOCKER_HOST: "tcp://1.2.3.4:2375" }), /DOCKER_\*/);
    assert.throws(() => validateEnv({ ...baseEnv, DOCKER_CONTEXT: "prod" }), /DOCKER_\*/);
  });

  check("refuse-compose-env", () => {
    assert.throws(() => validateEnv({ ...baseEnv, COMPOSE_PROJECT_NAME: "prod" }), /COMPOSE_\*/);
  });

  check("refuse-missing-env", () => {
    const { PROOF_DB_NAME: _, ...missing } = baseEnv;
    assert.throws(() => validateEnv(missing), /PROOF_DB_NAME/);
  });

  check("refuse-unknown-expect", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PROOF_EXPECT: "maybe" }), /PROOF_EXPECT/);
  });

  check("refuse-prod-container-prefix", () => {
    assert.throws(
      () => validateEnv({ ...baseEnv, PROOF_PG_CONTAINER: `${PROD_PREFIX}-db` }),
      /production prefix/,
    );
  });

  check("refuse-non-harness-db", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PROOF_DB_NAME: "postgres" }), /disposable naming contract/);
  });

  check("refuse-prod-like-db", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PROOF_DB_NAME: "my_production_harness" }), /production-like/);
  });

  check("refuse-isolated-reserved-db", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PROOF_DB_NAME: ISOLATED_DB_NAME }), /disposable naming contract/);
  });

  check("refuse-non-loopback-url", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PROOF_REST_URL: "https://api.postora.cloud" }), /loopback/);
  });

  check("postgrest-urls-without-gateway-prefix", () => {
    assert.equal(buildRpcUrl(baseEnv.PROOF_REST_URL, "request_post_retry"), "http://127.0.0.1:15436/rpc/request_post_retry");
    assert.ok(!buildRpcUrl(baseEnv.PROOF_REST_URL, "request_post_retry").includes("/rest/v1"));
  });

  check("calibration-is-one-post-that-takes-no-lock", () => {
    const post = "11111111-1111-4111-8111-111111111111";
    const user = "22222222-2222-4222-8222-222222222222";
    assert.deepEqual(buildCalibrationBody(post, user), { p_post_id: post, p_user_id: user, p_account_ids: [] });
  });

  check("receipt-formatting-and-redaction", () => {
    const line = formatReceiptLine("config", { restUrl: baseEnv.PROOF_REST_URL, expect: "retry" });
    assert.ok(line.startsWith("PROOF "));
    const parsed = JSON.parse(line.slice("PROOF ".length));
    assert.equal(parsed.type, "config");
    assert.equal(parsed.expect, "retry");
    assert.ok(typeof parsed.at === "string");
    assert.ok(!line.includes(baseEnv.PROOF_JWT_SECRET));
    assert.equal(formatResultLine("retry", "retry"), "PROOF RESULT retry retry");
  });

  check("classify-conflict", () => {
    const r = {
      status: 409,
      code: "PT409",
      message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row could not be locked",
      seqDelta: 1,
      seqAfter: 4,
      answeredBeforeHolderEnded: true,
      aborted: false,
      sawHolderBlocking: true,
    };
    const afterOk = {
      quietForFullWindow: true,
      finalSeq: 4,
      postStatus: "failed",
      pendingResultCount: 0,
      failedResultCount: 1,
      retryAdditionsCount: 0,
      extraPostCount: 0,
      refusals: [],
    };
    const freshOk = [
      { ok: true, seqDelta: 1 },
      { ok: true, seqDelta: 1 },
      { ok: true, seqDelta: 1 },
    ];
    assert.equal(classifyOutcome({ requests: [r, r, r], afterChecks: afterOk, freshChecks: freshOk }).observed, "conflict");
    // Any increment after release, addition, refusal, or missing blocking proof must fail conflict.
    assert.notEqual(
      classifyOutcome({ requests: [r, r, r], afterChecks: { ...afterOk, finalSeq: 5 }, freshChecks: freshOk }).observed,
      "conflict",
    );
    assert.notEqual(
      classifyOutcome({ requests: [r, r, r], afterChecks: { ...afterOk, retryAdditionsCount: 1 }, freshChecks: freshOk }).observed,
      "conflict",
    );
    assert.notEqual(
      classifyOutcome({
        requests: [r, r, r],
        afterChecks: { ...afterOk, refusals: [{ reason: "not_retryable" }] },
        freshChecks: freshOk,
      }).observed,
      "conflict",
    );
    assert.notEqual(
      classifyOutcome({
        requests: [r, r, { ...r, sawHolderBlocking: false }],
        afterChecks: afterOk,
        freshChecks: freshOk,
      }).observed,
      "conflict",
    );
  });

  check("classify-retry", () => {
    const retried = { status: null, seqDelta: 2, aborted: true, answeredBeforeHolderEnded: false, sawHolderBlocking: true };
    assert.equal(classifyOutcome({ requests: [retried, retried, retried], afterChecks: {}, freshChecks: [] }).observed, "retry");
    // Every held probe must retry with blocking proven.
    assert.equal(
      classifyOutcome({
        requests: [retried, { ...retried, seqDelta: 1 }],
        afterChecks: {},
        freshChecks: [],
      }).observed,
      "inconclusive",
    );
    assert.equal(
      classifyOutcome({
        requests: [retried, { ...retried, sawHolderBlocking: false }],
        afterChecks: {},
        freshChecks: [],
      }).observed,
      "inconclusive",
    );
  });

  check("classify-timeout-alone-inconclusive", () => {
    const verdict = classifyOutcome({
      requests: [{ status: null, seqDelta: 1, aborted: true, answeredBeforeHolderEnded: false, sawHolderBlocking: true }],
      afterChecks: {},
      freshChecks: [],
    });
    assert.equal(verdict.observed, "inconclusive");
    assert.match(verdict.reason, /inconclusive/i);
  });

  check("drain-wait-decision", () => {
    const base = { currentSeq: 5, lastSeq: 5, activeTxCount: 0, nowMs: 2000, lastChangeAtMs: 900, quietMs: 1000, startMs: 0, maxWaitMs: 15000 };
    assert.equal(evaluateDrainWait(base), "drained");
    assert.equal(evaluateDrainWait({ ...base, currentSeq: 6 }), "reset");
    assert.equal(evaluateDrainWait({ ...base, activeTxCount: 1 }), "wait");
    assert.equal(evaluateDrainWait({ ...base, nowMs: 1500 }), "wait");
    assert.equal(evaluateDrainWait({ ...base, activeTxCount: 1, nowMs: 15000 }), "timeout");
    const atDeadline = { ...base, nowMs: base.startMs + base.maxWaitMs };
    assert.equal(evaluateDrainWait(atDeadline), "drained");
    assert.equal(evaluateDrainWait({ ...atDeadline, currentSeq: 6 }), "timeout", "a moving sequence cannot reset the drain at its deadline");
  });

  check("drain-wait-after-repeated-termination", () => {
    const lingering = { currentSeq: 5, lastSeq: 5, activeTxCount: 1, nowMs: 2000, lastChangeAtMs: 900, quietMs: 1000, startMs: 0, maxWaitMs: 15000 };
    const step = evaluateDrainStep(lingering);
    assert.equal(step.decision, "wait");
    assert.equal(step.lastChangeAtMs, lingering.nowMs);
    const cleared = { ...lingering, activeTxCount: 0, lastChangeAtMs: step.lastChangeAtMs };
    const quietAt = lingering.nowMs + lingering.quietMs;
    assert.equal(evaluateDrainWait({ ...cleared, nowMs: quietAt - 1 }), "wait");
    assert.equal(evaluateDrainWait({ ...cleared, nowMs: quietAt }), "drained");
  });

  check("derive-expected-from-function-counts", () => {
    const conflictRows = [
      { signature: ADMISSION_RESERVATIONS_SIG, exists: true, pt409: 2, sql40001: 0 },
      { signature: ADMISSION_RETRY_SIG, exists: true, pt409: 1, sql40001: 0 },
    ];
    const retryRows = [
      { signature: ADMISSION_RESERVATIONS_SIG, exists: true, pt409: 0, sql40001: 2 },
      { signature: ADMISSION_RETRY_SIG, exists: true, pt409: 0, sql40001: 1 },
    ];
    assert.equal(deriveExpectedFromFunctionCounts(conflictRows), "conflict");
    assert.equal(deriveExpectedFromFunctionCounts(retryRows), "retry");
    // Swapped per-function counts (still summing to 3|0) must fail.
    assert.throws(
      () =>
        deriveExpectedFromFunctionCounts([
          { signature: ADMISSION_RESERVATIONS_SIG, exists: true, pt409: 1, sql40001: 0 },
          { signature: ADMISSION_RETRY_SIG, exists: true, pt409: 2, sql40001: 0 },
        ]),
      /posts_admit_reservations\(\)=PT409:1\|40001:0.*post_admit_retry_targets\(uuid,uuid,uuid\[\]\)=PT409:2\|40001:0/,
    );
    // Missing function must fail naming it.
    assert.throws(
      () =>
        deriveExpectedFromFunctionCounts([
          { signature: ADMISSION_RESERVATIONS_SIG, exists: false, pt409: 0, sql40001: 0 },
          { signature: ADMISSION_RETRY_SIG, exists: true, pt409: 1, sql40001: 0 },
        ]),
      /posts_admit_reservations\(\)=missing/,
    );
  });

  check("assert-drain-succeeded-stops-on-failure", () => {
    assert.doesNotThrow(() => assertDrainSucceeded({ drained: true, rounds: 1, remainingInTx: 0, waitedMs: 1100 }, "POST /posts"));
    assert.throws(
      () => assertDrainSucceeded({ drained: false, rounds: 4, remainingInTx: 1, waitedMs: 15000 }, "request_post_retry"),
      /Drain failed after request_post_retry.*rounds=4.*remainingInTx=1/,
    );
  });

  check("direct-insert-url-and-body", () => {
    assert.equal(buildDirectInsertUrl(baseEnv.PROOF_REST_URL), "http://127.0.0.1:15436/posts");
    const ids = { userId: "u1", originalMediaId: "m1", retryAccountId: "a2" };
    assert.deepEqual(buildDirectInsertBody(ids), {
      user_id: "u1",
      caption: "transport proof direct insert",
      platforms: ["tiktok"],
      media_file_ids: ["m1"],
      status: "pending",
      metadata: { selected_account_ids: ["a2"] },
    });
  });

  {
    const quietMs = 1000;
    let nowMs = 0;
    let terminationCalls = 0;
    let repeatedTerminationReturnedAtMs;
    const drain = await drainAuthenticatorBackends(null, quietMs, 15000, {
      now: () => nowMs,
      delay: async (ms) => { nowMs += ms; },
      readAttemptSeq: () => 5,
      countAuthenticatorInTransaction: () => terminationCalls < 2 ? 1 : 0,
      terminateActiveAuthenticatorBackends: () => {
        terminationCalls += 1;
        if (terminationCalls !== 2) return 0;
        nowMs += 800;
        repeatedTerminationReturnedAtMs = nowMs;
        return 1;
      },
    });
    assert.equal(terminationCalls, 2, "the lingering transaction must trigger a repeated termination");
    assert.equal(drain.drained, true);
    const elapsedMs = nowMs - repeatedTerminationReturnedAtMs;
    assert.ok(elapsedMs >= quietMs, `drain returned ${elapsedMs} ms after repeated termination; expected at least ${quietMs} ms`);
    checks.push("drain-loop-quiet-window-after-termination-returns");
  }

  console.log(`SELFTEST OK (${checks.length}/${checks.length}): ${checks.join(", ")}`);
  return 0;
}

function readAdmissionFunctionCounts(config) {
  const sql = `
    WITH expected(signature) AS (
      VALUES
        ('${ADMISSION_RESERVATIONS_SIG}'),
        ('${ADMISSION_RETRY_SIG}')
    ),
    stripped AS (
      SELECT
        e.signature,
        p.oid,
        regexp_replace(COALESCE(p.prosrc, ''), '--[^\\r\\n]*', '', 'g') AS body
      FROM expected e
      LEFT JOIN pg_catalog.pg_proc p
        ON p.oid = to_regprocedure(e.signature)
    )
    SELECT json_agg(
      json_build_object(
        'signature', s.signature,
        'exists', s.oid IS NOT NULL,
        'pt409', CASE WHEN s.oid IS NULL THEN 0 ELSE (SELECT count(*) FROM regexp_matches(s.body, 'USING ERRCODE = ''PT409''', 'g')) END,
        'sql40001', CASE WHEN s.oid IS NULL THEN 0 ELSE (SELECT count(*) FROM regexp_matches(s.body, 'USING ERRCODE = ''40001''', 'g')) END
      ) ORDER BY s.signature
    )::text
    FROM stripped s;
  `;
  const raw = psql(config, sql, {
    pgOptions: "-c default_transaction_read_only=on -c statement_timeout=60000",
  });
  return JSON.parse(raw);
}

function runDeriveExpect() {
  let config;
  try {
    config = validateTargetEnv(process.env);
    assertContainerLabel(config.container);
  } catch (error) {
    console.error(error.message);
    return 1;
  }

  try {
    const rows = readAdmissionFunctionCounts(config);
    const expect = deriveExpectedFromFunctionCounts(rows);
    console.log(expect);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

// The historical control runs last, only in the CI container removed by the job.
function runApplyHistoricalFixture() {
  try {
    const config = validateTargetEnv(process.env);
    if (process.env.GITHUB_ACTIONS !== "true" || config.container !== "pg-post-quota-proof" || config.dbName !== HISTORICAL_PROOF_DB_NAME) {
      throw new Error("Refusing: historical fixture requires the disposable transport CI job");
    }
    assertContainerLabel(config.container);
    if (deriveExpectedFromFunctionCounts(readAdmissionFunctionCounts(config)) !== "conflict") {
      throw new Error("Refusing: current chain must demonstrate conflict before the retry control");
    }
    const raw = readFileSync(new URL(`../${HISTORICAL_MIGRATION_REL}`, import.meta.url));
    if (createHash("sha256").update(raw).digest("hex") !== HISTORICAL_MIGRATION_SHA256) {
      throw new Error("Refusing: historical migration digest changed");
    }
    // These two CREATE OR REPLACE statements are pinned by the file digest above.
    const lines = raw.toString("utf8").split("\n");
    const definitions = [...lines.slice(247, 1015), ...lines.slice(1048, 1428)].join("\n");
    psql(config, `
      BEGIN;
      DO $guard$ BEGIN
        IF current_database() <> '${HISTORICAL_PROOF_DB_NAME}' OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_database WHERE datname = current_database()
            AND pg_catalog.shobj_description(oid, 'pg_database') ~ '^postora_disposable_harness:run_[0-9]+_[0-9]+_[0-9]+$'
        ) THEN RAISE EXCEPTION 'Missing disposable harness identity'; END IF;
      END $guard$;
      CREATE TEMP TABLE proof_priv_before ON COMMIT DROP AS
        SELECT oid, proowner, proacl, prosecdef, proconfig FROM pg_catalog.pg_proc
        WHERE oid IN ('${ADMISSION_RESERVATIONS_SIG}'::regprocedure, '${ADMISSION_RETRY_SIG}'::regprocedure);
      ${definitions}
      DO $guard$ BEGIN
        IF (SELECT count(*) FROM proof_priv_before) <> 2 OR EXISTS (
          SELECT 1 FROM proof_priv_before b LEFT JOIN pg_catalog.pg_proc p USING (oid)
          WHERE (b.proowner, b.proacl, b.prosecdef, b.proconfig)
            IS DISTINCT FROM (p.proowner, p.proacl, p.prosecdef, p.proconfig)
        ) THEN RAISE EXCEPTION 'Historical fixture changed admission privileges or identity'; END IF;
      END $guard$;
      COMMIT;
    `);
    return 0;
  } catch (error) {
    emit("historical_fixture_error", { reason: error.message });
    return 2;
  }
}

if (process.argv.includes("--selftest")) {
  try {
    process.exitCode = await runSelfTest();
  } catch (err) {
    console.error(`SELFTEST FAIL: ${err.message}`);
    process.exitCode = 1;
  }
} else if (process.argv.includes("--derive-expect")) {
  process.exitCode = runDeriveExpect();
} else if (process.argv.includes("--apply-historical-fixture")) {
  process.exitCode = runApplyHistoricalFixture();
} else {
  process.exitCode = await runProof();
}
