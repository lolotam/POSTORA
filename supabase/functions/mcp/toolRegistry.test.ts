import { assertEquals } from "jsr:@std/assert@1";
import { z } from "npm:zod@4.1.12";
import { TOOL_POLICIES, toolAllowed, type ConnectionMode } from "./connectionMode.ts";
import { NOT_YET_GRANTABLE_SCOPES, TOOL_SCOPES } from "./toolScopes.ts";
import { REGISTERED_TOOL_NAMES, TOOL_REGISTRY } from "./toolRegistry.ts";

const MODES: readonly ConnectionMode[] = ["full", "read", "inbox"];
const MODE_PATHS: Record<ConnectionMode, string> = {
  full: "/mcp",
  read: "/mcp/read",
  inbox: "/mcp/inbox",
};

const EXPECTED_CONFIRM_TOOLS = [
  "cancel_scheduled_post",
  "delete_comment",
  "delete_post",
  "hide_comment",
  "retry_failed_post",
].sort();

const VALID_PLATFORMS = new Set([
  "facebook",
  "instagram",
  "tiktok",
  "twitter",
  "linkedin",
  "youtube",
  "pinterest",
  "threads",
  "bluesky",
  "whatsapp",
  "reddit",
]);

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function readSnapshot(filename: string): Promise<string> {
  return Deno.readTextFile(new URL(`./__snapshots__/${filename}`, import.meta.url));
}

Deno.test("registry, TOOL_POLICIES and TOOL_SCOPES name exactly the same set of tools", () => {
  const registryNames = [...REGISTERED_TOOL_NAMES].sort();
  const policyNames = Object.keys(TOOL_POLICIES).sort();
  const scopeNames = Object.keys(TOOL_SCOPES).sort();

  assertEquals(registryNames.length, 32);
  assertEquals(registryNames, policyNames);
  assertEquals(registryNames, scopeNames);

  for (const name of REGISTERED_TOOL_NAMES) {
    assertEquals(TOOL_REGISTRY[name].name, name);
  }
});

Deno.test("TOOL_POLICIES and TOOL_SCOPES match the registry entry for every tool", () => {
  for (const entry of Object.values(TOOL_REGISTRY)) {
    assertEquals(TOOL_POLICIES[entry.name], {
      kind: entry.kind,
      annotations: entry.annotations,
    }, entry.name);

    const expectedScope = entry.scopes.length === 1
      ? entry.scopes[0]
      : [...entry.scopes];
    assertEquals(TOOL_SCOPES[entry.name], expectedScope, entry.name);
  }
});

Deno.test("every registry entry carries valid metadata, route, confirm flag, platforms and OAuth flag", () => {
  const confirmTools: string[] = [];

  for (const entry of Object.values(TOOL_REGISTRY)) {
    assertEquals(entry.description.trim().length > 0, true, entry.name);
    assertEquals(entry.scopes.length > 0, true, entry.name);
    assertEquals(entry.backend.path.startsWith("/api/v1/"), true, entry.name);
    assertEquals(entry.errorCodes.length > 0, true, entry.name);
    assertEquals(entry.gate, "none", entry.name);

    const expectedOAuth = entry.scopes.every((scope) => !NOT_YET_GRANTABLE_SCOPES.has(scope));
    assertEquals(entry.oauthAvailable, expectedOAuth, entry.name);

    const jsonSchema = z.toJSONSchema(entry.inputSchema) as {
      properties?: Record<string, unknown>;
    };
    const hasConfirmProperty = Boolean(
      jsonSchema.properties && Object.hasOwn(jsonSchema.properties, "confirm"),
    );
    assertEquals(entry.requiresConfirm, hasConfirmProperty, entry.name);
    if (entry.requiresConfirm) {
      confirmTools.push(entry.name);
    }

    if (Array.isArray(entry.platforms)) {
      assertEquals(entry.platforms.length > 0, true, entry.name);
      for (const platform of entry.platforms) {
        assertEquals(VALID_PLATFORMS.has(platform), true, `${entry.name}: ${platform}`);
      }
    } else {
      assertEquals(
        entry.platforms === "all" || entry.platforms === "platform_independent",
        true,
        entry.name,
      );
    }
  }

  assertEquals(confirmTools.sort(), EXPECTED_CONFIRM_TOOLS);
});

Deno.test("z.toJSONSchema of every tool input schema per mode matches committed snapshots", async () => {
  for (const mode of MODES) {
    const actualSchemas: Record<string, unknown> = {};
    for (const entry of Object.values(TOOL_REGISTRY)) {
      if (!toolAllowed(mode, entry.name)) continue;
      actualSchemas[entry.name] = z.toJSONSchema(entry.inputSchema);
    }

    const actualJson = `${JSON.stringify(actualSchemas, null, 2)}\n`;
    const expectedJson = normalizeLineEndings(await readSnapshot(`tools.${mode}.json`));
    assertEquals(actualJson, expectedJson, `tools.${mode}.json snapshot mismatch`);
  }
});

Deno.test("tools/list output through StreamableHttpTransport is byte-identical to pre-refactor fixtures for all three endpoints", async () => {
  type FetchHandler = (req: Request) => Response | Promise<Response>;
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  const originalEnvGet = Deno.env.get;

  (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) => {
    if (key === "SUPABASE_URL") return "http://127.0.0.1:54321";
    if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-role";
    return undefined;
  };

  const handlers: FetchHandler[] = [];
  Deno.serve = ((handler: FetchHandler) => {
    handlers.push(handler);
    return {} as Deno.HttpServer;
  }) as typeof Deno.serve;

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ id: "00000000-0000-0000-0000-000000000001" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    try {
      await import("./index.ts");
    } finally {
      Deno.serve = originalServe;
      (Deno.env as { get: typeof originalEnvGet }).get = originalEnvGet;
    }

    const capturedHandler = handlers[0];
    if (!capturedHandler) {
      throw new Error("Expected index.ts to register a Deno.serve handler");
    }

    for (const mode of MODES) {
      const path = MODE_PATHS[mode];
      const req = new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "x-api-key": "postora-test-key",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });

      const res = await capturedHandler(req);
      assertEquals(res.status, 200, `${path} returned ${res.status}`);
      const actualBody = await res.text();
      const expectedBody = await readSnapshot(`tools-list.${mode}.json`);
      assertEquals(actualBody, expectedBody, `tools/list byte mismatch for ${path}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
