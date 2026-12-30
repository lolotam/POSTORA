import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = new URL('../../', import.meta.url);
const manifest = fileURLToPath(new URL(
  'scripts/deploy/manifests/20261223235000_post_quota_lock_refusal_760.manifest', repoRoot,
));
const serviceAcl = 'supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin';
const authenticatedAcl = `${serviceAcl},authenticated=X/supabase_admin`;
const serviceCheck = 'public.post_quota_check_service(uuid,timestamp with time zone,uuid)';
const retryTargets = 'public.post_admit_retry_targets(uuid,uuid,uuid[])';
const reservations = 'public.posts_admit_reservations()';

function catalog(rows) {
  return rows.map(([identity, oid, acl, volatility, digest]) => (
    `${identity}|${oid}|t|supabase_admin|public, pg_temp|${acl}|${volatility}|${digest}|1\n`
  )).join('');
}

const keepRows = [
  ['public.claim_post_processing(uuid,timestamp with time zone,boolean,timestamp with time zone)', 10001, serviceAcl, 'v', '1fd334510535aae14cef3c2da488dc12'],
  ['public.post_quota_check_self(timestamp with time zone,uuid)', 10003, authenticatedAcl, 's', '02f08c3de365cb0d42bacd9ace30d23c'],
  [serviceCheck, 10004, serviceAcl, 's', 'fd5c0fccbd685cbde1e7021837be9f9f'],
  ['public.post_quota_status(timestamp with time zone,uuid)', 10005, authenticatedAcl, 's', '4a4f7147ff2d5f0157a39c57565e6461'],
  ['public.post_quota_usage(uuid,date,text,uuid)', 10006, serviceAcl, 'v', 'ab80865a3772262edd5692773cb07679'],
  ['public.post_tiktok_daily_usage(uuid,uuid,date,uuid)', 10007, serviceAcl, 'v', '826ae6cbcef301ea6e733b57645eb4ee'],
];

function compare(manifestPath, state, input) {
  const result = spawnSync('bash', ['scripts/ci/check-release-catalog.sh', manifestPath, state], {
    cwd: repoRoot,
    encoding: 'utf8',
    input,
    timeout: 5000,
  });
  if (result.error) throw result.error;
  const output = `${result.stdout}\n${result.stderr}`.trim();
  assert.equal(result.signal, null, output);
  return { status: result.status, output };
}

test('760 catalog comparison accepts applied rows, skips absent changes, and rejects keep ACL drift', (t) => {
  const applied = compare(manifest, 'applied', catalog([
    keepRows[0],
    [retryTargets, 10002, serviceAcl, 'v', '3c458ae2d0e5d6b845300bbbb8a185d6'],
    ...keepRows.slice(1),
    [reservations, 10008, serviceAcl, 'v', 'bbe66ffe811755727935266815f6ff1e'],
  ]));
  assert.equal(applied.status, 0, applied.output);

  const absentCatalog = catalog(keepRows);
  const absent = compare(manifest, 'absent', absentCatalog);
  assert.equal(absent.status, 0, absent.output);
  const skipped = absent.output.split(/\r?\n/).filter((line) => line.includes('NOT COMPARED'));
  assert.equal(skipped.length, 2, absent.output);
  for (const identity of [retryTargets, reservations]) {
    assert.ok(skipped.some((line) => line.includes(identity)), absent.output);
  }

  const dir = mkdtempSync(join(tmpdir(), 'release-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driftAcl = serviceAcl.replace('service_role=X/', 'service_role=x/');
  const original = readFileSync(manifest, 'utf8');
  const drift = original.split('\n').map((line) => (
    line.startsWith(`FUNCTION=${serviceCheck}|`) ? line.replace(serviceAcl, driftAcl) : line
  )).join('\n');
  assert.notEqual(drift, original, 'fixture must modify the service ACL in the manifest copy');
  const driftManifest = join(dir, '760.manifest');
  writeFileSync(driftManifest, drift);

  const mismatch = compare(driftManifest, 'absent', absentCatalog);
  assert.notEqual(mismatch.status, 0, mismatch.output);
  for (const detail of [serviceCheck, driftAcl, serviceAcl]) {
    assert.ok(mismatch.output.includes(detail), `missing ${detail} in diagnostic:\n${mismatch.output}`);
  }

  const invalid = original.replace(/^MIGRATION=.*$/m, 'MIGRATION=1');
  assert.notEqual(invalid, original, 'fixture must modify MIGRATION in the manifest copy');
  writeFileSync(driftManifest, invalid);

  const harness = readFileSync(new URL('scripts/db-harness.sh', repoRoot), 'utf8');
  const definitions = harness.match(/^release_catalog_\w+\(\) \{\n[\s\S]*?^\}$/gm).join('\n');
  const preparation = spawnSync('bash', ['-s', '--', dir], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH, TMPDIR: dir },
    encoding: 'utf8',
    timeout: 5000,
    input: `set -euo pipefail
REPO_ROOT="$PWD"
RELEASE_MANIFESTS_DIR="$1"
RELEASE_CATALOG_SCRIPT="$REPO_ROOT/scripts/ci/check-release-catalog.sh"
RELEASE_MANIFEST_FILES=()
RELEASE_MANIFEST_MIGRATIONS=()
RELEASE_MANIFEST_DONE=()
fail() { printf '%s\\n' "$2" >&2; exit "$1"; }
${definitions}
release_catalog_prepare
`,
  });
  if (preparation.error) throw preparation.error;
  const diagnostic = `${preparation.stdout}\n${preparation.stderr}`.trim();
  assert.equal(preparation.signal, null, diagnostic);
  assert.notEqual(preparation.status, 0, 'release_catalog_prepare accepted MIGRATION=1');
  assert.match(diagnostic, /invalid[^\n]*\bmigration\b|\bmigration\b[^\n]*(?:invalid|must be)/i);
});
