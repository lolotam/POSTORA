// Contract tests for scripts/deploy/post-quota-pr1-1-release.sh.
// Specification: docs/runbooks/post-quota-pr1-1-migration.md (revised at 3b895d7a).
// Every external command (docker, git, curl, df, date, sleep) is replaced by a
// fake first on PATH; no real container, database, network, or repository is touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const SCRIPT_PATH = join(HERE, "post-quota-pr1-1-release.sh");
const MIGRATION_REL = "supabase/migrations/20261219185000_post_quota_reservation_races_731.sql";
const MIGRATION_PATH = join(REPO_ROOT, MIGRATION_REL);
const MIGRATION_SHA256 = "5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145";
const PROD_CONTAINER = "postorasupabase-supabase-j8axyh-supabase-db";
const REHEARSAL_CONTAINER = "postora-pr1-1-rehearsal-db";
const VALID_REHEARSAL_INSPECT = "none supabase/postgres:17.6.1.138";
const DEFAULT_COMMIT = "add2b18b7ebbbdd83da355ffeb356724beac8f82";
const MIN_DISK_BYTES = 10000000000;
const TEST_ANON_KEY = "test-secret-anon-key-do-not-leak-9f8e7d6c5b4a";
const FAKE_UTC_NOW = "2026-12-23T14:20:00Z";
const BASE_ACL = "supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin";
const SELF_ACL = `${BASE_ACL},authenticated=X/supabase_admin`;

const REAL_MIGRATION_BYTES = readFileSync(MIGRATION_PATH);
assert.equal(sha256(REAL_MIGRATION_BYTES), MIGRATION_SHA256, "fixture migration SHA-256 mismatch");

const REAL_DATE_BIN = existsSync("/usr/bin/date") ? "/usr/bin/date" : "/bin/date";

// Sorted by function name:
// name|OID|security definer|owner|search path|ACL|volatility|MD5|count
const BASELINE_ROWS = [
  `claim_post_processing|1040196|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|39fffb10eed233f964fcfb1311622b38|1`,
  `post_admit_retry_targets|1040175|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|3a4a4d7d96fa7f65babc95c6d5476c4c|1`,
  `post_quota_check_self|1040163|t|supabase_admin|public, pg_temp|${SELF_ACL}|s|02f08c3de365cb0d42bacd9ace30d23c|1`,
  `post_quota_check_service|1040159|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|fd5c0fccbd685cbde1e7021837be9f9f|1`,
  `post_quota_status|1040164|t|supabase_admin|public, pg_temp|${SELF_ACL}|s|4a4f7147ff2d5f0157a39c57565e6461|1`,
  `post_quota_usage|1040155|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|f237c6771b3278c192b109ef4abec4f9|1`,
  `post_tiktok_daily_usage|1040157|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|0b2ec1f2b0d63989596697b7bda44035|1`,
  `posts_admit_reservations|1040172|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|68dd8e25f91d265ef8ec4ada69a1d39b|1`,
];

const AFTER_MD5 = {
  claim_post_processing: "11111111111111111111111111111111",
  post_admit_retry_targets: "22222222222222222222222222222222",
  post_quota_usage: "33333333333333333333333333333333",
  post_tiktok_daily_usage: "44444444444444444444444444444444",
  posts_admit_reservations: "55555555555555555555555555555555",
};

const AFTER_ROWS = BASELINE_ROWS.map((row) => {
  const parts = row.split("|");
  const name = parts[0];
  if (name in AFTER_MD5) {
    parts[7] = AFTER_MD5[name];
    if (name === "post_quota_usage" || name === "post_tiktok_daily_usage") {
      parts[6] = "v";
    }
  }
  return parts.join("|");
});

const REPLACED_FUNCTIONS = [
  "claim_post_processing",
  "post_admit_retry_targets",
  "post_quota_usage",
  "post_tiktok_daily_usage",
  "posts_admit_reservations",
];

function shortRow(row) {
  const parts = row.split("|");
  return [parts[0], ...parts.slice(2)].join("|");
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFunctionsBeforeSql(count = 5, terminated = true) {
  const end = terminated ? ";" : "";
  return REPLACED_FUNCTIONS.slice(0, count)
    .map(
      (name) =>
        `CREATE OR REPLACE FUNCTION public.${name}()\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$${end}`,
    )
    .join("\n\n") + "\n";
}

const VALID_FUNCTIONS_BEFORE = makeFunctionsBeforeSql(5, true);
const VALID_DUMP_BYTES = Buffer.from("PGDMP-FAKE-DUMP-DATA-0123456789abcdef\n", "utf8");
const VALID_DUMP_TOC = [
  "; Archive created at 2026-12-23 12:00:00 UTC",
  "100; 1255 1040196 FUNCTION public claim_post_processing supabase_admin",
  "101; 1255 1040175 FUNCTION public post_admit_retry_targets supabase_admin",
  "",
].join("\n");

const DEFAULT_SETTINGS_ROWS = [
  `post_quota_rollout|{"mode": "creation_date", "public_guard": false}`,
  `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
];

const DEFAULT_VOLATILITY_BEFORE = [
  "post_quota_next_local_midnight|s",
  "post_quota_usage|s",
  "post_tiktok_daily_usage|s",
];

const DEFAULT_VOLATILITY_AFTER = [
  "post_quota_next_local_midnight|s",
  "post_quota_usage|v",
  "post_tiktok_daily_usage|v",
];

const CLAIM_PROBE_KEYS = [
  "p_post_id",
  "p_expected_scheduled_at",
  "p_expect_unscheduled",
  "p_expected_publish_requested_at",
];

const FAKE_DRIVER_SOURCE = `
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const tool = process.argv[2];
const args = process.argv.slice(3);
const state = JSON.parse(readFileSync(process.env.FAKE_STATE_FILE, "utf8"));
const callsFile = process.env.FAKE_CALLS_FILE;
const stdinDir = process.env.FAKE_STDIN_DIR;
mkdirSync(stdinDir, { recursive: true });

let seq = 1;
try {
  const existing = readFileSync(callsFile, "utf8").trim();
  if (existing) seq = existing.split("\\n").length + 1;
} catch {}

function record(entry) {
  appendFileSync(callsFile, JSON.stringify({ seq, tool, args, cwd: process.cwd(), ...entry }) + "\\n");
}

function failLoud(message) {
  record({ kind: "unexpected", error: message });
  process.stderr.write("FAKE_" + tool.toUpperCase() + "_UNEXPECTED: " + message + "\\n");
  process.exit(99);
}

function readStdinBytes() {
  try {
    return readFileSync(0);
  } catch {
    return Buffer.alloc(0);
  }
}

function saveStdin(buf) {
  const p = join(stdinDir, String(seq).padStart(4, "0") + ".bin");
  writeFileSync(p, buf);
  return p;
}

if (tool === "date") {
  if (args.length === 2 && args[0] === "-u" && args[1] === "+%Y-%m-%dT%H:%M:%SZ") {
    record({ kind: "date" });
    process.stdout.write((state.fakeNow ?? "2026-12-23T14:20:00Z") + "\\n");
    process.exit(0);
  }
  const real = spawnSync(state.realDateBin, args, { stdio: "inherit" });
  process.exit(real.status ?? 1);
}

if (tool === "sleep") {
  if (args.length === 1 && args[0] === "3") {
    record({ kind: "sleep", seconds: 3 });
    process.exit(0);
  }
  failLoud("unrecognised sleep args: " + JSON.stringify(args));
}

if (tool === "git") {
  if (args[0] === "-C" && args.length >= 5 && args[2] === "fetch" && args[3] === "origin" && args[4] === "main") {
    record({ kind: "git_fetch", repo: args[1] });
    process.exit(state.gitFetchExit ?? 0);
  }
  if (args[0] === "-C" && args.length === 4 && args[2] === "show") {
    const spec = args[3];
    const colon = spec.indexOf(":");
    if (colon === -1) failLoud("bad git show spec: " + spec);
    const rel = spec.slice(colon + 1);
    if (rel !== state.migrationRel) failLoud("unexpected git show path: " + rel);
    record({ kind: "git_show", repo: args[1], spec });
    if ((state.gitShowExit ?? 0) !== 0) process.exit(state.gitShowExit);
    process.stdout.write(readFileSync(state.migrationFixtureFile));
    process.exit(0);
  }
  failLoud("unrecognised git args: " + JSON.stringify(args));
}

if (tool === "df") {
  if (args.length === 3 && args[0] === "--output=avail" && args[1] === "-B1" && args[2] === "/") {
    record({ kind: "df" });
    process.stdout.write("   Avail\\n" + String(state.diskAvail) + "\\n");
    process.exit(0);
  }
  failLoud("unrecognised df args: " + JSON.stringify(args));
}

if (tool === "curl") {
  let url = null;
  let apikey = null;
  let method = "GET";
  let contentType = null;
  let data = null;
  let writeOut = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-s" || a === "-S" || a === "-sS" || a === "-f" || a === "--silent" || a === "--show-error") {
      continue;
    } else if (a === "-o" || a === "--max-time") {
      i++;
    } else if (a === "-w") {
      writeOut = args[++i] || "";
    } else if (a === "-X" || a === "--request") {
      method = args[++i] || "";
    } else if (a === "-d" || a === "--data" || a === "--data-raw") {
      data = args[++i] ?? "";
    } else if (a === "-H" || a === "--header") {
      const hdr = args[++i] || "";
      const keyMatch = /^apikey\\s*:\\s*(.+)$/i.exec(hdr);
      const ctMatch = /^content-type\\s*:\\s*(.+)$/i.exec(hdr);
      if (keyMatch) apikey = keyMatch[1];
      else if (ctMatch) contentType = ctMatch[1];
      else failLoud("unrecognised curl header: " + hdr);
    } else if (a.startsWith("http://") || a.startsWith("https://")) {
      url = a;
    } else {
      failLoud("unrecognised curl arg: " + a);
    }
  }
  if (!url) failLoud("curl missing URL: " + JSON.stringify(args));
  if (url.endsWith("/functions/v1/get-public-config")) {
    record({ kind: "probe_functions", url, method });
    process.stdout.write(String(state.functionsGatewayStatus));
    process.exit(0);
  }
  if (url.endsWith("/rest/v1/")) {
    const hasValidKey = apikey === state.anonKey;
    record({ kind: "probe_rest", url, method, hasValidKey });
    process.stdout.write(String(hasValidKey ? state.restGatewayStatus : 401));
    process.exit(0);
  }
  if (url.endsWith("/rest/v1/rpc/post_quota_status")) {
    if (method !== "POST") failLoud("post_quota_status RPC probe must use POST");
    if (!writeOut || !writeOut.includes("%{http_code}")) failLoud("RPC probe missing -w '\\n%{http_code}'");
    let parsed;
    try { parsed = JSON.parse(data ?? ""); } catch { failLoud("invalid JSON body for post_quota_status: " + data); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length !== 0) {
      failLoud("post_quota_status body must be {}: " + data);
    }
    const hasValidKey = apikey === state.anonKey;
    record({ kind: "probe_rpc", fn: "post_quota_status", url, method, contentType, hasValidKey, body: parsed });
    const body = hasValidKey ? (state.rpcStatusBody ?? { code: "42501", message: "permission denied" }) : { message: "No API key" };
    const code = hasValidKey ? (state.rpcStatusCode ?? 401) : 401;
    process.stdout.write(JSON.stringify(body) + "\\n" + String(code));
    process.exit(0);
  }
  if (url.endsWith("/rest/v1/rpc/claim_post_processing")) {
    if (method !== "POST") failLoud("claim_post_processing RPC probe must use POST");
    if (!writeOut || !writeOut.includes("%{http_code}")) failLoud("RPC probe missing -w '\\n%{http_code}'");
    let parsed;
    try { parsed = JSON.parse(data ?? ""); } catch { failLoud("invalid JSON body for claim_post_processing: " + data); }
    const expectedKeys = ["p_post_id", "p_expected_scheduled_at", "p_expect_unscheduled", "p_expected_publish_requested_at"];
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== expectedKeys.length ||
      !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(parsed, k) && parsed[k] === null)
    ) {
      failLoud("claim_post_processing body must have the 4 null arguments: " + data);
    }
    const hasValidKey = apikey === state.anonKey;
    record({ kind: "probe_rpc", fn: "claim_post_processing", url, method, contentType, hasValidKey, body: parsed });
    const body = hasValidKey ? (state.rpcClaimBody ?? { code: "42501", message: "permission denied" }) : { message: "No API key" };
    const code = hasValidKey ? (state.rpcClaimCode ?? 401) : 401;
    process.stdout.write(JSON.stringify(body) + "\\n" + String(code));
    process.exit(0);
  }
  failLoud("unrecognised curl URL: " + url);
}

if (tool === "docker") {
  if (args[0] === "inspect") {
    if (
      args.length === 4 &&
      args[1] === "-f" &&
      args[2] === "{{.HostConfig.NetworkMode}} {{.Config.Image}}"
    ) {
      const container = args[3];
      record({ kind: "docker_inspect", format: args[2], container });
      if ((state.inspectExit ?? 0) !== 0) {
        process.stderr.write(state.inspectStderr ?? "inspect failed\\n");
        process.exit(state.inspectExit);
      }
      process.stdout.write((state.inspectOutput ?? "") + "\\n");
      process.exit(0);
    }
    failLoud("unrecognised docker inspect args: " + JSON.stringify(args));
  }

  if (args[0] === "compose" && args[1] === "logs") {
    let since = null;
    let until = null;
    let service = null;
    let noLogPrefix = false;
    for (let i = 2; i < args.length; i++) {
      const a = args[i];
      if (a === "--since") since = args[++i];
      else if (a === "--until") until = args[++i];
      else if (a === "--no-log-prefix") noLogPrefix = true;
      else if (!a.startsWith("-")) service = a;
      else failLoud("unrecognised docker compose logs arg: " + a);
    }
    if (!noLogPrefix || !since) {
      failLoud("unexpected docker compose logs args: " + JSON.stringify(args));
    }
    if (service === "rest") {
      if (until !== null) failLoud("rest logs must not pass --until: " + JSON.stringify(args));
      const priorRest = (() => {
        try {
          return readFileSync(callsFile, "utf8")
            .trim()
            .split("\\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter((e) => e.kind === "rest_logs").length;
        } catch {
          return 0;
        }
      })();
      record({ kind: "rest_logs", since, service: "rest", attempt: priorRest + 1 });
      if ((state.restLogExit ?? 0) !== 0) {
        process.stderr.write(state.restLogStderr ?? "docker compose logs rest failed\\n");
        process.exit(state.restLogExit);
      }
      const seqOut = Array.isArray(state.restLogSequence)
        ? state.restLogSequence[Math.min(priorRest, state.restLogSequence.length - 1)]
        : undefined;
      process.stdout.write(seqOut ?? state.restLogs ?? "");
      process.exit(0);
    }
    if (service === "functions") {
      if (!until) failLoud("functions logs missing --until: " + JSON.stringify(args));
      const prevCount = (() => {
        try {
          return readFileSync(callsFile, "utf8")
            .trim()
            .split("\\n")
            .filter((line) => line && JSON.parse(line).kind === "compose_logs").length;
        } catch {
          return 0;
        }
      })();
      function parseTimeRank(s) {
        const rel = /^(\\d+)([smh])$/.exec(s);
        if (rel) {
          const mult = rel[2] === "s" ? 1 : rel[2] === "m" ? 60 : 3600;
          return -Number(rel[1]) * mult;
        }
        const d = Date.parse(s);
        if (!Number.isNaN(d)) return d;
        return null;
      }
      const uRank = parseTimeRank(until);
      let win = prevCount === 0 ? "after" : "before";
      try {
        const priorLogs = readFileSync(callsFile, "utf8")
          .trim()
          .split("\\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((e) => e.kind === "compose_logs");
        if (priorLogs.length === 1 && uRank !== null) {
          const pRank = parseTimeRank(priorLogs[0].until);
          if (pRank !== null && pRank !== uRank) {
            win = uRank > pRank ? "after" : "before";
          }
        } else if (uRank !== null) {
          if (uRank < 0) win = uRank === 0 ? "after" : "before";
          else win = Math.abs(Date.now() - uRank) > 120000 ? "before" : "after";
        }
      } catch {}
      record({ kind: "compose_logs", since, until, service, window: win });
      const text = win === "before" ? (state.logsBefore ?? "") : (state.logsAfter ?? "");
      process.stdout.write(text);
      process.exit(0);
    }
    failLoud("unexpected docker compose logs service: " + service);
  }

  if (args[0] === "exec") {
    let i = 1;
    let interactive = false;
    let pgOptions = process.env.PGOPTIONS || "";
    while (i < args.length && args[i].startsWith("-")) {
      const a = args[i++];
      if (a === "-i") interactive = true;
      else if (a === "-e") {
        const kv = args[i++] || "";
        if (kv.startsWith("PGOPTIONS=")) pgOptions = kv.slice("PGOPTIONS=".length);
        else failLoud("unrecognised docker exec -e: " + kv);
      } else {
        failLoud("unrecognised docker exec flag: " + a);
      }
    }
    const container = args[i++];
    const cmd = args[i++];
    const rest = args.slice(i);
    if (!container || !cmd) failLoud("docker exec missing container/cmd");

    if (cmd === "pg_dump") {
      record({ kind: "pg_dump", container, cmdArgs: rest });
      if (state.pgDumpPartial) process.stdout.write("PARTIAL-DUMP-BYTES");
      if ((state.pgDumpExit ?? 0) !== 0) {
        process.stderr.write(state.pgDumpStderr ?? "pg_dump failed\\n");
        process.exit(state.pgDumpExit);
      }
      process.stdout.write(Buffer.from(state.pgDumpBase64, "base64"));
      process.exit(0);
    }

    if (cmd === "pg_restore") {
      const stdinBuf = readStdinBytes();
      const stdinFile = saveStdin(stdinBuf);
      record({ kind: "pg_restore", container, interactive, cmdArgs: rest, stdinFile, stdinBytes: stdinBuf.length });
      if ((state.pgRestoreExit ?? 0) !== 0) {
        process.stderr.write(state.pgRestoreStderr ?? "pg_restore failed\\n");
        process.exit(state.pgRestoreExit);
      }
      process.stdout.write(state.pgRestoreToc ?? "");
      process.exit(0);
    }

    if (cmd === "psql") {
      let user = null;
      let db = null;
      let singleTx = false;
      let hasX = false;
      let onErrorStop = false;
      let quiet = false;
      let at = false;
      let sep = null;
      let fileArg = null;
      let sqlArg = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-U") user = rest[++j];
        else if (a === "-d") db = rest[++j];
        else if (a === "-X") hasX = true;
        else if (a === "--single-transaction") singleTx = true;
        else if (a === "-v") {
          const val = rest[++j];
          if (val === "ON_ERROR_STOP=1") onErrorStop = true;
          else failLoud("unrecognised psql -v: " + val);
        } else if (a === "-q") quiet = true;
        else if (a === "-At" || a === "-tA") at = true;
        else if (a === "-A" || a === "-t") at = true;
        else if (a === "-F") sep = rest[++j];
        else if (a === "-f") fileArg = rest[++j];
        else if (a === "-c") sqlArg = rest[++j];
        else failLoud("unrecognised psql arg: " + a);
      }

      const readOnly = pgOptions.includes("default_transaction_read_only=on");

      if (fileArg === "-") {
        const stdinBuf = readStdinBytes();
        const stdinFile = saveStdin(stdinBuf);
        record({
          kind: "psql_write",
          container,
          interactive,
          user,
          db,
          hasX,
          singleTx,
          onErrorStop,
          pgOptions,
          readOnly,
          stdinFile,
          stdinBytes: stdinBuf.length,
        });
        if (state.applyCommitOnError || ((state.writeExit ?? 0) === 0 && state.writeUpdatesCatalog) || state.catalogReadFailAfterWrite) {
          const next = { ...state };
          if (state.applyCommitOnError || ((state.writeExit ?? 0) === 0 && state.writeUpdatesCatalog)) {
            next.currentCatalogRows = state.catalogAfterWrite;
          }
          if (state.catalogReadFailAfterWrite) {
            next.catalogReadExit = 1;
          }
          writeFileSync(process.env.FAKE_STATE_FILE, JSON.stringify(next));
        }
        if (state.writeStdout) process.stdout.write(state.writeStdout);
        if (state.writeStderr) process.stderr.write(state.writeStderr);
        process.exit(state.writeExit ?? 0);
      }

      if (sqlArg !== null) {
        const sqlLower = sqlArg.toLowerCase();
        const isClaim = /^\\s*begin\\s*;/.test(sqlLower) && sqlLower.includes("rollback") && sqlLower.includes("claim_post_processing");
        if (isClaim) {
          record({
            kind: "psql_claim",
            container,
            interactive,
            user,
            db,
            hasX,
            onErrorStop,
            quiet,
            at,
            pgOptions,
            readOnly,
            sql: sqlArg,
          });
          process.stdout.write((state.claimOutput ?? '{"status":"refused","reason":"not_found"}') + "\\n");
          process.exit(state.claimExit ?? 0);
        }

        let queryKind = null;
        let output = "";
        if (sqlLower.includes("provolatile") && sqlLower.includes("post_quota_next_local_midnight")) {
          queryKind = "volatility";
          output = (state.volatilityRows || []).join("\\n") + "\\n";
        } else if (sqlLower.includes("app_settings") || sqlLower.includes("post_quota_rollout") || sqlLower.includes("tiktok_daily_post_cap")) {
          queryKind = "settings";
          output = (state.settingsRows || []).join("\\n") + "\\n";
        } else if (sqlLower.includes("system_logs")) {
          queryKind = "refusal_log";
          if (typeof state.refusalLogRaw === "string") {
            output = state.refusalLogRaw;
          } else {
            const ref = state.refusalLog || { before: {}, after: {} };
            const allReasons = Array.from(new Set([...Object.keys(ref.before || {}), ...Object.keys(ref.after || {})])).sort();
            if (sqlLower.includes("filter") || (sqlLower.includes("before") && sqlLower.includes("after"))) {
              const idxBefore = sqlLower.indexOf("before");
              const idxAfter = sqlLower.indexOf("after");
              const afterFirst = idxAfter !== -1 && idxBefore !== -1 && idxAfter < idxBefore;
              output = allReasons
                .map((r) => {
                  const b = (ref.before && ref.before[r]) || 0;
                  const a = (ref.after && ref.after[r]) || 0;
                  return afterFirst ? [r, a, b].join("|") : [r, b, a].join("|");
                })
                .join("\\n");
              if (output) output += "\\n";
            } else {
              const isBefore = sqlLower.includes("60") || (sqlLower.includes("interval") && sqlLower.indexOf("interval") !== sqlLower.lastIndexOf("interval")) || sqlLower.includes("before");
              const bucket = isBefore ? (ref.before || {}) : (ref.after || {});
              output = Object.keys(bucket)
                .sort()
                .map((r) => [r, bucket[r]].join("|"))
                .join("\\n");
              if (output) output += "\\n";
            }
          }
        } else if (sqlLower.includes("pg_get_functiondef") && !sqlLower.includes("md5(")) {
          queryKind = "definitions";
          output = state.definitionsSql ?? "";
        } else if (sqlLower.includes("md5(") || (sqlLower.includes("prosecdef") && sqlLower.includes("proacl"))) {
          queryKind = "catalog";
          if ((state.catalogReadExit ?? 0) !== 0) {
            record({
              kind: "psql_read",
              queryKind,
              container,
              interactive,
              user,
              db,
              hasX,
              onErrorStop,
              quiet,
              at,
              sep,
              pgOptions,
              readOnly,
              sql: sqlArg,
            });
            process.stderr.write("ERROR: connection lost reading catalog\\n");
            process.exit(state.catalogReadExit);
          }
          const catRows = state.currentCatalogRows || [];
          output = catRows.length === 0 ? "" : catRows.join("\\n") + "\\n";
        } else if (sqlLower.includes("pg_proc") && sqlLower.includes("oid") && sqlLower.includes("proname")) {
          queryKind = "oids";
          const oidRows = state.currentCatalogRows || [];
          output = oidRows.length === 0
            ? ""
            : oidRows
                .map((row) => {
                  const parts = row.split("|");
                  return parts[0] + "|" + parts[1];
                })
                .join("\\n") + "\\n";
        } else {
          failLoud("unrecognised psql SQL: " + sqlArg);
        }

        record({
          kind: "psql_read",
          queryKind,
          container,
          interactive,
          user,
          db,
          hasX,
          onErrorStop,
          quiet,
          at,
          sep,
          pgOptions,
          readOnly,
          sql: sqlArg,
        });
        process.stdout.write(output);
        process.exit(0);
      }

      failLoud("psql missing -f - or -c: " + JSON.stringify(rest));
    }

    failLoud("unrecognised docker exec command: " + cmd);
  }

  failLoud("unrecognised docker args: " + JSON.stringify(args));
}

failLoud("unknown tool: " + tool);
`;

function createSandbox(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "postora-pr1-1-test-"));
  const binDir = join(root, "bin");
  const repoDir = join(root, "repo");
  const backupDir = join(root, "backups");
  const stackDir = join(root, "stack");
  const workDir = join(root, "work");
  const stdinDir = join(root, "stdin");
  const driverPath = join(root, "fake-driver.mjs");
  const statePath = join(root, "state.json");
  const callsPath = join(root, "calls.jsonl");
  const migrationFixtureFile = join(root, "migration-fixture.sql");

  for (const dir of [binDir, repoDir, backupDir, stackDir, workDir, stdinDir]) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(join(stackDir, ".env"), `ANON_KEY=${TEST_ANON_KEY}\n`, { mode: 0o600 });
  writeFileSync(migrationFixtureFile, overrides.migrationBytes ?? REAL_MIGRATION_BYTES);
  writeFileSync(driverPath, FAKE_DRIVER_SOURCE);
  writeFileSync(callsPath, "");

  const state = {
    realDateBin: REAL_DATE_BIN,
    fakeNow: FAKE_UTC_NOW,
    migrationRel: MIGRATION_REL,
    migrationFixtureFile,
    stackDir,
    anonKey: TEST_ANON_KEY,
    diskAvail: MIN_DISK_BYTES,
    gitFetchExit: 0,
    gitShowExit: 0,
    inspectOutput: VALID_REHEARSAL_INSPECT,
    inspectExit: 0,
    functionsGatewayStatus: 200,
    restGatewayStatus: 200,
    rpcStatusCode: 401,
    rpcStatusBody: { code: "42501", message: "permission denied for function post_quota_status" },
    rpcClaimCode: 401,
    rpcClaimBody: { code: "42501", message: "permission denied for function claim_post_processing" },
    restLogExit: 0,
    restLogs: "2026-12-23T14:00:00Z INFO: Schema cache loaded\n",
    restLogSequence: null,
    volatilityRows: DEFAULT_VOLATILITY_BEFORE,
    settingsRows: DEFAULT_SETTINGS_ROWS,
    currentCatalogRows: BASELINE_ROWS,
    definitionsSql: VALID_FUNCTIONS_BEFORE,
    pgDumpBase64: VALID_DUMP_BYTES.toString("base64"),
    pgDumpExit: 0,
    pgDumpPartial: false,
    pgRestoreToc: VALID_DUMP_TOC,
    pgRestoreExit: 0,
    claimOutput: '{"status":"refused","reason":"not_found"}',
    claimExit: 0,
    refusalLog: { before: {}, after: {} },
    logsBefore: "[background-jobs-worker] tick ok\n",
    logsAfter: "[background-jobs-worker] tick ok\n",
    writeExit: 0,
    writeStdout: "COMMIT\n",
    writeStderr: "",
    writeUpdatesCatalog: false,
    applyCommitOnError: false,
    catalogAfterWrite: AFTER_ROWS,
    ...overrides.state,
  };
  writeFileSync(statePath, JSON.stringify(state));

  for (const tool of ["docker", "git", "curl", "df", "date", "sleep"]) {
    const wrapper = join(binDir, tool);
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec "${process.execPath}" "${driverPath}" "${tool}" "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
  }

  return {
    root,
    binDir,
    repoDir,
    backupDir,
    stackDir,
    workDir,
    stdinDir,
    statePath,
    callsPath,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
    readState() {
      return JSON.parse(readFileSync(statePath, "utf8"));
    },
    updateState(patch) {
      const next = { ...this.readState(), ...patch };
      writeFileSync(statePath, JSON.stringify(next));
    },
    resetCalls() {
      writeFileSync(callsPath, "");
    },
    readCalls() {
      const text = readFileSync(callsPath, "utf8").trim();
      if (!text) return [];
      return text.split("\n").map((line) => JSON.parse(line));
    },
    // Runs the helper's real `backup` step against baseline state so tests
    // never assume the helper's receipt format.
    buildVerifiedSet(opts = {}) {
      const savedState = this.readState();
      this.updateState({
        currentCatalogRows: BASELINE_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_BEFORE,
        definitionsSql: VALID_FUNCTIONS_BEFORE,
        diskAvail: MIN_DISK_BYTES,
        pgDumpExit: 0,
        pgRestoreExit: 0,
        pgRestoreToc: VALID_DUMP_TOC,
      });
      const backupRes = this.run(["backup"]);
      assert.equal(backupRes.status, 0, `setup backup failed:\n${backupRes.combined}`);
      const entries = readdirSync(backupDir).filter((e) => e.startsWith("pr1-1-"));
      assert.equal(entries.length, 1, `expected one backup set dir, got ${entries}`);
      const setDir = join(backupDir, entries[0]);
      assert.equal(existsSync(join(setDir, "receipt.txt")), true, "setup backup wrote no receipt.txt");

      if (opts.includeExpected !== false) {
        const expected = opts.catalogExpected ?? `${AFTER_ROWS.map(shortRow).join("\n")}\n`;
        writeFileSync(join(setDir, "catalog-after.expected"), expected, { mode: 0o600 });
      }
      if (opts.includeCatalogAfter) {
        const afterText = opts.catalogAfter ?? `${AFTER_ROWS.join("\n")}\n`;
        writeFileSync(join(setDir, "catalog-after.txt"), afterText, { mode: 0o600 });
      }
      if (opts.includeApplyStart) {
        writeFileSync(join(setDir, "apply.start"), `${opts.applyStart ?? FAKE_UTC_NOW}\n`, { mode: 0o600 });
      }

      this.updateState(savedState);
      this.resetCalls();
      return setDir;
    },
    run(args = [], envOverrides = {}) {
      assert.ok(existsSync(SCRIPT_PATH), `release helper not found: ${SCRIPT_PATH}`);
      const env = {
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: root,
        DB_CONTAINER: PROD_CONTAINER,
        REPO: repoDir,
        BACKUP_DIR: backupDir,
        COMMIT: DEFAULT_COMMIT,
        API: "https://api.postora.cloud",
        STACK: stackDir,
        FAKE_STATE_FILE: statePath,
        FAKE_CALLS_FILE: callsPath,
        FAKE_STDIN_DIR: stdinDir,
        ...envOverrides,
      };
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete env[k];
      }
      if (!("SET_DIR" in envOverrides)) delete env.SET_DIR;
      if (!("REHEARSAL" in envOverrides)) delete env.REHEARSAL;
      if (!("APPROVED_ROLLBACK" in envOverrides)) delete env.APPROVED_ROLLBACK;
      for (const k of Object.keys(env)) {
        if ((k.startsWith("DOCKER_") || k.startsWith("COMPOSE_")) && !(k in envOverrides)) {
          delete env[k];
        }
      }
      const result = spawnSync("bash", [SCRIPT_PATH, ...args], {
        cwd: workDir,
        env,
        encoding: "utf8",
      });
      const calls = this.readCalls();
      const unexpected = calls.filter((c) => c.kind === "unexpected");
      assert.equal(
        unexpected.length,
        0,
        `fake received unexpected invocation(s): ${JSON.stringify(unexpected)}`,
      );
      return { ...result, combined: `${result.stdout}${result.stderr}`, calls };
    },
  };
}

function assertNoSecret(res, setDir) {
  assert.equal(res.stdout.includes(TEST_ANON_KEY), false, "ANON_KEY leaked to stdout");
  assert.equal(res.stderr.includes(TEST_ANON_KEY), false, "ANON_KEY leaked to stderr");
  if (setDir && existsSync(setDir)) {
    for (const entry of readdirSync(setDir)) {
      const full = join(setDir, entry);
      if (statSync(full).isFile()) {
        const text = readFileSync(full, "utf8");
        assert.equal(text.includes(TEST_ANON_KEY), false, `ANON_KEY leaked in ${entry}`);
      }
    }
  }
}

function assertReadOnlyScope(calls, { allowClaim = false } = {}) {
  for (const c of calls) {
    if (c.kind === "psql_write") {
      assert.fail(`unexpected write call in read-only step: ${JSON.stringify(c)}`);
    }
    if (c.kind === "psql_read") {
      assert.notEqual(c.user, "supabase_admin", "read used supabase_admin");
      assert.equal(c.readOnly, true, `read lacked default_transaction_read_only=on: ${c.sql}`);
    }
    if (c.kind === "psql_claim") {
      assert.equal(allowClaim, true, "unexpected claim call in this step");
      assert.notEqual(c.user, "supabase_admin", "claim call used supabase_admin");
      assert.equal(c.readOnly, false, "claim call must run without read-only option");
      assert.match(c.sql, /^\s*begin\s*;[\s\S]*rollback\s*;?\s*$/i, "claim call must be wrapped in begin; ... rollback");
    }
  }
}

function assertInspectBeforeExec(calls, container) {
  const inspectIdx = calls.findIndex((c) => c.kind === "docker_inspect");
  const execIdx = calls.findIndex((c) => c.kind === "psql_read" || c.kind === "psql_write" || c.kind === "psql_claim" || c.kind === "pg_dump" || c.kind === "pg_restore");
  assert.notEqual(inspectIdx, -1, "rehearsal mode must run docker inspect");
  assert.equal(calls[inspectIdx].container, container);
  assert.equal(calls[inspectIdx].format, "{{.HostConfig.NetworkMode}} {{.Config.Image}}");
  if (execIdx !== -1) {
    assert.ok(inspectIdx < execIdx, "docker inspect must run before any docker exec");
  }
}

function assertNoOperationalCalls(calls) {
  const bad = calls.filter(
    (c) =>
      c.kind === "psql_read" ||
      c.kind === "psql_write" ||
      c.kind === "psql_claim" ||
      c.kind === "pg_dump" ||
      c.kind === "pg_restore" ||
      c.tool === "git" ||
      c.tool === "curl" ||
      c.tool === "df",
  );
  assert.equal(bad.length, 0, `expected no docker exec/git/curl/df calls, got ${JSON.stringify(bad)}`);
}

function assertFailCheck(res, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(res.combined, new RegExp(`^FAIL\\s+${escaped}:`, "m"), `expected FAIL ${name}: in:\n${res.combined}`);
}

function assertPassCheck(res, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(res.combined, new RegExp(`^PASS\\s+${escaped}\\b`, "m"), `expected PASS ${name} in:\n${res.combined}`);
}

function assertSkipCheck(res, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(res.combined, new RegExp(`^SKIP\\s+${escaped}:`, "m"), `expected SKIP ${name}: in:\n${res.combined}`);
}

function assertRefused(res, reasonPattern) {
  assert.equal(res.status, 2, `expected exit 2, got ${res.status}:\n${res.combined}`);
  assert.match(res.combined, /^REFUSED\s+\S/m, `expected REFUSED <reason> in:\n${res.combined}`);
  if (reasonPattern) {
    assert.match(res.combined, new RegExp(`^REFUSED\\s+.*${reasonPattern.source}`, "m"), `expected REFUSED reason matching ${reasonPattern} in:\n${res.combined}`);
  }
}

function assertOutcome(res, expectedClass, detailPattern) {
  const lines = res.stdout.trimEnd().split("\n");
  const outcomeLines = res.combined.split("\n").filter((l) => l.startsWith("OUTCOME "));
  assert.equal(outcomeLines.length, 1, `expected exactly one OUTCOME line in:\n${res.combined}`);
  assert.equal(lines[lines.length - 1], outcomeLines[0], `OUTCOME line must be the last line of stdout:\n${res.combined}`);
  assert.match(outcomeLines[0], new RegExp(`^OUTCOME ${expectedClass}:`), `expected OUTCOME ${expectedClass}: in:\n${outcomeLines[0]}`);
  if (detailPattern) {
    assert.match(outcomeLines[0], detailPattern, `expected OUTCOME detail matching ${detailPattern} in:\n${outcomeLines[0]}`);
  }
}

// ===========================================================================
// A. Refusals and mode enforcement before any work
// ===========================================================================
describe("A. refusals and mode enforcement", () => {
  test("helper script is executable in the repository", () => {
    const mode = statSync(SCRIPT_PATH).mode;
    assert.ok((mode & 0o100) !== 0, `${SCRIPT_PATH} must carry owner execute bit (mode=${mode.toString(8)})`);
  });

  test("no step named exits 2 with zero external calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run([]);
      assertRefused(res);
      assert.equal(res.calls.length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("unknown step exits 2 with zero external calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["bogus-step"]);
      assertRefused(res);
      assert.equal(res.calls.length, 0);
    } finally {
      sb.cleanup();
    }
  });

  for (const step of ["apply", "verify", "rollback-rehearsal"]) {
    test(`${step} without SET_DIR exits 2 with no database call`, () => {
      const sb = createSandbox();
      try {
        const res = sb.run([step]);
        assertRefused(res);
        assertNoOperationalCalls(res.calls);
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const step of ["preflight", "backup", "apply", "verify", "watch", "rollback-rehearsal"]) {
    test(`${step} refuses invalid mode combinations (REHEARSAL/DB_CONTAINER)`, () => {
      const badModes = [
        { label: "REHEARSAL=1 with production container", env: { REHEARSAL: "1", DB_CONTAINER: PROD_CONTAINER } },
        { label: "REHEARSAL=1 with DB_CONTAINER unset", env: { REHEARSAL: "1", DB_CONTAINER: undefined } },
        { label: "REHEARSAL=0", env: { REHEARSAL: "0", DB_CONTAINER: PROD_CONTAINER } },
        { label: "non-production container without REHEARSAL=1", env: { DB_CONTAINER: REHEARSAL_CONTAINER } },
      ];
      for (const mode of badModes) {
        const sb = createSandbox();
        try {
          const res = sb.run([step], { SET_DIR: "/nonexistent-set", ...mode.env });
          assertRefused(res);
          assertNoOperationalCalls(res.calls);
        } finally {
          sb.cleanup();
        }
      }
    });
  }

  for (const step of ["preflight", "backup", "apply", "verify", "watch", "rollback-rehearsal"]) {
    test(`${step} refuses redirected DOCKER_* and COMPOSE_* environment variables`, () => {
      const vars = [
        ["DOCKER_HOST", "tcp://127.0.0.1:2375"],
        ["DOCKER_CONTEXT", "other-context"],
        ["COMPOSE_PROJECT_NAME", "other-project"],
        ["COMPOSE_FILE", "/tmp/other-compose.yml"],
      ];
      for (const [name, value] of vars) {
        const sb = createSandbox();
        try {
          const res = sb.run([step], { SET_DIR: "/nonexistent-set", [name]: value });
          assertRefused(res, new RegExp(name));
          assert.equal(res.calls.length, 0, `${step} with ${name} must make zero external calls`);
        } finally {
          sb.cleanup();
        }
      }
    });
  }

  for (const step of ["preflight", "backup", "watch"]) {
    test(`${step} exits 2 with REHEARSAL=1 even on a valid rehearsal container`, () => {
      const sb = createSandbox({ state: { inspectOutput: VALID_REHEARSAL_INSPECT } });
      try {
        const res = sb.run([step], { REHEARSAL: "1", DB_CONTAINER: REHEARSAL_CONTAINER });
        assertRefused(res);
        assertNoOperationalCalls(res.calls);
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const step of ["apply", "verify", "rollback-rehearsal"]) {
    test(`${step} refuses rehearsal container failing docker inspect`, () => {
      const badInspects = [
        { label: "compose network", output: "postorasupabase_default supabase/postgres:17.6.1.138" },
        { label: "wrong image", output: "none postgres:16" },
        { label: "empty answer", output: "" },
      ];
      for (const bad of badInspects) {
        const sb = createSandbox({ state: { inspectOutput: bad.output } });
        try {
          const res = sb.run([step], {
            SET_DIR: "/nonexistent-set",
            REHEARSAL: "1",
            DB_CONTAINER: REHEARSAL_CONTAINER,
          });
          assertRefused(res);
          assertNoOperationalCalls(res.calls);
        } finally {
          sb.cleanup();
        }
      }
    });
  }

  test("rollback-rehearsal in production mode without APPROVED_ROLLBACK=1 exits 2 with no database call", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["rollback-rehearsal"], { SET_DIR: setDir, DB_CONTAINER: PROD_CONTAINER });
      assertRefused(res);
      assertNoOperationalCalls(res.calls);
    } finally {
      sb.cleanup();
    }
  });

  test("rollback-rehearsal in production mode with APPROVED_ROLLBACK=1 proceeds", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: PROD_CONTAINER,
        APPROVED_ROLLBACK: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
    } finally {
      sb.cleanup();
    }
  });

  for (const step of ["apply", "verify", "rollback-rehearsal"]) {
    test(`${step} refuses SET_DIR containing whitespace with zero tool calls`, () => {
      const sb = createSandbox({ state: { inspectOutput: VALID_REHEARSAL_INSPECT } });
      try {
        const res = sb.run([step], {
          SET_DIR: join(sb.backupDir, "dir with space", "set"),
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        });
        assertRefused(res);
        assert.equal(res.calls.length, 0, `${step} with spaced SET_DIR must make zero tool calls`);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("backup refuses BACKUP_DIR containing whitespace with zero tool calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["backup"], { BACKUP_DIR: join(sb.root, "backup dir with space") });
      assertRefused(res);
      assert.equal(res.calls.length, 0, "backup with spaced BACKUP_DIR must make zero tool calls");
    } finally {
      sb.cleanup();
    }
  });

  for (const badMin of ["08", "010", "1.5", "-5", "abc"]) {
    test(`watch ${badMin} exits 2 with REFUSED and zero tool calls`, () => {
      const sb = createSandbox();
      try {
        const res = sb.run(["watch", badMin]);
        assertRefused(res);
        assert.equal(res.calls.length, 0, `watch ${badMin} must make zero tool calls`);
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const goodMin of ["1", "45"]) {
    test(`watch ${goodMin} runs cleanly`, () => {
      const sb = createSandbox();
      try {
        const res = sb.run(["watch", goodMin]);
        assert.equal(res.status, 0, res.combined);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("empty and short catalog reads fail catalog/identity/definitions and preconditions", () => {
    for (const [label, rows] of [["empty", []], ["7 rows", BASELINE_ROWS.slice(0, 7)]]) {
      // preflight
      {
        const sb = createSandbox({ state: { currentCatalogRows: rows } });
        try {
          const res = sb.run(["preflight"]);
          assert.equal(res.status, 1, `preflight [${label}]:\n${res.combined}`);
          assertFailCheck(res, "catalog");
        } finally {
          sb.cleanup();
        }
      }
      // backup
      {
        const sb = createSandbox({ state: { currentCatalogRows: rows } });
        try {
          const res = sb.run(["backup"]);
          assert.equal(res.status, 1, `backup [${label}]:\n${res.combined}`);
          assertFailCheck(res, "catalog");
          for (const d of readdirSync(sb.backupDir).filter((e) => e.startsWith("pr1-1-"))) {
            assert.equal(existsSync(join(sb.backupDir, d, "receipt.txt")), false);
          }
        } finally {
          sb.cleanup();
        }
      }
      // verify
      {
        const sb = createSandbox({
          state: { currentCatalogRows: rows, volatilityRows: DEFAULT_VOLATILITY_AFTER },
        });
        try {
          const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
          const res = sb.run(["verify"], { SET_DIR: setDir });
          assert.equal(res.status, 1, `verify [${label}]:\n${res.combined}`);
          assertFailCheck(res, "identity");
          assertFailCheck(res, "definitions");
        } finally {
          sb.cleanup();
        }
      }
      // apply preconditions (must refuse even if catalog-before.txt is also empty)
      {
        const sb = createSandbox({ state: { currentCatalogRows: rows } });
        try {
          const setDir = sb.buildVerifiedSet();
          const res = sb.run(["apply"], { SET_DIR: setDir });
          assertRefused(res);
          assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
        } finally {
          sb.cleanup();
        }
      }
      // rollback-rehearsal preconditions
      {
        const sb = createSandbox({ state: { currentCatalogRows: rows } });
        try {
          const setDir = sb.buildVerifiedSet();
          const res = sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: PROD_CONTAINER,
            APPROVED_ROLLBACK: "1",
          });
          assertRefused(res);
          assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
        } finally {
          sb.cleanup();
        }
      }
    }
  });
});

// ===========================================================================
// B. preflight
// ===========================================================================
describe("B. preflight", () => {
  test("passes when production matches baseline and keeps all reads read-only", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 0, res.combined);
      for (const name of [
        "file",
        "disk",
        "volatility",
        "settings",
        "catalog",
        "oids",
        "functions gateway",
        "rest gateway",
        "rpc routing",
        "rest log",
      ]) {
        assertPassCheck(res, name);
      }
      assert.doesNotMatch(res.combined, /^FAIL\s+/m);
      assertReadOnlyScope(res.calls, { allowClaim: false });
      const restLogs = res.calls.filter((c) => c.kind === "rest_logs");
      assert.equal(restLogs.length, 1);
      assert.equal(restLogs[0].since, "168h");
      assert.equal(restLogs[0].cwd, sb.stackDir);
      assert.equal(res.calls.filter((c) => c.kind === "probe_rpc").length, 2);
      assertNoSecret(res);
    } finally {
      sb.cleanup();
    }
  });

  test("fails file when migration hash differs", () => {
    const sb = createSandbox({ migrationBytes: Buffer.from("-- tampered migration\n") });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "file");
      assertReadOnlyScope(res.calls);
    } finally {
      sb.cleanup();
    }
  });

  test("fails disk when free space is below 10000000000 bytes", () => {
    const sb = createSandbox({ state: { diskAvail: MIN_DISK_BYTES - 1 } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "disk");
    } finally {
      sb.cleanup();
    }
  });

  test("fails volatility when a counter is not s", () => {
    const sb = createSandbox({
      state: {
        volatilityRows: [
          "post_quota_next_local_midnight|s",
          "post_quota_usage|v",
          "post_tiktok_daily_usage|s",
        ],
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "volatility");
    } finally {
      sb.cleanup();
    }
  });

  test("fails settings when a setting differs", () => {
    const sb = createSandbox({
      state: {
        settingsRows: [
          `post_quota_rollout|{"mode": "publish_date", "public_guard": true}`,
          `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
        ],
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "settings");
    } finally {
      sb.cleanup();
    }
  });

  test("fails catalog when a single MD5 changes", () => {
    const drifted = [...BASELINE_ROWS];
    drifted[0] = drifted[0].replace("39fffb10eed233f964fcfb1311622b38", "00000000000000000000000000000000");
    const sb = createSandbox({ state: { currentCatalogRows: drifted } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "catalog");
    } finally {
      sb.cleanup();
    }
  });

  test("fails oids when an OID differs", () => {
    const drifted = [...BASELINE_ROWS];
    drifted[0] = drifted[0].replace("|1040196|", "|9999999|");
    const sb = createSandbox({ state: { currentCatalogRows: drifted } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "oids");
    } finally {
      sb.cleanup();
    }
  });

  test("fails functions gateway when status is not 200", () => {
    const sb = createSandbox({ state: { functionsGatewayStatus: 502 } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "functions gateway");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rest gateway when status is not 200", () => {
    const sb = createSandbox({ state: { restGatewayStatus: 503 } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rest gateway");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rest log when docker compose logs exits nonzero", () => {
    const sb = createSandbox({ state: { restLogExit: 1 } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rest log");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rest log when Schema cache loaded line is absent", () => {
    const sb = createSandbox({ state: { restLogs: "2026-12-23T14:00:00Z INFO: Listening\n" } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rest log");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rpc routing when post_quota_status returns 404 PGRST202", () => {
    const sb = createSandbox({
      state: { rpcStatusCode: 404, rpcStatusBody: { code: "PGRST202", message: "not found" } },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rpc routing");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rpc routing when claim_post_processing returns 200", () => {
    const sb = createSandbox({
      state: { rpcClaimCode: 200, rpcClaimBody: { code: "42501" } },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rpc routing");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rpc routing when body code is not 42501", () => {
    const sb = createSandbox({
      state: { rpcClaimCode: 401, rpcClaimBody: { code: "PGRST301", message: "JWT expired" } },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rpc routing");
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// C. backup
// ===========================================================================
describe("C. backup", () => {
  function findOnlySetDir(backupDir) {
    const entries = readdirSync(backupDir).filter((e) => e.startsWith("pr1-1-"));
    assert.equal(entries.length, 1, `expected one pr1-1-* dir in ${backupDir}, got ${entries}`);
    return join(backupDir, entries[0]);
  }

  test("creates mode-0700 set with mode-0600 artifacts and valid receipt", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "disk");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(statSync(setDir).mode & 0o777, 0o700, "set dir must be mode 0700");

      for (const file of readdirSync(setDir)) {
        const mode = statSync(join(setDir, file)).mode & 0o777;
        assert.equal(mode, 0o600, `${file} must be mode 0600`);
      }

      assert.deepEqual(readFileSync(join(setDir, "migration.sql")), REAL_MIGRATION_BYTES);
      assert.deepEqual(readFileSync(join(setDir, "db.dump")), VALID_DUMP_BYTES);
      assert.equal(readFileSync(join(setDir, "db.dump.toc"), "utf8"), VALID_DUMP_TOC);

      const defs = readFileSync(join(setDir, "functions-before.sql"), "utf8");
      const trimmedBlocks = defs
        .split(/(?=CREATE OR REPLACE FUNCTION public\.)/)
        .map((s) => s.trim())
        .filter(Boolean);
      assert.equal(trimmedBlocks.length, 5);
      for (const block of trimmedBlocks) {
        assert.ok(block.endsWith(";"), `function definition must end with ;: ${block.slice(0, 60)}`);
      }

      const catalog = readFileSync(join(setDir, "catalog-before.txt"), "utf8").trim().split("\n");
      assert.deepEqual(catalog, BASELINE_ROWS);

      const receipt = readFileSync(join(setDir, "receipt.txt"), "utf8");
      for (const name of ["migration.sql", "db.dump", "db.dump.toc", "functions-before.sql", "catalog-before.txt"]) {
        const buf = readFileSync(join(setDir, name));
        assert.ok(receipt.includes(name), `receipt missing ${name}`);
        assert.ok(receipt.includes(String(buf.length)), `receipt missing byte size for ${name}`);
        assert.ok(receipt.includes(sha256(buf)), `receipt missing/mismatched SHA-256 for ${name}`);
      }

      assertReadOnlyScope(res.calls);
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("fails with no receipt and removes partial db.dump when pg_dump exits nonzero", () => {
    const sb = createSandbox({ state: { pgDumpExit: 1, pgDumpPartial: true } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "dump");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
      assert.equal(existsSync(join(setDir, "db.dump")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails listing with no receipt when pg_restore -l exits nonzero", () => {
    const sb = createSandbox({ state: { pgRestoreExit: 1 } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "listing");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails listing with no receipt when pg_restore -l lists nothing", () => {
    const sb = createSandbox({ state: { pgRestoreToc: "" } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "listing");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails definitions with no receipt when only four statements are returned", () => {
    const sb = createSandbox({ state: { definitionsSql: makeFunctionsBeforeSql(4, true) } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails definitions with no receipt when five statements are unterminated", () => {
    const sb = createSandbox({ state: { definitionsSql: makeFunctionsBeforeSql(5, false) } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails migration copy with no receipt and removes migration.sql when hash differs", () => {
    const sb = createSandbox({ migrationBytes: Buffer.from("-- corrupted copy\n") });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "migration copy");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
      assert.equal(existsSync(join(setDir, "migration.sql")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails catalog with no receipt when catalog differs from baseline", () => {
    const drifted = [...BASELINE_ROWS];
    drifted[1] = drifted[1].replace("3a4a4d7d96fa7f65babc95c6d5476c4c", "ffffffffffffffffffffffffffffffff");
    const sb = createSandbox({ state: { currentCatalogRows: drifted } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "catalog");
      const setDir = findOnlySetDir(sb.backupDir);
      assert.equal(existsSync(join(setDir, "receipt.txt")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("fails disk with no receipt when free space is below threshold", () => {
    const sb = createSandbox({ state: { diskAvail: MIN_DISK_BYTES - 1 } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "disk");
      const dirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("pr1-1-"));
      for (const d of dirs) {
        assert.equal(existsSync(join(sb.backupDir, d, "receipt.txt")), false);
      }
    } finally {
      sb.cleanup();
    }
  });
});

function badAppliedCatalogs() {
  const baselineShort = BASELINE_ROWS.map(shortRow);
  const afterShort = AFTER_ROWS.map(shortRow);

  const oneReplacedBaseline = afterShort.map((row) =>
    row.startsWith("claim_post_processing|")
      ? row.replace(AFTER_MD5.claim_post_processing, "39fffb10eed233f964fcfb1311622b38")
      : row,
  );
  const oneAdvisoryDrifted = afterShort.map((row) =>
    row.startsWith("post_quota_status|")
      ? row.replace("4a4f7147ff2d5f0157a39c57565e6461", "77777777777777777777777777777777")
      : row,
  );
  const invalidMd5 = afterShort.map((row) =>
    row.startsWith("claim_post_processing|")
      ? row.replace(AFTER_MD5.claim_post_processing, "not-a-valid-md5-hash")
      : row,
  );

  return [
    ["baseline", `${baselineShort.join("\n")}\n`],
    ["replaced function keeps baseline hash", `${oneReplacedBaseline.join("\n")}\n`],
    ["advisory row differs from baseline", `${oneAdvisoryDrifted.join("\n")}\n`],
    ["non-32-hex hash", `${invalidMd5.join("\n")}\n`],
  ];
}

// ===========================================================================
// D. apply
// ===========================================================================
describe("D. apply", () => {
  function assertExit2NoWrite(res) {
    assertRefused(res, /preconditions:/);
    assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, "must make no write call");
  }

  test("exits 2 with REFUSED preconditions and no write when receipt and catalog-before.txt are both empty against empty read", () => {
    const sb = createSandbox({ state: { currentCatalogRows: [] } });
    try {
      const setDir = sb.buildVerifiedSet();
      const catFile = join(setDir, "catalog-before.txt");
      const oldBuf = readFileSync(catFile);
      const oldHash = sha256(oldBuf);
      const oldSize = String(oldBuf.length);
      const emptyHash = sha256(Buffer.alloc(0));
      writeFileSync(catFile, "", { mode: 0o600 });
      const receiptPath = join(setDir, "receipt.txt");
      const updated = readFileSync(receiptPath, "utf8")
        .split("\n")
        .map((line) => {
          if (!line.includes("catalog-before.txt")) return line;
          return line
            .replace(oldHash, emptyHash)
            .replace(new RegExp(`\\b${oldSize}\\b`), "0");
        })
        .join("\n");
      writeFileSync(receiptPath, updated, { mode: 0o600 });
      assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  for (const [label, content] of badAppliedCatalogs()) {
    test(`exits 2 with REFUSED preconditions and no write/OUTCOME when catalog-after.expected is ${label}`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: content });
        const res = sb.run(["apply"], { SET_DIR: setDir });
        assertExit2NoWrite(res);
        assert.doesNotMatch(res.combined, /^OUTCOME /m, "refused apply must print no OUTCOME line");
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const file of ["catalog-before.txt", "receipt.txt"]) {
    test(`exits 2 with REFUSED preconditions and no write when ${file} is unreadable`, { skip: process.getuid?.() === 0 }, () => {
      const sb = createSandbox();
      let target = null;
      try {
        const setDir = sb.buildVerifiedSet();
        target = join(setDir, file);
        chmodSync(target, 0o000);
        const res = sb.run(["apply"], { SET_DIR: setDir });
        assertExit2NoWrite(res);
        assert.doesNotMatch(res.combined, /Permission denied/i);
      } finally {
        if (target && existsSync(target)) chmodSync(target, 0o600);
        sb.cleanup();
      }
    });
  }

  test("exits 2 with no write call when receipt.txt is missing", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      rmSync(join(setDir, "receipt.txt"));
      assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  for (const file of ["migration.sql", "functions-before.sql", "catalog-before.txt"]) {
    test(`exits 2 with no write call when ${file} differs from receipt`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet();
        const full = join(setDir, file);
        writeFileSync(full, `${readFileSync(full, "utf8")}\n-- tampered\n`, { mode: 0o600 });
        assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
      } finally {
        sb.cleanup();
      }
    });
  }

  test("exits 2 with no write call when current catalog differs from catalog-before.txt", () => {
    const drifted = [...BASELINE_ROWS];
    drifted[0] = drifted[0].replace("39fffb10eed233f964fcfb1311622b38", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const sb = createSandbox({ state: { currentCatalogRows: drifted } });
    try {
      const setDir = sb.buildVerifiedSet();
      assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when catalog-after.expected is missing in production mode", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  for (const [label, content] of [
    ["empty", ""],
    ["7 rows", `${AFTER_ROWS.map(shortRow).slice(0, 7).join("\n")}\n`],
    ["9 rows", `${[...AFTER_ROWS.map(shortRow), AFTER_ROWS.map(shortRow)[0]].join("\n")}\n`],
  ]) {
    test(`exits 2 with no write call when catalog-after.expected is ${label}`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: content });
        assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
      } finally {
        sb.cleanup();
      }
    });
  }

  test("exits 2 with no write call when catalog-after.expected is unreadable", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox();
    let expectedPath = null;
    try {
      const setDir = sb.buildVerifiedSet();
      expectedPath = join(setDir, "catalog-after.expected");
      chmodSync(expectedPath, 0o000);
      assertExit2NoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      if (expectedPath && existsSync(expectedPath)) chmodSync(expectedPath, 0o600);
      sb.cleanup();
    }
  });

  test("applies once, records apply.start/log/exit, saves catalog-after.txt, prints OUTCOME applied", () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
        writeStdout: "NOTIFY\n",
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);
      assertOutcome(res, "applied");
      assert.deepEqual(readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n"), AFTER_ROWS);

      const writes = res.calls.filter((c) => c.kind === "psql_write");
      assert.equal(writes.length, 1, "must make exactly one write call");
      const w = writes[0];
      assert.equal(w.interactive, true);
      assert.equal(w.container, PROD_CONTAINER);
      assert.equal(w.user, "supabase_admin");
      assert.equal(w.db, "postgres");
      assert.equal(w.hasX, true);
      assert.equal(w.singleTx, true);
      assert.equal(w.onErrorStop, true);
      assert.equal(w.readOnly, false, "apply write must not carry read-only option");
      assert.deepEqual(readFileSync(w.stdinFile), REAL_MIGRATION_BYTES);

      const dateIdx = res.calls.findIndex((c) => c.kind === "date");
      const writeIdx = res.calls.findIndex((c) => c.kind === "psql_write");
      assert.ok(dateIdx !== -1 && dateIdx < writeIdx, "apply.start must be recorded before write call");
      assert.equal(readFileSync(join(setDir, "apply.start"), "utf8").trim(), FAKE_UTC_NOW);

      for (const c of res.calls.filter((x) => x.kind === "psql_read")) {
        assert.equal(c.readOnly, true, `non-write read lacked read-only: ${c.sql}`);
      }

      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "0");
      assert.match(readFileSync(join(setDir, "apply.log"), "utf8"), /NOTIFY/);
      assertPassCheck(res, "schema cache");
      assertPassCheck(res, "rpc routing");
      assertPassCheck(res, "claim call");
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("REHEARSAL=1 allows missing catalog-after.expected, inspects first, skips schema cache, writes catalog-after.txt, prints OUTCOME applied", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assertOutcome(res, "applied");
      assertInspectBeforeExec(res.calls, REHEARSAL_CONTAINER);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 0);
      assertSkipCheck(res, "schema cache");
      assertSkipCheck(res, "functions gateway");
      assertSkipCheck(res, "rest gateway");
      assertSkipCheck(res, "rpc routing");
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0, "rehearsal apply must make no curl call");
      assert.equal(existsSync(join(setDir, "catalog-after.txt")), true);
    } finally {
      sb.cleanup();
    }
  });

  for (const writeExit of [0, 3]) {
    test(`REHEARSAL=1 with 9-row catalog after write (exit ${writeExit}) prints OUTCOME unexpected`, () => {
      const nineRows = [...AFTER_ROWS, AFTER_ROWS[0]];
      const sb = createSandbox({
        state: {
          inspectOutput: VALID_REHEARSAL_INSPECT,
          writeExit,
          writeStderr: writeExit === 0 ? "" : "ERROR: failed\n",
          writeUpdatesCatalog: true,
          applyCommitOnError: true,
          catalogAfterWrite: nineRows,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false });
        const res = sb.run(["apply"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        });
        assert.equal(res.status, 1, res.combined);
        assertOutcome(res, "unexpected");
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const [label, badHash] of [
    ["empty hash", ""],
    ["non-32-hex hash", "not-32-hex"],
  ]) {
    test(`REHEARSAL=1 with ${label} on replaced function after write prints OUTCOME unexpected`, () => {
      const badRows = AFTER_ROWS.map((row) =>
        row.startsWith("claim_post_processing|")
          ? row.replace(AFTER_MD5.claim_post_processing, badHash)
          : row,
      );
      const sb = createSandbox({
        state: {
          inspectOutput: VALID_REHEARSAL_INSPECT,
          writeExit: 0,
          writeUpdatesCatalog: true,
          catalogAfterWrite: badRows,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false });
        const res = sb.run(["apply"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        });
        assert.equal(res.status, 1, res.combined);
        assertOutcome(res, "unexpected");
      } finally {
        sb.cleanup();
      }
    });
  }

  test("production apply with failing catalog read after write prints OUTCOME unexpected", () => {
    const sb = createSandbox({
      state: {
        writeExit: 0,
        catalogReadFailAfterWrite: true,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertOutcome(res, "unexpected");
    } finally {
      sb.cleanup();
    }
  });

  test("REHEARSAL=1 failed write with catalog unchanged prints OUTCOME rolled_back", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        writeExit: 3,
        writeStderr: "ERROR: something else failed\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertOutcome(res, "rolled_back");
    } finally {
      sb.cleanup();
    }
  });

  test("failing write with lock timeout and catalog unchanged saves catalog-after.txt and prints OUTCOME rolled_back", () => {
    const sb = createSandbox({
      state: {
        writeExit: 3,
        writeStderr: "ERROR: canceling statement due to lock timeout\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}:\n${res.combined}`);
      assertOutcome(res, "rolled_back", /lock timeout/i);
      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "3");
      assert.match(readFileSync(join(setDir, "apply.log"), "utf8"), /canceling statement due to lock timeout/);
      assert.deepEqual(readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n"), BASELINE_ROWS);
      assert.match(res.combined, /^(PASS|FAIL)\s+volatility\b/m);
      assert.match(res.combined, /^(PASS|FAIL)\s+definitions\b/m);
    } finally {
      sb.cleanup();
    }
  });

  test("failing write with other error and catalog unchanged prints OUTCOME rolled_back without lock timeout", () => {
    const sb = createSandbox({
      state: {
        writeExit: 3,
        writeStderr: "ERROR: syntax error at or near SELECT\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}:\n${res.combined}`);
      assertOutcome(res, "rolled_back");
      const outcomeLine = res.combined.split("\n").find((l) => l.startsWith("OUTCOME "));
      assert.doesNotMatch(outcomeLine, /lock timeout/i);
    } finally {
      sb.cleanup();
    }
  });

  test("failing write whose commit landed prints OUTCOME applied_acknowledgement_lost and exits 1", () => {
    const sb = createSandbox({
      state: {
        writeExit: 255,
        writeStderr: "connection lost while reading commit acknowledgement\n",
        applyCommitOnError: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}:\n${res.combined}`);
      assertOutcome(res, "applied_acknowledgement_lost");
      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "255");
      assert.match(res.combined, /^(PASS|FAIL)\s+definitions\b/m);
      assert.doesNotMatch(res.combined, /nothing was applied/i);
    } finally {
      sb.cleanup();
    }
  });

  test("write exit 0 with catalog not matching expected prints OUTCOME unexpected and exits 1", () => {
    const sb = createSandbox({
      state: {
        writeExit: 0,
        writeUpdatesCatalog: false,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertOutcome(res, "unexpected");
    } finally {
      sb.cleanup();
    }
  });

  test("catalog matching neither before nor expected prints OUTCOME unexpected and exits 1", () => {
    const thirdState = [...AFTER_ROWS];
    thirdState[0] = thirdState[0].replace(AFTER_MD5.claim_post_processing, "88888888888888888888888888888888");
    const sb = createSandbox({
      state: {
        writeExit: 3,
        writeStderr: "ERROR: partial drift\n",
        applyCommitOnError: true,
        catalogAfterWrite: thirdState,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertOutcome(res, "unexpected");
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// E. verify
// ===========================================================================
describe("E. verify", () => {
  function afterSandbox(stateOverrides = {}) {
    return createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
        ...stateOverrides,
      },
    });
  }

  test("passes on expected after-state with rpc routing, schema cache, and rolled-back claim call", () => {
    const sb = afterSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);
      for (const name of [
        "volatility",
        "identity",
        "definitions",
        "settings",
        "functions gateway",
        "rest gateway",
        "rpc routing",
        "schema cache",
        "claim call",
        "refusal log",
      ]) {
        assertPassCheck(res, name);
      }
      assertReadOnlyScope(res.calls, { allowClaim: true });
      assert.equal(res.calls.filter((c) => c.kind === "psql_claim").length, 1);
      const restLogs = res.calls.filter((c) => c.kind === "rest_logs");
      assert.equal(restLogs.length, 1);
      assert.equal(restLogs[0].since, FAKE_UTC_NOW);
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("fails volatility when a counter is still s", () => {
    const sb = afterSandbox({
      volatilityRows: [
        "post_quota_next_local_midnight|s",
        "post_quota_usage|s",
        "post_tiktok_daily_usage|v",
      ],
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "volatility");
    } finally {
      sb.cleanup();
    }
  });

  test("fails identity when ACL changes on a replaced function", () => {
    const rows = [...AFTER_ROWS];
    rows[0] = rows[0].replace(BASE_ACL, `${BASE_ACL},anon=X/supabase_admin`);
    const sb = afterSandbox({ currentCatalogRows: rows });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "identity");
    } finally {
      sb.cleanup();
    }
  });

  test("fails identity when owner changes on a replaced function", () => {
    const rows = [...AFTER_ROWS];
    rows[0] = rows[0].replace("|t|supabase_admin|", "|t|postgres|");
    const sb = afterSandbox({ currentCatalogRows: rows });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "identity");
    } finally {
      sb.cleanup();
    }
  });

  test("fails definitions when one MD5 differs from catalog-after.expected", () => {
    const rows = [...AFTER_ROWS];
    rows[0] = rows[0].replace(AFTER_MD5.claim_post_processing, "99999999999999999999999999999999");
    const sb = afterSandbox({ currentCatalogRows: rows });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
    } finally {
      sb.cleanup();
    }
  });

  test("fails settings when a setting changed", () => {
    const sb = afterSandbox({
      settingsRows: [
        `post_quota_rollout|{"mode": "creation_date", "public_guard": true}`,
        `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
      ],
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "settings");
    } finally {
      sb.cleanup();
    }
  });

  test("fails functions gateway when status is not 200", () => {
    const sb = afterSandbox({ functionsGatewayStatus: 500 });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "functions gateway");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rest gateway when status is not 200", () => {
    const sb = afterSandbox({ restGatewayStatus: 503 });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rest gateway");
    } finally {
      sb.cleanup();
    }
  });

  test("fails rpc routing when probe returns 404 PGRST202", () => {
    const sb = afterSandbox({
      rpcClaimCode: 404,
      rpcClaimBody: { code: "PGRST202", message: "could not find function" },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rpc routing");
    } finally {
      sb.cleanup();
    }
  });

  test("fails schema cache when apply.start is missing in production mode", () => {
    const sb = afterSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: false });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "schema cache");
      assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  for (const [label, stamp] of [
    ["empty", ""],
    ["non-UTC stamp", "not-a-timestamp\n"],
  ]) {
    test(`fails schema cache and reads no rest logs when apply.start is ${label}`, () => {
      const sb = afterSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: false });
        writeFileSync(join(setDir, "apply.start"), stamp, { mode: 0o600 });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "schema cache");
        assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 0);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("standalone production verify saves catalog-after.txt even when definitions fails", () => {
    const rows = [...AFTER_ROWS];
    rows[0] = rows[0].replace(AFTER_MD5.claim_post_processing, "99999999999999999999999999999999");
    const sb = afterSandbox({ currentCatalogRows: rows });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      assert.deepEqual(readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n"), rows);
    } finally {
      sb.cleanup();
    }
  });

  for (const [label, content] of [
    ["empty", ""],
    ["7 rows", `${AFTER_ROWS.map(shortRow).slice(0, 7).join("\n")}\n`],
  ]) {
    test(`verify fails definitions in production mode when catalog-after.expected is ${label}`, () => {
      const sb = afterSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: content });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "definitions");
      } finally {
        sb.cleanup();
      }
    });
  }

  // Contract note: "up to 10 times, sleep 3 apart" allows either 9 sleeps
  // (between attempts 1..10) or 10 sleeps (after each failed attempt).
  test("passes schema cache when Schema cache loaded appears on attempt 3", () => {
    const sb = afterSandbox({
      restLogSequence: [
        "INFO: waiting\n",
        "INFO: reloading\n",
        "INFO: Schema cache loaded\n",
      ],
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "schema cache");
      assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 3);
      const sleeps = res.calls.filter((c) => c.kind === "sleep");
      assert.ok(sleeps.length >= 2 && sleeps.length <= 3, `unexpected sleep count: ${sleeps.length}`);
    } finally {
      sb.cleanup();
    }
  });

  test("fails schema cache after 10 attempts without Schema cache loaded", () => {
    const sb = afterSandbox({ restLogs: "INFO: still no reload line\n" });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "schema cache");
      assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 10);
      const sleeps = res.calls.filter((c) => c.kind === "sleep");
      assert.ok(sleeps.length >= 9 && sleeps.length <= 10, `unexpected sleep count: ${sleeps.length}`);
    } finally {
      sb.cleanup();
    }
  });

  test("fails claim call when answer is not refused/not_found", () => {
    const sb = afterSandbox({ claimOutput: '{"status":"claimed","reason":"ok"}' });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "claim call");
    } finally {
      sb.cleanup();
    }
  });

  // Contract note: runbook does not prescribe whether system_logs is queried
  // in one aggregated query or two window queries; the fake handles both shapes.
  test("fails refusal log when a new refusal reason appears in the last 30 minutes", () => {
    const sb = afterSandbox({ refusalLog: { before: {}, after: { unexpected_lock_refusal: 2 } } });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "refusal log");
    } finally {
      sb.cleanup();
    }
  });

  test("REHEARSAL=1 inspects first, skips schema cache, ignores OIDs, and saves catalog-after.txt", () => {
    const renumbered = AFTER_ROWS.map((row, idx) => {
      const parts = row.split("|");
      parts[1] = String(2000000 + idx);
      return parts.join("|");
    });
    const sb = afterSandbox({
      inspectOutput: VALID_REHEARSAL_INSPECT,
      currentCatalogRows: renumbered,
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeApplyStart: false });
      const res = sb.run(["verify"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assertInspectBeforeExec(res.calls, REHEARSAL_CONTAINER);
      assertSkipCheck(res, "schema cache");
      assertSkipCheck(res, "functions gateway");
      assertSkipCheck(res, "rest gateway");
      assertSkipCheck(res, "rpc routing");
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0, "rehearsal verify must make no curl call");
      assert.equal(res.calls.filter((c) => c.kind === "rest_logs").length, 0);
      assertPassCheck(res, "identity");
      assertPassCheck(res, "definitions");
      const saved = readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n");
      assert.equal(saved.length, 8);
    } finally {
      sb.cleanup();
    }
  });

  test("verify with unreadable apply.start fails schema cache, continues claim/refusal, prints no shell error", { skip: process.getuid?.() === 0 }, () => {
    const sb = afterSandbox();
    let startPath = null;
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      startPath = join(setDir, "apply.start");
      chmodSync(startPath, 0o000);
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "schema cache");
      assertPassCheck(res, "claim call");
      assertPassCheck(res, "refusal log");
      assert.doesNotMatch(res.combined, /Permission denied/i);
      assert.doesNotMatch(res.combined, /^cat:/m);
    } finally {
      if (startPath && existsSync(startPath)) chmodSync(startPath, 0o600);
      sb.cleanup();
    }
  });

  for (const [label, content] of badAppliedCatalogs()) {
    test(`verify in production mode fails definitions and saves catalog-after.txt when catalog-after.expected is ${label}`, () => {
      const sb = afterSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: content });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "definitions");
        assert.deepEqual(readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n"), AFTER_ROWS);
      } finally {
        sb.cleanup();
      }
    });
  }
});

// ===========================================================================
// F. watch <minutes>
// ===========================================================================
describe("F. watch", () => {
  test("passes with tick in both windows, no lock or schema cache errors, and read-only DB scope", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 0, res.combined);
      assert.match(res.combined, /^(?:(?:PASS|FAIL|INFO)\s+)?function logs:.*\b\d+\b.*\b\d+\b/m, `expected function logs survey line with both window counts in:\n${res.combined}`);
      assertPassCheck(res, "heartbeat");
      assertPassCheck(res, "lock errors");
      assertPassCheck(res, "schema cache errors");
      assertPassCheck(res, "refusal log");
      assertReadOnlyScope(res.calls, { allowClaim: false });
      const logCalls = res.calls.filter((c) => c.kind === "compose_logs");
      assert.equal(logCalls.length, 2, "expected two docker compose logs window calls");
      assertNoSecret(res);
    } finally {
      sb.cleanup();
    }
  });

  test("fails heartbeat when after-window has no tick line", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "some unrelated function log\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "heartbeat");
    } finally {
      sb.cleanup();
    }
  });

  for (const code of ["55P03", "40001"]) {
    test(`fails lock errors when after-window contains ${code}`, () => {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\nERROR ${code} lock failure\n`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 1, res.combined);
        assert.match(res.combined, /^(?:(?:PASS|FAIL|INFO)\s+)?function logs:.*\b\d+\b.*\b\d+\b/m, `expected function logs survey line on failing watch in:\n${res.combined}`);
        assert.match(res.combined, new RegExp(`^FAIL\\s+lock errors:.*${code}`, "m"), `expected FAIL lock errors: mentioning ${code} in:\n${res.combined}`);
      } finally {
        sb.cleanup();
      }
    });

    test(`passes lock errors when only before-window contains ${code}`, () => {
      const sb = createSandbox({
        state: {
          logsBefore: `[background-jobs-worker] tick ok\nERROR ${code} prior lock failure\n`,
          logsAfter: "[background-jobs-worker] tick ok\n",
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 0, res.combined);
        assertPassCheck(res, "lock errors");
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const code of ["PGRST202", "PGRST204", "PGRST205"]) {
    test(`fails schema cache errors when after-window contains ${code}`, () => {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\nERROR ${code} schema cache miss\n`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 1, res.combined);
        assert.match(res.combined, /^(?:(?:PASS|FAIL|INFO)\s+)?function logs:.*\b\d+\b.*\b\d+\b/m, `expected function logs survey line on failing watch in:\n${res.combined}`);
        assert.match(res.combined, new RegExp(`^FAIL\\s+schema cache errors:.*${code}`, "m"), `expected FAIL schema cache errors: mentioning ${code} in:\n${res.combined}`);
      } finally {
        sb.cleanup();
      }
    });

    test(`passes schema cache errors when only before-window contains ${code}`, () => {
      const sb = createSandbox({
        state: {
          logsBefore: `[background-jobs-worker] tick ok\nERROR ${code} prior schema cache miss\n`,
          logsAfter: "[background-jobs-worker] tick ok\n",
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 0, res.combined);
        assertPassCheck(res, "schema cache errors");
      } finally {
        sb.cleanup();
      }
    });
  }

  test("fails refusal log on a new reason", () => {
    const sb = createSandbox({
      state: {
        refusalLog: { before: {}, after: { new_claim_refusal: 1 } },
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "refusal log");
    } finally {
      sb.cleanup();
    }
  });

  test("reports all four failures when heartbeat, lock errors, schema cache errors, and refusal log all fail", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "ERROR 55P03 lock_not_available\nERROR PGRST202 missing function\n",
        refusalLog: { before: {}, after: { brand_new_reason: 1 } },
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "heartbeat");
      assertFailCheck(res, "lock errors");
      assertFailCheck(res, "schema cache errors");
      assertFailCheck(res, "refusal log");
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// G. rollback-rehearsal
// ===========================================================================
describe("G. rollback-rehearsal", () => {
  function assertExit2NoWrite(res) {
    assertRefused(res, /preconditions:/);
    assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, "must make no write call");
  }

  for (const [label, content] of badAppliedCatalogs()) {
    const fullRowsMatchingFile = content
      .trim()
      .split("\n")
      .map((line, idx) => {
        const parts = line.split("|");
        return [parts[0], String(1040100 + idx), ...parts.slice(1)].join("|");
      });

    test(`rollback-rehearsal exits 2 with REFUSED preconditions when catalog-after.expected is ${label} (production)`, () => {
      const sb = createSandbox({ state: { currentCatalogRows: fullRowsMatchingFile } });
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: content });
        assertExit2NoWrite(
          sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: PROD_CONTAINER,
            APPROVED_ROLLBACK: "1",
          }),
        );
      } finally {
        sb.cleanup();
      }
    });

    test(`rollback-rehearsal exits 2 with REFUSED preconditions when catalog-after.txt is ${label} (rehearsal)`, () => {
      const sb = createSandbox({
        state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: fullRowsMatchingFile },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true, catalogAfter: content });
        assertExit2NoWrite(
          sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: REHEARSAL_CONTAINER,
            REHEARSAL: "1",
          }),
        );
      } finally {
        sb.cleanup();
      }
    });
  }

  test("rehearsal apply rollback leaves baseline in catalog-after.txt and following rollback-rehearsal refuses", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: BASELINE_ROWS,
        writeExit: 3,
        writeStderr: "ERROR: failed\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const applyRes = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(applyRes.status, 1, applyRes.combined);
      assertOutcome(applyRes, "rolled_back");
      assert.deepEqual(readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n"), BASELINE_ROWS);

      sb.resetCalls();
      const rbRes = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assertExit2NoWrite(rbRes);
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when receipt.txt is missing", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet({ includeCatalogAfter: true });
      rmSync(join(setDir, "receipt.txt"));
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when a receipted file differs", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet({ includeCatalogAfter: true });
      const fnFile = join(setDir, "functions-before.sql");
      writeFileSync(fnFile, `${readFileSync(fnFile, "utf8")}\n-- tampered\n`, { mode: 0o600 });
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when catalog-after.expected is missing in production mode", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: PROD_CONTAINER,
          APPROVED_ROLLBACK: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  for (const [label, content] of [
    ["empty", ""],
    ["7 rows", `${AFTER_ROWS.map(shortRow).slice(0, 7).join("\n")}\n`],
    ["9 rows", `${[...AFTER_ROWS.map(shortRow), AFTER_ROWS.map(shortRow)[0]].join("\n")}\n`],
  ]) {
    test(`rollback-rehearsal exits 2 when catalog-after.expected is ${label} (production)`, () => {
      const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: content });
        assertExit2NoWrite(
          sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: PROD_CONTAINER,
            APPROVED_ROLLBACK: "1",
          }),
        );
      } finally {
        sb.cleanup();
      }
    });

    test(`rollback-rehearsal exits 2 when catalog-after.txt is ${label} (rehearsal)`, () => {
      const sb = createSandbox({
        state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: AFTER_ROWS },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true, catalogAfter: content });
        assertExit2NoWrite(
          sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: REHEARSAL_CONTAINER,
            REHEARSAL: "1",
          }),
        );
      } finally {
        sb.cleanup();
      }
    });
  }

  test("exits 2 with no write call when catalog-after.txt is missing in rehearsal mode", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: false });
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when catalog does not match applied state in production mode", () => {
    const sb = createSandbox({ state: { currentCatalogRows: BASELINE_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet();
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: PROD_CONTAINER,
          APPROVED_ROLLBACK: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  test("exits 2 with no write call when catalog does not match catalog-after.txt in rehearsal mode", () => {
    const sb = createSandbox({ state: { currentCatalogRows: BASELINE_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      assertExit2NoWrite(
        sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        }),
      );
    } finally {
      sb.cleanup();
    }
  });

  test("replays functions-before.sql once with lock_timeout=3s and passes restored on baseline", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        writeStdout: "REPLAY-STDOUT-OK\n",
        writeStderr: "REPLAY-STDERR-NOTE\n",
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assertInspectBeforeExec(res.calls, REHEARSAL_CONTAINER);
      const writes = res.calls.filter((c) => c.kind === "psql_write");
      assert.equal(writes.length, 1);
      const w = writes[0];
      assert.equal(w.user, "supabase_admin");
      assert.equal(w.db, "postgres");
      assert.equal(w.hasX, true);
      assert.equal(w.singleTx, true);
      assert.equal(w.onErrorStop, true);
      assert.ok(w.pgOptions.includes("lock_timeout=3s"), `missing lock_timeout=3s: ${w.pgOptions}`);
      assert.ok(w.pgOptions.includes("statement_timeout=60000"), `missing statement_timeout=60000: ${w.pgOptions}`);
      assert.equal(readFileSync(w.stdinFile, "utf8"), VALID_FUNCTIONS_BEFORE);

      const replayLogPath = join(setDir, "replay.log");
      const replayExitPath = join(setDir, "replay.exit");
      assert.equal(existsSync(replayLogPath), true, "replay.log must exist");
      assert.equal(existsSync(replayExitPath), true, "replay.exit must exist");
      assert.equal(statSync(replayLogPath).mode & 0o777, 0o600, "replay.log must be mode 0600");
      assert.equal(statSync(replayExitPath).mode & 0o777, 0o600, "replay.exit must be mode 0600");
      assert.equal(readFileSync(replayExitPath, "utf8").trim(), "0");
      const replayLog = readFileSync(replayLogPath, "utf8");
      assert.match(replayLog, /REPLAY-STDOUT-OK/);
      assert.match(replayLog, /REPLAY-STDERR-NOTE/);
      assert.equal(replayLog.includes(TEST_ANON_KEY), false, "ANON_KEY leaked in replay.log");

      assertPassCheck(res, "restored");
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("runs restored comparison even when rollback replay exits nonzero", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeExit: 3,
        writeStdout: "REPLAY-PARTIAL-OUT\n",
        writeStderr: "ERROR: 55P03 lock_not_available\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.notEqual(res.status, 0, "must exit nonzero when replay failed");
      const replayLogPath = join(setDir, "replay.log");
      const replayExitPath = join(setDir, "replay.exit");
      assert.equal(existsSync(replayLogPath), true, "replay.log must exist on failure");
      assert.equal(existsSync(replayExitPath), true, "replay.exit must exist on failure");
      assert.equal(statSync(replayLogPath).mode & 0o777, 0o600, "replay.log must be mode 0600");
      assert.equal(statSync(replayExitPath).mode & 0o777, 0o600, "replay.exit must be mode 0600");
      assert.equal(readFileSync(replayExitPath, "utf8").trim(), "3");
      const replayLog = readFileSync(replayLogPath, "utf8");
      assert.match(replayLog, /REPLAY-PARTIAL-OUT/);
      assert.match(replayLog, /55P03 lock_not_available/);
      assert.equal(replayLog.includes(TEST_ANON_KEY), false, "ANON_KEY leaked in replay.log");
      assertFailCheck(res, "restored");
    } finally {
      sb.cleanup();
    }
  });

  test("fails restored when catalog does not match baseline after replay", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "restored");
    } finally {
      sb.cleanup();
    }
  });

  test("fails restored when settings differ after replay", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsRows: [
          `post_quota_rollout|{"mode": "publish_date", "public_guard": false}`,
          `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
        ],
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "restored");
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// H. Secrets and scope (cross-step audit)
// ===========================================================================
describe("H. secrets and scope", () => {
  test("publishable key never leaks across read steps and read steps stay read-only", () => {
    const steps = [
      { args: ["preflight"], allowClaim: false, needSet: false },
      { args: ["backup"], allowClaim: false, needSet: false },
      {
        args: ["verify"],
        allowClaim: true,
        needSet: true,
        state: { currentCatalogRows: AFTER_ROWS, volatilityRows: DEFAULT_VOLATILITY_AFTER },
      },
      { args: ["watch", "30"], allowClaim: false, needSet: false },
    ];
    for (const s of steps) {
      const sb = createSandbox({ state: s.state ?? {} });
      try {
        const setDir = s.needSet ? sb.buildVerifiedSet({ includeApplyStart: true }) : undefined;
        const env = setDir ? { SET_DIR: setDir } : {};
        const res = sb.run(s.args, env);
        assert.equal(res.status, 0, `${s.args.join(" ")} failed:\n${res.combined}`);
        assertNoSecret(res, setDir);
        assertReadOnlyScope(res.calls, { allowClaim: s.allowClaim });
      } finally {
        sb.cleanup();
      }
    }
  });

  test("CRLF line endings in $STACK/.env still pass rest gateway and rpc routing", () => {
    const sb = createSandbox();
    try {
      writeFileSync(join(sb.stackDir, ".env"), `ANON_KEY=${TEST_ANON_KEY}\r\n`, { mode: 0o600 });
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "rest gateway");
      assertPassCheck(res, "rpc routing");
      assertNoSecret(res);
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// I. Review round 3 deferred findings (#769 - #773)
// ===========================================================================
function brokenAttributeCatalogs() {
  const replaceClaimCol = (colIdx, newVal) =>
    AFTER_ROWS.map((row) => {
      if (!row.startsWith("claim_post_processing|")) return row;
      const parts = row.split("|");
      parts[colIdx] = newVal;
      return parts.join("|");
    });

  const secDefOff = replaceClaimCol(2, "f");
  const wrongOwner = replaceClaimCol(3, "postgres");
  const wrongSearchPath = replaceClaimCol(4, "public");
  const wrongAcl = replaceClaimCol(5, `${BASE_ACL},anon=X/supabase_admin`);
  const wrongCount = replaceClaimCol(8, "2");
  const counterStillStable = AFTER_ROWS.map((row) => {
    if (!row.startsWith("post_quota_usage|")) return row;
    const parts = row.split("|");
    parts[6] = "s";
    return parts.join("|");
  });
  const unsorted = [AFTER_ROWS[1], AFTER_ROWS[0], ...AFTER_ROWS.slice(2)];

  return [
    ["security definer off", secDefOff],
    ["wrong owner", wrongOwner],
    ["wrong search path", wrongSearchPath],
    ["wrong ACL", wrongAcl],
    ["definition count != 1", wrongCount],
    ["counter volatility != v", counterStillStable],
    ["unsorted rows", unsorted],
  ];
}

function assertNoShellError(res) {
  assert.doesNotMatch(res.combined, /Permission denied|Not a directory|Is a directory|integer expression expected|syntax error/i, `unexpected shell error in:\n${res.combined}`);
  assert.doesNotMatch(res.combined, /: line \d+:/, `unexpected bash line error in:\n${res.combined}`);
}

describe("I. #769 applied state preserves replaced-function attributes and sort order", () => {
  for (const [label, fullRows] of brokenAttributeCatalogs()) {
    const shortText = `${fullRows.map(shortRow).join("\n")}\n`;

    test(`apply refuses catalog-after.expected with ${label}`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: shortText });
        const res = sb.run(["apply"], { SET_DIR: setDir });
        assertRefused(res, /preconditions:/);
        assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      } finally {
        sb.cleanup();
      }
    });

    test(`verify fails definitions for catalog-after.expected with ${label}`, () => {
      const sb = createSandbox({
        state: {
          currentCatalogRows: AFTER_ROWS,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: shortText });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "definitions");
      } finally {
        sb.cleanup();
      }
    });

    test(`rehearsal apply with post-write ${label} prints FAIL definitions and OUTCOME unexpected`, () => {
      const sb = createSandbox({
        state: {
          inspectOutput: VALID_REHEARSAL_INSPECT,
          writeExit: 0,
          writeUpdatesCatalog: true,
          catalogAfterWrite: fullRows,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false });
        const res = sb.run(["apply"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "definitions");
        assertOutcome(res, "unexpected");
      } finally {
        sb.cleanup();
      }
    });

    test(`rollback-rehearsal refuses ${label} in production mode`, () => {
      const sb = createSandbox({ state: { currentCatalogRows: fullRows } });
      try {
        const setDir = sb.buildVerifiedSet({ catalogExpected: shortText });
        const res = sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: PROD_CONTAINER,
          APPROVED_ROLLBACK: "1",
        });
        assertRefused(res, /preconditions:/);
        assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      } finally {
        sb.cleanup();
      }
    });

    test(`rollback-rehearsal refuses ${label} in rehearsal mode`, () => {
      const sb = createSandbox({
        state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: fullRows },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true, catalogAfter: shortText });
        const res = sb.run(["rollback-rehearsal"], {
          SET_DIR: setDir,
          DB_CONTAINER: REHEARSAL_CONTAINER,
          REHEARSAL: "1",
        });
        assertRefused(res, /preconditions:/);
        assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      } finally {
        sb.cleanup();
      }
    });
  }
});

describe("J. #770 guarded write of catalog-after.txt", () => {
  test("production apply with unwritable catalog-after.txt runs write, fails definitions without shell error, and prints OUTCOME last", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet();
      target = join(setDir, "catalog-after.txt");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assertFailCheck(res, "definitions");
      assertNoShellError(res);
      const outcomeLines = res.combined.split("\n").filter((l) => l.startsWith("OUTCOME "));
      assert.equal(outcomeLines.length, 1, `expected exactly one OUTCOME line:\n${res.combined}`);
      const stdoutLines = res.stdout.trimEnd().split("\n");
      assert.equal(stdoutLines[stdoutLines.length - 1], outcomeLines[0]);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });

  test("verify with unwritable catalog-after.txt fails definitions and still runs later checks", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      target = join(setDir, "catalog-after.txt");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      assertPassCheck(res, "settings");
      assertPassCheck(res, "claim call");
      assertPassCheck(res, "refusal log");
      assertNoShellError(res);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });

  test("verify with SET_DIR as a regular file prints no shell error and still runs checks after definitions", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const regularFile = join(sb.backupDir, "not-a-directory");
      writeFileSync(regularFile, "plain file\n", { mode: 0o600 });
      const res = sb.run(["verify"], { SET_DIR: regularFile });
      assert.equal(res.status, 1, res.combined);
      assertNoShellError(res);
      assertPassCheck(res, "settings");
      assertPassCheck(res, "claim call");
      assertPassCheck(res, "refusal log");
    } finally {
      sb.cleanup();
    }
  });
});

describe("K. #771 whole-token matching for watch verdicts and code survey counts", () => {
  test("media_id containing 40001 passes lock errors and survey counts 40001=0", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nPublished media_id=17940001234567890 ok\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "lock errors");
      assert.match(res.combined, /function logs:.*40001=0/, `expected survey line with 40001=0 in:\n${res.combined}`);
    } finally {
      sb.cleanup();
    }
  });

  test("adjacent codes 4000140001 and xPGRST202PGRST202 do not trigger verdicts or whole-token survey counts", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nPublished media_id=4000140001 ok\nxPGRST202PGRST202\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "lock errors");
      assertPassCheck(res, "schema cache errors");
      assert.match(res.combined, /function logs:.*40001=0/, `expected survey line with 40001=0 in:\n${res.combined}`);
    } finally {
      sb.cleanup();
    }
  });

  test("ERROR 40001 and start/end-of-line codes fail lock errors and count as 1 in survey", () => {
    for (const [label, line, surveyToken] of [
      ["ERROR 40001", "ERROR:  40001: canceling statement due to serialization failure", "40001=1"],
      ["start of line 40001", "40001 happened", "40001=1"],
      ["end of line 55P03", "failed with 55P03", "55P03=1"],
    ]) {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\n${line}\n`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 1, `[${label}]:\n${res.combined}`);
        assertFailCheck(res, "lock errors");
        assert.match(res.combined, new RegExp(`function logs:.*${surveyToken}`), `expected ${surveyToken} in:\n${res.combined}`);
      } finally {
        sb.cleanup();
      }
    }
  });

  test("survey keeps plain substring counts for PGRST20 and claim_", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nPGRST202\nxclaim_y\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "schema cache errors");
      assert.match(res.combined, /function logs:.*PGRST20=1/, `expected PGRST20=1 in:\n${res.combined}`);
      assert.match(res.combined, /function logs:.*claim_=1/, `expected claim_=1 in:\n${res.combined}`);
    } finally {
      sb.cleanup();
    }
  });

  test("whole-token 40001 and 55P03 fail lock errors while x40001 passes", () => {
    for (const [label, line, shouldFail] of [
      ["ERROR 40001", "ERROR:  40001: canceling statement due to serialization failure", true],
      ["SQLSTATE 55P03", "SQLSTATE 55P03", true],
      ["x40001", "INFO x40001 ignored", false],
    ]) {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\n${line}\n`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        if (shouldFail) {
          assert.equal(res.status, 1, `[${label}]:\n${res.combined}`);
          assertFailCheck(res, "lock errors");
        } else {
          assert.equal(res.status, 0, `[${label}]:\n${res.combined}`);
          assertPassCheck(res, "lock errors");
        }
      } finally {
        sb.cleanup();
      }
    }
  });

  test("whole-token PGRST202 fails schema cache errors while xPGRST202 passes", () => {
    for (const [label, line, shouldFail] of [
      ["PGRST202", "ERROR PGRST202 missing function", true],
      ["xPGRST202", "INFO xPGRST202 ignored", false],
    ]) {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\n${line}\n`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        if (shouldFail) {
          assert.equal(res.status, 1, `[${label}]:\n${res.combined}`);
          assertFailCheck(res, "schema cache errors");
        } else {
          assert.equal(res.status, 0, `[${label}]:\n${res.combined}`);
          assertPassCheck(res, "schema cache errors");
        }
      } finally {
        sb.cleanup();
      }
    }
  });
});

describe("L. #772 malformed refusal-log rows fail closed", () => {
  const malformedRows = [
    ["no vertical bar", "no_bar_here\n"],
    ["two columns 0|0", "0|0\n"],
    ["non-numeric after count", "not_found|abc|0\n"],
    ["non-numeric before count", "not_found|0|xyz\n"],
    ["leading zero in after count", "reason|08|0\n"],
    ["leading zero in before count", "reason|0|08\n"],
  ];

  for (const [label, badRow] of malformedRows) {
    test(`verify fails refusal log without shell error on ${label}`, () => {
      const sb = createSandbox({
        state: {
          currentCatalogRows: AFTER_ROWS,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
          refusalLogRaw: badRow,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "refusal log");
        assertNoShellError(res);
      } finally {
        sb.cleanup();
      }
    });

    test(`watch fails refusal log without shell error on ${label}`, () => {
      const sb = createSandbox({ state: { refusalLogRaw: badRow } });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "refusal log");
        assertNoShellError(res);
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const [label, rawRow, expectPass, detailPattern] of [
    ["bad|0|5|0 fails naming bad|0", "bad|0|5|0\n", false, /bad\|0/],
    ["bad|x|0|5 passes", "bad|x|0|5\n", true, null],
    ["not_found|3|2 passes", "not_found|3|2\n", true, null],
    ["not_found|2|0 fails", "not_found|2|0\n", false, /not_found/],
  ]) {
    test(`verify refusal log: ${label}`, () => {
      const sb = createSandbox({
        state: {
          currentCatalogRows: AFTER_ROWS,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
          refusalLogRaw: rawRow,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assertNoShellError(res);
        if (expectPass) {
          assert.equal(res.status, 0, res.combined);
          assertPassCheck(res, "refusal log");
        } else {
          assert.equal(res.status, 1, res.combined);
          assert.match(res.combined, new RegExp(`^FAIL\\s+refusal log:.*${detailPattern.source}`, "m"), res.combined);
        }
      } finally {
        sb.cleanup();
      }
    });

    test(`watch refusal log: ${label}`, () => {
      const sb = createSandbox({ state: { refusalLogRaw: rawRow } });
      try {
        const res = sb.run(["watch", "30"]);
        assertNoShellError(res);
        if (expectPass) {
          assert.equal(res.status, 0, res.combined);
          assertPassCheck(res, "refusal log");
        } else {
          assert.equal(res.status, 1, res.combined);
          assert.match(res.combined, new RegExp(`^FAIL\\s+refusal log:.*${detailPattern.source}`, "m"), res.combined);
        }
      } finally {
        sb.cleanup();
      }
    });
  }
});

describe("N. PR #774 round 1 — tenth column in applied-state row", () => {
  const tenColFullRows = AFTER_ROWS.map((row) =>
    row.startsWith("claim_post_processing|") ? `${row}|extra` : row,
  );
  const tenColShortText = `${tenColFullRows.map(shortRow).join("\n")}\n`;

  test("production apply refuses catalog-after.expected with a tenth column", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ catalogExpected: tenColShortText });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("production verify fails definitions for catalog-after.expected with a tenth column", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: tenColShortText });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
    } finally {
      sb.cleanup();
    }
  });

  test("production rollback-rehearsal refuses catalog-after.expected with a tenth column", () => {
    const sb = createSandbox({ state: { currentCatalogRows: tenColFullRows } });
    try {
      const setDir = sb.buildVerifiedSet({ catalogExpected: tenColShortText });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: PROD_CONTAINER,
        APPROVED_ROLLBACK: "1",
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("rehearsal rollback-rehearsal refuses catalog-after.txt with a tenth column", () => {
    const sb = createSandbox({
      state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: tenColFullRows },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true, catalogAfter: tenColShortText });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("rehearsal apply with post-write tenth column prints FAIL definitions and OUTCOME unexpected", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        writeExit: 0,
        writeUpdatesCatalog: true,
        catalogAfterWrite: tenColFullRows,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      assertOutcome(res, "unexpected");
    } finally {
      sb.cleanup();
    }
  });
});

describe("M. #773 four small contract drifts", () => {
  test("preflight with OID-only drift gives FAIL oids and PASS catalog; backup still fails catalog", () => {
    const oidDrifted = [...BASELINE_ROWS];
    oidDrifted[0] = oidDrifted[0].replace("|1040196|", "|9999999|");
    {
      const sb = createSandbox({ state: { currentCatalogRows: oidDrifted } });
      try {
        const res = sb.run(["preflight"]);
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "oids");
        assertPassCheck(res, "catalog");
      } finally {
        sb.cleanup();
      }
    }
    {
      const sb = createSandbox({ state: { currentCatalogRows: oidDrifted } });
      try {
        const res = sb.run(["backup"]);
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "catalog");
        for (const d of readdirSync(sb.backupDir).filter((e) => e.startsWith("pr1-1-"))) {
          assert.equal(existsSync(join(sb.backupDir, d, "receipt.txt")), false);
        }
      } finally {
        sb.cleanup();
      }
    }
  });

  test("receipt line ending in / makes apply and rollback-rehearsal refuse without shell error", () => {
    for (const step of ["apply", "rollback-rehearsal"]) {
      const sb = createSandbox({
        state: {
          currentCatalogRows: step === "apply" ? BASELINE_ROWS : AFTER_ROWS,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet();
        const receiptPath = join(setDir, "receipt.txt");
        const mutated = readFileSync(receiptPath, "utf8")
          .split("\n")
          .map((line) => (line.includes("catalog-before.txt") ? line.replace("catalog-before.txt", "catalog-before.txt/") : line))
          .join("\n");
        writeFileSync(receiptPath, mutated, { mode: 0o600 });
        const env =
          step === "apply"
            ? { SET_DIR: setDir }
            : { SET_DIR: setDir, DB_CONTAINER: PROD_CONTAINER, APPROVED_ROLLBACK: "1" };
        const res = sb.run([step], env);
        assertRefused(res, /preconditions:/);
        assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
        assertNoShellError(res);
      } finally {
        sb.cleanup();
      }
    }
  });

  test("9-column catalog-after.expected passes production apply preconditions and prints OUTCOME applied", () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ catalogExpected: `${AFTER_ROWS.join("\n")}\n` });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);
      assertOutcome(res, "applied");
    } finally {
      sb.cleanup();
    }
  });

  test("watch 30 reads two adjacent 30-minute function log windows", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 0, res.combined);
      const logCalls = res.calls.filter((c) => c.kind === "compose_logs");
      assert.equal(logCalls.length, 2);
      const after = logCalls.find((c) => c.window === "after");
      const before = logCalls.find((c) => c.window === "before");
      assert.ok(after && before, `expected both after and before log calls: ${JSON.stringify(logCalls)}`);

      const parseBound = (s) => {
        const rel = /^(\d+)m$/.exec(s);
        if (rel) return -Number(rel[1]) * 60000;
        const ms = Date.parse(s);
        assert.ok(!Number.isNaN(ms), `unparseable log timestamp: ${s}`);
        return ms;
      };
      const aSince = parseBound(after.since);
      const aUntil = parseBound(after.until);
      const bSince = parseBound(before.since);
      const bUntil = parseBound(before.until);
      assert.equal(aUntil - aSince, 30 * 60000, `after window must span 30m: ${after.since}..${after.until}`);
      assert.equal(bUntil - bSince, 30 * 60000, `before window must span 30m: ${before.since}..${before.until}`);
      assert.equal(bUntil, aSince, `before window must end where after window starts: ${before.until} vs ${after.since}`);
    } finally {
      sb.cleanup();
    }
  });

  test("standalone production verify fails identity when one replaced function OID changed", () => {
    const oidChanged = [...AFTER_ROWS];
    oidChanged[0] = oidChanged[0].replace("|1040196|", "|7777777|");
    const sb = createSandbox({
      state: {
        currentCatalogRows: oidChanged,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "identity");
    } finally {
      sb.cleanup();
    }
  });
});

describe("R. #775 trailing vertical bar rejected in state after", () => {
  const trailingBarFullRows = AFTER_ROWS.map((row) =>
    row.startsWith("claim_post_processing|") ? `${row}|` : row,
  );
  const trailingBarShortRows = AFTER_ROWS.map((row) => {
    const s = shortRow(row);
    return s.startsWith("claim_post_processing|") ? `${s}|` : s;
  });
  const trailingBarFullText = `${trailingBarFullRows.join("\n")}\n`;
  const trailingBarShortText = `${trailingBarShortRows.join("\n")}\n`;

  test("#775 production apply refuses catalog-after.expected with an 8-column short row plus trailing |", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ catalogExpected: trailingBarShortText });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("#775 production apply refuses catalog-after.expected with a 9-column full row plus trailing |", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ catalogExpected: trailingBarFullText });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("#775 production verify fails definitions when catalog-after.expected has a trailing | (8-col+| and 9-col+|)", () => {
    for (const [label, expectedText, dbRows] of [
      ["8-col+|", trailingBarShortText, trailingBarShortRows],
      ["9-col+|", trailingBarFullText, trailingBarFullRows],
    ]) {
      const sb = createSandbox({
        state: {
          currentCatalogRows: dbRows,
          volatilityRows: DEFAULT_VOLATILITY_AFTER,
        },
      });
      try {
        const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: expectedText });
        const res = sb.run(["verify"], { SET_DIR: setDir });
        assert.equal(res.status, 1, `${label}\n${res.combined}`);
        assertFailCheck(res, "definitions");
      } finally {
        sb.cleanup();
      }
    }
  });

  test("#775 rollback-rehearsal refuses trailing | in catalog-after.expected (production) and catalog-after.txt (rehearsal)", () => {
    for (const [label, fileText, dbRows] of [
      ["8-col+|", trailingBarShortText, trailingBarShortRows],
      ["9-col+|", trailingBarFullText, trailingBarFullRows],
    ]) {
      // Production mode with APPROVED_ROLLBACK=1
      {
        const sb = createSandbox({ state: { currentCatalogRows: dbRows } });
        try {
          const setDir = sb.buildVerifiedSet({ catalogExpected: fileText });
          const res = sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: PROD_CONTAINER,
            APPROVED_ROLLBACK: "1",
          });
          assertRefused(res, /preconditions:/);
          assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, `${label} prod`);
        } finally {
          sb.cleanup();
        }
      }
      // Rehearsal mode with REHEARSAL=1
      {
        const sb = createSandbox({
          state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: dbRows },
        });
        try {
          const setDir = sb.buildVerifiedSet({
            includeExpected: false,
            includeCatalogAfter: true,
            catalogAfter: fileText,
          });
          const res = sb.run(["rollback-rehearsal"], {
            SET_DIR: setDir,
            DB_CONTAINER: REHEARSAL_CONTAINER,
            REHEARSAL: "1",
          });
          assertRefused(res, /preconditions:/);
          assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, `${label} rehearsal`);
        } finally {
          sb.cleanup();
        }
      }
    }
  });

  test("#775 rehearsal apply with post-write catalog trailing | fails definitions and prints OUTCOME unexpected", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        writeExit: 0,
        writeUpdatesCatalog: true,
        catalogAfterWrite: trailingBarFullRows,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      assertOutcome(res, "unexpected");
    } finally {
      sb.cleanup();
    }
  });

  test("#775 short_row preserves a trailing | on a 9-column row", () => {
    const scriptSource = readFileSync(SCRIPT_PATH, "utf8");
    const match = scriptSource.match(/^short_row\(\)\s*\{[\s\S]*?^\}/m);
    assert.ok(match, "could not extract short_row() from release helper");
    const rowWithTrailingBar = "a|1|b|c|d|e|f|g|h|";
    const healthyShortRow = "a|b|c|d|e|f|g|h";
    const proc = spawnSync("bash", ["-c", `${match[0]}\nshort_row "$1"`, "--", rowWithTrailingBar], {
      encoding: "utf8",
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout, "a|b|c|d|e|f|g|h|");
    assert.notEqual(proc.stdout, healthyShortRow);
  });
});

describe("S. #776 unwritable apply.exit and replay.exit", () => {
  test("#776 apply with unwritable apply.exit fails apply.exit without shell error, still runs verify, and ends with one OUTCOME line", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet();
      target = join(setDir, "apply.exit");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assertFailCheck(res, "apply.exit");
      assertNoShellError(res);
      assertPassCheck(res, "volatility");
      assertPassCheck(res, "definitions");
      assertPassCheck(res, "refusal log");
      const outcomeLines = res.combined.split("\n").filter((l) => l.startsWith("OUTCOME "));
      assert.equal(outcomeLines.length, 1, `expected exactly one OUTCOME line:\n${res.combined}`);
      const stdoutLines = res.stdout.trimEnd().split("\n");
      assert.equal(stdoutLines[stdoutLines.length - 1], outcomeLines[0]);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });

  test("#776 rollback-rehearsal (rehearsal mode) with unwritable replay.exit fails replay.exit without shell error and still runs restored", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_BEFORE,
      },
    });
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet({
        includeExpected: false,
        includeCatalogAfter: true,
        catalogAfter: `${AFTER_ROWS.map(shortRow).join("\n")}\n`,
      });
      target = join(setDir, "replay.exit");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assertFailCheck(res, "replay.exit");
      assertNoShellError(res);
      assertPassCheck(res, "restored");
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });
});
