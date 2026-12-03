import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { z } from "npm:zod@4.1.12";
import { REMOTE_DELETE_PLATFORMS } from "../n8n-api/platformPostDelete.ts";
import { MEDIA_QUOTA_CODE } from "../_shared/mediaQuotaError.ts";
import { TOOL_POLICIES, toolAllowed, type ConnectionMode } from "./connectionMode.ts";
import { extractErrorLiterals } from "./errorCodeExtractor.mjs";
import type { McpAdminClient } from "./index.ts";
import { argumentScopes, NOT_YET_GRANTABLE_SCOPES, TOOL_SCOPES } from "./toolScopes.ts";
import {
  REGISTERED_TOOL_NAMES,
  TOOL_REGISTRY,
  type OutputFieldProvenance,
} from "./toolRegistry.ts";

const VALID_PROVENANCE = new Set<OutputFieldProvenance>([
  "owner_authored",
  "postora_generated",
  "third_party",
]);

// Pre-Phase-0 legacy fields on non-untrusted_read tools that can carry
// external platform values or raw provider text today (e.g. D12 in the audit).
// Fixed in Phase 1+; keeping this list explicit prevents new non-untrusted_read
// tools from declaring third_party fields undetected.
const PHASE0_LEGACY_THIRD_PARTY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  list_accounts: [
    "accounts[].platform_username",
    "accounts[].platform_user_id",
    "accounts[].avatar_url",
    "accounts[].linkedin_destinations",
  ],
  list_posts: [
    "posts[].platform_posts[].platform_post_url",
    "posts[].platform_posts[].error_message",
  ],
  get_post: [
    "post.platform_results[].post_id",
    "post.platform_results[].post_url",
    "post.platform_results[].error_message",
  ],
  create_post: [
    "platform_results[].post_id",
    "platform_results[].post_url",
    "platform_results[].error_message",
  ],
  upload_media: ["errors[].error"],
  get_post_analytics: ["data", "posts", "videos", "profile"],
  get_account_analytics: ["profile", "posts", "videos", "entries", "media", "metrics"],
  list_competitors: ["content"],
  generate_image: ["image_url"],
  reply_to_comment: ["platform_comment_id"],
  hide_comment: ["platform_comment_id"],
  delete_comment: ["platform_comment_id"],
  reply_to_message: ["platform_message_id", "message_id"],
  get_media: ["media.metadata"],
  retry_failed_post: ["results[].platform_post_url", "results[].error_message"],
  delete_post: ["platforms[].platform_post_id", "platforms[].reason"],
  check_account_health: ["account.platform_username", "account.last_refresh_error"],
};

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

Deno.test("every tool declares valid outputProvenance and blocks unallowlisted third_party fields outside untrusted_read", () => {
  for (const entry of Object.values(TOOL_REGISTRY)) {
    const entries = Object.entries(entry.outputProvenance);
    assertEquals(entries.length > 0, true, `${entry.name}: empty outputProvenance`);

    const declaredThirdParty: string[] = [];
    for (const [fieldPath, provenance] of entries) {
      assertEquals(fieldPath.trim().length > 0, true, entry.name);
      assertEquals(
        VALID_PROVENANCE.has(provenance),
        true,
        `${entry.name}: invalid provenance ${provenance} for ${fieldPath}`,
      );
      if (provenance === "third_party") {
        declaredThirdParty.push(fieldPath);
      }
    }

    if (entry.kind === "untrusted_read") {
      assertEquals(
        declaredThirdParty.length > 0,
        true,
        `${entry.name}: untrusted_read tool must declare at least one third_party field`,
      );
    } else {
      const legacyExpected = [...(PHASE0_LEGACY_THIRD_PARTY_FIELDS[entry.name] ?? [])].sort();
      assertEquals(
        declaredThirdParty.sort(),
        legacyExpected,
        `${entry.name} (${entry.kind}): third_party fields mismatch`,
      );
    }
  }

  for (const toolName of Object.keys(PHASE0_LEGACY_THIRD_PARTY_FIELDS)) {
    assertEquals(
      Object.hasOwn(TOOL_REGISTRY, toolName),
      true,
      `Unknown tool in PHASE0_LEGACY_THIRD_PARTY_FIELDS: ${toolName}`,
    );
  }
});

Deno.test("create_post conditionalScopes matches argumentScopes across all tools", () => {
  assertEquals(TOOL_REGISTRY.create_post.conditionalScopes, [
    { scope: "webhooks:manage", when: "webhook_url" },
  ]);

  for (const name of REGISTERED_TOOL_NAMES) {
    if (name === "create_post") {
      assertEquals(argumentScopes(name, { webhook_url: "https://example.com/hook" }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: "   " }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: ["https://example.com"] }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: { url: "x" } }), ["webhooks:manage"]);
      assertEquals(argumentScopes(name, { webhook_url: "" }), []);
      assertEquals(argumentScopes(name, { webhook_url: null }), []);
      assertEquals(argumentScopes(name, { webhook_url: false }), []);
      assertEquals(argumentScopes(name, { webhook_url: 0 }), []);
      assertEquals(argumentScopes(name, {}), []);
      assertEquals(argumentScopes(name, null), []);
    } else {
      assertEquals(argumentScopes(name, { webhook_url: "https://example.com/hook" }), [], name);
    }
  }
});

Deno.test("delete_post deletePlatforms matches REMOTE_DELETE_PLATFORMS and excludes Instagram/TikTok", () => {
  const registeredDelete: readonly string[] = TOOL_REGISTRY.delete_post.deletePlatforms ?? [];
  assertEquals(registeredDelete.length > 0, true);
  assertEquals([...registeredDelete].sort(), [...REMOTE_DELETE_PLATFORMS].sort());
  assertEquals(registeredDelete.includes("instagram"), false);
  assertEquals(registeredDelete.includes("tiktok"), false);

  const publishable = new Set<string>(TOOL_REGISTRY.delete_post.platforms);
  for (const platform of registeredDelete) {
    assertEquals(publishable.has(platform), true, platform);
  }
});

interface BackendErrorCodesSnapshot {
  generatedBy: string;
  byFile: Record<string, string[]>;
}

const GATEWAY_ERROR_CODES = new Set([
  "UNAUTHORIZED",
  "SCOPE_NOT_GRANTED",
  "INVALID_PARAMS",
  "RATE_LIMIT_EXCEEDED",
  "RATE_LIMIT_UNAVAILABLE",
]);

const TOOL_BACKEND_FILES: Readonly<Record<keyof typeof TOOL_REGISTRY, readonly string[]>> = {
  list_accounts: ["supabase/functions/n8n-api/index.ts"],
  list_posts: ["supabase/functions/n8n-api/index.ts"],
  get_post: ["supabase/functions/n8n-api/index.ts"],
  create_post: [
    "supabase/functions/n8n-api/index.ts",
    "supabase/functions/_shared/mediaQuotaError.ts",
  ],
  upload_media: [
    "supabase/functions/n8n-api/index.ts",
    "supabase/functions/_shared/mediaQuotaError.ts",
  ],
  list_webhooks: ["supabase/functions/n8n-api/index.ts"],
  register_webhook: ["supabase/functions/n8n-api/index.ts"],
  delete_webhook: ["supabase/functions/n8n-api/index.ts"],
  list_comments: ["supabase/functions/n8n-api/serviceProxy.ts"],
  list_messages: ["supabase/functions/n8n-api/serviceProxy.ts"],
  get_post_analytics: ["supabase/functions/n8n-api/serviceProxy.ts"],
  get_account_analytics: ["supabase/functions/n8n-api/serviceProxy.ts"],
  trigger_analytics_sync: ["supabase/functions/n8n-api/serviceProxy.ts"],
  list_competitors: ["supabase/functions/n8n-api/serviceProxy.ts"],
  track_competitor: ["supabase/functions/n8n-api/serviceProxy.ts"],
  untrack_competitor: ["supabase/functions/n8n-api/serviceProxy.ts"],
  get_competitor_report: ["supabase/functions/n8n-api/serviceProxy.ts"],
  analyze_brand: ["supabase/functions/n8n-api/serviceProxy.ts"],
  generate_caption: ["supabase/functions/n8n-api/serviceProxy.ts"],
  generate_hashtags: ["supabase/functions/n8n-api/serviceProxy.ts"],
  generate_image: [
    "supabase/functions/n8n-api/serviceProxy.ts",
    "supabase/functions/_shared/mediaQuotaError.ts",
  ],
  reply_to_comment: ["supabase/functions/n8n-api/index.ts"],
  hide_comment: [
    "supabase/functions/mcp/confirmGate.ts",
    "supabase/functions/n8n-api/index.ts",
  ],
  delete_comment: [
    "supabase/functions/mcp/confirmGate.ts",
    "supabase/functions/n8n-api/index.ts",
  ],
  reply_to_message: [
    "supabase/functions/mcp/index.ts",
    "supabase/functions/n8n-api/index.ts",
    "supabase/functions/n8n-api/optOutGate.ts",
  ],
  get_media: ["supabase/functions/n8n-api/index.ts"],
  cancel_scheduled_post: [
    "supabase/functions/mcp/confirmGate.ts",
    "supabase/functions/n8n-api/postActions.ts",
  ],
  reschedule_post: ["supabase/functions/n8n-api/postActions.ts"],
  retry_failed_post: [
    "supabase/functions/mcp/confirmGate.ts",
    "supabase/functions/n8n-api/postActions.ts",
  ],
  delete_post: [
    "supabase/functions/mcp/confirmGate.ts",
    "supabase/functions/n8n-api/postActions.ts",
  ],
  check_account_health: ["supabase/functions/n8n-api/postActions.ts"],
  suggest_best_times: ["supabase/functions/n8n-api/postActions.ts"],
};

Deno.test("documented errorCodes match per-route backend snapshot without CI permission skip", async () => {
  const deleteCodes: readonly string[] = TOOL_REGISTRY.delete_post.errorCodes;
  assertEquals(deleteCodes.includes(MEDIA_QUOTA_CODE), false);
  for (const quotaTool of ["create_post", "upload_media", "generate_image"] as const) {
    const quotaCodes: readonly string[] = TOOL_REGISTRY[quotaTool].errorCodes;
    assertEquals(quotaCodes.includes(MEDIA_QUOTA_CODE), true, quotaTool);
    assertEquals(quotaCodes.includes("DAILY_MEDIA_QUOTA_EXCEEDED"), false, quotaTool);
  }

  for (const lockTool of ["delete_post", "cancel_scheduled_post", "reschedule_post"] as const) {
    const lockCodes: readonly string[] = TOOL_REGISTRY[lockTool].errorCodes;
    assertEquals(lockCodes.includes("POST_LOCKED"), true, lockTool);
    assertEquals(lockCodes.includes("TIKTOK_REVIEW_POST_LOCKED"), false, lockTool);
  }

  const snapshot: BackendErrorCodesSnapshot = JSON.parse(
    await readSnapshot("backendErrorCodes.json"),
  );

  // Confirm the gateway error codes themselves exist in confirmGate.ts and n8n-api/index.ts.
  const gatewayPool = new Set([
    ...(snapshot.byFile["supabase/functions/mcp/confirmGate.ts"] ?? []),
    ...(snapshot.byFile["supabase/functions/n8n-api/index.ts"] ?? []),
  ]);
  for (const code of GATEWAY_ERROR_CODES) {
    assertEquals(gatewayPool.has(code), true, `Gateway snapshot missing ${code}`);
  }

  // Always verify every tool's documented errorCodes against its own backend modules in CI.
  for (const entry of Object.values(TOOL_REGISTRY)) {
    const allowed = new Set<string>(GATEWAY_ERROR_CODES);
    for (const relPath of TOOL_BACKEND_FILES[entry.name]) {
      for (const code of snapshot.byFile[relPath] ?? []) {
        allowed.add(code);
      }
    }
    for (const code of entry.errorCodes) {
      assertEquals(
        allowed.has(code),
        true,
        `${entry.name}: errorCode '${code}' not found in backendErrorCodes.json for ${TOOL_BACKEND_FILES[entry.name].join(", ")}`,
      );
    }
  }

  // Always check MCP-local snapshot entries live (permitted under CI `--allow-read=supabase/functions/mcp`).
  for (const mcpRel of ["supabase/functions/mcp/confirmGate.ts", "supabase/functions/mcp/index.ts"] as const) {
    const localName = mcpRel.replace("supabase/functions/mcp/", "./");
    const live = extractErrorLiterals(await Deno.readTextFile(new URL(localName, import.meta.url)));
    assertEquals(snapshot.byFile[mcpRel], live, `backendErrorCodes.json drift for ${mcpRel}`);
  }

  // When full repo read is granted locally, verify backend files match the committed snapshot too.
  const repoRootUrl = new URL("../../../", import.meta.url);
  if (Deno.permissions.querySync({ name: "read", path: new URL("../n8n-api/", import.meta.url) }).state === "granted") {
    for (const [relPath, expectedCodes] of Object.entries(snapshot.byFile)) {
      const liveCodes = extractErrorLiterals(await Deno.readTextFile(new URL(relPath, repoRootUrl)));
      assertEquals(expectedCodes, liveCodes, `backendErrorCodes.json drift for ${relPath}; re-run node scripts/mcp-backend-error-codes.mjs`);
    }
  }
});

let cachedIndexModule: typeof import("./index.ts") | null = null;
async function loadMcpIndexModule(): Promise<typeof import("./index.ts")> {
  if (cachedIndexModule) return cachedIndexModule;
  const originalServe = Deno.serve;
  const originalEnvGet = Deno.env.get;
  (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) => {
    if (key === "SUPABASE_URL") return "http://127.0.0.1:54321";
    if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-role";
    return undefined;
  };
  Deno.serve = ((_handler: (req: Request) => Response | Promise<Response>) => {
    return {} as Deno.HttpServer;
  }) as typeof Deno.serve;
  try {
    cachedIndexModule = await import("./index.ts");
    return cachedIndexModule;
  } finally {
    Deno.serve = originalServe;
    (Deno.env as { get: typeof originalEnvGet }).get = originalEnvGet;
  }
}

Deno.test("createMcpApp validates SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY eagerly when no admin is injected", async () => {
  const { createMcpApp } = await loadMcpIndexModule();
  const originalEnvGet = Deno.env.get;

  try {
    (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) =>
      key === "SUPABASE_SERVICE_ROLE_KEY" ? "test-service-role" : undefined;
    assertThrows(() => createMcpApp(), Error, "supabaseUrl is required");

    (Deno.env as { get: (key: string) => string | undefined }).get = (key: string) =>
      key === "SUPABASE_URL" ? "http://127.0.0.1:54321" : undefined;
    assertThrows(() => createMcpApp(), Error, "supabaseKey is required");
  } finally {
    (Deno.env as { get: typeof originalEnvGet }).get = originalEnvGet;
  }
});

Deno.test("tools/list output through StreamableHttpTransport is byte-identical to pre-refactor fixtures for all three endpoints", async () => {
  const { createMcpApp } = await loadMcpIndexModule();

  const fakeAdmin = {
    from: (table: string) => {
      assertEquals(table, "profiles");
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: "00000000-0000-0000-0000-000000000001" },
              error: null,
            }),
          }),
        }),
      };
    },
  } as unknown as McpAdminClient;

  const app = createMcpApp({
    admin: fakeAdmin,
    supabaseUrl: "http://127.0.0.1:54321",
    apiOrigin: "https://api.postora.cloud",
    appOrigin: "https://postora.cloud",
  });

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

    const res = await app.fetch(req);
    assertEquals(res.status, 200, `${path} returned ${res.status}`);
    const actualBody = await res.text();
    const expectedBody = await readSnapshot(`tools-list.${mode}.json`);
    assertEquals(actualBody, expectedBody, `tools/list byte mismatch for ${path}`);
  }
});
