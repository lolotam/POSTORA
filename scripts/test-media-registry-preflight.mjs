// Usage: node scripts/test-media-registry-preflight.mjs <postgres-bin-dir> <pg-module>
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
assert.equal(args.length, 2, 'Expected a PostgreSQL bin directory and a pg module path');
const namespace = readlinkSync('/proc/self/ns/net');
const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' };

if (process.env.MEDIA_REGISTRY_HOST_NET === undefined) {
  const child = spawnSync('unshare', ['--user', '--map-current-user', '--net', '--',
    process.execPath, process.argv[1], ...args.map((arg) => resolve(arg))], {
    env: { ...cleanEnv, MEDIA_REGISTRY_HOST_NET: namespace }, stdio: 'inherit',
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} else {
  assert.notEqual(namespace, process.env.MEDIA_REGISTRY_HOST_NET, 'Refusing to run in the host network namespace');
  await prove(...args);
}

async function prove(pgBin, pgModule) {
  const { Client } = createRequire(import.meta.url)(pgModule);
  const scratch = mkdtempSync('/tmp/media-registry-preflight-');
  const dataDir = join(scratch, 'db');
  const env = { ...cleanEnv, HOME: scratch };
  const postgres = (bin, argv) => execFileSync(join(pgBin, bin), argv, { env, encoding: 'utf8' });
  const registry = 'media_evidence_private.protected_ids';
  const reservation = { media_file_id: '00000000-0000-4000-8000-000000000813' };

  try {
    postgres('initdb', ['-D', dataDir, '-U', 'postgres', '--auth-local=trust', '--auth-host=reject',
      '--encoding=UTF8', '--no-locale']);
    postgres('pg_ctl', ['-D', dataDir, '-l', join(scratch, 'postgres.log'), '-o',
      `-h '' -k ${scratch} -p 5432 -c unix_socket_permissions=0700`, '-w', '-t', '10', 'start']);
    const db = new Client({ host: scratch, port: 5432, user: 'postgres', database: 'postgres',
      ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 3000 });
    try {
      await db.connect();
      await db.query(`
        CREATE SCHEMA media_evidence_private;
        CREATE TABLE ${registry} (media_file_id uuid PRIMARY KEY);
      `);
      await db.query(`INSERT INTO ${registry} (media_file_id) VALUES ($1)`, [reservation.media_file_id]);

      const preflight = readFileSync(new URL('../supabase/manual-sql/check_media_video_registry_813.sql',
        import.meta.url), 'utf8');
      const runPreflight = async () => {
        await db.query('BEGIN READ ONLY');
        try {
          const result = await db.query(preflight);
          assert.equal(result.command, 'DO', 'Expected a standalone DO block');
        } finally {
          await db.query('ROLLBACK');
        }
      };
      const readRegistry = async () => (await db.query(`SELECT * FROM ${registry}`)).rows;

      await runPreflight();
      assert.deepEqual(await readRegistry(), [reservation]);
      console.log('PASS: read-only preflight accepts the single UUID primary key and preserves the reservation');

      await db.query(`ALTER TABLE ${registry} ADD COLUMN extra text DEFAULT 'synthetic-extra'`);
      await assert.rejects(runPreflight(), { code: 'P0001' });
      assert.deepEqual(await readRegistry(), [{ ...reservation, extra: 'synthetic-extra' }]);
      console.log('PASS: read-only preflight rejects the extra live column with P0001 and leaves the row and column intact');
    } finally {
      await db.end();
    }
  } finally {
    if (existsSync(join(dataDir, 'postmaster.pid'))) {
      postgres('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', '-t', '10', 'stop']);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}
