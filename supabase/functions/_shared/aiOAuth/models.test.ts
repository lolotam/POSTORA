import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CODEX_CLIENT_VERSION,
  fallbackOAuthModels,
  listLiveOAuthModels,
  MINIMAX_FALLBACK_MODELS,
  resolveOAuthModelTemplate,
  ZAI_FALLBACK_MODELS,
} from "./models.ts";

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

Deno.test("listLiveOAuthModels sends Codex originator, client_version, and ChatGPT-Account-ID and sorts hidden models last", async () => {
  let capturedUrl = "";
  let capturedHeaders = new Headers();
  const token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_42" } });

  const result = await listLiveOAuthModels(
    "openai-codex",
    token,
    async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      return Response.json({
        models: [
          { slug: "hidden-exp", display_name: "Hidden", visibility: "hide", priority: 1 },
          { slug: "gpt-5.4-codex", display_name: "GPT-5.4 Codex", visibility: "list", priority: 2, context_window: 272000 },
          { slug: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", visibility: "list", priority: 1 },
        ],
      });
    },
  );

  assertEquals(capturedUrl, `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`);
  assertEquals(capturedHeaders.get("originator"), "codex_cli_rs");
  assertEquals(capturedHeaders.get("chatgpt-account-id"), "acct_42");
  assertEquals(capturedHeaders.get("authorization"), `Bearer ${token}`);
  assertEquals(result.source, "live");
  assertEquals(result.error, null);
  assertEquals(result.models.map((m) => m.id), ["gpt-5.3-codex", "gpt-5.4-codex", "hidden-exp"]);
  assertEquals(result.models[1].contextWindow, 272000);
});

Deno.test("listLiveOAuthModels sends Claude Code headers and Bearer token", async () => {
  let capturedHeaders = new Headers();
  const result = await listLiveOAuthModels(
    "anthropic",
    "sk-ant-oat-secret",
    async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return Response.json({
        data: [
          { id: "claude-opus-4-6", display_name: "Claude Opus 4.6" },
          { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
        ],
      });
    },
  );

  assertEquals(capturedHeaders.get("authorization"), "Bearer sk-ant-oat-secret");
  assertEquals(capturedHeaders.get("anthropic-version"), "2023-06-01");
  assertEquals(capturedHeaders.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20");
  assertEquals(capturedHeaders.get("x-app"), "cli");
  assertEquals(result.models.map((m) => m.id), ["claude-opus-4-6", "claude-sonnet-4-6"]);
});

Deno.test("listLiveOAuthModels queries Kimi coding models and filters non-chat models", async () => {
  const result = await listLiveOAuthModels(
    "kimi-coding",
    "kimi-tok",
    async (input) => {
      assertEquals(String(input), "https://api.kimi.ai/coding/v1/models");
      return Response.json({
        data: [
          { id: "kimi-for-coding", type: "chat" },
          { id: "kimi-k2-embed", type: "embedding" },
          { id: "jev-judge", type: "evaluation" },
        ],
      });
    },
  );
  assertEquals(result.models.map((m) => m.id), ["kimi-for-coding"]);
});

Deno.test("MiniMax and Z.ai fall back to curated models cleanly when /models rejects", async () => {
  const mm = await listLiveOAuthModels("minimax-code", "mm-tok", async () => new Response("no", { status: 404 }));
  assertEquals(mm.source, "fallback");
  assertEquals(mm.error, null);
  assertEquals(mm.models.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id));

  const zai = await listLiveOAuthModels("zai-coding", "zai-tok", async () => new Response("no", { status: 404 }));
  assertEquals(zai.source, "fallback");
  assertEquals(zai.error, null);
  assertEquals(zai.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
});

Deno.test("live listing failure redacts token and does not throw", async () => {
  const token = "super-secret-oauth-tok";
  const res = await listLiveOAuthModels(
    "anthropic",
    token,
    async () => new Response(`rejected token ${token}`, { status: 401 }),
  );
  assertEquals(res.models, []);
  assert(res.error !== null && res.error.includes("401"));
  assert(!res.error?.includes(token));
});

Deno.test("resolveOAuthModelTemplate builds valid templates for unseen live models across all providers", () => {
  const codex = resolveOAuthModelTemplate("openai-codex", "gpt-5.4-codex-live");
  assertEquals(codex.id, "gpt-5.4-codex-live");
  assertEquals(codex.api, "openai-codex-responses");

  const claude = resolveOAuthModelTemplate("anthropic", "claude-future-9");
  assertEquals(claude.id, "claude-future-9");
  assertEquals(claude.api, "anthropic-messages");

  const kimi = resolveOAuthModelTemplate("kimi-coding", "kimi-for-coding");
  assertEquals(kimi.baseUrl, "https://api.kimi.ai/coding/v1");

  assertEquals(fallbackOAuthModels("zai-coding").length, ZAI_FALLBACK_MODELS.length);
});
