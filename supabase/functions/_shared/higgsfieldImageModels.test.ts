// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  findOwnHiggsfieldImageModel,
  listOwnHiggsfieldImageModels,
  parseModelPage,
} from "./higgsfieldImageModels.ts";
import type { HiggsfieldCredential } from "./higgsfield-oauth.ts";

const credential: HiggsfieldCredential = {
  accessToken: "own-account-token",
  source: "byo",
  accountId: "acct-1",
  refresh: async () => "own-account-token",
};

interface FakeOptions {
  cache?: { models: unknown[]; fetched_at: string } | null;
  catalog?: unknown[];
  written?: unknown[];
}

/** A service-role client that answers only the two tables this module reads. */
function fakeAdmin(options: FakeOptions) {
  return {
    from(table: string) {
      if (table === "higgsfield_user_model_cache") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: options.cache ?? null, error: null }),
            }),
          }),
          upsert: async (row: unknown) => {
            options.written?.push(row);
            return { error: null };
          },
        };
      }
      if (table === "ai_models") {
        const builder: Record<string, unknown> = {};
        builder.eq = () => builder;
        builder.contains = () => builder;
        builder.then = (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve({ data: options.catalog ?? [], error: null }).then(resolve, reject);
        return { select: () => builder };
      }
      throw new Error(`unexpected table: ${table}`);
    },
  };
}

/** Capture the JSON-RPC calls the MCP client makes. */
function stubMcp(
  answer: (args: Record<string, unknown>) => unknown,
  seen: Array<Record<string, unknown>>,
): () => void {
  const original = globalThis.fetch;
  const rpc = (id: unknown, result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seen.push(body);
    if (body.method === "initialize") {
      return rpc(body.id, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "h", version: "1" } });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/call") {
      const params = (body.params ?? {}) as { arguments?: Record<string, unknown> };
      return rpc(body.id, { structuredContent: answer(params.arguments ?? {}) });
    }
    return rpc(body.id, {});
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const hourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

Deno.test("a fresh cache answers without a call to the provider", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const restore = stubMcp(() => ({ items: [] }), seen);
  try {
    const models = await listOwnHiggsfieldImageModels(
      fakeAdmin({
        cache: {
          models: [{ id: "m1", name: "M1", aspectRatios: ["1:1"], metadata: { aspect_ratios: ["1:1"] } }],
          fetched_at: new Date().toISOString(),
        },
      }),
      "u1",
      credential,
    );
    assertEquals(models.map((m) => m.id), ["m1"]);
    assertEquals(seen.length, 0);
  } finally {
    restore();
  }
});

Deno.test("a stale cache is refreshed on the user's own token", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const calls: Array<Record<string, unknown>> = [];
  const restore = stubMcp((args) => {
    calls.push(args);
    return { items: [{ id: "m2", name: "M2", aspect_ratios: ["1:1", "16:9"] }] };
  }, seen);
  const written: unknown[] = [];
  try {
    const admin = fakeAdmin({
      cache: { models: [{ id: "m1", name: "M1" }], fetched_at: hourAgo() },
      written,
    });
    const models = await listOwnHiggsfieldImageModels(admin, "u1", credential);
    assertEquals(models.map((m) => m.id), ["m2"]);
    assertEquals(models[0].aspectRatios, ["1:1", "16:9"]);
    assertEquals(calls[0], { action: "list", type: "image", limit: 100 });
    assertEquals(written.length, 1);
  } finally {
    restore();
  }
});

Deno.test("the live list runs on the user's token, never on the platform's", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const headers: Array<Record<string, string>> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seen.push(body);
    headers.push((init?.headers ?? {}) as Record<string, string>);
    const result = body.method === "tools/call"
      ? { structuredContent: { items: [{ id: "m3" }] } }
      : { protocolVersion: "2025-06-18", capabilities: {} };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await listOwnHiggsfieldImageModels(fakeAdmin({ cache: null }), "u1", credential);
    assertEquals(headers[0].Authorization, `Bearer ${credential.accessToken}`);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("the pages the tool hands out are walked", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const restore = stubMcp((args) => {
    calls.push(args);
    if (!args.cursor) return { items: [{ id: "a" }], cursor: "next-page" };
    return { items: [{ id: "b" }] };
  }, []);
  try {
    const models = await listOwnHiggsfieldImageModels(fakeAdmin({ cache: null }), "u1", credential);
    assertEquals(models.map((m) => m.id), ["a", "b"]);
    assertEquals(calls.length, 2);
    assertEquals(calls[1].cursor, "next-page");
  } finally {
    restore();
  }
});

Deno.test("a failed live call falls back to the stale cache", async () => {
  const restore = stubMcp(() => {
    throw new Error("provider unreachable");
  }, []);
  try {
    const models = await listOwnHiggsfieldImageModels(
      fakeAdmin({ cache: { models: [{ id: "stale", name: "Stale" }], fetched_at: hourAgo() } }),
      "u1",
      credential,
    );
    assertEquals(models.map((m) => m.id), ["stale"]);
  } finally {
    restore();
  }
});

Deno.test("with no live list and no cache the shared catalogue answers", async () => {
  const restore = stubMcp(() => {
    throw new Error("provider unreachable");
  }, []);
  try {
    const models = await listOwnHiggsfieldImageModels(
      fakeAdmin({
        cache: null,
        catalog: [
          { model_id: "cat-1", name: "Catalogue 1", metadata: { aspect_ratios: ["1:1"] } },
        ],
      }),
      "u1",
      credential,
    );
    assertEquals(models.map((m) => m.id), ["cat-1"]);
    assertEquals(models[0].aspectRatios, ["1:1"]);
  } finally {
    restore();
  }
});

Deno.test("validation uses the same list the picker shows", async () => {
  const restore = stubMcp(() => ({ items: [] }), []);
  try {
    const admin = fakeAdmin({
      cache: {
        models: [{ id: "m1", name: "M1", aspectRatios: ["1:1"], metadata: {} }],
        fetched_at: new Date().toISOString(),
      },
    });
    const found = await findOwnHiggsfieldImageModel(admin, "u1", credential, "m1");
    assertEquals(found?.id, "m1");
    assertEquals(await findOwnHiggsfieldImageModel(admin, "u1", credential, "nope"), null);
    assertEquals(await findOwnHiggsfieldImageModel(admin, "u1", credential, "  "), null);
  } finally {
    restore();
  }
});

Deno.test("a malformed page entry is skipped instead of failing the list", () => {
  const parsed = parseModelPage({ items: [{ id: "  " }, { name: "no id" }, { id: "ok", name: "OK" }] });
  assertEquals(parsed.models.map((m) => m.id), ["ok"]);
  assertEquals(parsed.nextCursor, null);
});

Deno.test("a page without items yields no models", () => {
  assertEquals(parseModelPage(null).models, []);
  assertEquals(parseModelPage({}).models, []);
});
