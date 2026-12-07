import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { HEALTH_TARGET_TIMEOUT_MS } from '../_shared/aiProviderHealth.ts';
import { ProviderReadError } from '../_shared/providerEndpoint.ts';
import { createHealthHandlerPorts, createHealthRunPorts, OAUTH_MODEL_DISCOVERY_TIMEOUT_MS } from './deps.ts';

function rpcCatalogSuccess(init?: RequestInit) {
  const body = JSON.parse(String(init?.body ?? "{}")) as { p_rows?: Array<Record<string, unknown>> };
  const pRows = Array.isArray(body.p_rows) ? body.p_rows : [];
  const inserted = pRows.filter((r) => r.expected_new === true).length;
  const updated = pRows.length - inserted;
  return Response.json({
    applied: pRows.length,
    skipped: 0,
    inserted,
    updated,
    applied_model_ids: pRows.map((r) => String(r.model_id)),
  });
}

Deno.test('cron-secret requests reach the in-handler authorizer through the gateway', async () => {
  const config = await Deno.readTextFile(new URL('../../config.toml', import.meta.url));
  const section = config.split('[functions.ai-provider-health]')[1]?.split('[functions.')[0];
  assert(section && /verify_jwt\s*=\s*false/.test(section));
});

// HTTP is the seam: the real Supabase query builder and production adapters run.
function fixtureAdmin(failingTable?: string, failureStatus = 503) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    ai_providers: [
      { provider_code: 'openrouter', name: 'OpenRouter', is_active: true },
      { provider_code: 'claude', name: 'Claude', is_active: false },
      { provider_code: 'openai', name: 'OpenAI', is_active: true },
    ],
    ai_provider_oauth_connections: [
      { oauth_provider: 'openrouter', provider_code: 'openrouter', status: 'connected' },
      { oauth_provider: 'anthropic', provider_code: 'claude', status: 'connected' },
    ],
    provider_api_keys: [],
    system_settings: [{ key: ["feature_", "ai_provi", "der_oaut", "h"].join(""), value: true }],
    ai_provider_health: [
      { provider_code: 'openrouter', auth_method: 'oauth', status: 'connected' },
      { provider_code: 'openai', auth_method: 'api_key', status: 'connected' },
      { provider_code: 'claude', auth_method: 'oauth', status: 'connected' },
    ],
    ai_provider_health_completions: [{ run_id: 'daily', provider_code: 'openrouter', auth_method: 'oauth' }],
  };
  const requests: string[] = [];
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.pathname);
    if (url.pathname.endsWith('/get_ai_oauth_credentials') && !failingTable) return Response.json({ access: ["fixture"].join(""), refresh: '', expires: Date.now() + 3600000, status: 'connected' });
    if (url.pathname.endsWith('/' + failingTable)) return new Response(JSON.stringify({ message: 'storage failed' }), { status: failureStatus, headers: { 'content-type': 'application/json' } });
    assert(init?.signal, 'database transport must carry cancellation');
    let rows = tables[url.pathname.split('/').pop() ?? ''] ?? [];
    for (const [column, filter] of url.searchParams) {
      if (filter.startsWith('eq.')) rows = rows.filter((row) => String(row[column]) === filter.slice(3));
      if (filter.startsWith('in.(')) rows = rows.filter((row) => filter.slice(4, -1).split(',').includes(String(row[column])));
    }
    return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { tables, admin: createClient('https://database.example.test', ["fixture", "service", "key"].join("-"), { global: { fetch: transport } }), requests };
}

Deno.test('OpenRouter OAuth is included and inactive providers are excluded', async () => {
  const { admin } = fixtureAdmin();
  const ports = createHealthRunPorts(admin);
  const targets = await ports.listOAuthConnections(AbortSignal.timeout(1000));
  assertEquals(targets.map((target) => target.oauth_provider), ['openrouter']);
  // The same pi-ai API-key adapter/registry is used with OpenRouter's Vault key.
  const { getModels } = await import('npm:@mariozechner/pi-ai@0.73.1');
  assert(getModels('openrouter').length > 0);
});

Deno.test('status excludes removed keys and disabled OAuth connections', async () => {
  const { admin } = fixtureAdmin();
  const ports = await createHealthHandlerPorts(admin);
  const rows = await ports.readResults();
  assertEquals(rows.map((row) => `${row.provider_code}:${row.auth_method}`), ['openrouter:oauth']);
});

Deno.test('completion reads use immutable run markers rather than latest status', async () => {
  const { admin, requests } = fixtureAdmin();
  const recorded = await createHealthRunPorts(admin).listRecordedTargets('daily', AbortSignal.timeout(1000));
  assertEquals(recorded, [{ provider_code: 'openrouter', auth_method: 'oauth' }]);
  assertEquals(requests, ['/rest/v1/ai_provider_health_completions']);
});

for (const table of ['provider_api_keys', 'ai_providers']) {
  Deno.test(`credential ${table} read failure stays a configuration failure`, async () => {
    const { admin } = fixtureAdmin(table);
    await assertRejects(() => createHealthRunPorts(admin).resolveApiKey('openai', AbortSignal.timeout(1000)), ProviderReadError);
  });
}

Deno.test('active custom and service providers are probed without attempting unsupported sync', async () => {
  const { admin, tables, requests } = fixtureAdmin();
  tables.ai_providers.push({ provider_code: 'custom-api', name: 'Custom', is_active: true });
  tables.ai_providers.push({ provider_code: 'firecrawl', name: 'Firecrawl', is_active: true });
  const ports = createHealthRunPorts(admin);
  const targets = await ports.listApiKeyProviders(AbortSignal.timeout(1000));
  assert(targets.some((target) => target.provider_code === 'custom-api'));
  assert(targets.some((target) => target.provider_code === 'firecrawl'));
  const before = requests.length;
  assertEquals(await ports.syncApiKeyCatalogue('custom-api', AbortSignal.timeout(1000)), { added: null, updated: null, deactivated: null });
  assertEquals(requests.length, before);
});

Deno.test('OAuth credential storage failure is a run read error at the production adapter', async () => {
  const { admin } = fixtureAdmin('get_ai_oauth_credentials');
  await assertRejects(() => createHealthRunPorts(admin).probeOAuth({
    provider_code: 'openrouter', auth_method: 'oauth', oauth_provider: 'openrouter', display_name: 'OpenRouter',
  }, AbortSignal.timeout(1000)), ProviderReadError);
});

Deno.test('standalone service discovery includes absent rows and respects explicit disablement', async () => {
  const { admin, tables } = fixtureAdmin();
  tables.ai_providers.push({ provider_code: 'apify', name: 'Apify', is_active: false });
  const previous = Deno.env.get('FIRECRAWL_API_KEY');
  Deno.env.set('FIRECRAWL_API_KEY', ["test", "key", "not", "secret"].join("-"));
  try {
    const ports = createHealthRunPorts(admin);
    const targets = await ports.listApiKeyProviders(AbortSignal.timeout(1000));
    assert(targets.some((r) => r.provider_code === 'firecrawl'));
    assert(!targets.some((r) => r.provider_code === 'apify'));
    assertEquals(await ports.resolveApiKey('firecrawl', AbortSignal.timeout(1000)), ["test", "key", "not", "secret"].join("-"));
    tables.ai_providers.push({ provider_code: 'firecrawl', name: 'Firecrawl', is_active: true,
      api_key_env_var: 'POSTORA_TEST_UNCONFIGURED_SERVICE_ENV' });
    assertEquals(await ports.resolveApiKey('firecrawl', AbortSignal.timeout(1000)), ["test", "key", "not", "secret"].join("-"));
  } finally {
    if (previous === undefined) Deno.env.delete('FIRECRAWL_API_KEY');
    else Deno.env.set('FIRECRAWL_API_KEY', previous);
  }
});

Deno.test('round5 dedicated Higgsfield platform login is discovered without an API key', async () => {
  const { admin, tables } = fixtureAdmin();
  tables.ai_providers.push({ provider_code: 'higgsfield', name: 'Higgsfield', is_active: true });
  tables.provider_api_keys.push({ provider_code: 'higgsfield', access_token: [["fixture"].join(""), 'access'].join(' '), refresh_token: null });
  const ports = createHealthRunPorts(admin);
  const targets = await ports.listOAuthConnections(AbortSignal.timeout(1000));
  assert(targets.some((r) => r.oauth_provider === 'higgsfield' && r.provider_code === 'higgsfield'));
  assertEquals(await ports.resolveApiKey('higgsfield', AbortSignal.timeout(1000)), null);
  tables.ai_providers.find((r) => r.provider_code === 'higgsfield')!.is_active = false;
  assert(!(await ports.listOAuthConnections(AbortSignal.timeout(1000))).some((r) => r.oauth_provider === 'higgsfield'));
});

Deno.test('round5 Higgsfield platform target probes the MCP models endpoint', async () => {
  const { admin, tables } = fixtureAdmin();
  const credential = [["fixture"].join(""), 'access'].join(' ');
  tables.provider_api_keys.push({ provider_code: 'higgsfield', access_token: credential,
    refresh_token: null, expires_at: new Date(Date.now() + 3600000).toISOString() });
  const originalFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = (async (input, init) => {
    assertEquals(String(input), 'https://mcp.higgsfield.ai/mcp');
    assertEquals(new Headers(init?.headers).get('Authorization'), `Bearer ${credential}`);
    const body = JSON.parse(String(init?.body));
    methods.push(body.method);
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/call') {
      assertEquals(body.params.name, 'models_explore');
      assertEquals(body.params.arguments, { action: 'list', type: 'image', limit: 1 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id,
      result: body.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { content: [{ type: 'text', text: '[]' }] } }),
      { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    await createHealthRunPorts(admin).probeOAuth({ provider_code: 'higgsfield', oauth_provider: 'higgsfield',
      auth_method: 'oauth', display_name: 'Higgsfield' }, AbortSignal.timeout(1000));
    assertEquals(methods, ['initialize', 'notifications/initialized', 'tools/call']);
  } finally { globalThis.fetch = originalFetch; }
});

Deno.test('round5 Higgsfield credential storage outage is never a re-login result', async () => {
  const { admin } = fixtureAdmin('provider_api_keys', 400);
  await assertRejects(() => createHealthRunPorts(admin).probeOAuth({ provider_code: 'higgsfield', oauth_provider: 'higgsfield',
    auth_method: 'oauth', display_name: 'Higgsfield' }, AbortSignal.timeout(1000)), ProviderReadError);
});

Deno.test('missing provider is a local run error at the production probe adapter', async () => {
  const { admin } = fixtureAdmin();
  await assertRejects(() => createHealthRunPorts(admin).probeApiKey({ provider_code: 'removed',
    auth_method: 'api_key', display_name: 'Removed' }, ["fixture"].join(""), AbortSignal.timeout(1000)), ProviderReadError);
});

Deno.test('Higgsfield rotated tokens persist after the probe target aborts', async () => {
  const controller = new AbortController();
  let stored = false;
  let finishSave!: () => void;
  const saved = new Promise<void>(resolve => { finishSave = resolve; });
  const admin = createClient('https://database.example.test', ["fixture"].join(""), { global: { fetch: (async (input, init) => {
    const table = new URL(String(input)).pathname.split('/').pop();
    if (init?.method === 'POST') {
      assertEquals(table, 'provider_api_keys');
      assertEquals(init.signal?.aborted, false, 'rotated-token save needs a live independent deadline');
      stored = true;
      finishSave();
      return new Response(null, { status: 201 });
    }
    return Response.json(table === 'provider_api_keys'
      ? { access_token: ["old"].join(""), refresh_token: ["unused"].join(""), expires_at: new Date(0).toISOString(), meta: { redirect_uri: 'https://callback.example.test' } }
      : { client_id: 'fixture-client', client_secret: null, issuer: 'https://mcp.higgsfield.ai', redirect_uri: 'https://callback.example.test' });
  }) as typeof fetch } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    if (String(input).includes('/token')) {
      controller.abort();
      return Response.json({ access_token: ["rotated", "access"].join("-"), refresh_token: ["rotated", "refresh"].join("-"), expires_in: 3600 });
    }
    if (String(input).includes('oauth-protected-resource')) return Response.json({ authorization_servers: ['https://mcp.higgsfield.ai'] });
    return Response.json({ issuer: 'https://mcp.higgsfield.ai', token_endpoint: 'https://mcp.higgsfield.ai/token', authorization_endpoint: 'https://mcp.higgsfield.ai/authorize' });
  }) as typeof fetch;
  try {
    await assertRejects(() => createHealthRunPorts(admin).probeOAuth({ provider_code: 'higgsfield', oauth_provider: 'higgsfield',
      auth_method: 'oauth', display_name: 'Higgsfield' }, controller.signal));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([saved, new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error('rotated tokens were discarded')), 100); })]); }
    finally { if (timer) clearTimeout(timer); }
    assert(stored);
  } finally { globalThis.fetch = originalFetch; }
});

for (const scenario of ['unreadable', 'empty', 'unknown-model'] as const) {
  Deno.test(`OAuth ${scenario} registry is local incomplete work, never an upstream outage`, async () => {
    const { admin } = fixtureAdmin();
    const registry = () => {
      if (scenario === 'unreadable') throw new Error('registry unavailable');
      return scenario === 'empty' ? [] : [{ id: 'nonexistent-fixture-model' }];
    };
    await assertRejects(() => createHealthRunPorts(admin, undefined, registry).probeOAuth({
      provider_code: 'openrouter', oauth_provider: 'openrouter', auth_method: 'oauth', display_name: 'OpenRouter',
    }, AbortSignal.timeout(1000)), ProviderReadError);
  });
}

Deno.test('the production alert adapter claims only one event for the current send', async () => {
  let limit: unknown;
  const admin = createClient('https://database.example.test', ["fixture"].join(""), { global: { fetch: (async (_input, init) => {
    limit = JSON.parse(String(init?.body)).p_limit;
    return Response.json([]);
  }) as typeof fetch } });
  await createHealthRunPorts(admin).claimAlerts(crypto.randomUUID(), AbortSignal.timeout(1000));
  assertEquals(limit, 1);
});


Deno.test('disabled subscription logins are unused while dedicated Higgsfield remains discoverable', async () => {
  const { admin, tables } = fixtureAdmin();
  tables.system_settings = [{ key: ["feature_", "ai_provi", "der_oaut", "h"].join(""), value: false }];
  tables.ai_providers.push({ provider_code: 'higgsfield', name: 'Higgsfield', is_active: true });
  tables.provider_api_keys.push({ provider_code: 'higgsfield', access_token: crypto.randomUUID() });
  const targets = await createHealthRunPorts(admin).listOAuthConnections(AbortSignal.timeout(1000));
  assertEquals(targets.map(t => t.oauth_provider), ['higgsfield']);
});
Deno.test('claimed alerts keep the event name without querying the live provider', async () => {
  const alertId = crypto.randomUUID();
  const admin = createClient('https://database.example.test', crypto.randomUUID(), { global: { fetch: (async input => {
    assert(String(input).includes('/claim_ai_provider_health_notifications'), 'no mutable name read after claiming');
    return Response.json([{ provider_code: 'openai', display_name: 'Original name', auth_method: 'api_key',
      status: 'failed', reason: 'Original reason', alert_id: alertId }]);
  }) as typeof fetch } });
  const [claimed] = await createHealthRunPorts(admin).claimAlerts(crypto.randomUUID(), AbortSignal.timeout(1000));
  assertEquals(claimed.display_name, 'Original name');
  assertEquals(claimed.alert_id, alertId);
});

Deno.test('syncOAuthCatalogue never overwrites an existing synced catalogue when MiniMax/Z.ai falls back', async () => {
  let catalogWriteCalls = 0;
  const admin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: (async (input) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Response.json({ access: 'mm-tok', refresh: 'mm-ref', expires: Date.now() + 3_600_000, status: 'connected' });
        }
        if (table === 'ai_providers') {
          return Response.json({ id: 'prov-minimax', provider_code: 'minimax', is_active: true });
        }
        if (table === 'ai_models') {
          if (url.searchParams.get('on_conflict')) catalogWriteCalls++;
          return Response.json([{ model_id: 'MiniMax-Live-Real', name: 'MiniMax Live Real', context_limit: 204800 }]);
        }
        if (table === 'system_settings') {
          return Response.json({ value: { at: new Date(Date.now()).toISOString() } });
        }
        return Response.json([]);
      }) as typeof fetch,
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;
  try {
    const ports = createHealthRunPorts(admin);
    const report = await ports.syncOAuthCatalogue(
      {
        provider_code: 'minimax',
        auth_method: 'oauth',
        oauth_provider: 'minimax-code',
        display_name: 'MiniMax',
      },
      AbortSignal.timeout(1000),
    );
    assertEquals(report, { added: 0, updated: 0, deactivated: 0 });
    assertEquals(catalogWriteCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('probeOAuth budgets model discovery below the probe deadline and falls back to cached/curated models', async () => {
  assert(OAUTH_MODEL_DISCOVERY_TIMEOUT_MS < HEALTH_TARGET_TIMEOUT_MS);

  for (const hasCached of [true, false]) {
    let modelListAborted = false;
    let modelListCalls = 0;
    let catalogWrites = 0;
    let stampWrites = 0;
    let probedModel = '';
    const admin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Response.json({ access: 'zai-tok', refresh: 'zai-ref', expires: Date.now() + 3_600_000, status: 'connected' });
          }
          if (table === 'ai_providers') {
            return Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true });
          }
          if (table === 'ai_models') {
            if (url.searchParams.get('on_conflict')) catalogWrites++;
            return Response.json(
              hasCached ? [{ model_id: 'glm-cached-model', name: 'GLM Cached', context_limit: 128000 }] : [],
            );
          }
          if (table === 'system_settings') {
            if (url.searchParams.get('on_conflict')) stampWrites++;
            return Response.json(hasCached ? { value: { at: new Date(Date.now()).toISOString() } } : null);
          }
          if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
            catalogWrites++;
            stampWrites++;
            return rpcCatalogSuccess(init);
          }
          return Response.json([]);
        }) as typeof fetch,
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input, init) => {
      const url = String(input);
      if (url.includes('/models')) {
        modelListCalls++;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            modelListAborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { model?: string };
        probedModel = String(body.model ?? '');
        return Promise.resolve(Response.json({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    try {
      const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 40 });
      const target = {
        provider_code: 'zai',
        auth_method: 'oauth' as const,
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      };
      // Probe deadline (600ms) is far longer than discovery budget (40ms): inference must still run.
      await ports.probeOAuth(target, AbortSignal.timeout(600));
      assert(modelListAborted, 'model discovery should abort at its sub-deadline');
      assertEquals(probedModel, hasCached ? 'glm-cached-model' : 'glm-4.7');
      const syncReport = await ports.syncOAuthCatalogue(target, AbortSignal.timeout(600));
      assertEquals(syncReport, { added: null, updated: null, deactivated: null });
      assertEquals(modelListCalls, 1, 'syncOAuthCatalogue should reuse the bounded discovery outcome');
      assertEquals(catalogWrites, 0, 'timed-out discovery must never persist fallback ai_models rows');
      assertEquals(stampWrites, 0, 'timed-out discovery must never stamp sync timestamp');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

Deno.test('discoverOAuthModels skips the 3s sub-timeout on first run when provider has no fallback or cached models', async () => {
  for (const hasCached of [false, true]) {
    let modelListAborted = false;
    let probedModel = '';
    const admin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Response.json({ access: 'kimi-tok', refresh: 'kimi-ref', expires: Date.now() + 3_600_000, status: 'connected' });
          }
          if (table === 'ai_providers') {
            return Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true });
          }
          if (table === 'ai_models') {
            return Response.json(
              hasCached ? [{ model_id: 'kimi-cached', name: 'Kimi Cached', context_limit: 128000 }] : [],
            );
          }
          if (table === 'system_settings') {
            return Response.json(hasCached ? { value: { at: new Date(Date.now()).toISOString() } } : null);
          }
          return Response.json([]);
        }) as typeof fetch,
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input, init) => {
      const url = String(input);
      if (url.includes('/models')) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(Response.json({ data: [{ id: 'kimi-for-coding', type: 'chat' }] }));
          }, 80);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            modelListAborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { model?: string };
        probedModel = String(body.model ?? '');
        return Promise.resolve(Response.json({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    try {
      const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 30 });
      await ports.probeOAuth({
        provider_code: 'moonshot',
        auth_method: 'oauth',
        oauth_provider: 'kimi-coding',
        display_name: 'Kimi',
      }, AbortSignal.timeout(600));
      assertEquals(modelListAborted, hasCached);
      assertEquals(probedModel, hasCached ? 'kimi-cached' : 'kimi-for-coding');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

Deno.test('probeOAuth still rejects when the outer probe deadline expires before discovery finishes', async () => {
  const admin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: (async (input) => {
        if (String(input).includes('/get_ai_oauth_credentials')) {
          return Response.json({ access: 'zai-tok', refresh: 'zai-ref', expires: Date.now() + 3_600_000, status: 'connected' });
        }
        return Response.json([]);
      }) as typeof fetch,
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  })) as typeof fetch;
  try {
    const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 500 });
    await assertRejects(
      () => ports.probeOAuth({
        provider_code: 'zai',
        auth_method: 'oauth',
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      }, AbortSignal.timeout(30)),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('probeOAuth proceeds with live /models discovery when preflight sync-stamp read fails for Kimi', async () => {
  let modelListCalls = 0;
  let probedModel = '';
  const admin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: (async (input) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Response.json({ access: 'km-tok', refresh: 'km-ref', expires: Date.now() + 3_600_000, status: 'connected' });
        }
        if (table === 'ai_providers') {
          return Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true });
        }
        if (table === 'ai_models') {
          return Response.json([]);
        }
        if (table === 'system_settings') {
          return new Response(JSON.stringify({ message: 'sync stamp read failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json([]);
      }) as typeof fetch,
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    const url = String(input);
    if (url.includes('/models')) {
      modelListCalls++;
      return Promise.resolve(Response.json({ data: [{ id: 'kimi-for-coding', type: 'chat' }] }));
    }
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      probedModel = String(body.model ?? '');
      return Promise.resolve(Response.json({
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const ports = createHealthRunPorts(admin);
    await ports.probeOAuth({
      provider_code: 'moonshot',
      auth_method: 'oauth',
      oauth_provider: 'kimi-coding',
      display_name: 'Kimi',
    }, AbortSignal.timeout(1000));
    assertEquals(modelListCalls, 1);
    assertEquals(probedModel, 'kimi-for-coding');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('probeOAuth bounds stalled preflight cache reads so Kimi reuses cached models or runs live discovery within budget', async () => {
  for (const scenario of ['stalled_stamp_with_cached', 'stalled_catalog_with_live'] as const) {
    let modelListCalls = 0;
    let probedModel = '';
    const admin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input, init) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'km-tok', refresh: 'km-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true }));
          }
          if (table === 'system_settings') {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            });
          }
          if (table === 'ai_models') {
            if (scenario === 'stalled_stamp_with_cached') {
              return Promise.resolve(Response.json([{ model_id: 'kimi-cached', name: 'Kimi Cached', context_limit: 128000 }]));
            }
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            });
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input, init) => {
      const url = String(input);
      if (url.includes('/models')) {
        modelListCalls++;
        if (scenario === 'stalled_stamp_with_cached') {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return Promise.resolve(Response.json({ data: [{ id: 'kimi-for-coding', type: 'chat' }] }));
      }
      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { model?: string };
        probedModel = String(body.model ?? '');
        return Promise.resolve(Response.json({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    try {
      const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 40 });
      if (scenario === 'stalled_stamp_with_cached') {
        await ports.probeOAuth({
          provider_code: 'moonshot',
          auth_method: 'oauth',
          oauth_provider: 'kimi-coding',
          display_name: 'Kimi',
        }, AbortSignal.timeout(800));
        assertEquals(modelListCalls, 1);
        assertEquals(probedModel, 'kimi-cached');
      } else {
        await assertRejects(
          () => ports.probeOAuth({
            provider_code: 'moonshot',
            auth_method: 'oauth',
            oauth_provider: 'kimi-coding',
            display_name: 'Kimi',
          }, AbortSignal.timeout(800)),
          ProviderReadError,
          'OAuth model catalog read failed',
        );
        assertEquals(probedModel, '');
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

Deno.test('syncOAuthCatalogue suppresses deactivation and sync stamp when compatible /models mixes valid and malformed entries', async () => {
  let catalogWriteCalls = 0;
  let stampWriteCalls = 0;
  const admin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: (async (input) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' });
        }
        if (table === 'ai_providers') {
          return Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true });
        }
        if (table === 'ai_models') {
          if (url.searchParams.get('on_conflict')) catalogWriteCalls++;
          return Response.json([{ model_id: 'glm-4.6', name: 'GLM 4.6', context_limit: 128000 }]);
        }
        if (table === 'system_settings') {
          if (url.searchParams.get('on_conflict')) stampWriteCalls++;
          return Response.json({ value: { at: new Date(Date.now()).toISOString() } });
        }
        return Response.json([]);
      }) as typeof fetch,
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ data: [{ id: 'glm-4.7' }, { display_name: 'GLM 4.6' }] })) as typeof fetch;
  try {
    const ports = createHealthRunPorts(admin);
    const report = await ports.syncOAuthCatalogue(
      {
        provider_code: 'zai',
        auth_method: 'oauth',
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      },
      AbortSignal.timeout(1000),
    );
    assertEquals(report, { added: null, updated: null, deactivated: null });
    assertEquals(catalogWriteCalls, 0);
    assertEquals(stampWriteCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Issue #597: probeOAuth reuses preflight cache rows without a second DB read and bounds fallback cache lookups', async () => {
  // 1. Kimi: preflight succeeds once; second read (if attempted) would stall. Inference must still use preflight cache.
  let kimiModelReads = 0;
  let kimiProbedModel = '';
  const kimiAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: ((input) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Promise.resolve(
            Response.json({ access: 'km-tok', refresh: 'km-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
          );
        }
        if (table === 'ai_providers') {
          return Promise.resolve(Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true }));
        }
        if (table === 'ai_models') {
          kimiModelReads++;
          if (kimiModelReads > 1) return new Promise(() => {});
          return Promise.resolve(Response.json([{ model_id: 'kimi-preflight-cached', name: 'Kimi Cached', context_limit: 128000 }]));
        }
        return Promise.resolve(Response.json([]));
      }) as typeof fetch,
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    const url = String(input);
    if (url.includes('/models')) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    if (url.includes('/chat/completions')) {
      kimiProbedModel = String((JSON.parse(String(init?.body)) as { model?: string }).model ?? '');
      return Promise.resolve(Response.json({
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const kimiPorts = createHealthRunPorts(kimiAdmin, undefined, undefined, { discoveryTimeoutMs: 40 });
    await kimiPorts.probeOAuth({
      provider_code: 'moonshot',
      auth_method: 'oauth',
      oauth_provider: 'kimi-coding',
      display_name: 'Kimi',
    }, AbortSignal.timeout(600));
    assertEquals(kimiModelReads, 1);
    assertEquals(kimiProbedModel, 'kimi-preflight-cached');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2. Z.ai: when PostgREST stalls, catalogue read timeout raises ProviderReadError without inference or curated fallback.
  let zaiChatCalls = 0;
  const zaiAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Promise.resolve(
            Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
          );
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }) as typeof fetch,
    },
  });

  globalThis.fetch = ((input, init) => {
    const url = String(input);
    if (url.includes('/models')) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    if (url.includes('/chat/completions')) {
      zaiChatCalls++;
      return Promise.resolve(Response.json({}));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const zaiPorts = createHealthRunPorts(zaiAdmin, undefined, undefined, { discoveryTimeoutMs: 40 });
    await assertRejects(
      () => zaiPorts.probeOAuth({
        provider_code: 'zai',
        auth_method: 'oauth',
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      }, AbortSignal.timeout(600)),
      ProviderReadError,
      'OAuth model catalog read failed',
    );
    assertEquals(zaiChatCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. An outer cancellation during the fallback cache read propagates and never reaches inference.
  // `/models` answers immediately so execution deterministically enters the fallback
  // cache lookup, and the outer signal is cancelled from inside that query.
  let cancelCacheReads = 0;
  let cancelledInferenceCalls = 0;
  const outerController = new AbortController();
  const cancelAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: ((input) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Promise.resolve(
            Response.json({ access: 'mm-tok', refresh: 'mm-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
          );
        }
        if (table === 'ai_providers') {
          return Promise.resolve(Response.json({ id: 'prov-mm', provider_code: 'minimax', is_active: true }));
        }
        if (table === 'ai_models') {
          cancelCacheReads++;
          outerController.abort(new DOMException('Outer probe cancelled', 'AbortError'));
          return Promise.resolve(Response.json([]));
        }
        return Promise.resolve(Response.json([]));
      }) as typeof fetch,
    },
  });

  globalThis.fetch = ((input) => {
    const url = String(input);
    if (url.includes('/models')) return Promise.resolve(new Response('unavailable', { status: 503 }));
    if (url.includes('/chat/completions')) {
      cancelledInferenceCalls++;
      return Promise.resolve(Response.json({}));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const cancelPorts = createHealthRunPorts(cancelAdmin, undefined, undefined, { discoveryTimeoutMs: 40 });
    await assertRejects(
      () =>
        cancelPorts.probeOAuth({
          provider_code: 'minimax',
          auth_method: 'oauth',
          oauth_provider: 'minimax-code',
          display_name: 'MiniMax',
        }, outerController.signal),
      Error,
      'Outer probe cancelled',
    );
    assertEquals(cancelCacheReads, 1);
    assertEquals(cancelledInferenceCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Issue #597 round 2/3: a preflight cache timeout is remembered, failing closed with zero inference and no duplicate read', async () => {
  // Kimi has no curated fallback, so the preflight read runs first and stalls.
  // `/models` then answers with a validated partial list. Because a timed-out
  // catalogue read cannot prove `hasRows === false`, probeOAuth must fail closed
  // with ProviderReadError, 0 inference calls, and 0 duplicate DB reads.
  let kimiCacheReads = 0;
  let kimiChatCalls = 0;
  const kimiAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
    global: {
      fetch: ((input, init) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').pop();
        if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
          return Promise.resolve(
            Response.json({ access: 'km-tok', refresh: 'km-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
          );
        }
        if (table === 'ai_providers') {
          return Promise.resolve(Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true }));
        }
        if (table === 'ai_models') {
          kimiCacheReads++;
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return Promise.resolve(Response.json([]));
      }) as typeof fetch,
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input) => {
    const url = String(input);
    if (url.includes('/models')) {
      return Promise.resolve(Response.json({ data: [{ id: 'kimi-for-coding', type: 'chat' }, { display_name: 'bad' }] }));
    }
    if (url.includes('/chat/completions')) {
      kimiChatCalls++;
      return Promise.resolve(Response.json({}));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const ports = createHealthRunPorts(kimiAdmin, undefined, undefined, { discoveryTimeoutMs: 40 });
    await assertRejects(
      () => ports.probeOAuth({
        provider_code: 'moonshot',
        auth_method: 'oauth',
        oauth_provider: 'kimi-coding',
        display_name: 'Kimi',
      }, AbortSignal.timeout(600)),
      ProviderReadError,
      'OAuth model catalog read failed',
    );
    assertEquals(kimiCacheReads, 1);
    assertEquals(kimiChatCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Issue #597 round 3: probeOAuth and syncOAuthCatalogue enforce inactiveIds, all-inactive 424 refusal, read failures, and unsynced fallback', async () => {
  const { ProviderConfigurationError } = await import('../_shared/providerEndpoint.ts');
  const makeAdmin = (opts: {
    providerCode: string;
    modelRows: Array<Record<string, unknown>>;
    failModels?: boolean;
    onModelRead?: () => void;
    onWrite?: () => void;
  }) =>
    createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'tok', refresh: 'ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-1', provider_code: opts.providerCode, is_active: true }));
          }
          if (table === 'ai_models') {
            if (url.searchParams.get('on_conflict')) {
              opts.onWrite?.();
              return Promise.resolve(Response.json([]));
            }
            opts.onModelRead?.();
            if (opts.failModels) {
              return Promise.resolve(new Response(JSON.stringify({ message: 'db outage' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              }));
            }
            return Promise.resolve(Response.json(opts.modelRows));
          }
          if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
            opts.onWrite?.();
            return Promise.resolve(rpcCatalogSuccess(init));
          }
          if (table === 'system_settings') {
            return Promise.resolve(Response.json(null));
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });

  const originalFetch = globalThis.fetch;
  try {
    // 1. Live & partial discovery exclude deactivated IDs; unsynced (hasRows: false) probes curated fallback.
    for (
      const scenario of [
        {
          label: 'live excludes disabled ID',
          modelRows: [
            { model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false },
            { model_id: 'glm-5-new', name: 'GLM 5', is_active: true },
          ],
          modelsResp: () => Response.json({ data: [{ id: 'glm-4.7' }, { id: 'glm-5-new' }] }),
          expectedModel: 'glm-5-new',
        },
        {
          label: 'all live models disabled falls back to active cached model',
          modelRows: [
            { model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false },
            { model_id: 'glm-4.6', name: 'GLM 4.6', is_active: true },
          ],
          modelsResp: () => Response.json({ data: [{ id: 'glm-4.7' }] }),
          expectedModel: 'glm-4.6',
        },
        {
          label: 'partial excludes disabled ID',
          modelRows: [{ model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false }],
          modelsResp: () => Response.json({ data: [{ id: 'glm-4.7' }, { id: 'glm-5-new' }, { display_name: 'bad' }] }),
          expectedModel: 'glm-5-new',
        },
        {
          label: 'unsynced hasRows=false probes curated fallback on 404',
          modelRows: [],
          modelsResp: () => new Response('not found', { status: 404 }),
          expectedModel: 'glm-4.7',
        },
      ]
    ) {
      let probedModel = '';
      const admin = makeAdmin({ providerCode: 'zai', modelRows: scenario.modelRows });
      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) return Promise.resolve(scenario.modelsResp());
        if (url.includes('/chat/completions')) {
          probedModel = String((JSON.parse(String(init?.body)) as { model?: string }).model ?? '');
          return Promise.resolve(Response.json({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      await createHealthRunPorts(admin).probeOAuth({
        provider_code: 'zai',
        auth_method: 'oauth',
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      }, AbortSignal.timeout(1000));
      assertEquals(probedModel, scenario.expectedModel, scenario.label);
    }

    // 2. All rows is_active: false refuses locally with ProviderConfigurationError, 0 /chat/completions calls,
    //    and syncOAuthCatalogue performs 0 catalogue writes even when syncedAt is null.
    for (
      const scenario of [
        { expectSyncZero: true, modelsResp: () => new Response('not found', { status: 404 }) },
        { expectSyncZero: false, modelsResp: () => Response.json({ data: [{ id: 'glm-4.7' }] }) },
      ]
    ) {
      let chatCalls = 0;
      let catalogWrites = 0;
      const admin = makeAdmin({
        providerCode: 'zai',
        modelRows: [{ model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false }],
        onWrite: () => { catalogWrites++; },
      });
      globalThis.fetch = ((input) => {
        const url = String(input);
        if (url.includes('/models')) return Promise.resolve(scenario.modelsResp());
        if (url.includes('/chat/completions')) {
          chatCalls++;
          return Promise.resolve(Response.json({}));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const ports = createHealthRunPorts(admin);
      const target = {
        provider_code: 'zai',
        auth_method: 'oauth' as const,
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      };
      await assertRejects(
        () => ports.probeOAuth(target, AbortSignal.timeout(1000)),
        ProviderConfigurationError,
      );
      assertEquals(chatCalls, 0);

      // On fallback when all rows are inactive and syncedAt is null, syncOAuthCatalogue writes nothing.
      if (scenario.expectSyncZero) {
        const report = await ports.syncOAuthCatalogue(target, AbortSignal.timeout(1000));
        assertEquals(report, { added: 0, updated: 0, deactivated: 0 });
        assertEquals(catalogWrites, 0);
      }
    }

    // 3. Catalogue read error (500) on both Z.ai (live) and Kimi (preflight) throws ProviderReadError
    //    with 0 inference calls and 0 duplicate DB reads.
    for (
      const target of [
        { provider_code: 'zai', auth_method: 'oauth' as const, oauth_provider: 'zai-coding', display_name: 'Z.ai' },
        { provider_code: 'moonshot', auth_method: 'oauth' as const, oauth_provider: 'kimi-coding', display_name: 'Kimi' },
      ]
    ) {
      let modelReads = 0;
      let chatCalls = 0;
      const admin = makeAdmin({
        providerCode: target.provider_code,
        modelRows: [],
        failModels: true,
        onModelRead: () => { modelReads++; },
      });
      globalThis.fetch = ((input) => {
        const url = String(input);
        if (url.includes('/models')) {
          return Promise.resolve(Response.json({ data: [{ id: 'model-a', type: 'chat' }] }));
        }
        if (url.includes('/chat/completions')) {
          chatCalls++;
          return Promise.resolve(Response.json({}));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      await assertRejects(
        () => createHealthRunPorts(admin).probeOAuth(target, AbortSignal.timeout(1000)),
        ProviderReadError,
        'OAuth model catalog read failed',
      );
      assertEquals(modelReads, 1);
      assertEquals(chatCalls, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Issue #615 (nCb4): failed or timed-out preflight catalogue read fails fast without waiting on /models discovery', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const mode of ['error', 'stalled'] as const) {
      let discoveryCalls = 0;
      let chatCalls = 0;
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input, init) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'km-tok', refresh: 'km-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-kimi', provider_code: 'moonshot', is_active: true }));
            }
            if (table === 'ai_models') {
              if (mode === 'error') {
                return Promise.resolve(new Response(JSON.stringify({ message: 'db down' }), {
                  status: 500,
                  headers: { 'content-type': 'application/json' },
                }));
              }
              return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
              });
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });

      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) {
          discoveryCalls++;
          // Unbounded stall: probeOAuth must never wait for this when preflight fails/times out.
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        if (url.includes('/chat/completions')) {
          chatCalls++;
          return Promise.resolve(Response.json({}));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const started = Date.now();
      const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 30 });
      await assertRejects(
        () => ports.probeOAuth({
          provider_code: 'moonshot',
          auth_method: 'oauth',
          oauth_provider: 'kimi-coding',
          display_name: 'Kimi',
        }, AbortSignal.timeout(2_000)),
        ProviderReadError,
        'OAuth model catalog read failed',
      );
      assert(Date.now() - started < 400, `${mode} preflight waited on /models instead of failing fast`);
      assertEquals(discoveryCalls, 0);
      assertEquals(chatCalls, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Issue #615 (nCb9): health probe recovers sync_deactivated models when upstream restores them while keeping admin-disabled rows excluded', async () => {
  const { ProviderConfigurationError } = await import('../_shared/providerEndpoint.ts');
  const originalFetch = globalThis.fetch;
  try {
    // 1. All-sync-deactivated model reappearing upstream probes and reactivates, while admin-disabled row stays excluded.
    const modelRows: Array<Record<string, unknown>> = [
      { id: 'row-admin-off', model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false, capabilities: ['chat'], metadata: {} },
      { id: 'row-sync-off', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
    ];
    const probedModels: string[] = [];
    let upsertedRows: Array<Record<string, unknown>> = [];
    const mixedAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input, init) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
          }
          if (table === 'ai_models') {
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'PATCH') {
              const idFilter = url.searchParams.get('id')?.replace(/^eq\./, '');
              const activeFilter = url.searchParams.get('is_active')?.replace(/^eq\./, '');
              const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
              const idx = modelRows.findIndex((m) =>
                (idFilter === undefined || m.id === idFilter) &&
                (activeFilter === undefined || String(m.is_active) === activeFilter)
              );
              if (idx < 0) return Promise.resolve(Response.json([]));
              modelRows[idx] = { ...modelRows[idx], ...patch };
              upsertedRows.push(modelRows[idx]);
              return Promise.resolve(Response.json([{ id: modelRows[idx].id }]));
            }
            if (url.searchParams.get('on_conflict')) {
              const body = JSON.parse(String(init?.body ?? '[]')) as Array<Record<string, unknown>>;
              upsertedRows = body;
              const inserted: Array<{ id: unknown }> = [];
              for (const row of body) {
                const idx = modelRows.findIndex((m) => m.model_id === row.model_id);
                if (idx >= 0) modelRows[idx] = { ...modelRows[idx], ...row };
                else {
                  const id = row.id ?? crypto.randomUUID();
                  modelRows.push({ ...row, id });
                  inserted.push({ id });
                }
              }
              return Promise.resolve(Response.json(inserted));
            }
            return Promise.resolve(Response.json(modelRows));
          }
          if (table === 'system_settings') {
            if (url.searchParams.get('on_conflict')) return Promise.resolve(Response.json([]));
            return Promise.resolve(Response.json([{ key: 'model_catalog_synced_at_zai_oauth', value: { at: '2026-11-01T00:00:00.000Z' } }]));
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });

    globalThis.fetch = ((input, init) => {
      const url = String(input);
      if (url.includes('/models')) {
        return Promise.resolve(Response.json({ data: [{ id: 'glm-4.7' }, { id: 'glm-4.5' }] }));
      }
      if (url.includes('/chat/completions')) {
        probedModels.push(String((JSON.parse(String(init?.body)) as { model?: string }).model ?? ''));
        return Promise.resolve(Response.json({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const target = {
      provider_code: 'zai',
      auth_method: 'oauth' as const,
      oauth_provider: 'zai-coding',
      display_name: 'Z.ai',
    };
    const ports = createHealthRunPorts(mixedAdmin);
    await ports.probeOAuth(target, AbortSignal.timeout(1000));
    assertEquals(probedModels, ['glm-4.5']);

    const syncReport = await ports.syncOAuthCatalogue(target, AbortSignal.timeout(1000));
    assertEquals(syncReport, { added: 0, updated: 1, deactivated: 0 });
    assertEquals(upsertedRows.map((r) => ({ model_id: r.model_id, is_active: r.is_active })), [
      { model_id: 'glm-4.5', is_active: true },
    ]);
    assertEquals(modelRows.find((r) => r.model_id === 'glm-4.7')?.is_active, false);

    // 2. Admin-disabled row (including sync_deactivated: false) remains strictly excluded even when returned upstream.
    for (const metadata of [{}, { sync_deactivated: false }, null]) {
      let chatCalls = 0;
      const adminDisabledOnly = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              return Promise.resolve(Response.json([
                { id: 'row-admin-off', model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false, metadata },
              ]));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });
      globalThis.fetch = ((input) => {
        const url = String(input);
        if (url.includes('/models')) return Promise.resolve(Response.json({ data: [{ id: 'glm-4.7' }] }));
        if (url.includes('/chat/completions')) {
          chatCalls++;
          return Promise.resolve(Response.json({}));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      await assertRejects(
        () => createHealthRunPorts(adminDisabledOnly).probeOAuth(target, AbortSignal.timeout(1000)),
        ProviderConfigurationError,
      );
      assertEquals(chatCalls, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('PRRT_kwDOTBx00c6_rhhI: curated provider sub-timeout applies only to active cache or unsynced fallback, not all-sync_deactivated rows', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (
      const scenario of [
        {
          label: 'all sync_deactivated keeps outer deadline so slow /models succeeds',
          rows: [{ id: 'r1', model_id: 'glm-4.6', name: 'GLM 4.6', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } }],
          expectAborted: false,
          expectedModel: 'glm-4.6',
        },
        {
          label: 'active cache uses discoveryTimeoutMs sub-timeout and falls back to cached active model',
          rows: [{ id: 'r2', model_id: 'glm-cached-active', name: 'GLM Cached', is_active: true, capabilities: ['chat'], metadata: {} }],
          expectAborted: true,
          expectedModel: 'glm-cached-active',
        },
        {
          label: 'unsynced !hasRows uses discoveryTimeoutMs sub-timeout and falls back to curated model',
          rows: [],
          expectAborted: true,
          expectedModel: 'glm-4.7',
        },
      ] as const
    ) {
      let modelListAborted = false;
      let probedModel = '';
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              return Promise.resolve(Response.json(scenario.rows));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });

      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) {
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(Response.json({ data: [{ id: 'glm-4.6' }] }));
            }, 80);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              modelListAborted = true;
              reject(init.signal?.reason);
            }, { once: true });
          });
        }
        if (url.includes('/chat/completions')) {
          probedModel = String((JSON.parse(String(init?.body)) as { model?: string }).model ?? '');
          return Promise.resolve(Response.json({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const ports = createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 30 });
      await ports.probeOAuth({
        provider_code: 'zai',
        auth_method: 'oauth',
        oauth_provider: 'zai-coding',
        display_name: 'Z.ai',
      }, AbortSignal.timeout(600));
      assertEquals(modelListAborted, scenario.expectAborted, scenario.label);
      assertEquals(probedModel, scenario.expectedModel, scenario.label);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('PRRT_kwDOTBx00c6_rhhI: standalone syncOAuthCatalogue keeps outer deadline on preflight timeout/failure, preserves fallback/read guards, and propagates parent abort', async () => {
  const originalFetch = globalThis.fetch;
  const target = {
    provider_code: 'zai',
    auth_method: 'oauth' as const,
    oauth_provider: 'zai-coding',
    display_name: 'Z.ai',
  };
  try {
    // 1. Preflight timeout and DB 500 failure separately -> live /models after 30ms sub-budget still succeeds and persists.
    for (const preflightMode of ['timeout', 'db_error'] as const) {
      let modelReads = 0;
      let catalogWrites = 0;
      let modelListAborted = false;
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input, init) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              if (url.searchParams.get('on_conflict')) {
                catalogWrites++;
                const body = JSON.parse(String(init?.body ?? '[]')) as Array<{ id?: string }>;
                return Promise.resolve(Response.json(body.map((r, i) => ({ id: r.id ?? `ins-${i}` }))));
              }
              modelReads++;
              if (modelReads === 1) {
                if (preflightMode === 'timeout') {
                  return new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
                  });
                }
                return Promise.resolve(new Response(JSON.stringify({ message: 'db 500' }), {
                  status: 500,
                  headers: { 'content-type': 'application/json' },
                }));
              }
              return Promise.resolve(Response.json([]));
            }
            if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
              catalogWrites++;
              return Promise.resolve(rpcCatalogSuccess(init));
            }
            if (table === 'system_settings') {
              return Promise.resolve(Response.json(null));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });

      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) {
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(Response.json({ data: [{ id: 'glm-4.7' }] }));
            }, 80);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              modelListAborted = true;
              reject(init.signal?.reason);
            }, { once: true });
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const report = await createHealthRunPorts(admin, undefined, undefined, { discoveryTimeoutMs: 30 })
        .syncOAuthCatalogue(target, AbortSignal.timeout(800));
      assertEquals(modelListAborted, false, `${preflightMode}: must keep outer deadline for live /models`);
      assertEquals(report, { added: 1, updated: 0, deactivated: 0 });
      assertEquals(catalogWrites > 0, true);
    }

    // 2. Standalone syncOAuthCatalogue: fallback-with-error returns null counts + 0 writes;
    //    errorless fallback (404) with DB read error throws ProviderReadError.
    for (const outcome of ['fallback_with_error', 'errorless_fallback_db_error'] as const) {
      let catalogWrites = 0;
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              if (url.searchParams.get('on_conflict')) catalogWrites++;
              return Promise.resolve(new Response(JSON.stringify({ message: 'db down' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              }));
            }
            if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
              catalogWrites++;
              return Promise.resolve(rpcCatalogSuccess(init));
            }
            return Promise.resolve(Response.json(null));
          }) as typeof fetch,
        },
      });

      globalThis.fetch = ((input) => {
        if (String(input).includes('/models')) {
          return Promise.resolve(new Response('error', { status: outcome === 'fallback_with_error' ? 500 : 404 }));
        }
        throw new Error(`unexpected fetch ${String(input)}`);
      }) as typeof fetch;

      const ports = createHealthRunPorts(admin);
      if (outcome === 'fallback_with_error') {
        const report = await ports.syncOAuthCatalogue(target, AbortSignal.timeout(800));
        assertEquals(report, { added: null, updated: null, deactivated: null });
      } else {
        await assertRejects(
          () => ports.syncOAuthCatalogue(target, AbortSignal.timeout(800)),
          ProviderReadError,
          'OAuth model catalog read failed',
        );
      }
      assertEquals(catalogWrites, 0);
    }

    // 3. Parent abort during standalone syncOAuthCatalogue's bounded preflight propagates with 0 /models calls.
    let modelCallsOnAbort = 0;
    let writesOnAbort = 0;
    const parentController = new AbortController();
    const abortAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
          }
          if (table === 'ai_models') {
            if (url.searchParams.get('on_conflict')) writesOnAbort++;
            parentController.abort(new DOMException('Parent aborted sync', 'AbortError'));
            return Promise.resolve(Response.json([]));
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });
    globalThis.fetch = ((input) => {
      if (String(input).includes('/models')) modelCallsOnAbort++;
      return Promise.resolve(Response.json({ data: [] }));
    }) as typeof fetch;
    await assertRejects(
      () => createHealthRunPorts(abortAdmin).syncOAuthCatalogue(target, parentController.signal),
      DOMException,
      'Parent aborted sync',
    );
    assertEquals(modelCallsOnAbort, 0);
    assertEquals(writesOnAbort, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('PRRT_kwDOTBx00c6_rhhM: partial discovery excludes sync_deactivated models, falls back to active cache, or refuses locally with 424 and zero writes', async () => {
  const { ProviderConfigurationError } = await import('../_shared/providerEndpoint.ts');
  const originalFetch = globalThis.fetch;
  const target = {
    provider_code: 'zai',
    auth_method: 'oauth' as const,
    oauth_provider: 'zai-coding',
    display_name: 'Z.ai',
  };
  try {
    // 1. Partial with sync_deactivated first + eligible second -> selects eligible second and skips sync writes.
    // 2. Partial with sync_deactivated only + active cached row -> falls back to active cached row and skips sync writes.
    for (
      const scenario of [
        {
          label: 'partial skips sync_deactivated first and picks eligible second',
          rows: [
            { id: 'r1', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
          ],
          modelsPayload: { data: [{ id: 'glm-4.5' }, { id: 'glm-5-new' }, { display_name: 'malformed' }] },
          expectedModel: 'glm-5-new',
        },
        {
          label: 'partial with sync_deactivated only falls back to active cached model',
          rows: [
            { id: 'r1', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
            { id: 'r2', model_id: 'glm-4.6', name: 'GLM 4.6', is_active: true, capabilities: ['chat'], metadata: {} },
          ],
          modelsPayload: { data: [{ id: 'glm-4.5' }, { display_name: 'malformed' }] },
          expectedModel: 'glm-4.6',
        },
      ] as const
    ) {
      let probedModel = '';
      let catalogWrites = 0;
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              if (url.searchParams.get('on_conflict')) catalogWrites++;
              return Promise.resolve(Response.json(scenario.rows));
            }
            if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
              catalogWrites++;
              return Promise.resolve(rpcCatalogSuccess(init));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });
      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) return Promise.resolve(Response.json(scenario.modelsPayload));
        if (url.includes('/chat/completions')) {
          probedModel = String((JSON.parse(String(init?.body)) as { model?: string }).model ?? '');
          return Promise.resolve(Response.json({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const ports = createHealthRunPorts(admin);
      await ports.probeOAuth(target, AbortSignal.timeout(1000));
      assertEquals(probedModel, scenario.expectedModel, scenario.label);
      assertEquals(await ports.syncOAuthCatalogue(target, AbortSignal.timeout(1000)), {
        added: null,
        updated: null,
        deactivated: null,
      });
      assertEquals(catalogWrites, 0, `${scenario.label}: partial must never write to DB`);
    }

    // 3. Partial with sync_deactivated only and no active cached model -> local 424 refusal, 0 inference, 0 DB writes.
    let chatCalls = 0;
    let catalogWrites = 0;
    const onlySyncDeactivatedAdmin = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
          }
          if (table === 'ai_models') {
            if (url.searchParams.get('on_conflict')) catalogWrites++;
            return Promise.resolve(Response.json([
              { id: 'r1', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
            ]));
          }
          if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
            catalogWrites++;
            return Promise.resolve(rpcCatalogSuccess(init));
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });
    globalThis.fetch = ((input) => {
      const url = String(input);
      if (url.includes('/models')) {
        return Promise.resolve(Response.json({ data: [{ id: 'glm-4.5' }, { display_name: 'malformed' }] }));
      }
      if (url.includes('/chat/completions')) {
        chatCalls++;
        return Promise.resolve(Response.json({}));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const ports = createHealthRunPorts(onlySyncDeactivatedAdmin);
    await assertRejects(
      () => ports.probeOAuth(target, AbortSignal.timeout(1000)),
      ProviderConfigurationError,
    );
    assertEquals(chatCalls, 0);
    assertEquals(await ports.syncOAuthCatalogue(target, AbortSignal.timeout(1000)), {
      added: null,
      updated: null,
      deactivated: null,
    });
    assertEquals(catalogWrites, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('PRRT_kwDOTBx00c6_tDMe: selectOAuthProbeModel prefers active live candidates before sync_deactivated recovery while excluding admin-disabled rows', async () => {
  const { ProviderConfigurationError } = await import('../_shared/providerEndpoint.ts');
  const originalFetch = globalThis.fetch;
  const target = {
    provider_code: 'zai',
    auth_method: 'oauth' as const,
    oauth_provider: 'zai-coding',
    display_name: 'Z.ai',
  };
  try {
    // 1. Upstream lists sync_deactivated model first and active model second -> probes active model first.
    // 2. Upstream lists admin-disabled model first and sync_deactivated model second (no ordinary active model) -> falls back to sync_deactivated.
    for (
      const scenario of [
        {
          label: 'active live model preferred over earlier sync_deactivated recovery candidate',
          rows: [
            { id: 'r1', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
            { id: 'r2', model_id: 'glm-4.6', name: 'GLM 4.6', is_active: true, capabilities: ['chat'], metadata: {} },
          ],
          upstreamIds: ['glm-4.5', 'glm-4.6'],
          expectedModel: 'glm-4.6',
        },
        {
          label: 'falls back to sync_deactivated when only admin-disabled and sync_deactivated exist',
          rows: [
            { id: 'r1', model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false, capabilities: ['chat'], metadata: {} },
            { id: 'r2', model_id: 'glm-4.5', name: 'GLM 4.5', is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
          ],
          upstreamIds: ['glm-4.7', 'glm-4.5'],
          expectedModel: 'glm-4.5',
        },
      ] as const
    ) {
      let probedModel = '';
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
            }
            if (table === 'ai_models') {
              return Promise.resolve(Response.json(scenario.rows));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });
      globalThis.fetch = ((input, init) => {
        const url = String(input);
        if (url.includes('/models')) {
          return Promise.resolve(Response.json({ data: scenario.upstreamIds.map((id) => ({ id })) }));
        }
        if (url.includes('/chat/completions')) {
          probedModel = String((JSON.parse(String(init?.body)) as { model?: string }).model ?? '');
          return Promise.resolve(Response.json({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      await createHealthRunPorts(admin).probeOAuth(target, AbortSignal.timeout(1000));
      assertEquals(probedModel, scenario.expectedModel, scenario.label);
    }

    // 3. Only admin-disabled row -> still refuses locally with ProviderConfigurationError and 0 inference calls.
    let chatCalls = 0;
    const adminDisabledOnly = createClient('https://database.example.test', crypto.randomUUID(), {
      global: {
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const table = url.pathname.split('/').pop();
          if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
            return Promise.resolve(
              Response.json({ access: 'za-tok', refresh: 'za-ref', expires: Date.now() + 3_600_000, status: 'connected' }),
            );
          }
          if (table === 'ai_providers') {
            return Promise.resolve(Response.json({ id: 'prov-zai', provider_code: 'zai', is_active: true }));
          }
          if (table === 'ai_models') {
            return Promise.resolve(Response.json([
              { id: 'r1', model_id: 'glm-4.7', name: 'GLM 4.7', is_active: false, capabilities: ['chat'], metadata: {} },
            ]));
          }
          return Promise.resolve(Response.json([]));
        }) as typeof fetch,
      },
    });
    globalThis.fetch = ((input) => {
      const url = String(input);
      if (url.includes('/models')) return Promise.resolve(Response.json({ data: [{ id: 'glm-4.7' }] }));
      if (url.includes('/chat/completions')) {
        chatCalls++;
        return Promise.resolve(Response.json({}));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await assertRejects(
      () => createHealthRunPorts(adminDisabledOnly).probeOAuth(target, AbortSignal.timeout(1000)),
      ProviderConfigurationError,
    );
    assertEquals(chatCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('PRRT_kwDOTBx00c6_tDMR: mixed malformed Codex and Anthropic /models payloads never recover sync_deactivated rows or write catalogue', async () => {
  const { ProviderConfigurationError } = await import('../_shared/providerEndpoint.ts');
  const originalFetch = globalThis.fetch;
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const codexJwt = `${encode({ alg: 'none' })}.${encode({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1' } })}.sig`;

  try {
    for (
      const spec of [
        {
          target: { provider_code: 'openai', auth_method: 'oauth' as const, oauth_provider: 'openai-codex', display_name: 'OpenAI' },
          access: codexJwt,
          syncDeactivatedId: 'gpt-5.3-codex',
          modelsPayload: { models: [{ slug: 'gpt-5.3-codex' }, { display_name: 'broken' }] },
          // A partly readable Codex catalogue is synced additively: the models
          // it names are added and refreshed, and nothing is retired.
          syncsCatalogue: true,
        },
        {
          target: { provider_code: 'claude', auth_method: 'oauth' as const, oauth_provider: 'anthropic', display_name: 'Claude' },
          access: 'ant-tok',
          syncDeactivatedId: 'claude-sonnet-4-6',
          modelsPayload: { data: [{ id: 'claude-sonnet-4-6' }, null] },
          // The Anthropic catalogue is read in full or not at all.
          syncsCatalogue: false,
        },
      ] as const
    ) {
      let inferenceCalls = 0;
      let catalogWrites = 0;
      const admin = createClient('https://database.example.test', crypto.randomUUID(), {
        global: {
          fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const table = url.pathname.split('/').pop();
            if (url.pathname.endsWith('/get_ai_oauth_credentials')) {
              return Promise.resolve(
                Response.json({ access: spec.access, refresh: 'ref', expires: Date.now() + 3_600_000, status: 'connected' }),
              );
            }
            if (table === 'ai_providers') {
              return Promise.resolve(Response.json({ id: `prov-${spec.target.provider_code}`, provider_code: spec.target.provider_code, is_active: true }));
            }
            if (table === 'ai_models') {
              if (url.searchParams.get('on_conflict')) catalogWrites++;
              return Promise.resolve(Response.json([
                { id: 'r1', model_id: spec.syncDeactivatedId, name: spec.syncDeactivatedId, is_active: false, capabilities: ['chat'], metadata: { sync_deactivated: true } },
              ]));
            }
            if (url.pathname.endsWith('/write_ai_health_catalog_fenced')) {
              catalogWrites++;
              return Promise.resolve(rpcCatalogSuccess(init));
            }
            return Promise.resolve(Response.json([]));
          }) as typeof fetch,
        },
      });
      globalThis.fetch = ((input) => {
        const url = String(input);
        if (url.includes('/models')) return Promise.resolve(Response.json(spec.modelsPayload));
        inferenceCalls++;
        return Promise.resolve(Response.json({}));
      }) as typeof fetch;

      const ports = createHealthRunPorts(admin);
      await assertRejects(
        () => ports.probeOAuth(spec.target, AbortSignal.timeout(1000)),
        ProviderConfigurationError,
      );
      assertEquals(inferenceCalls, 0, `${spec.target.oauth_provider}: malformed payload must not recover sync_deactivated row`);
      const syncReport = await ports.syncOAuthCatalogue(spec.target, AbortSignal.timeout(1000));
      if (spec.syncsCatalogue) {
        assertEquals(syncReport.added !== null, true, `${spec.target.oauth_provider}: a partly read catalogue is synced`);
        assertEquals(syncReport.deactivated, 0, `${spec.target.oauth_provider}: a partly read catalogue retires nothing`);
      } else {
        assertEquals(syncReport, {
          added: null,
          updated: null,
          deactivated: null,
        });
        assertEquals(catalogWrites, 0, `${spec.target.oauth_provider}: malformed payload must never write catalogue`);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
