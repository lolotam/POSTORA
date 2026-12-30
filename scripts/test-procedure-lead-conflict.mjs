// Usage: node scripts/test-procedure-lead-conflict.mjs <postgres-bin-dir> <postgrest-bin> <pg-module>
// Linux only. Requires local binaries, PostgREST 12.2.11, pg, and the project's installed Supabase SDK.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const namespace = readlinkSync('/proc/self/ns/net');
const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' };
const args = process.argv.slice(2);

if (process.env.LEAD_PROOF_HOST_NET === undefined) {
  assert.equal(args.length, 3, 'Expected a PostgreSQL bin directory, PostgREST binary, and pg module path');
  const child = spawnSync('unshare', ['--user', '--map-current-user', '--net', '--',
    process.execPath, process.argv[1], ...args.map((arg) => resolve(arg))], {
    env: { ...cleanEnv, LEAD_PROOF_HOST_NET: namespace }, stdio: 'inherit',
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} else {
  assert.equal(args.length, 3);
  assert.notEqual(namespace, process.env.LEAD_PROOF_HOST_NET, 'Refusing to run in the host network namespace');
  await prove(...args);
}

async function prove(pgBin, postgrest, pgModule) {
  const { Client } = createRequire(import.meta.url)(pgModule);
  const { createClient } = await import('@supabase/supabase-js');
  const version = execFileSync(postgrest, ['--version'], { env: cleanEnv, encoding: 'utf8' }).trim();
  assert.equal(version, 'PostgREST 12.2.11');

  const scratch = mkdtempSync('/tmp/procedure-lead-conflict-');
  const dataDir = join(scratch, 'db');
  const socketPath = join(scratch, 'rest.sock');
  const env = { ...cleanEnv, HOME: scratch };
  const postgres = (bin, argv) => execFileSync(join(pgBin, bin), argv, { env, encoding: 'utf8' });
  let rest;
  let restClosed;
  let restLog = '';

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
        CREATE ROLE authenticator LOGIN NOINHERIT;
        CREATE ROLE fixture_api NOLOGIN;
        GRANT fixture_api TO authenticator;
        CREATE TABLE public.leads (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          meta_lead_id text UNIQUE NOT NULL,
          status text NOT NULL
        );
        GRANT USAGE ON SCHEMA public TO fixture_api;
        GRANT SELECT, INSERT, UPDATE ON public.leads TO fixture_api;
      `);
    } finally {
      await db.end();
    }

    rest = spawn(postgrest, [], {
      env: { ...env, PGRST_DB_URI: `postgresql://authenticator@/postgres?host=${encodeURIComponent(scratch)}`,
        PGRST_DB_ANON_ROLE: 'fixture_api', PGRST_DB_SCHEMAS: 'public', PGRST_SERVER_UNIX_SOCKET: socketPath,
        PGRST_SERVER_UNIX_SOCKET_MODE: '600' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    restClosed = new Promise((done) => rest.once('close', done));
    rest.on('error', (error) => { restLog += `${error}\n`; });
    for (const stream of [rest.stdout, rest.stderr]) stream.on('data', (chunk) => { restLog += chunk; });

    // Only the SDK's REST route is mapped; HTTP is sent through the private Unix socket.
    const origin = 'http://127.0.0.1';
    const api = createClient(origin, 'synthetic-placeholder-not-a-credential', {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      global: { fetch: (input, init) => {
        const url = new URL(input);
        assert.equal(url.origin, origin);
        assert.equal(url.pathname, '/rest/v1/leads');
        const headers = new Headers(init.headers);
        headers.delete('authorization');
        headers.delete('apikey');
        return unixFetch(socketPath, `/leads${url.search}`, { ...init, headers });
      } },
    });

    let ready;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (rest.exitCode !== null || rest.signalCode !== null || !rest.pid) break;
      ready = await unixFetch(socketPath, '/leads?select=id').catch(() => undefined);
      if (ready?.ok) break;
      await delay(100);
    }
    assert.ok(ready?.ok, `PostgREST did not become ready:\n${restLog}`);
    assert.deepEqual(await ready.json(), []);
    console.log(`PASS: ${version}; private network namespace and Unix sockets`);

    const original = { meta_lead_id: 'synthetic-lead', status: 'new' };
    const save = (row) => api.from('leads').upsert(row,
      { onConflict: 'meta_lead_id', ignoreDuplicates: true }).select('id');
    const first = await save(original);
    assert.equal(first.error, null, JSON.stringify(first.error));
    assert.equal(first.status, 201);
    assert.equal(first.data.length, 1);
    const [{ id }] = first.data;
    assert.match(id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.deepEqual(first.data, [{ id }]);
    console.log('PASS: first insert HTTP 201 returned one ID');

    const duplicate = await save({ ...original, status: 'must-not-overwrite' });
    assert.equal(duplicate.error, null, JSON.stringify(duplicate.error));
    assert.equal(duplicate.status, 201);
    assert.deepEqual(duplicate.data, []);
    console.log('PASS: ignored duplicate HTTP 201 returned [] without error');

    const read = await api.from('leads').select('id,meta_lead_id,status');
    assert.equal(read.error, null, JSON.stringify(read.error));
    assert.equal(read.status, 200);
    assert.deepEqual(read.data, [{ id, ...original }]);
    console.log('PASS: readback HTTP 200 returned only the unchanged original row');
  } finally {
    if (rest) {
      rest.kill();
      await restClosed;
    }
    if (existsSync(join(dataDir, 'postmaster.pid'))) {
      postgres('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', '-t', '10', 'stop']);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

function unixFetch(socketPath, path, init = {}) {
  return new Promise((resolveResponse, reject) => {
    const req = request({ socketPath, path, method: init.method,
      headers: init.headers ? Object.fromEntries(init.headers) : undefined,
      signal: AbortSignal.timeout(1500) }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolveResponse(new Response(chunks.length ? Buffer.concat(chunks) : null, {
        status: res.statusCode, statusText: res.statusMessage, headers: res.headers,
      })));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
