// Contract tests for scripts/deploy/forward-migration-release.sh.
// Contract: docs/superpowers/plans/2026-12-23-forward-migration-helper-contract.md (at 20d8cf49),
// delta on docs/runbooks/post-quota-fwd-migration.md.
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
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = join(HERE, "forward-migration-release.sh");
const MIGRATION_REL = "supabase/migrations/20261223235000_synthetic_forward_test.sql";
const MANIFEST_REL = "scripts/deploy/manifests/synthetic-forward-test.manifest";
const PROD_CONTAINER = "postorasupabase-supabase-j8axyh-supabase-db";
const REHEARSAL_CONTAINER = "postora-fwd-rehearsal-db";
const VALID_REHEARSAL_INSPECT = "none supabase/postgres:17.6.1.138";
const DEFAULT_COMMIT = "add2b18b7ebbbdd83da355ffeb356724beac8f82";
const MIN_DISK_BYTES = 10000000000;
const TEST_ANON_KEY = "test-secret-anon-key-do-not-leak-9f8e7d6c5b4a";
const FAKE_UTC_NOW = "2026-12-23T14:20:00Z";
const BASE_ACL = "supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin";
const SELF_ACL = `${BASE_ACL},authenticated=X/supabase_admin`;

// Synthetic 4-function manifest (2 change with volatility v, 2 keep with volatility s).
// Row count (4) and change count (2) deliberately differ from #731 (8 / 5) to prove
// the helper drives every count and per-function volatility from the manifest.
const MANIFEST_FUNCTIONS = [
  {
    name: "claim_post_processing",
    identity: "public.claim_post_processing(uuid, timestamp with time zone, boolean, timestamp with time zone)",
    action: "change",
    oid: "1040196",
    beforeMd5: "39fffb10eed233f964fcfb1311622b38",
    afterMd5: "11111111111111111111111111111111",
    acl: BASE_ACL,
    volatility: "v",
  },
  {
    name: "post_admit_retry_targets",
    identity: "public.post_admit_retry_targets(uuid, integer)",
    action: "change",
    oid: "1040175",
    beforeMd5: "3a4a4d7d96fa7f65babc95c6d5476c4c",
    afterMd5: "22222222222222222222222222222222",
    acl: BASE_ACL,
    volatility: "v",
  },
  {
    name: "post_quota_check_service",
    identity: "public.post_quota_check_service(uuid, timestamp with time zone)",
    action: "keep",
    oid: "1040159",
    beforeMd5: "fd5c0fccbd685cbde1e7021837be9f9f",
    afterMd5: "fd5c0fccbd685cbde1e7021837be9f9f",
    acl: BASE_ACL,
    volatility: "s",
  },
  {
    name: "post_quota_status",
    identity: "public.post_quota_status()",
    action: "keep",
    oid: "1040164",
    beforeMd5: "4a4f7147ff2d5f0157a39c57565e6461",
    afterMd5: "4a4f7147ff2d5f0157a39c57565e6461",
    acl: SELF_ACL,
    volatility: "s",
  },
];

const CHANGE_FUNCTIONS = MANIFEST_FUNCTIONS.filter((f) => f.action === "change");
const KEEP_FUNCTIONS = MANIFEST_FUNCTIONS.filter((f) => f.action === "keep");
const REPLACED_FUNCTIONS = CHANGE_FUNCTIONS.map((f) => f.name);
const EXPECTED_ROW_COUNT = MANIFEST_FUNCTIONS.length; // 4
const EXPECTED_CHANGE_COUNT = CHANGE_FUNCTIONS.length; // 2

function buildMigrationSql({
  statements = CHANGE_FUNCTIONS.map((f) => ({
    identity: f.identity,
    body: f.name === "claim_post_processing"
      ? "  -- comment inside body: ALTER TABLE foo DROP COLUMN x; DELETE FROM posts;\n  RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');"
      : "  UPDATE public.posts SET status = status WHERE false;",
  })),
  includeLockTimeout = true,
  includeNotify = true,
  extraStatementsBefore = "",
  extraStatementsAfter = "",
} = {}) {
  const parts = ["-- synthetic forward migration for contract tests"];
  if (includeLockTimeout) parts.push("SET lock_timeout = '3s';");
  if (extraStatementsBefore) parts.push(extraStatementsBefore);
  for (const st of statements) {
    parts.push(
      `CREATE OR REPLACE FUNCTION ${st.identity}\n RETURNS void\n LANGUAGE plpgsql\n SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'\nAS $function$\nBEGIN\n${st.body}\nEND;\n$function$;`,
    );
  }
  if (extraStatementsAfter) parts.push(extraStatementsAfter);
  if (includeNotify) parts.push("NOTIFY pgrst, 'reload schema';");
  return parts.join("\n\n") + "\n";
}

const VALID_MIGRATION_BYTES = Buffer.from(buildMigrationSql(), "utf8");
const MIGRATION_SHA256 = sha256(VALID_MIGRATION_BYTES);

function buildManifestText({
  migration = MIGRATION_REL,
  migrationSha256 = MIGRATION_SHA256,
  owner = "supabase_admin",
  searchPath = "public, pg_temp",
  securityDefiner = "1",
  statements = "CREATE OR REPLACE FUNCTION",
  functions = MANIFEST_FUNCTIONS,
  extraLines = [],
} = {}) {
  const lines = [
    "# synthetic manifest for forward-migration-release.test.mjs",
    `MIGRATION=${migration}`,
    `MIGRATION_SHA256=${migrationSha256}`,
    `OWNER=${owner}`,
    `SEARCH_PATH=${searchPath}`,
    `SECURITY_DEFINER=${securityDefiner}`,
    `STATEMENTS=${statements}`,
    ...functions.map(
      (f) => `FUNCTION=${f.identity}|${f.action}|${f.beforeMd5}|${f.afterMd5}|${f.acl}|${f.volatility}`,
    ),
    ...extraLines,
  ];
  return lines.join("\n") + "\n";
}

const VALID_MANIFEST_TEXT = buildManifestText();
const VALID_MANIFEST_BYTES = Buffer.from(VALID_MANIFEST_TEXT, "utf8");
const VALID_MANIFEST_SHA256 = sha256(VALID_MANIFEST_BYTES);

const REAL_DATE_BIN = existsSync("/usr/bin/date") ? "/usr/bin/date" : "/bin/date";

// Sorted by function name:
// name|OID|security definer|owner|search path|ACL|volatility|MD5|count
const BASELINE_ROWS = MANIFEST_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.beforeMd5}|1`,
);

const AFTER_MD5 = Object.fromEntries(CHANGE_FUNCTIONS.map((f) => [f.name, f.afterMd5]));

const AFTER_ROWS = MANIFEST_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.afterMd5}|1`,
);

function shortRow(row) {
  const parts = row.split("|");
  return [parts[0], ...parts.slice(2)].join("|");
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFunctionsBeforeSql(count = EXPECTED_CHANGE_COUNT, terminated = true) {
  const end = terminated ? ";" : "";
  return CHANGE_FUNCTIONS.slice(0, count)
    .map(
      (f) =>
        `CREATE OR REPLACE FUNCTION ${f.identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$${end}`,
    )
    .join("\n\n") + "\n";
}

const VALID_FUNCTIONS_BEFORE = makeFunctionsBeforeSql(EXPECTED_CHANGE_COUNT, true);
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
  ...MANIFEST_FUNCTIONS.map((f) => `${f.name}|${f.volatility}`),
  "post_quota_next_local_midnight|s",
].sort();

const DEFAULT_VOLATILITY_AFTER = [...DEFAULT_VOLATILITY_BEFORE];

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
  if (
    args[0] === "-C" &&
    args[2] === "merge-base" &&
    args[3] === "--is-ancestor" &&
    ((args.length === 6 && args[5] === "origin/main") ||
      (args.length === 7 && args[4] === "--" && args[6] === "origin/main"))
  ) {
    const hasSeparator = args.length === 7;
    const commit = hasSeparator ? args[5] : args[4];
    record({ kind: "git_is_ancestor", repo: args[1], commit, hasSeparator });
    process.exit(state.gitAncestorExit ?? 0);
  }
  if (args[0] === "-C" && args.length === 4 && args[2] === "show") {
    const spec = args[3];
    const colon = spec.indexOf(":");
    if (colon === -1) failLoud("bad git show spec: " + spec);
    const rel = spec.slice(colon + 1);
    if (rel === state.manifestRel) {
      record({ kind: "git_show_manifest", repo: args[1], spec });
      if ((state.gitShowManifestExit ?? 0) !== 0) process.exit(state.gitShowManifestExit);
      process.stdout.write(readFileSync(state.manifestFixtureFile));
      process.exit(0);
    }
    if (rel === state.migrationRel) {
      const priorShows = (() => {
        try {
          return readFileSync(callsFile, "utf8")
            .trim()
            .split("\\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter((e) => e.kind === "git_show").length;
        } catch {
          return 0;
        }
      })();
      const attempt = priorShows + 1;
      record({ kind: "git_show", repo: args[1], spec, attempt });
      if ((state.gitShowExit ?? 0) !== 0) process.exit(state.gitShowExit);
      if (Array.isArray(state.migrationBytesSequence) && state.migrationBytesSequence.length > 0) {
        const idx = Math.min(priorShows, state.migrationBytesSequence.length - 1);
        process.stdout.write(state.migrationBytesSequence[idx]);
      } else if (state.corruptMigrationOnCall === attempt) {
        process.stdout.write("-- corrupted copy\\n");
      } else {
        process.stdout.write(readFileSync(state.migrationFixtureFile));
      }
      process.exit(0);
    }
    failLoud("unexpected git show path: " + rel);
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
      if (state.functionsLogsStderr) {
        process.stderr.write(state.functionsLogsStderr);
      }
      if ((state.functionsLogsExit ?? 0) !== 0) {
        process.exit(state.functionsLogsExit);
      }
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
          if ((state.settingsReadExit ?? 0) !== 0) {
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
            process.stderr.write("ERROR: connection lost reading settings\\n");
            process.exit(state.settingsReadExit);
          }
          let hasWrite = false;
          try {
            hasWrite = readFileSync(callsFile, "utf8")
              .trim()
              .split("\\n")
              .some((line) => line && JSON.parse(line).kind === "psql_write");
          } catch {}
          const sRows = (hasWrite && state.settingsRowsAfterWrite !== undefined)
            ? state.settingsRowsAfterWrite
            : (state.settingsRows || []);
          output = sRows.length === 0 ? "" : sRows.join("\\n") + "\\n";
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
  const root = mkdtempSync(join(tmpdir(), "postora-fwd-test-"));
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
  const manifestFixtureFile = join(root, "manifest-fixture.manifest");

  for (const dir of [binDir, repoDir, backupDir, stackDir, workDir, stdinDir]) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(join(stackDir, ".env"), `ANON_KEY=${TEST_ANON_KEY}\n`, { mode: 0o600 });
  const migrationBytes = overrides.migrationBytes ?? VALID_MIGRATION_BYTES;
  const manifestBytes = overrides.manifestBytes ?? VALID_MANIFEST_BYTES;
  writeFileSync(migrationFixtureFile, migrationBytes);
  writeFileSync(manifestFixtureFile, manifestBytes);
  writeFileSync(driverPath, FAKE_DRIVER_SOURCE);
  writeFileSync(callsPath, "");

  const state = {
    realDateBin: REAL_DATE_BIN,
    fakeNow: FAKE_UTC_NOW,
    migrationRel: overrides.migrationRel ?? MIGRATION_REL,
    manifestRel: overrides.manifestRel ?? MANIFEST_REL,
    migrationFixtureFile,
    manifestFixtureFile,
    stackDir,
    anonKey: TEST_ANON_KEY,
    diskAvail: MIN_DISK_BYTES,
    gitFetchExit: 0,
    gitAncestorExit: 0,
    gitShowManifestExit: 0,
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
      const entries = readdirSync(backupDir).filter((e) => e.startsWith("fwd-"));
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
        RELEASE_COMMIT: DEFAULT_COMMIT,
        RELEASE_MANIFEST: overrides.manifestRel ?? MANIFEST_REL,
        MANIFEST_SHA256: sha256(manifestBytes),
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
    for (const [label, rows] of [["empty", []], ["3 rows", BASELINE_ROWS.slice(0, EXPECTED_ROW_COUNT - 1)]]) {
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
          for (const d of readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"))) {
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
        "manifest",
        "file",
        "statements",
        "disk",
        "volatility",
        "settings",
        "catalog",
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

  test("fails volatility when a manifest row differs from its FUNCTION volatility", () => {
    const sb = createSandbox({
      state: {
        volatilityRows: DEFAULT_VOLATILITY_BEFORE.map((row) =>
          row.startsWith("claim_post_processing|") ? "claim_post_processing|s" : row,
        ),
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

  test("preflight has no oids check and passes when only OIDs differ from synthetic fixtures", () => {
    const oidDrifted = [...BASELINE_ROWS];
    oidDrifted[0] = oidDrifted[0].replace("|1040196|", "|9999999|");
    const sb = createSandbox({ state: { currentCatalogRows: oidDrifted } });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "catalog");
      assert.doesNotMatch(res.combined, /^(PASS|FAIL)\s+oids\b/m);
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
    const entries = readdirSync(backupDir).filter((e) => e.startsWith("fwd-"));
    assert.equal(entries.length, 1, `expected one fwd-* dir in ${backupDir}, got ${entries}`);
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

      assert.deepEqual(readFileSync(join(setDir, "migration.sql")), VALID_MIGRATION_BYTES);
      assert.deepEqual(readFileSync(join(setDir, "db.dump")), VALID_DUMP_BYTES);
      assert.equal(readFileSync(join(setDir, "db.dump.toc"), "utf8"), VALID_DUMP_TOC);

      const defs = readFileSync(join(setDir, "functions-before.sql"), "utf8");
      const trimmedBlocks = defs
        .split(/(?=CREATE OR REPLACE FUNCTION public\.)/)
        .map((s) => s.trim())
        .filter(Boolean);
      assert.equal(trimmedBlocks.length, EXPECTED_CHANGE_COUNT);
      for (const block of trimmedBlocks) {
        assert.ok(block.endsWith(";"), `function definition must end with ;: ${block.slice(0, 60)}`);
      }

      assert.deepEqual(readFileSync(join(setDir, "manifest.txt")), VALID_MANIFEST_BYTES);

      const catalog = readFileSync(join(setDir, "catalog-before.txt"), "utf8").trim().split("\n");
      assert.deepEqual(catalog, BASELINE_ROWS);

      const receipt = readFileSync(join(setDir, "receipt.txt"), "utf8");
      for (const name of ["migration.sql", "manifest.txt", "db.dump", "db.dump.toc", "functions-before.sql", "catalog-before.txt"]) {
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

  test("fails definitions with no receipt when fewer than change-count statements are returned", () => {
    const sb = createSandbox({ state: { definitionsSql: makeFunctionsBeforeSql(EXPECTED_CHANGE_COUNT - 1, true) } });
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

  test("fails definitions with no receipt when change statements are unterminated", () => {
    const sb = createSandbox({ state: { definitionsSql: makeFunctionsBeforeSql(EXPECTED_CHANGE_COUNT, false) } });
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
    const sb = createSandbox({
      migrationBytes: VALID_MIGRATION_BYTES,
      state: { corruptMigrationOnCall: 2 },
    });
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

  test("F8: backup aborts on check_statements failure before creating fwd-* dir or running pg_dump", () => {
    const badSql = buildMigrationSql({ extraStatementsAfter: "DROP TABLE public.posts;" });
    const badBytes = Buffer.from(badSql, "utf8");
    const badManifest = Buffer.from(buildManifestText({ migrationSha256: sha256(badBytes) }), "utf8");
    const sb = createSandbox({ migrationBytes: badBytes, manifestBytes: badManifest });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
      const dirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(dirs.length, 0, `expected zero fwd-* dirs, got ${dirs.join(", ")}`);
      assert.equal(res.calls.filter((c) => c.kind === "pg_dump").length, 0, "must not run pg_dump");
    } finally {
      sb.cleanup();
    }
  });

  test("F8: backup aborts on check_file failure before creating fwd-* dir or running pg_dump", () => {
    const sb = createSandbox({ migrationBytes: Buffer.from("-- hash mismatch\n", "utf8") });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "file");
      const dirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(dirs.length, 0, `expected zero fwd-* dirs, got ${dirs.join(", ")}`);
      assert.equal(res.calls.filter((c) => c.kind === "pg_dump").length, 0, "must not run pg_dump");
    } finally {
      sb.cleanup();
    }
  });

  const f5BadDefinitionsCases = [
    [
      "definition truncated mid-body on semicolon line",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $function$\nDECLARE\n  v_mode text;\n`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
      ].join("\n\n") + "\n",
    ],
    [
      "leading SQL before first CREATE OR REPLACE FUNCTION public.",
      `DROP TABLE public.posts;\n\n${VALID_FUNCTIONS_BEFORE}`,
    ],
    [
      "non-public function definition",
      [
        `CREATE OR REPLACE FUNCTION auth.evil()\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
      ].join("\n\n") + "\n",
    ],
    [
      "trailing SQL after closing $function$;",
      VALID_FUNCTIONS_BEFORE.replace("$function$;", "$function$; DROP TABLE public.posts;"),
    ],
  ];

  for (const [label, badDefs] of f5BadDefinitionsCases) {
    test(`F5: backup fails definitions with no receipt for: ${label}`, () => {
      const sb = createSandbox({ state: { definitionsSql: badDefs } });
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
  }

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
      const dirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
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
  const oneKeepDrifted = afterShort.map((row) =>
    row.startsWith("post_quota_status|")
      ? row.replace("4a4f7147ff2d5f0157a39c57565e6461", "77777777777777777777777777777777")
      : row,
  );
  const invalidMd5 = afterShort.map((row) =>
    row.startsWith("claim_post_processing|")
      ? row.replace(AFTER_MD5.claim_post_processing, "not-a-valid-md5-hash")
      : row,
  );
  const wrongAfterHash = afterShort.map((row) =>
    row.startsWith("claim_post_processing|")
      ? row.replace(AFTER_MD5.claim_post_processing, "a".repeat(32))
      : row,
  );

  return [
    ["baseline", `${baselineShort.join("\n")}\n`],
    ["replaced function keeps baseline hash", `${oneReplacedBaseline.join("\n")}\n`],
    ["keep row differs from before state", `${oneKeepDrifted.join("\n")}\n`],
    ["non-32-hex hash", `${invalidMd5.join("\n")}\n`],
    ["replaced function has valid 32-hex hash differing from both before and after", `${wrongAfterHash.join("\n")}\n`],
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
    ["3 rows", `${AFTER_ROWS.map(shortRow).slice(0, EXPECTED_ROW_COUNT - 1).join("\n")}\n`],
    ["5 rows", `${[...AFTER_ROWS.map(shortRow), AFTER_ROWS.map(shortRow)[0]].join("\n")}\n`],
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
      assert.deepEqual(readFileSync(w.stdinFile), VALID_MIGRATION_BYTES);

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
    test(`REHEARSAL=1 with extra-row catalog after write (exit ${writeExit}) prints OUTCOME unexpected`, () => {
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

  test("F1: rehearsal apply rejects valid 32-hex hash differing from both before and after with OUTCOME unexpected", () => {
    const wrongAfterRows = AFTER_ROWS.map((row) =>
      row.startsWith("claim_post_processing|")
        ? row.replace(AFTER_MD5.claim_post_processing, "a".repeat(32))
        : row,
    );
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        writeExit: 0,
        writeUpdatesCatalog: true,
        catalogAfterWrite: wrongAfterRows,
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

  const f5ApplyDefinitionsCases = [
    [
      "definition truncated mid-body on semicolon line",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $function$\nDECLARE\n  v_mode text;\n`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
      ].join("\n\n") + "\n",
    ],
    [
      "leading SQL before first CREATE OR REPLACE FUNCTION public.",
      `DROP TABLE public.posts;\n\n${VALID_FUNCTIONS_BEFORE}`,
    ],
    [
      "non-public function definition",
      [
        `CREATE OR REPLACE FUNCTION auth.evil()\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
      ].join("\n\n") + "\n",
    ],
    [
      "trailing SQL after closing $function$;",
      VALID_FUNCTIONS_BEFORE.replace("$function$;", "$function$; DROP TABLE public.posts;"),
    ],
  ];

  for (const [label, badDefs] of f5ApplyDefinitionsCases) {
    test(`F5: apply refuses receipted functions-before.sql for: ${label}`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet();
        const fPath = join(setDir, "functions-before.sql");
        const oldBuf = readFileSync(fPath);
        const newBuf = Buffer.from(badDefs, "utf8");
        writeFileSync(fPath, newBuf, { mode: 0o600 });
        const receiptPath = join(setDir, "receipt.txt");
        const updatedReceipt = readFileSync(receiptPath, "utf8")
          .split("\n")
          .map((line) =>
            line.includes("functions-before.sql")
              ? line.replace(String(oldBuf.length), String(newBuf.length)).replace(sha256(oldBuf), sha256(newBuf))
              : line,
          )
          .join("\n");
        writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
        const res = sb.run(["apply"], { SET_DIR: setDir });
        assertExit2NoWrite(res);
      } finally {
        sb.cleanup();
      }
    });
  }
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

  test("fails volatility when a manifest function differs from its FUNCTION volatility", () => {
    const sb = afterSandbox({
      volatilityRows: DEFAULT_VOLATILITY_AFTER.map((row) =>
        row.startsWith("claim_post_processing|") ? "claim_post_processing|s" : row,
      ),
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
    ["3 rows", `${AFTER_ROWS.map(shortRow).slice(0, EXPECTED_ROW_COUNT - 1).join("\n")}\n`],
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
      assert.equal(saved.length, EXPECTED_ROW_COUNT);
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

  test("F1: rehearsal verify fails definitions when change function has valid 32-hex hash differing from both before and after", () => {
    const wrongAfterRows = AFTER_ROWS.map((row) =>
      row.startsWith("claim_post_processing|")
        ? row.replace(AFTER_MD5.claim_post_processing, "a".repeat(32))
        : row,
    );
    const sb = afterSandbox({
      inspectOutput: VALID_REHEARSAL_INSPECT,
      currentCatalogRows: wrongAfterRows,
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["verify"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
    } finally {
      sb.cleanup();
    }
  });

  test("F4: verify in production mode refuses when manifest.txt does not hash to MANIFEST_SHA256", () => {
    const sb = afterSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      const alteredManifest = Buffer.from(buildManifestText({ searchPath: "public, pg_temp, pg_catalog" }), "utf8");
      const mPath = join(setDir, "manifest.txt");
      writeFileSync(mPath, alteredManifest, { mode: 0o600 });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write" || c.kind === "psql_claim").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("F4: verify in rehearsal mode refuses when manifest.txt does not hash to MANIFEST_SHA256", () => {
    const sb = afterSandbox({ inspectOutput: VALID_REHEARSAL_INSPECT });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const alteredManifest = Buffer.from(buildManifestText({ searchPath: "public, pg_temp, pg_catalog" }), "utf8");
      writeFileSync(join(setDir, "manifest.txt"), alteredManifest, { mode: 0o600 });
      const res = sb.run(["verify"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write" || c.kind === "psql_claim").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("F4: verify refuses when manifest.txt is missing", () => {
    const sb = afterSandbox();
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true });
      rmSync(join(setDir, "manifest.txt"));
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write" || c.kind === "psql_claim").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });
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

  test("F9e: watch fails function logs cleanly when docker compose logs functions exits nonzero", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\n",
        functionsLogsExit: 1,
        functionsLogsStderr: "service functions not running\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "function logs");
    } finally {
      sb.cleanup();
    }
  });

  test("F9e: watch ignores stderr compose warnings on functions logs without false lock errors", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\n",
        functionsLogsExit: 0,
        functionsLogsStderr: 'time="2026-12-23T14:20:00Z" level=warning msg="version is obsolete 40001 POST_QUOTA_LOCK_UNAVAILABLE"\n',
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
    ["3 rows", `${AFTER_ROWS.map(shortRow).slice(0, EXPECTED_ROW_COUNT - 1).join("\n")}\n`],
    ["5 rows", `${[...AFTER_ROWS.map(shortRow), AFTER_ROWS.map(shortRow)[0]].join("\n")}\n`],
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
        settingsRows: DEFAULT_SETTINGS_ROWS,
        settingsRowsAfterWrite: [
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

  test("F4: rollback-rehearsal in production mode refuses when manifest.txt does not hash to MANIFEST_SHA256", () => {
    const sb = createSandbox({
      state: { currentCatalogRows: AFTER_ROWS },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const alteredManifest = Buffer.from(`# earlier release manifest\n${VALID_MANIFEST_TEXT}`, "utf8");
      const mPath = join(setDir, "manifest.txt");
      const oldBuf = readFileSync(mPath);
      writeFileSync(mPath, alteredManifest, { mode: 0o600 });
      const receiptPath = join(setDir, "receipt.txt");
      const updatedReceipt = readFileSync(receiptPath, "utf8")
        .split("\n")
        .map((line) =>
          line.includes("manifest.txt")
            ? line.replace(String(oldBuf.length), String(alteredManifest.length)).replace(sha256(oldBuf), sha256(alteredManifest))
            : line,
        )
        .join("\n");
      writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        APPROVED_ROLLBACK: "1",
      });
      assertExit2NoWrite(res);
      assert.match(res.combined, /REFUSED preconditions:.*MANIFEST_SHA256/);
    } finally {
      sb.cleanup();
    }
  });

  test("F4: rollback-rehearsal in rehearsal mode refuses when manifest.txt does not hash to MANIFEST_SHA256", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const alteredManifest = Buffer.from(`# earlier release manifest\n${VALID_MANIFEST_TEXT}`, "utf8");
      const mPath = join(setDir, "manifest.txt");
      const oldBuf = readFileSync(mPath);
      writeFileSync(mPath, alteredManifest, { mode: 0o600 });
      const receiptPath = join(setDir, "receipt.txt");
      const updatedReceipt = readFileSync(receiptPath, "utf8")
        .split("\n")
        .map((line) =>
          line.includes("manifest.txt")
            ? line.replace(String(oldBuf.length), String(alteredManifest.length)).replace(sha256(oldBuf), sha256(alteredManifest))
            : line,
        )
        .join("\n");
      writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assertExit2NoWrite(res);
      assert.match(res.combined, /REFUSED preconditions:.*MANIFEST_SHA256/);
    } finally {
      sb.cleanup();
    }
  });

  test("F4: rollback-rehearsal refuses receipted functions-before.sql that fails definitions check", () => {
    const truncatedBefore = [
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $function$\nDECLARE\n  v_mode text;\n`,
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
    ].join("\n\n") + "\n";
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      const fPath = join(setDir, "functions-before.sql");
      const oldBuf = readFileSync(fPath);
      const newBuf = Buffer.from(truncatedBefore, "utf8");
      writeFileSync(fPath, newBuf, { mode: 0o600 });
      const receiptPath = join(setDir, "receipt.txt");
      const updatedReceipt = readFileSync(receiptPath, "utf8")
        .split("\n")
        .map((line) =>
          line.includes("functions-before.sql")
            ? line.replace(String(oldBuf.length), String(newBuf.length)).replace(sha256(oldBuf), sha256(newBuf))
            : line,
        )
        .join("\n");
      writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assertExit2NoWrite(res);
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
  const wrongVolatility = AFTER_ROWS.map((row) => {
    if (!row.startsWith("claim_post_processing|")) return row;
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
    ["volatility != manifest FUNCTION volatility", wrongVolatility],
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
  test("backup accepts OIDs read from production and stores them in catalog-before.txt", () => {
    const oidDrifted = [...BASELINE_ROWS];
    oidDrifted[0] = oidDrifted[0].replace("|1040196|", "|9999999|");
    const sb = createSandbox({ state: { currentCatalogRows: oidDrifted } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "catalog");
      const setDir = join(sb.backupDir, readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"))[0]);
      assert.deepEqual(readFileSync(join(setDir, "catalog-before.txt"), "utf8").trim().split("\n"), oidDrifted);
    } finally {
      sb.cleanup();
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

// ===========================================================================
// O. Forward-helper settings and manifest validation (contract at 20d8cf49)
// ===========================================================================
describe("O. forward-helper settings and manifest rules", () => {
  for (const name of ["RELEASE_COMMIT", "RELEASE_MANIFEST", "MANIFEST_SHA256"]) {
    test(`missing ${name} exits 2 with REFUSED and zero operational calls`, () => {
      const sb = createSandbox();
      try {
        const res = sb.run(["preflight"], { [name]: undefined });
        assertRefused(res, new RegExp(name));
        assertNoOperationalCalls(res.calls);
      } finally {
        sb.cleanup();
      }
    });
  }

  for (const [label, badPath] of [
    ["outside scripts/deploy/manifests/", "docs/foo.manifest"],
    ["wrong extension", "scripts/deploy/manifests/foo.txt"],
    ["path traversal", "scripts/deploy/manifests/../foo.manifest"],
  ]) {
    test(`RELEASE_MANIFEST ${label} exits 2 with REFUSED and zero operational calls`, () => {
      const sb = createSandbox({ manifestRel: badPath });
      try {
        const res = sb.run(["preflight"]);
        assertRefused(res);
        assertNoOperationalCalls(res.calls);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("RELEASE_COMMIT that is not an ancestor of origin/main exits 2 with zero DB calls", () => {
    const sb = createSandbox({ state: { gitAncestorExit: 1 } });
    try {
      const res = sb.run(["preflight"]);
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("manifest whose SHA-256 differs from MANIFEST_SHA256 exits 2 with zero DB calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["preflight"], { MANIFEST_SHA256: "0".repeat(64) });
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  // Every rule under "The manifest" in the contract at 20d8cf49 must refuse with exit 2.
  const badManifestCases = [
    ["unknown key", buildManifestText({ extraLines: ["FOO=bar"] })],
    ["removed VOLATILITY key", buildManifestText({ extraLines: ["VOLATILITY=v"] })],
    ["repeated non-FUNCTION key", buildManifestText({ extraLines: ["OWNER=supabase_admin"] })],
    ["empty value", buildManifestText({ owner: "" })],
    ["forbidden character in value", buildManifestText({ extraLines: ["OWNER=supabase_admin;id"] })],
    ["shell expansion character in value", buildManifestText({ searchPath: "public, $HOME" })],
    ["no FUNCTION line", buildManifestText({ functions: [] })],
    ["no change line (only keep)", buildManifestText({ functions: KEEP_FUNCTIONS })],
    [
      "duplicate FUNCTION identity",
      buildManifestText({ functions: [MANIFEST_FUNCTIONS[0], MANIFEST_FUNCTIONS[0], ...KEEP_FUNCTIONS] }),
    ],
    [
      "malformed identity (missing schema)",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], identity: "claim_post_processing(uuid)" }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
    [
      "malformed identity (missing parens)",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], identity: "public.claim_post_processing" }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
    [
      "change line with equal before/after hashes",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], afterMd5: MANIFEST_FUNCTIONS[0].beforeMd5 }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
    [
      "hash that is not 32 hexadecimal digits",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], beforeMd5: "not-32-hex" }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
    [
      "uppercase hex hash (not lowercase 32 hex)",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], afterMd5: "A".repeat(32) }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
    [
      "keep line whose before/after hashes differ",
      buildManifestText({
        functions: [
          MANIFEST_FUNCTIONS[0],
          { ...KEEP_FUNCTIONS[0], afterMd5: "9".repeat(32) },
        ],
      }),
    ],
    [
      "FUNCTION line with only 5 fields (missing volatility)",
      buildManifestText({
        functions: [],
        extraLines: [
          `FUNCTION=${MANIFEST_FUNCTIONS[0].identity}|change|${MANIFEST_FUNCTIONS[0].beforeMd5}|${MANIFEST_FUNCTIONS[0].afterMd5}|${BASE_ACL}`,
        ],
      }),
    ],
    [
      "FUNCTION line with 7 fields",
      buildManifestText({
        functions: [],
        extraLines: [
          `FUNCTION=${MANIFEST_FUNCTIONS[0].identity}|change|${MANIFEST_FUNCTIONS[0].beforeMd5}|${MANIFEST_FUNCTIONS[0].afterMd5}|${BASE_ACL}|v|extra`,
        ],
      }),
    ],
    [
      "FUNCTION line with invalid volatility (neither v nor s)",
      buildManifestText({
        functions: [{ ...MANIFEST_FUNCTIONS[0], volatility: "i" }, MANIFEST_FUNCTIONS[1]],
      }),
    ],
  ];

  for (const [label, manifestText] of badManifestCases) {
    test(`manifest rule refusal: ${label} exits 2 with zero DB calls`, () => {
      const sb = createSandbox({ manifestBytes: Buffer.from(manifestText, "utf8") });
      try {
        const res = sb.run(["preflight"]);
        assertRefused(res);
        assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write").length, 0);
        assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
        assert.equal(res.calls.filter((c) => c.tool === "df").length, 0);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("migration whose SHA-256 differs from manifest MIGRATION_SHA256 fails file in preflight", () => {
    const sb = createSandbox({ migrationBytes: Buffer.from(buildMigrationSql({ extraStatementsAfter: "-- drift" }), "utf8") });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "file");
    } finally {
      sb.cleanup();
    }
  });

  test("F9a: manifest rule refusal: FUNCTION line with trailing | exits 2 with zero DB calls", () => {
    const manifestText = buildManifestText({
      functions: [],
      extraLines: [
        `FUNCTION=${MANIFEST_FUNCTIONS[0].identity}|change|${MANIFEST_FUNCTIONS[0].beforeMd5}|${MANIFEST_FUNCTIONS[0].afterMd5}|${BASE_ACL}|v|`,
      ],
    });
    const sb = createSandbox({ manifestBytes: Buffer.from(manifestText, "utf8") });
    try {
      const res = sb.run(["preflight"]);
      assertRefused(res);
      assert.equal(res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write").length, 0);
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("F9e: preflight passes -- separator and exact RELEASE_COMMIT to merge-base and git show", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 0, res.combined);
      const mbCall = res.calls.find((c) => c.kind === "git_is_ancestor");
      assert.ok(mbCall, `expected merge-base call:\n${res.combined}`);
      assert.equal(mbCall.hasSeparator, true, `expected -- separator in merge-base args: ${JSON.stringify(mbCall.args)}`);
      assert.equal(mbCall.commit, DEFAULT_COMMIT);
      const showManifest = res.calls.find((c) => c.kind === "git_show_manifest");
      const showMigration = res.calls.find((c) => c.kind === "git_show");
      assert.ok(showManifest, "expected git show for manifest");
      assert.ok(showMigration, "expected git show for migration");
      assert.equal(showManifest.spec, `${DEFAULT_COMMIT}:${MANIFEST_REL}`);
      assert.equal(showMigration.spec, `${DEFAULT_COMMIT}:${MIGRATION_REL}`);
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// P. Class check of the migration (contract §"The class check of the migration")
// ===========================================================================
describe("P. migration class check", () => {
  const badMigrations = [
    [
      "one statement too many",
      buildMigrationSql({
        statements: [
          { identity: CHANGE_FUNCTIONS[0].identity, body: "  RETURN;" },
          { identity: CHANGE_FUNCTIONS[1].identity, body: "  RETURN;" },
          { identity: KEEP_FUNCTIONS[0].identity, body: "  RETURN;" },
        ],
      }),
    ],
    [
      "one statement too few",
      buildMigrationSql({
        statements: [{ identity: CHANGE_FUNCTIONS[0].identity, body: "  RETURN;" }],
      }),
    ],
    [
      "statement for a function that is not a change line",
      buildMigrationSql({
        statements: [
          { identity: CHANGE_FUNCTIONS[0].identity, body: "  RETURN;" },
          { identity: KEEP_FUNCTIONS[0].identity, body: "  RETURN;" },
        ],
      }),
    ],
    ["CREATE without OR REPLACE", buildMigrationSql({ extraStatementsAfter: "CREATE TABLE public.extra_t (id int);" })],
    ["ALTER statement", buildMigrationSql({ extraStatementsAfter: "ALTER TABLE public.posts ADD COLUMN x int;" })],
    ["DROP statement", buildMigrationSql({ extraStatementsAfter: "DROP TABLE public.posts;" })],
    ["GRANT statement", buildMigrationSql({ extraStatementsAfter: "GRANT SELECT ON public.posts TO anon;" })],
    ["REVOKE statement", buildMigrationSql({ extraStatementsAfter: "REVOKE SELECT ON public.posts FROM anon;" })],
    ["INSERT statement", buildMigrationSql({ extraStatementsAfter: "INSERT INTO public.posts DEFAULT VALUES;" })],
    ["UPDATE statement", buildMigrationSql({ extraStatementsAfter: "UPDATE public.posts SET status = 'x';" })],
    ["DELETE statement", buildMigrationSql({ extraStatementsAfter: "DELETE FROM public.posts;" })],
    ["TRUNCATE statement", buildMigrationSql({ extraStatementsAfter: "TRUNCATE public.posts;" })],
    ["CREATE INDEX statement", buildMigrationSql({ extraStatementsAfter: "CREATE INDEX idx_x ON public.posts (id);" })],
    ["CREATE TRIGGER statement", buildMigrationSql({ extraStatementsAfter: "CREATE TRIGGER tr_x BEFORE INSERT ON public.posts EXECUTE FUNCTION public.f();" })],
    ["CREATE TYPE statement", buildMigrationSql({ extraStatementsAfter: "CREATE TYPE public.my_enum AS ENUM ('a');" })],
    ["CREATE EXTENSION statement", buildMigrationSql({ extraStatementsAfter: "CREATE EXTENSION IF NOT EXISTS pgcrypto;" })],
    ["DO block", buildMigrationSql({ extraStatementsAfter: "DO $$ BEGIN PERFORM 1; END $$;" })],
    ["missing SET lock_timeout", buildMigrationSql({ includeLockTimeout: false })],
    ["missing trailing NOTIFY pgrst, 'reload schema'", buildMigrationSql({ includeNotify: false })],
    [
      "F3: trailing statement after body close on same line",
      buildMigrationSql().replace("$function$;", "$function$; DROP TABLE public.posts;"),
    ],
    [
      "F3: trailing statement after NOTIFY on same line",
      buildMigrationSql().replace("NOTIFY pgrst, 'reload schema';", "NOTIFY pgrst, 'reload schema'; DROP TABLE public.posts;"),
    ],
    [
      "F3: trailing statement after SET lock_timeout on same line",
      buildMigrationSql().replace("SET lock_timeout = '3s';", "SET lock_timeout = '3s'; DROP TABLE public.posts;"),
    ],
    [
      "F3: trailing statement after single-line header",
      buildMigrationSql({
        extraStatementsAfter: "CREATE OR REPLACE FUNCTION public.f(); DROP TABLE public.posts;",
      }),
    ],
    [
      "F3: DO$$ without whitespace",
      buildMigrationSql({ extraStatementsAfter: "DO$$ BEGIN PERFORM 1; END $$;" }),
    ],
    [
      "F3: block comment smuggling",
      buildMigrationSql({ extraStatementsAfter: "/* c */ DROP TABLE public.posts;" }),
    ],
    [
      "F3: unclosed dollar-quoted body at EOF",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
        " RETURNS void",
        " LANGUAGE plpgsql",
        "AS $function$",
        "BEGIN",
        "  RETURN;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "F3: unclosed multi-line header at EOF",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
        " RETURNS void",
        " LANGUAGE plpgsql",
        "AS $function$ BEGIN RETURN; END; $function$;",
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b integer",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "F3: disallowed top-level statement outside old denylist",
      buildMigrationSql({ extraStatementsAfter: "SELECT pg_terminate_backend(1);" }),
    ],
    [
      "F3: quoted DEFAULT header with extra argument (negative counterpart)",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid DEFAULT 'a)',",
        "  p_b integer DEFAULT 'x, y',",
        "  p_extra text",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: SET search_path body-opening desync (AS $a$ ... AS $b$)",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        " SET search_path = public, pg_temp AS $a$ SELECT CASE WHEN '",
        "AS $b$",
        "$a$;",
        "DROP TABLE public.posts;",
        "-- $b$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: extra SET clause on SET search_path line",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        " SET search_path = public, pg_temp SET role = postgres",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: RETURNS void SET role = postgres",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void SET role = postgres",
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: RETURNS void AS $a$ SELECT 1; $a$",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void AS $a$ SELECT 1; $a$",
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: RETURNS void LANGUAGE sql",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: RETURNS void BEGIN ATOMIC",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void BEGIN ATOMIC",
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2a: -- line inside multi-line DEFAULT string literal in fn_header",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid DEFAULT '",
        "-- ', p_b integer) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$",
        "',",
        "  p_b integer",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $b$ SELECT 1; $b$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2a: unclosed single-quoted DEFAULT spanning across newline in fn_header",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a text DEFAULT 'unclosed",
        "line',",
        "  p_b integer",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: double-quoted \"a'b\" parameter hiding injected payload",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  \"a'b\" integer) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$ '",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $b$ SELECT 1; $b$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: dollar-quoted DEFAULT $d$'$d$ hiding injected payload",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b text DEFAULT $d$'$d$) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$ '",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $b$ SELECT 1; $b$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: semicolon outside quotes inside fn_header",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b integer;",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: unclosed double-quote at EOL inside fn_header",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  \"p_a",
        "  uuid,",
        "  p_b integer",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-3(i): digit-prefixed dollar tag AS $1$",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE plpgsql",
        "AS $1$",
        "BEGIN RETURN; END;",
        "$1$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
  ];

  for (const [label, sql] of badMigrations) {
    test(`class check fails statements in preflight for: ${label}`, () => {
      const bytes = Buffer.from(sql, "utf8");
      const manifestBytes = Buffer.from(buildManifestText({ migrationSha256: sha256(bytes) }), "utf8");
      const sb = createSandbox({ migrationBytes: bytes, manifestBytes });
      try {
        const res = sb.run(["preflight"]);
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "statements");
      } finally {
        sb.cleanup();
      }
    });
  }

  test("apply refuses with exit 2 and zero writes when migration fails class check against manifest.txt", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      const badSql = buildMigrationSql({ extraStatementsAfter: "GRANT SELECT ON public.posts TO anon;" });
      const badBytes = Buffer.from(badSql, "utf8");
      const badManifestText = buildManifestText({ migrationSha256: sha256(badBytes) });
      const badManifestBytes = Buffer.from(badManifestText, "utf8");

      const migFile = join(setDir, "migration.sql");
      const manFile = join(setDir, "manifest.txt");
      const oldMigBuf = readFileSync(migFile);
      const oldManBuf = readFileSync(manFile);
      writeFileSync(migFile, badBytes, { mode: 0o600 });
      writeFileSync(manFile, badManifestBytes, { mode: 0o600 });

      const receiptPath = join(setDir, "receipt.txt");
      const updatedReceipt = readFileSync(receiptPath, "utf8")
        .split("\n")
        .map((line) => {
          if (line.includes("migration.sql")) {
            return line.replace(String(oldMigBuf.length), String(badBytes.length)).replace(sha256(oldMigBuf), sha256(badBytes));
          }
          if (line.includes("manifest.txt")) {
            return line.replace(String(oldManBuf.length), String(badManifestBytes.length)).replace(sha256(oldManBuf), sha256(badManifestBytes));
          }
          return line;
        })
        .join("\n");
      writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });

      const res = sb.run(["apply"], { SET_DIR: setDir, MANIFEST_SHA256: sha256(badManifestBytes) });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  const goodMigrations = [
    [
      "F3: custom dollar-quote tag $body$ containing UPDATE",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $body$\nBEGIN\n  UPDATE public.posts SET status = status WHERE false;\nEND;\n$body$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $body$\nBEGIN\n  RETURN;\nEND;\n$body$;`,
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n\n") + "\n",
    ],
    [
      "F3: literal $function$ inside AS $$ body followed by DROP text",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE plpgsql\nAS $$\nBEGIN\n  PERFORM '$function$';\n  PERFORM 'DROP TABLE public.posts;';\nEND;\n$$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $$ SELECT 1; $$;`,
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n\n") + "\n",
    ],
    [
      "F3: multi-line header with quoted DEFAULT 'a)' and DEFAULT 'x, y' matching exact arg count",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid DEFAULT 'a)',",
        "  p_b integer DEFAULT 'x, y'",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: valid SET search_path = \"$user\", public and TO 'public', 'pg_temp' with RETURNS variants",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
        " RETURNS timestamp with time zone",
        " LANGUAGE sql",
        " SET search_path = \"$user\", public",
        "AS $function$ SELECT now(); $function$;",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS TABLE(id uuid, name text)",
        " LANGUAGE sql",
        " SET search_path TO 'public', 'pg_temp'",
        "AS $function$ SELECT null::uuid, null::text; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: valid RETURNS SETOF public.posts",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
        " RETURNS SETOF public.posts",
        " LANGUAGE sql",
        " SET search_path TO 'public', 'pg_temp'",
        "AS $function$ SELECT * FROM public.posts WHERE false; $function$;",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        " SET search_path = \"$user\", public",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: legitimate double-quoted parameter named \"a'b\" uuid",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  \"a'b\" uuid,",
        "  p_b integer",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: single-line DEFAULT E'a\\')' matching exact arg count",
      [
        "SET lock_timeout = '3s';",
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a text DEFAULT E'a\\')',",
        "  p_b integer",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
  ];

  for (const [label, sql] of goodMigrations) {
    test(`class check passes statements in preflight for: ${label}`, () => {
      const bytes = Buffer.from(sql, "utf8");
      const manifestBytes = Buffer.from(buildManifestText({ migrationSha256: sha256(bytes) }), "utf8");
      const sb = createSandbox({ migrationBytes: bytes, manifestBytes });
      try {
        const res = sb.run(["preflight"]);
        assert.equal(res.status, 0, res.combined);
        assertPassCheck(res, "statements");
      } finally {
        sb.cleanup();
      }
    });
  }
});

// ===========================================================================
// Q. watch PT409 + POST_QUOTA_ check (contract §"watch <minutes>")
// ===========================================================================
describe("Q. watch PT409 and POST_QUOTA_ pairing", () => {
  test("watch fails lock errors when a line holds PT409 and POST_QUOTA_ together", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR PT409 POST_QUOTA_LOCK_BUSY\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "lock errors");
    } finally {
      sb.cleanup();
    }
  });

  test("watch passes lock errors on a PT409 of another family without POST_QUOTA_", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR PT409 INSTAGRAM_FENCE_CONFLICT\n",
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

  test("F6: watch fails lock errors on standalone POST_QUOTA_LOCK_UNAVAILABLE without PT409", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR POST_QUOTA_LOCK_UNAVAILABLE\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "lock errors");
    } finally {
      sb.cleanup();
    }
  });

  test("F6: watch fails lock errors on standalone POST_QUOTA_MODE_CHANGED without PT409", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR POST_QUOTA_MODE_CHANGED\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "lock errors");
    } finally {
      sb.cleanup();
    }
  });

  test("F6: watch passes lock errors when POST_QUOTA_LOCK_UNAVAILABLE is embedded in a longer identifier", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nINFO X_POST_QUOTA_LOCK_UNAVAILABLE POST_QUOTA_LOCK_UNAVAILABLE_V2\n",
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

  test("F9d: watch lock errors failure message has no double space before PT409", () => {
    for (const [label, line] of [
      ["PT409+POST_QUOTA_ alone", "ERROR PT409 POST_QUOTA_LOCK_BUSY\n"],
      ["PT409+POST_QUOTA_ combined with 40001", "ERROR 40001\nERROR PT409 POST_QUOTA_LOCK_BUSY\n"],
    ]) {
      const sb = createSandbox({
        state: {
          logsBefore: "[background-jobs-worker] tick ok\n",
          logsAfter: `[background-jobs-worker] tick ok\n${line}`,
        },
      });
      try {
        const res = sb.run(["watch", "30"]);
        assert.equal(res.status, 1, `${label}:\n${res.combined}`);
        const lockLine = res.combined.split("\n").find((l) => l.startsWith("FAIL lock errors:"));
        assert.ok(lockLine, `${label}: missing FAIL lock errors line:\n${res.combined}`);
        assert.doesNotMatch(lockLine, /  PT409/, `${label}: unexpected double space before PT409 in: ${lockLine}`);
      } finally {
        sb.cleanup();
      }
    }
  });
});

// ===========================================================================
// R. #775 trailing vertical bar is not a row of the state after
// ===========================================================================
describe("R. #775 trailing vertical bar rejected in state after", () => {
  const trailingBarFullRows = AFTER_ROWS.map((row) =>
    row.startsWith("claim_post_processing|") ? `${row}|` : row,
  );
  const trailingBarShortText = `${trailingBarFullRows.map(shortRow).join("\n")}\n`;

  test("production apply refuses catalog-after.expected with a trailing vertical bar", () => {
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

  test("production verify fails definitions for catalog-after.expected with a trailing vertical bar", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeApplyStart: true, catalogExpected: trailingBarShortText });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
    } finally {
      sb.cleanup();
    }
  });

  test("rehearsal rollback-rehearsal refuses catalog-after.txt with a trailing vertical bar", () => {
    const sb = createSandbox({
      state: { inspectOutput: VALID_REHEARSAL_INSPECT, currentCatalogRows: trailingBarFullRows },
    });
    try {
      const setDir = sb.buildVerifiedSet({
        includeExpected: false,
        includeCatalogAfter: true,
        catalogAfter: trailingBarShortText,
      });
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

  test("rehearsal apply with trailing vertical bar post-write prints FAIL definitions and OUTCOME unexpected", () => {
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
});

// ===========================================================================
// S. #776 unwritable apply.exit / replay.exit reported without aborting reconcile
// ===========================================================================
describe("S. #776 unwritable apply.exit and replay.exit", () => {
  test("apply with unwritable apply.exit reports failure, still runs verify, and prints one OUTCOME line", { skip: process.getuid?.() === 0 }, () => {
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
      assert.match(res.combined, /apply\.exit/, res.combined);
      assertPassCheck(res, "definitions");
      assertNoShellError(res);
      const outcomeLines = res.combined.split("\n").filter((l) => l.startsWith("OUTCOME "));
      assert.equal(outcomeLines.length, 1, `expected one OUTCOME line:\n${res.combined}`);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });

  test("rollback-rehearsal with unwritable replay.exit reports failure and still runs restored", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
      },
    });
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
      target = join(setDir, "replay.exit");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 1, res.combined);
      assert.match(res.combined, /replay\.exit/, res.combined);
      assertPassCheck(res, "restored");
      assertNoShellError(res);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });

  test("F9c: apply with unwritable apply.start exits 1, prints FAIL apply.start:, makes zero writes, and prints no shell error", { skip: process.getuid?.() === 0 }, () => {
    const sb = createSandbox();
    let target = null;
    try {
      const setDir = sb.buildVerifiedSet();
      target = join(setDir, "apply.start");
      writeFileSync(target, "locked\n", { mode: 0o444 });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "apply.start");
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, "must make zero psql_write calls");
      assertNoShellError(res);
    } finally {
      if (target && existsSync(target)) chmodSync(target, 0o600);
      sb.cleanup();
    }
  });
});

// ===========================================================================
// T. Real shapes
// ===========================================================================
const REAL_MANIFEST_REL = "scripts/deploy/manifests/20261223235000_post_quota_lock_refusal_760.manifest";
const REAL_MIGRATION_REL = "supabase/migrations/20261223235000_post_quota_lock_refusal_760.sql";
const REAL_MANIFEST_BYTES = readFileSync(join(HERE, "manifests/20261223235000_post_quota_lock_refusal_760.manifest"));
const REAL_MIGRATION_BYTES = readFileSync(join(HERE, "../../supabase/migrations/20261223235000_post_quota_lock_refusal_760.sql"));
const REAL_MANIFEST_TEXT = REAL_MANIFEST_BYTES.toString("utf8");

function parseRealManifestFunctions(text) {
  const fns = [];
  let oid = 2000100;
  for (const line of text.split("\n")) {
    if (!line.startsWith("FUNCTION=")) continue;
    const [identity, action, beforeMd5, afterMd5, acl, volatility] = line.slice("FUNCTION=".length).split("|");
    const name = identity.split(".")[1].split("(")[0];
    fns.push({ name, identity, action, beforeMd5, afterMd5, acl, volatility, oid: String(oid++) });
  }
  return fns;
}

const REAL_FUNCTIONS = parseRealManifestFunctions(REAL_MANIFEST_TEXT);
const REAL_BASELINE_ROWS = REAL_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.beforeMd5}|1`,
);
const REAL_AFTER_ROWS = REAL_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.afterMd5}|1`,
);
const REAL_VOLATILITY_BEFORE = [
  ...REAL_FUNCTIONS.map((f) => `${f.name}|${f.volatility}`),
  "post_quota_next_local_midnight|s",
].sort();
const REAL_DUMP_TOC = [
  "; Archive created at 2026-12-23 12:00:00 UTC",
  "100; 1255 2000101 FUNCTION public post_admit_retry_targets supabase_admin",
  "101; 1255 2000107 FUNCTION public posts_admit_reservations supabase_admin",
  "",
].join("\n");

function makePgGetFunctionDefSql(fns) {
  return fns
    .map((f) => {
      if (f.name === "post_admit_retry_targets") {
        return [
          "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(p_post_id uuid, p_user_id uuid, p_account_ids uuid[])",
          " RETURNS jsonb",
          " LANGUAGE plpgsql",
          " SECURITY DEFINER",
          " SET search_path TO 'public', 'pg_temp'",
          "AS $function$",
          "BEGIN",
          "  RETURN jsonb_build_object('status', 'accepted');",
          "END;",
          "$function$",
          ";",
        ].join("\n");
      }
      if (f.name === "posts_admit_reservations") {
        return [
          "CREATE OR REPLACE FUNCTION public.posts_admit_reservations()",
          " RETURNS trigger",
          " LANGUAGE plpgsql",
          " SECURITY DEFINER",
          " SET search_path TO 'public', 'pg_temp'",
          "AS $function$",
          "BEGIN",
          "  RETURN NULL;",
          "END;",
          "$function$",
          ";",
        ].join("\n");
      }
      if (f.name === "admin_post_quota_usage") {
        return [
          "CREATE OR REPLACE FUNCTION public.admin_post_quota_usage(p_user_ids uuid[])",
          " RETURNS jsonb",
          " LANGUAGE plpgsql",
          " STABLE SECURITY DEFINER",
          " SET search_path TO 'public', 'pg_temp'",
          "AS $function$",
          "BEGIN",
          "  RETURN '[]'::jsonb;",
          "END;",
          "$function$",
          ";",
        ].join("\n");
      }
      if (f.name === "post_quota_check_service") {
        return [
          "CREATE OR REPLACE FUNCTION public.post_quota_check_service(p_user_id uuid, p_at timestamp with time zone, p_exclude_post_id uuid)",
          " RETURNS jsonb",
          " LANGUAGE plpgsql",
          " STABLE SECURITY DEFINER",
          " SET search_path TO 'public', 'pg_temp'",
          "AS $function$",
          "BEGIN",
          "  RETURN '{}'::jsonb;",
          "END;",
          "$function$",
          ";",
        ].join("\n");
      }
      return [
        `CREATE OR REPLACE FUNCTION ${f.identity}`,
        " RETURNS void",
        " LANGUAGE plpgsql",
        " SECURITY DEFINER",
        " SET search_path TO 'public', 'pg_temp'",
        "AS $function$",
        "BEGIN",
        "  NULL;",
        "END;",
        "$function$",
        ";",
      ].join("\n");
    })
    .join("\n\n") + "\n";
}

const REAL_FUNCTIONS_BEFORE = makePgGetFunctionDefSql(
  REAL_FUNCTIONS.filter((f) => f.action === "change"),
);

const REAL_759_MANIFEST_REL = "scripts/deploy/manifests/20261224135000_post_quota_advisory_consistency_759.manifest";
const REAL_759_MIGRATION_REL = "supabase/migrations/20261224135000_post_quota_advisory_consistency_759.sql";
const REAL_759_MANIFEST_BYTES = readFileSync(join(HERE, "manifests/20261224135000_post_quota_advisory_consistency_759.manifest"));
const REAL_759_MIGRATION_BYTES = readFileSync(join(HERE, "../../supabase/migrations/20261224135000_post_quota_advisory_consistency_759.sql"));
const REAL_759_MANIFEST_TEXT = REAL_759_MANIFEST_BYTES.toString("utf8");
const REAL_759_FUNCTIONS = parseRealManifestFunctions(REAL_759_MANIFEST_TEXT);
const REAL_759_BASELINE_ROWS = REAL_759_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.beforeMd5}|1`,
);
const REAL_759_AFTER_ROWS = REAL_759_FUNCTIONS.map(
  (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.afterMd5}|1`,
);
const REAL_759_VOLATILITY_BEFORE = [
  ...REAL_759_FUNCTIONS.map((f) => `${f.name}|${f.volatility}`),
  "post_quota_next_local_midnight|s",
].sort();
const REAL_759_DUMP_TOC = [
  "; Archive created at 2026-12-24 13:50:00 UTC",
  "100; 1255 2000100 FUNCTION public admin_post_quota_usage supabase_admin",
  "101; 1255 2000104 FUNCTION public post_quota_check_service supabase_admin",
  "",
].join("\n");
const REAL_759_FUNCTIONS_BEFORE = makePgGetFunctionDefSql(
  REAL_759_FUNCTIONS.filter((f) => f.action === "change"),
);

function build759ManifestWithMigrationHash(migrationBytes) {
  return Buffer.from(
    REAL_759_MANIFEST_TEXT.replace(
      /^MIGRATION_SHA256=[0-9a-f]{64}$/m,
      `MIGRATION_SHA256=${sha256(migrationBytes)}`,
    ),
    "utf8",
  );
}

function build759MigrationWithAttrLine(attrLine) {
  const original = REAL_759_MIGRATION_BYTES.toString("utf8");
  const updated = original.replace("STABLE\nSECURITY DEFINER", attrLine);
  assert.notEqual(updated, original, "expected STABLE\\nSECURITY DEFINER in #759 migration");
  return Buffer.from(updated, "utf8");
}

function build759FunctionsBeforeWithAttrLine(attrLine) {
  const updated = REAL_759_FUNCTIONS_BEFORE.replace(
    " STABLE SECURITY DEFINER",
    ` ${attrLine}`,
  );
  assert.notEqual(updated, REAL_759_FUNCTIONS_BEFORE, "expected STABLE SECURITY DEFINER in #759 functions-before.sql");
  return updated;
}

function buildRealManifestWithMigrationHash(migrationBytes) {
  return Buffer.from(
    REAL_MANIFEST_TEXT.replace(
      /^MIGRATION_SHA256=[0-9a-f]{64}$/m,
      `MIGRATION_SHA256=${sha256(migrationBytes)}`,
    ),
    "utf8",
  );
}

function buildMultilineRetryMigration({ extraArgLine = "" } = {}) {
  const args = [
    "  p_post_id     uuid,",
    "  p_user_id     uuid,",
    extraArgLine ? "  p_account_ids uuid[]," : "  p_account_ids uuid[]",
    ...(extraArgLine ? [extraArgLine] : []),
  ].join("\n");
  return Buffer.from(
    [
      "SET lock_timeout = '3s';",
      "",
      "CREATE OR REPLACE FUNCTION public.posts_admit_reservations()",
      "RETURNS trigger",
      "LANGUAGE plpgsql",
      "VOLATILE",
      "SECURITY DEFINER",
      "SET search_path = public, pg_temp",
      "AS $$",
      "BEGIN",
      "  RETURN NULL;",
      "END;",
      "$$;",
      "",
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      args,
      ")",
      "RETURNS jsonb",
      "LANGUAGE plpgsql",
      "VOLATILE",
      "SECURITY DEFINER",
      "SET search_path = public, pg_temp",
      "AS $$",
      "BEGIN",
      "  RETURN jsonb_build_object('status', 'accepted');",
      "END;",
      "$$;",
      "",
      "NOTIFY pgrst, 'reload schema';",
      "",
    ].join("\n"),
    "utf8",
  );
}

function writeRealBackupSet(sb, {
  functionsBefore,
  manifestBytes = REAL_MANIFEST_BYTES,
  migrationBytes = REAL_MIGRATION_BYTES,
  baselineRows = REAL_BASELINE_ROWS,
  afterRows = REAL_AFTER_ROWS,
  toc = REAL_DUMP_TOC,
} = {}) {
  const setDir = join(sb.backupDir, "fwd-20261223T142000Z");
  mkdirSync(setDir, { recursive: true, mode: 0o700 });
  const files = {
    "migration.sql": migrationBytes,
    "manifest.txt": manifestBytes,
    "db.dump": VALID_DUMP_BYTES,
    "db.dump.toc": Buffer.from(toc, "utf8"),
    "functions-before.sql": Buffer.from(functionsBefore, "utf8"),
    "catalog-before.txt": Buffer.from(`${baselineRows.join("\n")}\n`, "utf8"),
    "catalog-after.expected": Buffer.from(`${afterRows.map(shortRow).join("\n")}\n`, "utf8"),
  };
  for (const [name, buf] of Object.entries(files)) {
    writeFileSync(join(setDir, name), buf, { mode: 0o600 });
  }
  const receipted = [
    "migration.sql",
    "manifest.txt",
    "db.dump",
    "db.dump.toc",
    "functions-before.sql",
    "catalog-before.txt",
  ];
  const receiptLines = [
    "# postora forward-migration backup receipt",
    `# set ${setDir}`,
    ...receipted.map((name) => {
      const buf = files[name];
      return `${join(setDir, name)} ${buf.length} ${sha256(buf)}`;
    }),
  ];
  writeFileSync(join(setDir, "receipt.txt"), `${receiptLines.join("\n")}\n`, { mode: 0o600 });
  return setDir;
}

describe("T. Real shapes", () => {
  test("T1: real manifest is accepted by preflight and catalog read asks for eight names in manifest order", () => {
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.doesNotMatch(res.combined, /^REFUSED\s+manifest/m, res.combined);
      assertPassCheck(res, "manifest");
      const catalogCall = res.calls.find((c) => c.kind === "psql_read" && c.queryKind === "catalog");
      assert.ok(catalogCall, `expected catalog read call:\n${res.combined}`);
      const inMatch = /p\.proname\s+in\s*\(([^)]+)\)/i.exec(catalogCall.sql);
      assert.ok(inMatch, `expected p.proname in (...) in catalog SQL: ${catalogCall.sql}`);
      const names = inMatch[1].split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
      assert.equal(names.length, 8);
      assert.deepEqual(names, REAL_FUNCTIONS.map((f) => f.name));
    } finally {
      sb.cleanup();
    }
  });

  test("T2: real migration passes statements of preflight against the real manifest", () => {
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  });

  test("T3: pg_get_functiondef-shaped functions-before.sql passes backup definitions and apply preconditions", () => {
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
        writeUpdatesCatalog: true,
        catalogAfterWrite: REAL_AFTER_ROWS,
      },
    });
    try {
      const backupRes = sb.run(["backup"]);
      assert.equal(backupRes.status, 0, backupRes.combined);
      assertPassCheck(backupRes, "definitions");
      const entries = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(entries.length, 1, `expected one backup dir, got ${entries}`);
      const setDir = join(sb.backupDir, entries[0]);
      writeFileSync(
        join(setDir, "catalog-after.expected"),
        `${REAL_AFTER_ROWS.map(shortRow).join("\n")}\n`,
        { mode: 0o600 },
      );
      sb.resetCalls();
      const applyRes = sb.run(["apply"], { SET_DIR: setDir });
      assert.doesNotMatch(applyRes.combined, /^REFUSED\s+preconditions/m, applyRes.combined);
      assert.equal(applyRes.status, 0, applyRes.combined);
      assert.equal(applyRes.calls.filter((c) => c.kind === "psql_write").length, 1);
    } finally {
      sb.cleanup();
    }
  });

  test("T4: functions-before.sql missing one argument is refused by apply with exit 2, no write, function name and both counts", () => {
    const brokenBefore = REAL_FUNCTIONS_BEFORE.replace(
      "public.post_admit_retry_targets(p_post_id uuid, p_user_id uuid, p_account_ids uuid[])",
      "public.post_admit_retry_targets(p_post_id uuid, p_user_id uuid)",
    );
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: brokenBefore,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const setDir = writeRealBackupSet(sb, { functionsBefore: brokenBefore });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      assert.match(res.combined, /post_admit_retry_targets/, res.combined);
      assert.match(res.combined, /\b2\b/, res.combined);
      assert.match(res.combined, /\b3\b/, res.combined);
    } finally {
      sb.cleanup();
    }
  });

  test("T5: migration with a multi-line header passes statements", () => {
    const migrationBytes = buildMultilineRetryMigration();
    const manifestBytes = buildRealManifestWithMigrationHash(migrationBytes);
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes,
      migrationBytes,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  });

  test("T6: multi-line header with an extra argument fails statements in preflight with exit 1, function name and both counts", () => {
    const migrationBytes = buildMultilineRetryMigration({ extraArgLine: "  p_extra       text" });
    const manifestBytes = buildRealManifestWithMigrationHash(migrationBytes);
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes,
      migrationBytes,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
      assert.match(res.combined, /post_admit_retry_targets/, res.combined);
      assert.match(res.combined, /\b4\b/, res.combined);
      assert.match(res.combined, /\b3\b/, res.combined);
    } finally {
      sb.cleanup();
    }
  });

  test("T7: identities with timestamp with time zone, uuid[], and no argument are accepted in manifest and header", () => {
    const fns = [
      {
        name: "fn_ts",
        identity: "public.fn_ts(timestamp with time zone)",
        action: "change",
        oid: "3000101",
        beforeMd5: "11111111111111111111111111111111",
        afterMd5: "22222222222222222222222222222222",
        acl: BASE_ACL,
        volatility: "v",
      },
      {
        name: "fn_arr",
        identity: "public.fn_arr(uuid[])",
        action: "change",
        oid: "3000102",
        beforeMd5: "33333333333333333333333333333333",
        afterMd5: "44444444444444444444444444444444",
        acl: BASE_ACL,
        volatility: "v",
      },
      {
        name: "fn_empty",
        identity: "public.fn_empty()",
        action: "change",
        oid: "3000103",
        beforeMd5: "55555555555555555555555555555555",
        afterMd5: "66666666666666666666666666666666",
        acl: BASE_ACL,
        volatility: "s",
      },
    ];
    const migrationBytes = Buffer.from(
      buildMigrationSql({
        statements: fns.map((f) => ({ identity: f.identity, body: "  RETURN;" })),
      }),
      "utf8",
    );
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes), functions: fns }),
      "utf8",
    );
    const rows = fns.map(
      (f) => `${f.name}|${f.oid}|t|supabase_admin|public, pg_temp|${f.acl}|${f.volatility}|${f.beforeMd5}|1`,
    );
    const volRows = [
      ...fns.map((f) => `${f.name}|${f.volatility}`),
      "post_quota_next_local_midnight|s",
    ].sort();
    const sb = createSandbox({
      manifestBytes,
      migrationBytes,
      state: {
        currentCatalogRows: rows,
        volatilityRows: volRows,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "manifest");
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  });

  test("T8: still refuses non-change function, one statement too many, and semicolon in manifest value", () => {
    // 1. CREATE OR REPLACE FUNCTION for a keep function instead of a change line
    const keepMigration = Buffer.from(
      buildMigrationSql({
        statements: [
          { identity: "public.claim_post_processing(uuid, timestamp with time zone, boolean, timestamp with time zone)", body: "  RETURN;" },
          { identity: "public.post_quota_status()", body: "  RETURN;" },
        ],
      }),
      "utf8",
    );
    const keepManifest = Buffer.from(buildManifestText({ migrationSha256: sha256(keepMigration) }), "utf8");
    const sbKeep = createSandbox({ manifestBytes: keepManifest, migrationBytes: keepMigration });
    try {
      const res = sbKeep.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sbKeep.cleanup();
    }

    // 2. One statement too many
    const extraMigration = Buffer.from(
      buildMigrationSql({
        statements: [
          ...CHANGE_FUNCTIONS.map((f) => ({ identity: f.identity, body: "  RETURN;" })),
          { identity: "public.post_quota_status()", body: "  RETURN;" },
        ],
      }),
      "utf8",
    );
    const extraManifest = Buffer.from(buildManifestText({ migrationSha256: sha256(extraMigration) }), "utf8");
    const sbExtra = createSandbox({ manifestBytes: extraManifest, migrationBytes: extraMigration });
    try {
      const res = sbExtra.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sbExtra.cleanup();
    }

    // 3. Semicolon in manifest value
    const semiManifest = Buffer.from(buildManifestText({ searchPath: "public; pg_temp" }), "utf8");
    const sbSemi = createSandbox({ manifestBytes: semiManifest });
    try {
      const res = sbSemi.run(["preflight"]);
      assertRefused(res, /manifest/);
    } finally {
      sbSemi.cleanup();
    }
  });

  test("T9: rollback artifact for the three keep functions instead of the two change functions is refused", () => {
    const keepDefs = makePgGetFunctionDefSql(
      REAL_FUNCTIONS.filter((f) => f.action === "keep").slice(0, 3),
    );
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: keepDefs,
        pgRestoreToc: REAL_DUMP_TOC,
      },
    });
    try {
      const setDir = writeRealBackupSet(sb, { functionsBefore: keepDefs });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      assert.match(res.combined, /^REFUSED\s+preconditions:.*functions-before\.sql/m, res.combined);
    } finally {
      sb.cleanup();
    }
  });

  test("T10 (F1): rehearsal apply rejects wrong 32-hex after hash on real manifest with OUTCOME unexpected", () => {
    const wrongAfterRows = REAL_AFTER_ROWS.map((row) =>
      row.startsWith("post_admit_retry_targets|")
        ? row.replace(REAL_FUNCTIONS.find((f) => f.name === "post_admit_retry_targets").afterMd5, "a".repeat(32))
        : row,
    );
    const sb = createSandbox({
      manifestRel: REAL_MANIFEST_REL,
      migrationRel: REAL_MIGRATION_REL,
      manifestBytes: REAL_MANIFEST_BYTES,
      migrationBytes: REAL_MIGRATION_BYTES,
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: REAL_BASELINE_ROWS,
        volatilityRows: REAL_VOLATILITY_BEFORE,
        definitionsSql: REAL_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_DUMP_TOC,
        writeExit: 0,
        writeUpdatesCatalog: true,
        catalogAfterWrite: wrongAfterRows,
      },
    });
    try {
      const setDir = writeRealBackupSet(sb, { functionsBefore: REAL_FUNCTIONS_BEFORE });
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

  test("T11 (F2): real manifest ACLs and volatilities match independent #731 baseline table", () => {
    const expectedBaseAcl = "supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin";
    const expectedSelfAcl = `${expectedBaseAcl},authenticated=X/supabase_admin`;
    const expectedTable = {
      post_quota_check_self: { acl: expectedSelfAcl, volatility: "s" },
      post_quota_status: { acl: expectedSelfAcl, volatility: "s" },
      post_quota_check_service: { acl: expectedBaseAcl, volatility: "s" },
      claim_post_processing: { acl: expectedBaseAcl, volatility: "v" },
      post_admit_retry_targets: { acl: expectedBaseAcl, volatility: "v" },
      post_quota_usage: { acl: expectedBaseAcl, volatility: "v" },
      post_tiktok_daily_usage: { acl: expectedBaseAcl, volatility: "v" },
      posts_admit_reservations: { acl: expectedBaseAcl, volatility: "v" },
    };

    const actualTable = Object.fromEntries(
      REAL_FUNCTIONS.map((f) => [f.name, { acl: f.acl, volatility: f.volatility }]),
    );
    assert.deepEqual(actualTable, expectedTable);
  });

  test("T12 (#759): real 9-function manifest and migration pass preflight and catalog read asks for all nine names in manifest order", () => {
    const sb = createSandbox({
      manifestRel: REAL_759_MANIFEST_REL,
      migrationRel: REAL_759_MIGRATION_REL,
      manifestBytes: REAL_759_MANIFEST_BYTES,
      migrationBytes: REAL_759_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_759_BASELINE_ROWS,
        volatilityRows: REAL_759_VOLATILITY_BEFORE,
        definitionsSql: REAL_759_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_759_DUMP_TOC,
      },
    });
    try {
      const res = sb.run(["preflight"]);
      assert.doesNotMatch(res.combined, /^REFUSED\s+manifest/m, res.combined);
      assertPassCheck(res, "manifest");
      assertPassCheck(res, "statements");
      const catalogCall = res.calls.find((c) => c.kind === "psql_read" && c.queryKind === "catalog");
      assert.ok(catalogCall, `expected catalog read call:\n${res.combined}`);
      const inMatch = /p\.proname\s+in\s*\(([^)]+)\)/i.exec(catalogCall.sql);
      assert.ok(inMatch, `expected p.proname in (...) in catalog SQL: ${catalogCall.sql}`);
      const names = inMatch[1].split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
      assert.equal(names.length, 9);
      assert.ok(names.includes("admin_post_quota_usage"), `expected admin_post_quota_usage in ${names}`);
      assert.deepEqual(names, REAL_759_FUNCTIONS.map((f) => f.name));
    } finally {
      sb.cleanup();
    }
  });

  test("T13 (#759): pg_get_functiondef-shaped functions-before.sql passes backup, apply, and rollback-rehearsal", () => {
    const sb = createSandbox({
      manifestRel: REAL_759_MANIFEST_REL,
      migrationRel: REAL_759_MIGRATION_REL,
      manifestBytes: REAL_759_MANIFEST_BYTES,
      migrationBytes: REAL_759_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_759_BASELINE_ROWS,
        volatilityRows: REAL_759_VOLATILITY_BEFORE,
        definitionsSql: REAL_759_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_759_DUMP_TOC,
        writeUpdatesCatalog: true,
        catalogAfterWrite: REAL_759_AFTER_ROWS,
      },
    });
    const rehearsalSb = createSandbox({
      manifestRel: REAL_759_MANIFEST_REL,
      migrationRel: REAL_759_MIGRATION_REL,
      manifestBytes: REAL_759_MANIFEST_BYTES,
      migrationBytes: REAL_759_MIGRATION_BYTES,
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: REAL_759_AFTER_ROWS,
        volatilityRows: REAL_759_VOLATILITY_BEFORE,
        definitionsSql: REAL_759_FUNCTIONS_BEFORE,
        pgRestoreToc: REAL_759_DUMP_TOC,
        writeUpdatesCatalog: true,
        catalogAfterWrite: REAL_759_BASELINE_ROWS,
      },
    });
    try {
      const backupRes = sb.run(["backup"]);
      assert.equal(backupRes.status, 0, backupRes.combined);
      assertPassCheck(backupRes, "definitions");
      assertPassCheck(backupRes, "receipt");
      const entries = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(entries.length, 1, `expected one backup dir, got ${entries}`);
      const setDir = join(sb.backupDir, entries[0]);
      writeFileSync(
        join(setDir, "catalog-after.expected"),
        `${REAL_759_AFTER_ROWS.map(shortRow).join("\n")}\n`,
        { mode: 0o600 },
      );

      sb.resetCalls();
      const applyRes = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(applyRes.status, 0, applyRes.combined);
      assertPassCheck(applyRes, "preconditions");
      assertPassCheck(applyRes, "apply");
      assertOutcome(applyRes, "applied");
      assert.equal(applyRes.calls.filter((c) => c.kind === "psql_write").length, 1);

      const replayRes = rehearsalSb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(replayRes.status, 0, replayRes.combined);
      assertPassCheck(replayRes, "preconditions");
      assertPassCheck(replayRes, "replay");
      assertPassCheck(replayRes, "restored");
    } finally {
      rehearsalSb.cleanup();
      sb.cleanup();
    }
  });

  test("T14 (#759): functions-before.sql with wrong argument count for admin_post_quota_usage is refused by apply with exit 2 and zero writes", () => {
    const brokenBefore = REAL_759_FUNCTIONS_BEFORE.replace(
      "public.admin_post_quota_usage(p_user_ids uuid[])",
      "public.admin_post_quota_usage(p_user_ids uuid[], p_extra text)",
    );
    const sb = createSandbox({
      manifestRel: REAL_759_MANIFEST_REL,
      migrationRel: REAL_759_MIGRATION_REL,
      manifestBytes: REAL_759_MANIFEST_BYTES,
      migrationBytes: REAL_759_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_759_BASELINE_ROWS,
        volatilityRows: REAL_759_VOLATILITY_BEFORE,
        definitionsSql: brokenBefore,
        pgRestoreToc: REAL_759_DUMP_TOC,
      },
    });
    try {
      const setDir = writeRealBackupSet(sb, {
        functionsBefore: brokenBefore,
        manifestBytes: REAL_759_MANIFEST_BYTES,
        migrationBytes: REAL_759_MIGRATION_BYTES,
        baselineRows: REAL_759_BASELINE_ROWS,
        afterRows: REAL_759_AFTER_ROWS,
        toc: REAL_759_DUMP_TOC,
      });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      assert.match(res.combined, /admin_post_quota_usage/, res.combined);
      assert.match(res.combined, /\b2\b/, res.combined);
      assert.match(res.combined, /\b1\b/, res.combined);
    } finally {
      sb.cleanup();
    }
  });

  test("T15 (#759): functions-before.sql with wrong argument count for post_quota_check_service is refused by apply with exit 2 and zero writes", () => {
    const brokenBefore = REAL_759_FUNCTIONS_BEFORE.replace(
      "public.post_quota_check_service(p_user_id uuid, p_at timestamp with time zone, p_exclude_post_id uuid)",
      "public.post_quota_check_service(p_user_id uuid, p_at timestamp with time zone)",
    );
    const sb = createSandbox({
      manifestRel: REAL_759_MANIFEST_REL,
      migrationRel: REAL_759_MIGRATION_REL,
      manifestBytes: REAL_759_MANIFEST_BYTES,
      migrationBytes: REAL_759_MIGRATION_BYTES,
      state: {
        currentCatalogRows: REAL_759_BASELINE_ROWS,
        volatilityRows: REAL_759_VOLATILITY_BEFORE,
        definitionsSql: brokenBefore,
        pgRestoreToc: REAL_759_DUMP_TOC,
      },
    });
    try {
      const setDir = writeRealBackupSet(sb, {
        functionsBefore: brokenBefore,
        manifestBytes: REAL_759_MANIFEST_BYTES,
        migrationBytes: REAL_759_MIGRATION_BYTES,
        baselineRows: REAL_759_BASELINE_ROWS,
        afterRows: REAL_759_AFTER_ROWS,
        toc: REAL_759_DUMP_TOC,
      });
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      assert.match(res.combined, /post_quota_check_service/, res.combined);
      assert.match(res.combined, /\b2\b/, res.combined);
      assert.match(res.combined, /\b3\b/, res.combined);
    } finally {
      sb.cleanup();
    }
  });

  const POSITIVE_COMBINED_ATTR_CASES = [
    {
      id: "T16",
      attrLine: "IMMUTABLE PARALLEL SAFE STRICT SECURITY DEFINER LEAKPROOF",
    },
    {
      id: "T17",
      attrLine: "STABLE SECURITY DEFINER COST 50",
    },
  ];

  for (const { id, attrLine } of POSITIVE_COMBINED_ATTR_CASES) {
    test(`${id} (#759): combined attribute line "${attrLine}" is accepted in functions-before.sql and migration`, () => {
      const migrationBytes = build759MigrationWithAttrLine(attrLine);
      const manifestBytes = build759ManifestWithMigrationHash(migrationBytes);
      const functionsBefore = build759FunctionsBeforeWithAttrLine(attrLine);
      const sb = createSandbox({
        manifestRel: REAL_759_MANIFEST_REL,
        migrationRel: REAL_759_MIGRATION_REL,
        manifestBytes,
        migrationBytes,
        state: {
          currentCatalogRows: REAL_759_BASELINE_ROWS,
          volatilityRows: REAL_759_VOLATILITY_BEFORE,
          definitionsSql: functionsBefore,
          pgRestoreToc: REAL_759_DUMP_TOC,
          writeUpdatesCatalog: true,
          catalogAfterWrite: REAL_759_AFTER_ROWS,
        },
      });
      try {
        const preflightRes = sb.run(["preflight"]);
        assert.equal(preflightRes.status, 0, preflightRes.combined);
        assertPassCheck(preflightRes, "statements");

        const backupRes = sb.run(["backup"]);
        assert.equal(backupRes.status, 0, backupRes.combined);
        assertPassCheck(backupRes, "definitions");

        const entries = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
        assert.equal(entries.length, 1, `expected one backup dir, got ${entries}`);
        const setDir = join(sb.backupDir, entries[0]);
        writeFileSync(
          join(setDir, "catalog-after.expected"),
          `${REAL_759_AFTER_ROWS.map(shortRow).join("\n")}\n`,
          { mode: 0o600 },
        );

        sb.resetCalls();
        const applyRes = sb.run(["apply"], { SET_DIR: setDir });
        assert.equal(applyRes.status, 0, applyRes.combined);
        assertPassCheck(applyRes, "preconditions");
        assertPassCheck(applyRes, "apply");
        assert.equal(applyRes.calls.filter((c) => c.kind === "psql_write").length, 1);
      } finally {
        sb.cleanup();
      }
    });
  }

  const NEGATIVE_COMBINED_ATTR_CASES = [
    {
      id: "T18a",
      attrLine: "STABLE SECURITY DEFINER AS $a$ SELECT 1; $a$",
    },
    {
      id: "T18b",
      attrLine: "STABLE SECURITY DEFINER SET role = postgres",
    },
    {
      id: "T18c",
      attrLine: "STABLE SECURITY DEFINER LANGUAGE sql",
    },
    {
      id: "T18d",
      attrLine: "STABLE SECURITY DEFINER; DROP TABLE public.posts;",
    },
    {
      id: "T18e",
      attrLine: "RETURNS void SECURITY DEFINER",
    },
    {
      id: "T18f",
      attrLine: "RETURNS NULL ON NULL INPUT AS $a$ SELECT 1; $a$",
    },
    {
      id: "T18a-semicolon-free",
      attrLine: "STABLE SECURITY DEFINER AS $a$ SELECT 1",
      expectAttributeRefusal: true,
    },
    {
      id: "T18f-semicolon-free",
      attrLine: "RETURNS NULL ON NULL INPUT AS $a$ SELECT 1",
      expectAttributeRefusal: true,
    },
  ];

  for (const { id, attrLine, expectAttributeRefusal } of NEGATIVE_COMBINED_ATTR_CASES) {
    test(`${id} (#759): combined attribute negative control "${attrLine}" is refused in migration and rollback`, () => {
      const badMigrationBytes = build759MigrationWithAttrLine(attrLine);
      const badManifestBytes = build759ManifestWithMigrationHash(badMigrationBytes);
      const badFunctionsBefore = build759FunctionsBeforeWithAttrLine(attrLine);

      const migSb = createSandbox({
        manifestRel: REAL_759_MANIFEST_REL,
        migrationRel: REAL_759_MIGRATION_REL,
        manifestBytes: badManifestBytes,
        migrationBytes: badMigrationBytes,
        state: {
          currentCatalogRows: REAL_759_BASELINE_ROWS,
          volatilityRows: REAL_759_VOLATILITY_BEFORE,
          definitionsSql: REAL_759_FUNCTIONS_BEFORE,
          pgRestoreToc: REAL_759_DUMP_TOC,
        },
      });
      const rbSb = createSandbox({
        manifestRel: REAL_759_MANIFEST_REL,
        migrationRel: REAL_759_MIGRATION_REL,
        manifestBytes: REAL_759_MANIFEST_BYTES,
        migrationBytes: REAL_759_MIGRATION_BYTES,
        state: {
          currentCatalogRows: REAL_759_BASELINE_ROWS,
          volatilityRows: REAL_759_VOLATILITY_BEFORE,
          definitionsSql: badFunctionsBefore,
          pgRestoreToc: REAL_759_DUMP_TOC,
        },
      });
      try {
        const preflightRes = migSb.run(["preflight"]);
        assert.notEqual(preflightRes.status, 0, preflightRes.combined);
        assert.match(preflightRes.combined, /^(FAIL|REFUSED)\s+statements\b/m, preflightRes.combined);

        const backupRes = rbSb.run(["backup"]);
        assert.notEqual(backupRes.status, 0, backupRes.combined);
        assert.match(backupRes.combined, /^(FAIL|REFUSED)\s+definitions\b/m, backupRes.combined);
        const attributeRefusal = `a line between the header and the body of a function is not a PostgreSQL function attribute: ${attrLine}`;
        if (expectAttributeRefusal) {
          for (const result of [preflightRes, backupRes]) {
            assert.ok(result.combined.includes(attributeRefusal), result.combined);
            assert.equal(result.calls.filter((c) => c.kind === "psql_write").length, 0);
          }
        }

        const setDir = writeRealBackupSet(rbSb, {
          functionsBefore: badFunctionsBefore,
          manifestBytes: REAL_759_MANIFEST_BYTES,
          migrationBytes: REAL_759_MIGRATION_BYTES,
          baselineRows: REAL_759_BASELINE_ROWS,
          afterRows: REAL_759_AFTER_ROWS,
          toc: REAL_759_DUMP_TOC,
        });
        rbSb.resetCalls();
        const applyRes = rbSb.run(["apply"], { SET_DIR: setDir });
        assert.equal(applyRes.status, 2, applyRes.combined);
        assert.match(applyRes.combined, /^REFUSED\s+preconditions\b/m, applyRes.combined);
        assert.equal(applyRes.calls.filter((c) => c.kind === "psql_write").length, 0);
        if (expectAttributeRefusal) {
          assert.ok(applyRes.combined.includes(attributeRefusal), applyRes.combined);
        }
      } finally {
        rbSb.cleanup();
        migSb.cleanup();
      }
    });
  }
});

// ===========================================================================
// U. Round 2 rollback-mode scanner desync and verify manifest-dir edge cases
// ===========================================================================
describe("U. Round 2 rollback and verify edge cases", () => {
  function rewriteReceiptedFunctionsBefore(setDir, newSql) {
    const fbFile = join(setDir, "functions-before.sql");
    const oldBuf = readFileSync(fbFile);
    const newBuf = Buffer.from(newSql, "utf8");
    writeFileSync(fbFile, newBuf, { mode: 0o600 });
    const receiptPath = join(setDir, "receipt.txt");
    const updatedReceipt = readFileSync(receiptPath, "utf8")
      .split("\n")
      .map((line) =>
        line.includes("functions-before.sql")
          ? line.replace(String(oldBuf.length), String(newBuf.length)).replace(sha256(oldBuf), sha256(newBuf))
          : line,
      )
      .join("\n");
    writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
  }

  const rollbackBypassCases = [
    [
      "R2-1: SET search_path body-opening desync (AS $a$ ... AS $b$)",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        " SET search_path = public, pg_temp AS $a$ SELECT CASE WHEN '",
        "AS $b$",
        "$a$;",
        "DROP TABLE public.posts;",
        "-- $b$;",
      ].join("\n") + "\n",
    ],
    [
      "R2-1: extra SET clause on SET search_path line",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        " SET search_path = public, pg_temp SET role = postgres",
        "AS $function$ SELECT 1; $function$;",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: double-quoted \"a'b\" parameter hiding injected payload",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  \"a'b\" integer) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$ '",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $b$ SELECT 1; $b$;",
      ].join("\n") + "\n",
    ],
    [
      "R2-2b: dollar-quoted DEFAULT $d$'$d$ hiding injected payload",
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b text DEFAULT $d$'$d$) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$ '",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $b$ SELECT 1; $b$;",
      ].join("\n") + "\n",
    ],
  ];

  for (const [label, badSql] of rollbackBypassCases) {
    test(`${label} fails backup definitions without receipt`, () => {
      const sb = createSandbox({ state: { definitionsSql: badSql } });
      try {
        const res = sb.run(["backup"]);
        assert.equal(res.status, 1, res.combined);
        assertFailCheck(res, "definitions");
        const setDirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
        assert.equal(setDirs.length, 1, `expected one backup dir, got ${setDirs}`);
        assert.equal(
          existsSync(join(sb.backupDir, setDirs[0], "receipt.txt")),
          false,
          "receipt.txt must not be written when definitions fails",
        );
      } finally {
        sb.cleanup();
      }
    });

    test(`${label} refuses apply with exit 2 and zero writes`, () => {
      const sb = createSandbox();
      try {
        const setDir = sb.buildVerifiedSet();
        rewriteReceiptedFunctionsBefore(setDir, badSql);
        const res = sb.run(["apply"], { SET_DIR: setDir });
        assertRefused(res, /preconditions:/);
        assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("R2-3(iii): verify refuses directory-shaped SET_DIR/manifest.txt with exit 2, zero psql/curl calls, and no Is a directory error", () => {
    const sb = createSandbox();
    try {
      const setDir = join(sb.backupDir, "fwd-dir-manifest");
      mkdirSync(join(setDir, "manifest.txt"), { recursive: true, mode: 0o700 });
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assertRefused(res);
      assert.equal(
        res.calls.filter((c) => c.kind === "psql_read" || c.kind === "psql_write" || c.kind === "psql_claim").length,
        0,
        `expected zero psql calls, got ${JSON.stringify(res.calls)}`,
      );
      assert.equal(res.calls.filter((c) => c.tool === "curl").length, 0, "expected zero curl calls");
      assert.doesNotMatch(res.combined, /Is a directory/i, res.combined);
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// U. Round 3 scanner hardening (R3-1, R3-2, R3-3)
// ===========================================================================
describe("U. Round 3 scanner hardening (R3-1, R3-2, R3-3)", () => {
  const FIRST_CHANGE_SQL = [
    `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
    " RETURNS void",
    " LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n");

  function wrapMigration(secondFnSql) {
    return [
      "-- synthetic forward migration for round 3 scanner tests",
      "SET lock_timeout = '3s';",
      FIRST_CHANGE_SQL,
      secondFnSql,
      "NOTIFY pgrst, 'reload schema';",
    ].join("\n\n") + "\n";
  }

  function wrapRollback(secondFnSql) {
    return [FIRST_CHANGE_SQL, secondFnSql].join("\n\n") + "\n";
  }

  function rewriteReceiptedFile(setDir, fileName, newBytes) {
    const filePath = join(setDir, fileName);
    const oldBuf = readFileSync(filePath);
    writeFileSync(filePath, newBytes, { mode: 0o600 });
    const receiptPath = join(setDir, "receipt.txt");
    const updatedReceipt = readFileSync(receiptPath, "utf8")
      .split("\n")
      .map((line) =>
        line.includes(fileName)
          ? line.replace(String(oldBuf.length), String(newBytes.length)).replace(sha256(oldBuf), sha256(newBytes))
          : line,
      )
      .join("\n");
    writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
  }

  function rewriteReceiptedMigration(setDir, migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    rewriteReceiptedFile(setDir, "migration.sql", migrationBytes);
    rewriteReceiptedFile(setDir, "manifest.txt", manifestBytes);
    return sha256(manifestBytes);
  }

  function rewriteReceiptedFunctionsBefore(setDir, newSql) {
    rewriteReceiptedFile(setDir, "functions-before.sql", Buffer.from(newSql, "utf8"));
  }

  function assertPreflightFailsStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesMigration(migrationSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      const newManifestSha = rewriteReceiptedMigration(setDir, migrationSql);
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        MANIFEST_SHA256: newManifestSha,
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  function assertBackupFailsDefinitionsNoReceipt(badRollbackSql) {
    const sb = createSandbox({ state: { definitionsSql: badRollbackSql } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(setDirs.length, 1, `expected one backup dir, got ${setDirs}`);
      assert.equal(
        existsSync(join(sb.backupDir, setDirs[0], "receipt.txt")),
        false,
        "receipt.txt must not be written when definitions fails",
      );
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesFunctionsBefore(badRollbackSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFunctionsBefore(setDir, badRollbackSql);
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  // ---- R3-1: bare \r inside -- comments (migration mode) ----
  const r31BareCrCases = [
    [
      "top",
      [
        "-- harmless comment\rDROP TABLE public.posts;",
        "SET lock_timeout = '3s';",
        FIRST_CHANGE_SQL,
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}\n RETURNS void\n LANGUAGE sql\nAS $function$ SELECT 1; $function$;`,
        "NOTIFY pgrst, 'reload schema';",
      ].join("\n") + "\n",
    ],
    [
      "fn_attrs",
      wrapMigration([
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " -- harmless comment\rDROP TABLE public.posts;",
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
      ].join("\n")),
    ],
    [
      "fn_after_body",
      wrapMigration([
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$",
        "-- harmless comment\rDROP TABLE public.posts;",
        ";",
      ].join("\n")),
    ],
  ];

  for (const [position, sql] of r31BareCrCases) {
    test(`R3-1 (a) ${position}: bare CR in -- comment fails preflight statements`, () => {
      assertPreflightFailsStatements(sql);
    });

    test(`R3-1 (a) ${position}: bare CR in -- comment refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(sql);
    });
  }

  const r31HeaderInlineCrSql = wrapMigration([
    "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
    "  p_a uuid, p_b integer -- ok\r) RETURNS void LANGUAGE sql AS $a$ SELECT 1; $a$; DROP TABLE public.posts; SELECT $b$",
    ")",
    "RETURNS void",
    "LANGUAGE sql",
    "AS $b$ SELECT 1; $b$;",
  ].join("\n"));

  test("R3-1 (b): bare CR in fn_header -- comment fails preflight statements", () => {
    assertPreflightFailsStatements(r31HeaderInlineCrSql);
  });

  test("R3-1 (b): bare CR in fn_header -- comment refuses apply with zero writes", () => {
    assertApplyRefusesMigration(r31HeaderInlineCrSql);
  });

  const r31AfterCloseCrSql = wrapMigration([
    "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(p_a uuid, p_b integer) -- ok\rDROP TABLE public.posts;",
    "RETURNS void",
    "LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n"));

  test("R3-1 (c): bare CR after ) on header line fails preflight statements", () => {
    assertPreflightFailsStatements(r31AfterCloseCrSql);
  });

  test("R3-1 control: valid migration with CRLF line endings passes preflight statements", () => {
    const crlfMigration = Buffer.from(buildMigrationSql().replaceAll("\n", "\r\n"), "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(crlfMigration) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes: crlfMigration });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  });

  // ---- R3-2: unquoted backslash psql metacommand inside fn_header ----
  const r32BackslashCases = [
    [
      "\\! id",
      [
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b integer",
        "  \\! id",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
      ].join("\n"),
    ],
    [
      "\\i /tmp/pwn.sql",
      [
        "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
        "  p_a uuid,",
        "  p_b integer",
        "  \\i /tmp/pwn.sql",
        ")",
        "RETURNS void",
        "LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
      ].join("\n"),
    ],
  ];

  for (const [label, fnSql] of r32BackslashCases) {
    test(`R3-2 migration (${label}): fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });

    test(`R3-2 migration (${label}): refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(wrapMigration(fnSql));
    });
  }

  const r32RollbackSql = wrapRollback(r32BackslashCases[0][1]);

  test("R3-2 rollback (\\! id): fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(r32RollbackSql);
  });

  test("R3-2 rollback (\\! id): refuses apply with zero writes", () => {
    assertApplyRefusesFunctionsBefore(r32RollbackSql);
  });

  test("R3-2 control: backslash inside single-quoted DEFAULT E'a\\\\') passes preflight statements", () => {
    const sql = wrapMigration([
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      "  p_b text DEFAULT E'a\\\\')",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n"));
    const migrationBytes = Buffer.from(sql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  });

  // ---- R3-3: RETURNS void RESET ... / RETURNS void RETURNS NULL ON NULL INPUT ----
  for (const returnsLine of [
    " RETURNS void RESET ALL",
    " RETURNS void RETURNS NULL ON NULL INPUT",
  ]) {
    test(`R3-3 migration (${returnsLine.trim()}): fails preflight statements`, () => {
      const sql = wrapMigration([
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        returnsLine,
        " LANGUAGE sql",
        "AS $function$ SELECT 1; $function$;",
      ].join("\n"));
      assertPreflightFailsStatements(sql);
    });
  }

  const r33RollbackSql = wrapRollback([
    `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
    " RETURNS void RESET search_path",
    " LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n"));

  test("R3-3 rollback (RETURNS void RESET search_path): fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(r33RollbackSql);
  });

  test("R3-3 rollback (RETURNS void RESET search_path): refuses apply with zero writes", () => {
    assertApplyRefusesFunctionsBefore(r33RollbackSql);
  });
});

// ===========================================================================
// V. Round 4 scanner hardening (R4-1, R4-2)
// ===========================================================================
describe("V. Round 4 scanner hardening (R4-1, R4-2)", () => {
  const FIRST_CHANGE_SQL = [
    `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
    " RETURNS void",
    " LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n");

  function wrapMigration(secondFnSql) {
    return [
      "-- synthetic forward migration for round 4 scanner tests",
      "SET lock_timeout = '3s';",
      FIRST_CHANGE_SQL,
      secondFnSql,
      "NOTIFY pgrst, 'reload schema';",
    ].join("\n\n") + "\n";
  }

  function wrapRollback(secondFnSql) {
    return [FIRST_CHANGE_SQL, secondFnSql].join("\n\n") + "\n";
  }

  function buildSecondFnWithDefault(defaultExpr) {
    return [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      `  p_b text DEFAULT ${defaultExpr}`,
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
  }

  function rewriteReceiptedFile(setDir, fileName, newBytes) {
    const filePath = join(setDir, fileName);
    const oldBuf = readFileSync(filePath);
    writeFileSync(filePath, newBytes, { mode: 0o600 });
    const receiptPath = join(setDir, "receipt.txt");
    const updatedReceipt = readFileSync(receiptPath, "utf8")
      .split("\n")
      .map((line) =>
        line.includes(fileName)
          ? line.replace(String(oldBuf.length), String(newBytes.length)).replace(sha256(oldBuf), sha256(newBytes))
          : line,
      )
      .join("\n");
    writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
  }

  function rewriteReceiptedMigration(setDir, migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    rewriteReceiptedFile(setDir, "migration.sql", migrationBytes);
    rewriteReceiptedFile(setDir, "manifest.txt", manifestBytes);
    return sha256(manifestBytes);
  }

  function rewriteReceiptedFunctionsBefore(setDir, newSql) {
    rewriteReceiptedFile(setDir, "functions-before.sql", Buffer.from(newSql, "utf8"));
  }

  function assertPreflightFailsStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertPreflightPassesStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesMigration(migrationSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      const newManifestSha = rewriteReceiptedMigration(setDir, migrationSql);
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        MANIFEST_SHA256: newManifestSha,
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  function assertBackupFailsDefinitionsNoReceipt(badRollbackSql) {
    const sb = createSandbox({ state: { definitionsSql: badRollbackSql } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(setDirs.length, 1, `expected one backup dir, got ${setDirs}`);
      assert.equal(
        existsSync(join(sb.backupDir, setDirs[0], "receipt.txt")),
        false,
        "receipt.txt must not be written when definitions fails",
      );
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesFunctionsBefore(badRollbackSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFunctionsBefore(setDir, badRollbackSql);
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  // ---- R4-1: E'/e' prefix lexer desync against PostgreSQL 17 / psql 17 ----
  const r41ColonBangCases = [
    [":e", ":e'a\\' \\! id '"],
    [":E", ":E'a\\' \\! id '"],
    [":::e", ":::e'a\\' \\! id '"],
  ];

  for (const [label, defaultExpr] of r41ColonBangCases) {
    const fnSql = buildSecondFnWithDefault(defaultExpr);
    test(`R4-1 colon prefix (${label}) migration \\!: fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });
    test(`R4-1 colon prefix (${label}) migration \\!: refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(wrapMigration(fnSql));
    });
    test(`R4-1 colon prefix (${label}) rollback \\!: fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
    test(`R4-1 colon prefix (${label}) rollback \\!: refuses apply with zero writes`, () => {
      assertApplyRefusesFunctionsBefore(wrapRollback(fnSql));
    });
  }

  test("R4-1 colon prefix (:e) migration DDL smuggling: fails preflight statements", () => {
    const fnSql = buildSecondFnWithDefault(":e'a\\' \\r \\\\ CREATE TABLE public.pwn_colon(x int); --'");
    assertPreflightFailsStatements(wrapMigration(fnSql));
  });

  const r41NumDotCases = [
    ["1.e \\!", "1.e'a\\' \\! id '"],
    ["0.E \\!", "0.E'a\\' \\! id '"],
    ["1.e DDL", "1.e'a\\' \\r \\\\ CREATE TABLE public.pwn_numdot(x int); --'"],
    ["0.E DDL", "0.E'a\\' \\r \\\\ CREATE TABLE public.pwn_numdot(x int); --'"],
  ];

  for (const [label, defaultExpr] of r41NumDotCases) {
    const fnSql = buildSecondFnWithDefault(defaultExpr);
    test(`R4-1 decimal dot prefix (${label}) migration: fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });
    test(`R4-1 decimal dot prefix (${label}) migration: refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(wrapMigration(fnSql));
    });
    test(`R4-1 decimal dot prefix (${label}) rollback: fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
    test(`R4-1 decimal dot prefix (${label}) rollback: refuses apply with zero writes`, () => {
      assertApplyRefusesFunctionsBefore(wrapRollback(fnSql));
    });
  }

  const r41NonAsciiCases = [
    ["πe", "πe'a\\' \\! id '"],
    ["éE", "éE'a\\' \\! id '"],
  ];

  for (const [label, defaultExpr] of r41NonAsciiCases) {
    const fnSql = buildSecondFnWithDefault(defaultExpr);
    test(`R4-1 non-ASCII prefix (${label}) migration \\!: fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });
    test(`R4-1 non-ASCII prefix (${label}) migration \\!: refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(wrapMigration(fnSql));
    });
    test(`R4-1 non-ASCII prefix (${label}) rollback \\!: fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
    test(`R4-1 non-ASCII prefix (${label}) rollback \\!: refuses apply with zero writes`, () => {
      assertApplyRefusesFunctionsBefore(wrapRollback(fnSql));
    });
  }

  test("R4-1 control: DEFAULT E'a\\')' after ASCII space passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigration(buildSecondFnWithDefault("E'a\\')'")));
  });

  test("R4-1 control: DEFAULT (e'a\\'') after ASCII ( passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigration(buildSecondFnWithDefault("(e'a\\'')")));
  });

  test("R4-1 control: DEFAULT date'2027-01-31' and time'12:00:00' pass preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a date DEFAULT date'2027-01-31',",
      "  p_b time DEFAULT time'12:00:00'",
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  // ---- R4-2: bare \r in after_close on a function body-closing line ----
  // Must use a multi-line body so the closing line is read while state == "in_body",
  // bypassing the non-body bare-\r check before entering state == "closing".
  const r42Cases = [
    ["$function$;\\r\\r\\n", "$function$;\r\r\n"],
    ["$function$\\r;\\n", "$function$\r;\n"],
  ];

  for (const [label, closingLine] of r42Cases) {
    const fnSql =
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        "AS $function$",
        "  SELECT 1;",
      ].join("\n") + "\n" + closingLine;

    test(`R4-2 migration (${label}): fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });

    test(`R4-2 rollback (${label}): fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
  }

  test("R4-2 control: standard CRLF $function$;\\r\\n on closing line passes preflight statements", () => {
    const fnSql =
      [
        `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
        " RETURNS void",
        " LANGUAGE sql",
        "AS $function$",
        "  SELECT 1;",
      ].join("\n") + "\n$function$;\r\n";
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });
});

// ===========================================================================
// W. Round 5 scanner hardening (R5-1, R5-P3)
// ===========================================================================
describe("W. Round 5 scanner hardening (R5-1, R5-P3)", () => {
  const FIRST_CHANGE_SQL = [
    `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
    " RETURNS void",
    " LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n");

  function wrapMigration(secondFnSql) {
    return [
      "-- synthetic forward migration for round 5 scanner tests",
      "SET lock_timeout = '3s';",
      FIRST_CHANGE_SQL,
      secondFnSql,
      "NOTIFY pgrst, 'reload schema';",
    ].join("\n\n") + "\n";
  }

  function wrapRollback(secondFnSql) {
    return [FIRST_CHANGE_SQL, secondFnSql].join("\n\n") + "\n";
  }

  function buildSecondFnWithDefault(defaultExpr) {
    return [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      `  p_b text DEFAULT ${defaultExpr}`,
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
  }

  function rewriteReceiptedFile(setDir, fileName, newBytes) {
    const filePath = join(setDir, fileName);
    const oldBuf = readFileSync(filePath);
    writeFileSync(filePath, newBytes, { mode: 0o600 });
    const receiptPath = join(setDir, "receipt.txt");
    const updatedReceipt = readFileSync(receiptPath, "utf8")
      .split("\n")
      .map((line) =>
        line.includes(fileName)
          ? line.replace(String(oldBuf.length), String(newBytes.length)).replace(sha256(oldBuf), sha256(newBytes))
          : line,
      )
      .join("\n");
    writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
  }

  function rewriteReceiptedMigration(setDir, migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    rewriteReceiptedFile(setDir, "migration.sql", migrationBytes);
    rewriteReceiptedFile(setDir, "manifest.txt", manifestBytes);
    return sha256(manifestBytes);
  }

  function rewriteReceiptedFunctionsBefore(setDir, newSql) {
    rewriteReceiptedFile(setDir, "functions-before.sql", Buffer.from(newSql, "utf8"));
  }

  function assertPreflightFailsStatements(migrationSql, extraEnv = {}) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"], extraEnv);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertPreflightPassesStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesMigration(migrationSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      const newManifestSha = rewriteReceiptedMigration(setDir, migrationSql);
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        MANIFEST_SHA256: newManifestSha,
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  function assertBackupFailsDefinitionsNoReceipt(badRollbackSql) {
    const sb = createSandbox({ state: { definitionsSql: badRollbackSql } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(setDirs.length, 1, `expected one backup dir, got ${setDirs}`);
      assert.equal(
        existsSync(join(sb.backupDir, setDirs[0], "receipt.txt")),
        false,
        "receipt.txt must not be written when definitions fails",
      );
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesFunctionsBefore(badRollbackSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFunctionsBefore(setDir, badRollbackSql);
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  function assertRollbackRehearsalRefusesFunctionsBefore(badRollbackSql) {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFunctionsBefore(setDir, badRollbackSql);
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
  }

  // ---- Group 1: R5-1 multi-line single-quoted continuation (<xqs>{quotecontinue}) ----
  const r51DirectContinuationFn = buildSecondFnWithDefault("E'a'\n  'b\\'' \\! id '");

  test("R5-1 migration direct continuation: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigration(r51DirectContinuationFn));
  });

  test("R5-1 migration direct continuation: refuses apply with zero writes", () => {
    assertApplyRefusesMigration(wrapMigration(r51DirectContinuationFn));
  });

  const r51CommentDdlSmugglingFn = buildSecondFnWithDefault(
    "E'a' -- comment\n\n  -- second comment\n  'b\\'') RETURNS void LANGUAGE sql BEGIN ATOMIC END; CREATE TABLE public.pwn(x int); CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(p_a uuid, p_b text DEFAULT '' --'",
  );

  test("R5-1 migration comment and blank-line DDL smuggling: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigration(r51CommentDdlSmugglingFn));
  });

  test("R5-1 migration comment and blank-line DDL smuggling: refuses apply with zero writes", () => {
    assertApplyRefusesMigration(wrapMigration(r51CommentDdlSmugglingFn));
  });

  const r51Line1ToLine2Fn = [
    "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(p_a uuid, p_b text DEFAULT E'a'",
    "  'b\\'' \\! id ')",
    "RETURNS void",
    "LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n");

  test("R5-1 migration line-1-to-line-2 continuation: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigration(r51Line1ToLine2Fn));
  });

  const r51ChainedContinuationFn = buildSecondFnWithDefault("(E'a'\n  'b'\n  'c\\'' \\! id ')");

  test("R5-1 migration chained continuation: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigration(r51ChainedContinuationFn));
  });

  const r51PlainVariants = [
    ["spaces", "'a'\n  'b'"],
    ["tab", "'a'\n\t'b'"],
    ["vertical tab", "'a'\n\x0b'b'"],
    ["form feed", "'a'\n\x0c'b'"],
  ];

  for (const [label, defaultExpr] of r51PlainVariants) {
    test(`R5-1 migration plain continuation (${label}): fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(buildSecondFnWithDefault(defaultExpr)));
    });
  }

  test("R5-1 rollback direct continuation: fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(wrapRollback(r51DirectContinuationFn));
  });

  test("R5-1 rollback direct continuation: refuses apply with zero writes", () => {
    assertApplyRefusesFunctionsBefore(wrapRollback(r51DirectContinuationFn));
  });

  test("R5-1 rollback direct continuation: refuses rollback-rehearsal with zero writes", () => {
    assertRollbackRehearsalRefusesFunctionsBefore(wrapRollback(r51DirectContinuationFn));
  });

  const r51RollbackBlankLineFn = buildSecondFnWithDefault("E'a'\n\n  'b\\'' \\! id '");

  test("R5-1 rollback blank-line continuation: fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(wrapRollback(r51RollbackBlankLineFn));
  });

  for (const locale of ["C", "C.UTF-8"]) {
    test(`R5-1 migration direct continuation (LC_ALL=${locale}): fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(r51DirectContinuationFn), { LC_ALL: locale });
    });
  }

  test("R5-1 control: DEFAULT followed by newline and string literal passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigration(buildSecondFnWithDefault("\n  'hello'")));
  });

  test("R5-1 control: quoted default followed by newline and comma passes preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a text DEFAULT 'ok'",
      "  , p_b uuid",
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  test("R5-1 control: escape string default followed by comment, newline, and comma passes preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a text DEFAULT E'a' -- comment",
      "  , p_b uuid",
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  // ---- Group 2: R5-P3-1 standalone colon outside :: and := in fn_header ----
  const r5p31AllTokens = [":var", ":VERSION", ":'var'", ':"var"', ":{?var}", ":::var"];
  const r5p31ApplyTokens = [":VERSION", ":'var'", ":{?var}", ":::var"];

  for (const token of r5p31AllTokens) {
    test(`R5-P3-1 migration standalone colon (${token}): fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(buildSecondFnWithDefault(token)));
    });
  }

  for (const token of r5p31ApplyTokens) {
    test(`R5-P3-1 migration standalone colon (${token}): refuses apply with zero writes`, () => {
      assertApplyRefusesMigration(wrapMigration(buildSecondFnWithDefault(token)));
    });
  }

  for (const token of [":VERSION", ":'var'"]) {
    const fnSql = buildSecondFnWithDefault(token);
    test(`R5-P3-1 rollback standalone colon (${token}): fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
    test(`R5-P3-1 rollback standalone colon (${token}): refuses apply with zero writes`, () => {
      assertApplyRefusesFunctionsBefore(wrapRollback(fnSql));
    });
  }

  test("R5-P3-1 control: :: cast passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigration(buildSecondFnWithDefault("'{}'::jsonb")));
  });

  test("R5-P3-1 control: := default passes preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      "  p_b text := 'ok'",
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  test("R5-P3-1 control: := immediately before E' passes preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      "  p_b text :=E'a\\''",
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  test("R5-P3-1 control: colon inside single quotes passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigration(buildSecondFnWithDefault("'12:34:56'")));
  });

  test("R5-P3-1 control: colon inside double-quoted identifier passes preflight statements", () => {
    const fnSql = [
      "CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(",
      "  p_a uuid,",
      '  "a:b" text',
      ")",
      "RETURNS void",
      "LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    assertPreflightPassesStatements(wrapMigration(fnSql));
  });

  // ---- Group 3: R5-P3-2 Round 5 coverage guards (expected GREEN on 65665f7b) ----
  const r5p32DquotePrefixes = [
    ['""e', '""e\'a\\\' \\! id \''],
    ['"a"E', '"a"E\'a\\\' \\! id \''],
  ];

  for (const [label, defaultExpr] of r5p32DquotePrefixes) {
    const fnSql = buildSecondFnWithDefault(defaultExpr);
    test(`R5-P3-2 R4-1 double-quote prefix (${label}) migration: fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });
    test(`R5-P3-2 R4-1 double-quote prefix (${label}) rollback: fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
  }

  const r5p32CtrlPrefixes = [
    ["\\v", "\x0bE'a\\' \\! id '"],
    ["\\f", "\x0cE'a\\' \\! id '"],
  ];

  for (const [label, defaultExpr] of r5p32CtrlPrefixes) {
    const fnSql = buildSecondFnWithDefault(defaultExpr);
    test(`R5-P3-2 R4-1 control-char prefix (${label}) migration: fails preflight statements`, () => {
      assertPreflightFailsStatements(wrapMigration(fnSql));
    });
    test(`R5-P3-2 R4-1 control-char prefix (${label}) rollback: fails backup definitions without receipt`, () => {
      assertBackupFailsDefinitionsNoReceipt(wrapRollback(fnSql));
    });
  }

  const r5p32MultilineCrCloseFn =
    [
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
      " RETURNS void",
      " LANGUAGE sql",
      "AS $function$",
      "  SELECT 1;",
    ].join("\n") + "\n$function$;\r\r\n";

  test("R5-P3-2 R4-2 migration multi-line $function$;\\r\\r\\n: refuses apply with zero writes", () => {
    assertApplyRefusesMigration(wrapMigration(r5p32MultilineCrCloseFn));
  });

  test("R5-P3-2 R4-2 rollback multi-line $function$;\\r\\r\\n: refuses apply with zero writes", () => {
    assertApplyRefusesFunctionsBefore(wrapRollback(r5p32MultilineCrCloseFn));
  });

  const r5p32SingleLineCrCloseFn =
    [
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
      " RETURNS void",
      " LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;\r\r",
    ].join("\n") + "\n";

  test("R5-P3-2 R4-2 migration single-line closing bare CR: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigration(r5p32SingleLineCrCloseFn));
  });

  for (const [label, defaultExpr] of [
    ["πe", "πe'a\\' \\! id '"],
    ["éE", "éE'a\\' \\! id '"],
  ]) {
    for (const locale of ["C", "C.UTF-8"]) {
      test(`R5-P3-2 R4-1 non-ASCII prefix (${label}, LC_ALL=${locale}) migration: fails preflight statements`, () => {
        assertPreflightFailsStatements(wrapMigration(buildSecondFnWithDefault(defaultExpr)), {
          LC_ALL: locale,
        });
      });
    }
  }
});

// ===========================================================================
// X. Round 6 preconditions & EOF CR hardening (GR-001, GR-003, GR-004)
// ===========================================================================
describe("X. Round 6 preconditions & EOF CR hardening (GR-001, GR-003, GR-004)", () => {
  const FIRST_CHANGE_SQL = [
    `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[0].identity}`,
    " RETURNS void",
    " LANGUAGE sql",
    "AS $function$ SELECT 1; $function$;",
  ].join("\n");

  const RESERVATION_SETTINGS_ROWS = [
    `post_quota_rollout|{"mode": "reservation", "public_guard": true}`,
    `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
  ];

  const CAP_ENABLED_SETTINGS_ROWS = [
    `post_quota_rollout|{"mode": "creation_date", "public_guard": false}`,
    `tiktok_daily_post_cap|{"limit": 10, "enabled": true}`,
  ];

  const DRIFTED_SETTINGS_ROWS = [
    `post_quota_rollout|{"mode": "publish_date", "public_guard": false}`,
    `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
  ];

  function wrapMigrationWithNotify(notifyTail) {
    const secondFnSql = [
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
      " RETURNS void",
      " LANGUAGE sql",
      "AS $function$ SELECT 1; $function$;",
    ].join("\n");
    return (
      [
        "-- synthetic forward migration for round 6 EOF CR tests",
        "SET lock_timeout = '3s';",
        FIRST_CHANGE_SQL,
        secondFnSql,
        `NOTIFY pgrst, 'reload schema';`,
      ].join("\n\n") + notifyTail
    );
  }

  function wrapRollbackWithClose(closingTail) {
    const secondFnSql = [
      `CREATE OR REPLACE FUNCTION ${CHANGE_FUNCTIONS[1].identity}`,
      " RETURNS void",
      " LANGUAGE sql",
      "AS $function$",
      "  SELECT 1;",
    ].join("\n");
    return `${FIRST_CHANGE_SQL}\n\n${secondFnSql}\n${closingTail}`;
  }

  function rewriteReceiptedFile(setDir, fileName, newBytes) {
    const filePath = join(setDir, fileName);
    const oldBuf = readFileSync(filePath);
    writeFileSync(filePath, newBytes, { mode: 0o600 });
    const receiptPath = join(setDir, "receipt.txt");
    const updatedReceipt = readFileSync(receiptPath, "utf8")
      .split("\n")
      .map((line) =>
        line.includes(fileName)
          ? line.replace(String(oldBuf.length), String(newBytes.length)).replace(sha256(oldBuf), sha256(newBytes))
          : line,
      )
      .join("\n");
    writeFileSync(receiptPath, updatedReceipt, { mode: 0o600 });
  }

  function rewriteReceiptedMigration(setDir, migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    rewriteReceiptedFile(setDir, "migration.sql", migrationBytes);
    rewriteReceiptedFile(setDir, "manifest.txt", manifestBytes);
    return sha256(manifestBytes);
  }

  function rewriteReceiptedFunctionsBefore(setDir, newSql) {
    rewriteReceiptedFile(setDir, "functions-before.sql", Buffer.from(newSql, "utf8"));
  }

  function assertPreflightFailsStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertPreflightPassesStatements(migrationSql) {
    const migrationBytes = Buffer.from(migrationSql, "utf8");
    const manifestBytes = Buffer.from(
      buildManifestText({ migrationSha256: sha256(migrationBytes) }),
      "utf8",
    );
    const sb = createSandbox({ manifestBytes, migrationBytes });
    try {
      const res = sb.run(["preflight"]);
      assertPassCheck(res, "statements");
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesMigration(migrationSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      const newManifestSha = rewriteReceiptedMigration(setDir, migrationSql);
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        MANIFEST_SHA256: newManifestSha,
      });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  function assertBackupFailsDefinitionsNoReceipt(badRollbackSql) {
    const sb = createSandbox({ state: { definitionsSql: badRollbackSql } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "definitions");
      const setDirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("fwd-"));
      assert.equal(setDirs.length, 1, `expected one backup dir, got ${setDirs}`);
      assert.equal(
        existsSync(join(sb.backupDir, setDirs[0], "receipt.txt")),
        false,
        "receipt.txt must not be written when definitions fails",
      );
    } finally {
      sb.cleanup();
    }
  }

  function assertBackupPassesDefinitions(validRollbackSql) {
    const sb = createSandbox({ state: { definitionsSql: validRollbackSql } });
    try {
      const res = sb.run(["backup"]);
      assertPassCheck(res, "definitions");
    } finally {
      sb.cleanup();
    }
  }

  function assertApplyRefusesFunctionsBefore(badRollbackSql) {
    const sb = createSandbox();
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFunctionsBefore(setDir, badRollbackSql);
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  }

  // ---- R6-GR-001: Pre-write settings validation in apply and rollback-rehearsal ----
  test("R6-GR-001 apply production refuses when reservation mode is enabled", () => {
    const sb = createSandbox({ state: { settingsRows: RESERVATION_SETTINGS_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-001 apply rehearsal refuses when reservation mode is enabled", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        settingsRows: RESERVATION_SETTINGS_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      const res = sb.run(["apply"], {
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

  test("R6-GR-001 apply production refuses when tiktok_daily_post_cap is enabled", () => {
    const sb = createSandbox({ state: { settingsRows: CAP_ENABLED_SETTINGS_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-001 apply production refuses when settings rows are missing", () => {
    const sb = createSandbox({ state: { settingsRows: [] } });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-001 apply production refuses when settings read fails", () => {
    const sb = createSandbox({ state: { settingsReadExit: 1 } });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-001 control: apply writes once and fails verify settings when settings drift after write", () => {
    const sb = createSandbox({
      state: {
        settingsRows: DEFAULT_SETTINGS_ROWS,
        settingsRowsAfterWrite: DRIFTED_SETTINGS_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assertFailCheck(res, "settings");
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-001 rollback-rehearsal production refuses when reservation mode is enabled", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsRows: RESERVATION_SETTINGS_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet();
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

  test("R6-GR-001 rollback-rehearsal rehearsal refuses when reservation mode is enabled", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsRows: RESERVATION_SETTINGS_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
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

  test("R6-GR-001 rollback-rehearsal rehearsal refuses when tiktok_daily_post_cap is enabled", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsRows: CAP_ENABLED_SETTINGS_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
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

  test("R6-GR-001 rollback-rehearsal rehearsal refuses when settings rows are missing", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsRows: [],
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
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

  test("R6-GR-001 rollback-rehearsal rehearsal refuses when settings read fails", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
        settingsReadExit: 1,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false, includeCatalogAfter: true });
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

  // ---- R6-GR-003: apply validates catalog-before.txt against manifest_state_before_text ----
  test("R6-GR-003 apply production refuses when receipted catalog-before.txt holds AFTER_ROWS", () => {
    const sb = createSandbox({ state: { currentCatalogRows: AFTER_ROWS } });
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFile(setDir, "catalog-before.txt", Buffer.from(`${AFTER_ROWS.join("\n")}\n`, "utf8"));
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("R6-GR-003 apply rehearsal refuses when receipted catalog-before.txt holds AFTER_ROWS", () => {
    const sb = createSandbox({
      state: {
        inspectOutput: VALID_REHEARSAL_INSPECT,
        currentCatalogRows: AFTER_ROWS,
      },
    });
    try {
      const setDir = sb.buildVerifiedSet({ includeExpected: false });
      rewriteReceiptedFile(setDir, "catalog-before.txt", Buffer.from(`${AFTER_ROWS.join("\n")}\n`, "utf8"));
      const res = sb.run(["apply"], {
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

  test("R6-GR-003 apply production refuses when receipted catalog-before.txt and live catalog share drifted hash/ACL", () => {
    const driftedRows = BASELINE_ROWS.map((row, idx) =>
      idx === 0
        ? row.replace(MANIFEST_FUNCTIONS[0].beforeMd5, "deadbeefdeadbeefdeadbeefdeadbeef")
        : row,
    );
    const sb = createSandbox({ state: { currentCatalogRows: driftedRows } });
    try {
      const setDir = sb.buildVerifiedSet();
      rewriteReceiptedFile(setDir, "catalog-before.txt", Buffer.from(`${driftedRows.join("\n")}\n`, "utf8"));
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assertRefused(res, /preconditions:/);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  // ---- R6-GR-004: bare \r at EOF without trailing \n ----
  test("R6-GR-004 migration EOF bare \\r after NOTIFY: fails preflight statements", () => {
    assertPreflightFailsStatements(wrapMigrationWithNotify("\r"));
  });

  test("R6-GR-004 migration EOF bare \\r after NOTIFY: refuses apply with zero writes", () => {
    assertApplyRefusesMigration(wrapMigrationWithNotify("\r"));
  });

  test("R6-GR-004 rollback EOF bare \\r after $function$;: fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(wrapRollbackWithClose("$function$;\r"));
  });

  test("R6-GR-004 rollback EOF bare \\r after $function$;: refuses apply with zero writes", () => {
    assertApplyRefusesFunctionsBefore(wrapRollbackWithClose("$function$;\r"));
  });

  test("R6-GR-004 rollback EOF bare \\r on $function$\\n;\\r line: fails backup definitions without receipt", () => {
    assertBackupFailsDefinitionsNoReceipt(wrapRollbackWithClose("$function$\n;\r"));
  });

  test("R6-GR-004 control: migration EOF CRLF (\\r\\n) passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigrationWithNotify("\r\n"));
  });

  test("R6-GR-004 control: rollback EOF CRLF (\\r\\n) passes backup definitions", () => {
    assertBackupPassesDefinitions(wrapRollbackWithClose("$function$;\r\n"));
  });

  test("R6-GR-004 control: migration EOF without trailing newline or CR passes preflight statements", () => {
    assertPreflightPassesStatements(wrapMigrationWithNotify(""));
  });

  test("R6-GR-004 control: rollback EOF without trailing newline or CR passes backup definitions", () => {
    assertBackupPassesDefinitions(wrapRollbackWithClose("$function$;"));
  });
});
