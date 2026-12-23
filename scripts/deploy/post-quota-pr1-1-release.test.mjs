// Contract tests for scripts/deploy/post-quota-pr1-1-release.sh.
// Specification: docs/runbooks/post-quota-pr1-1-migration.md.
// Every external command (docker, git, curl, df) is replaced by a fake first on
// PATH; no real container, database, network, or repository is touched.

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
const DEFAULT_COMMIT = "add2b18b7ebbbdd83da355ffeb356724beac8f82";
const MIN_DISK_BYTES = 10000000000;
const TEST_ANON_KEY = "test-secret-anon-key-do-not-leak-9f8e7d6c5b4a";
const BASE_ACL = "supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin";
const SELF_ACL = `${BASE_ACL},authenticated=X/supabase_admin`;

const REAL_MIGRATION_BYTES = readFileSync(MIGRATION_PATH);
assert.equal(sha256(REAL_MIGRATION_BYTES), MIGRATION_SHA256, "fixture migration SHA-256 mismatch");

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

const FAKE_DRIVER_SOURCE = `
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

if (tool === "git") {
  if (args[0] === "-C" && args.length >= 4 && args[2] === "fetch" && args[3] === "origin" && args[4] === "main") {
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
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-s" || a === "-S" || a === "-sS" || a === "-f" || a === "--silent" || a === "--show-error") {
      continue;
    } else if (a === "-o" || a === "-w" || a === "--max-time") {
      i++;
    } else if (a === "-H" || a === "--header") {
      const hdr = args[++i] || "";
      const m = /^apikey\\s*:\\s*(.+)$/i.exec(hdr);
      if (m) apikey = m[1];
    } else if (a.startsWith("http://") || a.startsWith("https://")) {
      url = a;
    } else {
      failLoud("unrecognised curl arg: " + a);
    }
  }
  if (!url) failLoud("curl missing URL: " + JSON.stringify(args));
  if (url.endsWith("/functions/v1/get-public-config")) {
    record({ kind: "probe_functions", url });
    process.stdout.write(String(state.functionsGatewayStatus));
    process.exit(0);
  }
  if (url.endsWith("/rest/v1/")) {
    const hasValidKey = apikey === state.anonKey;
    record({ kind: "probe_rest", url, hasValidKey });
    process.stdout.write(String(hasValidKey ? state.restGatewayStatus : 401));
    process.exit(0);
  }
  failLoud("unrecognised curl URL: " + url);
}

if (tool === "docker") {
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
    if (service !== "functions" || !since || !until || !noLogPrefix) {
      failLoud("unexpected docker compose logs args: " + JSON.stringify(args));
    }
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
    const sRank = parseTimeRank(since);
    let win = "after";
    if (state.logWindowHintByOrder) {
      win = prevCount === 0 ? "after" : "before";
    } else if (uRank !== null && sRank !== null) {
      const nowMs = Date.now();
      if (uRank < 0) {
        win = uRank === 0 ? "after" : "before";
      } else if (Math.abs(nowMs - uRank) > 120000) {
        win = "before";
      } else {
        win = "after";
      }
    } else {
      win = prevCount === 0 ? "after" : "before";
    }
    // Better check: if this is the second call and the first call had a later until, mark before; if first had earlier until, flip.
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
      }
    } catch {}
    record({ kind: "compose_logs", since, until, service, window: win });
    const text = win === "before" ? (state.logsBefore ?? "") : (state.logsAfter ?? "");
    process.stdout.write(text);
    process.exit(0);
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
        if (state.applyCommitOnError || ((state.writeExit ?? 0) === 0 && state.writeUpdatesCatalog)) {
          const next = { ...state, currentCatalogRows: state.catalogAfterWrite };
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
          const ref = state.refusalLog || { before: {}, after: {} };
          const allReasons = Array.from(new Set([...Object.keys(ref.before || {}), ...Object.keys(ref.after || {})])).sort();
          if (sqlLower.includes("filter") || sqlLower.includes("before") && sqlLower.includes("after")) {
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
            const isBefore = sqlLower.includes("60") || sqlLower.includes("interval") && sqlLower.indexOf("interval") !== sqlLower.lastIndexOf("interval") || sqlLower.includes("before");
            const bucket = isBefore ? (ref.before || {}) : (ref.after || {});
            output = Object.keys(bucket)
              .sort()
              .map((r) => [r, bucket[r]].join("|"))
              .join("\\n");
            if (output) output += "\\n";
          }
        } else if (sqlLower.includes("pg_get_functiondef") && !sqlLower.includes("md5(")) {
          queryKind = "definitions";
          output = state.definitionsSql ?? "";
        } else if (sqlLower.includes("md5(") || (sqlLower.includes("prosecdef") && sqlLower.includes("proacl"))) {
          queryKind = "catalog";
          output = (state.currentCatalogRows || []).join("\\n") + "\\n";
        } else if (sqlLower.includes("pg_proc") && sqlLower.includes("oid") && sqlLower.includes("proname")) {
          queryKind = "oids";
          output = (state.currentCatalogRows || [])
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
    migrationRel: MIGRATION_REL,
    migrationFixtureFile,
    stackDir,
    anonKey: TEST_ANON_KEY,
    diskAvail: MIN_DISK_BYTES,
    gitFetchExit: 0,
    gitShowExit: 0,
    functionsGatewayStatus: 200,
    restGatewayStatus: 200,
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

  for (const tool of ["docker", "git", "curl", "df"]) {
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
    readCalls() {
      const text = readFileSync(callsPath, "utf8").trim();
      if (!text) return [];
      return text.split("\n").map((line) => JSON.parse(line));
    },
    makeSetDir(opts = {}) {
      const setDir = join(backupDir, opts.name ?? "pr1-1-20261223T120000Z");
      mkdirSync(setDir, { recursive: true, mode: 0o700 });
      const files = {
        "migration.sql": opts.migrationBytes ?? REAL_MIGRATION_BYTES,
        "db.dump": opts.dumpBytes ?? VALID_DUMP_BYTES,
        "db.dump.toc": opts.dumpToc ?? VALID_DUMP_TOC,
        "functions-before.sql": opts.functionsBefore ?? VALID_FUNCTIONS_BEFORE,
        "catalog-before.txt": opts.catalogBefore ?? `${BASELINE_ROWS.join("\n")}\n`,
      };
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(setDir, name), content, { mode: 0o600 });
      }
      if (opts.includeExpected !== false) {
        const expected = opts.catalogExpected ?? `${AFTER_ROWS.map(shortRow).join("\n")}\n`;
        writeFileSync(join(setDir, "catalog-after.expected"), expected, { mode: 0o600 });
      }
      if (opts.includeReceipt !== false) {
        const lines = Object.entries(files).map(([name, content]) => {
          const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
          return `${sha256(buf)}  ${buf.length}  ${join(setDir, name)}`;
        });
        writeFileSync(join(setDir, "receipt.txt"), `${lines.join("\n")}\n`, { mode: 0o600 });
      }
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
      if (envOverrides.SET_DIR === undefined) delete env.SET_DIR;
      if (envOverrides.REHEARSAL === undefined) delete env.REHEARSAL;
      if (envOverrides.APPROVED_ROLLBACK === undefined) delete env.APPROVED_ROLLBACK;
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

function assertFailCheck(res, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(res.combined, new RegExp(`^FAIL\\s+${escaped}:`, "m"), `expected FAIL ${name}: in:\n${res.combined}`);
}

function assertPassCheck(res, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(res.combined, new RegExp(`^PASS\\s+${escaped}\\b`, "m"), `expected PASS ${name} in:\n${res.combined}`);
}

// ===========================================================================
// A. Refusals before any work
// ===========================================================================
describe("A. refusals before any work", () => {
  test("no step named exits 2 with zero external calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run([]);
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("unknown step exits 2 with zero external calls", () => {
    const sb = createSandbox();
    try {
      const res = sb.run(["bogus-step"]);
      assert.equal(res.status, 2, res.combined);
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
        assert.equal(res.status, 2, res.combined);
        assert.equal(res.calls.filter((c) => c.tool === "docker").length, 0);
      } finally {
        sb.cleanup();
      }
    });
  }

  test("rollback-rehearsal on production without APPROVED_ROLLBACK=1 exits 2 with no database call", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir();
      const res = sb.run(["rollback-rehearsal"], { SET_DIR: setDir, DB_CONTAINER: PROD_CONTAINER });
      assert.equal(res.status, 2, res.combined);
      assert.equal(res.calls.filter((c) => c.tool === "docker").length, 0);
    } finally {
      sb.cleanup();
    }
  });

  test("rollback-rehearsal on production with APPROVED_ROLLBACK=1 proceeds", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir();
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

  test("rollback-rehearsal on another container proceeds without APPROVED_ROLLBACK", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir();
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
      });
      assert.equal(res.status, 0, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
    } finally {
      sb.cleanup();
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
      for (const name of ["file", "disk", "volatility", "settings", "catalog", "oids", "functions gateway", "rest gateway"]) {
        assertPassCheck(res, name);
      }
      assert.doesNotMatch(res.combined, /^FAIL\s+/m);
      assertReadOnlyScope(res.calls, { allowClaim: false });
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
      const stmts = defs.match(/CREATE OR REPLACE FUNCTION public\./g) || [];
      assert.equal(stmts.length, 5);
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

      // Receipt lists every other file with byte size and matching SHA-256.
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

  // Contract note: runbook does not explicitly list disk inside backup's table,
  // but the prompt requires backup to fail with no receipt when free space is
  // below the threshold — safer for production than filling the disk with a dump.
  test("fails with no receipt when free space is below threshold", () => {
    const sb = createSandbox({ state: { diskAvail: MIN_DISK_BYTES - 1 } });
    try {
      const res = sb.run(["backup"]);
      assert.equal(res.status, 1, res.combined);
      const dirs = readdirSync(sb.backupDir).filter((e) => e.startsWith("pr1-1-"));
      for (const d of dirs) {
        assert.equal(existsSync(join(sb.backupDir, d, "receipt.txt")), false);
      }
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// D. apply
// ===========================================================================
describe("D. apply", () => {
  function assertRefusedNoWrite(res) {
    assert.ok(res.status === 1 || res.status === 2, `expected exit 1 or 2, got ${res.status}:\n${res.combined}`);
    if (res.status === 1) assertFailCheck(res, "preconditions");
    assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 0, "must make no write call");
  }

  test("refuses without receipt.txt and makes no write call", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir({ includeReceipt: false });
      assertRefusedNoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("refuses when migration.sql hash differs and makes no write call", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir({ migrationBytes: Buffer.from("-- tampered\n") });
      assertRefusedNoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("refuses when functions-before.sql does not have 5 statements", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir({ functionsBefore: makeFunctionsBeforeSql(4, true) });
      assertRefusedNoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("refuses when current catalog differs from catalog-before.txt", () => {
    const drifted = [...BASELINE_ROWS];
    drifted[0] = drifted[0].replace("39fffb10eed233f964fcfb1311622b38", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const sb = createSandbox({ state: { currentCatalogRows: drifted } });
    try {
      const setDir = sb.makeSetDir();
      assertRefusedNoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("refuses when catalog-after.expected is missing without REHEARSAL=1", () => {
    const sb = createSandbox();
    try {
      const setDir = sb.makeSetDir({ includeExpected: false });
      assertRefusedNoWrite(sb.run(["apply"], { SET_DIR: setDir }));
    } finally {
      sb.cleanup();
    }
  });

  test("applies once with exact shape, writes apply.log and apply.exit, and runs verify", () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_BEFORE,
        writeStdout: "NOTIFY\n",
      },
    });
    try {
      const setDir = sb.makeSetDir();
      // Volatility read after apply must reflect v/v/s; our fake returns the
      // configured volatilityRows, so start with after-values for the post-apply verify.
      const stateData = JSON.parse(readFileSync(sb.statePath, "utf8"));
      stateData.volatilityRows = DEFAULT_VOLATILITY_AFTER;
      writeFileSync(sb.statePath, JSON.stringify(stateData));

      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);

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

      for (const c of res.calls.filter((x) => x.kind === "psql_read")) {
        assert.equal(c.readOnly, true, `non-write read lacked read-only: ${c.sql}`);
      }

      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "0");
      assert.match(readFileSync(join(setDir, "apply.log"), "utf8"), /NOTIFY/);
      assertPassCheck(res, "claim call");
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("REHEARSAL=1 allows missing catalog-after.expected and writes catalog-after.txt", () => {
    const sb = createSandbox({
      state: {
        writeUpdatesCatalog: true,
        catalogAfterWrite: AFTER_ROWS,
        volatilityRows: DEFAULT_VOLATILITY_AFTER,
      },
    });
    try {
      const setDir = sb.makeSetDir({ includeExpected: false });
      const res = sb.run(["apply"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assert.equal(res.calls.filter((c) => c.kind === "psql_write").length, 1);
      assert.equal(existsSync(join(setDir, "catalog-after.txt")), true);
    } finally {
      sb.cleanup();
    }
  });

  test("failing write with catalog unchanged still runs verify and exits nonzero", () => {
    const sb = createSandbox({
      state: {
        writeExit: 3,
        writeStderr: "ERROR: canceling statement due to lock timeout\nSQLSTATE 55P03 lock_not_available\n",
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.makeSetDir();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.notEqual(res.status, 0, "must exit nonzero after failed write");
      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "3");
      assert.match(readFileSync(join(setDir, "apply.log"), "utf8"), /55P03/);
      // Verify still ran after the failed write.
      assert.match(res.combined, /^(PASS|FAIL)\s+volatility\b/m);
      assert.match(res.combined, /^(PASS|FAIL)\s+definitions\b/m);
    } finally {
      sb.cleanup();
    }
  });

  test("failing write whose commit landed does not claim nothing was applied", () => {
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
      const setDir = sb.makeSetDir();
      const res = sb.run(["apply"], { SET_DIR: setDir });
      assert.notEqual(res.status, 0, "step must exit nonzero when write exited nonzero");
      assert.equal(readFileSync(join(setDir, "apply.exit"), "utf8").trim(), "255");
      assert.match(res.combined, /^(PASS|FAIL)\s+definitions\b/m);
      assert.doesNotMatch(res.combined, /nothing was applied/i);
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

  test("passes on expected after-state with rolled-back claim call", () => {
    const sb = afterSandbox();
    try {
      const setDir = sb.makeSetDir();
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 0, res.combined);
      for (const name of ["volatility", "identity", "definitions", "settings", "functions gateway", "rest gateway", "claim call", "refusal log"]) {
        assertPassCheck(res, name);
      }
      assertReadOnlyScope(res.calls, { allowClaim: true });
      assert.equal(res.calls.filter((c) => c.kind === "psql_claim").length, 1);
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "rest gateway");
    } finally {
      sb.cleanup();
    }
  });

  test("fails claim call when answer is not refused/not_found", () => {
    const sb = afterSandbox({ claimOutput: '{"status":"claimed","reason":"ok"}' });
    try {
      const setDir = sb.makeSetDir();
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
      const setDir = sb.makeSetDir();
      const res = sb.run(["verify"], { SET_DIR: setDir });
      assert.equal(res.status, 1, res.combined);
      assertFailCheck(res, "refusal log");
    } finally {
      sb.cleanup();
    }
  });

  test("REHEARSAL=1 without expected file passes when 5 hashes changed and 3 advisory rows equal baseline", () => {
    const renumbered = AFTER_ROWS.map((row, idx) => {
      const parts = row.split("|");
      parts[1] = String(2000000 + idx);
      return parts.join("|");
    });
    const sb = afterSandbox({ currentCatalogRows: renumbered });
    try {
      const setDir = sb.makeSetDir({ includeExpected: false });
      const res = sb.run(["verify"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "identity");
      assertPassCheck(res, "definitions");
      const saved = readFileSync(join(setDir, "catalog-after.txt"), "utf8").trim().split("\n");
      assert.equal(saved.length, 8);
    } finally {
      sb.cleanup();
    }
  });
});

// ===========================================================================
// F. watch <minutes>
// ===========================================================================
describe("F. watch", () => {
  test("passes with tick in both windows, no lock errors, and read-only DB scope", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\n",
      },
    });
    try {
      const res = sb.run(["watch", "30"]);
      assert.equal(res.status, 0, res.combined);
      assertPassCheck(res, "heartbeat");
      assertPassCheck(res, "lock errors");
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

  test("fails lock errors when after-window contains 55P03", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR 55P03 lock_not_available\n",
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

  test("fails lock errors when after-window contains 40001", () => {
    const sb = createSandbox({
      state: {
        logsBefore: "[background-jobs-worker] tick ok\n",
        logsAfter: "[background-jobs-worker] tick ok\nERROR 40001 serialization_failure\n",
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
});

// ===========================================================================
// G. rollback-rehearsal
// ===========================================================================
describe("G. rollback-rehearsal", () => {
  test("replays functions-before.sql once and passes restored on baseline", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: true,
        catalogAfterWrite: BASELINE_ROWS,
      },
    });
    try {
      const setDir = sb.makeSetDir();
      const res = sb.run(["rollback-rehearsal"], {
        SET_DIR: setDir,
        DB_CONTAINER: REHEARSAL_CONTAINER,
        REHEARSAL: "1",
      });
      assert.equal(res.status, 0, res.combined);
      const writes = res.calls.filter((c) => c.kind === "psql_write");
      assert.equal(writes.length, 1);
      const w = writes[0];
      assert.equal(w.user, "supabase_admin");
      assert.equal(w.singleTx, true);
      assert.equal(w.onErrorStop, true);
      assert.equal(readFileSync(w.stdinFile, "utf8"), VALID_FUNCTIONS_BEFORE);
      assertPassCheck(res, "restored");
      assertNoSecret(res, setDir);
    } finally {
      sb.cleanup();
    }
  });

  test("fails restored when catalog does not match baseline after replay", () => {
    const sb = createSandbox({
      state: {
        currentCatalogRows: AFTER_ROWS,
        writeUpdatesCatalog: false,
      },
    });
    try {
      const setDir = sb.makeSetDir();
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
        currentCatalogRows: BASELINE_ROWS,
        settingsRows: [
          `post_quota_rollout|{"mode": "publish_date", "public_guard": false}`,
          `tiktok_daily_post_cap|{"limit": 10, "enabled": false}`,
        ],
      },
    });
    try {
      const setDir = sb.makeSetDir();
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
  test("publishable key never leaks across read/write steps and read steps stay read-only", () => {
    const steps = [
      { args: ["preflight"], env: {}, allowClaim: false, needSet: false },
      { args: ["backup"], env: {}, allowClaim: false, needSet: false },
      { args: ["verify"], env: {}, allowClaim: true, needSet: true, state: { currentCatalogRows: AFTER_ROWS, volatilityRows: DEFAULT_VOLATILITY_AFTER } },
      { args: ["watch", "30"], env: {}, allowClaim: false, needSet: false },
    ];
    for (const s of steps) {
      const sb = createSandbox({ state: s.state ?? {} });
      try {
        const setDir = s.needSet ? sb.makeSetDir() : undefined;
        const env = setDir ? { ...s.env, SET_DIR: setDir } : s.env;
        const res = sb.run(s.args, env);
        assert.equal(res.status, 0, `${s.args.join(" ")} failed:\n${res.combined}`);
        assertNoSecret(res, setDir);
        assertReadOnlyScope(res.calls, { allowClaim: s.allowClaim });
      } finally {
        sb.cleanup();
      }
    }
  });
});
