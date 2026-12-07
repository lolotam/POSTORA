// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";

// Adversarial: the admin gate on the actions that spend money or write rows.
//
// The gate lives in ai-config/handler.ts: `sync-models` and `test-connection`
// are refused with 403 for anyone who is not an administrator. These tests
// drive the real HTTP handler with only the network faked.

const userId = crypto.randomUUID();
Deno.env.set("SUPABASE_URL", "https://database.example.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", crypto.randomUUID());
Deno.env.set("SUPABASE_ANON_KEY", crypto.randomUUID());
const { handleAiConfigRequest } = await import("./handler.ts");

const encode = (body: unknown) => btoa(JSON.stringify(body)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
const token = [encode({ alg: ["HS", 256].join(""), typ: ["J", "WT"].join("") }), encode({ sub: userId, exp: 4_000_000_000 }), encode(crypto.randomUUID())].join(".");

/** The URLs the handler asked for, so a refusal can be shown to have stopped early. */
interface Seen { urls: string[] }

/**
/** A handler whose administrator lookup answers with the given roles. */
function fakeBackend(admin: boolean, seen: Seen) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const target = new URL(String(url));
    const path = target.pathname.split("/").at(-1);
    seen.urls.push(target.toString());
    if (path === "user") return Response.json({ id: userId, email: "admin@example.test" });
    if (path === "user_roles") return Response.json(admin ? [{ role: "admin" }] : []);
    return Response.json([]);
  }) as typeof fetch;
  return {
    restore: () => { globalThis.fetch = original; },
  };
}

const post = (body: Record<string, unknown>) => handleAiConfigRequest(new Request("https://edge.example.test/ai-config", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(body),
}));

Deno.test("adversarial: a non-admin cannot run the model sync", async () => {
  const seen: Seen = { urls: [] };
  const backend = fakeBackend(false, seen);
  try {
    const response = await post({ action: "sync-models", provider_code: "atlascloud" });
    assertEquals(response.status, 403);
    assertEquals(await response.json(), { error: "Admin required" });
    // The refusal happened before any catalogue was read.
    assertEquals(seen.urls.some((url) => url.includes("atlascloud")), false);
  } finally { backend.restore(); }
});

Deno.test("adversarial: a non-admin cannot run the connection test", async () => {
  const seen: Seen = { urls: [] };
  const backend = fakeBackend(false, seen);
  try {
    const response = await post({ action: "test-connection", provider_id: "prov-atlas" });
    assertEquals(response.status, 403);
    assertEquals(await response.json(), { error: "Admin required" });
    // No provider was probed with a credential.
    assertEquals(seen.urls.some((url) => url.includes("atlascloud")), false);
  } finally { backend.restore(); }
});

Deno.test("adversarial: an admin cannot sync a provider whose catalogue cannot be synced", async () => {
  const seen: Seen = { urls: [] };
  const backend = fakeBackend(true, seen);
  try {
    // Higgsfield has its own catalogue and its own action, so the generic
    // model sync must refuse it instead of syncing the wrong thing.
    const response = await post({ action: "sync-models", provider_code: "higgsfield" });
    assertEquals(response.status, 400);
    assertEquals(await response.json(), { error: "Provider does not support model sync" });
    // The refusal happened before any catalogue was read.
    assertEquals(seen.urls.some((url) => url.includes("atlascloud")), false);
  } finally { backend.restore(); }
});
