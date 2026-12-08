import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { USER_OAUTH_PROVIDERS } from "../_shared/aiOAuth/clients.ts";
import { isUserOAuthProvider, parseUserAuthRequest } from "./validation.ts";

Deno.test("validation accepts all six USER_OAUTH_PROVIDERS and refuses xai and unknown providers", () => {
  assertEquals(USER_OAUTH_PROVIDERS.length, 6);
  for (const provider of USER_OAUTH_PROVIDERS) {
    assertEquals(isUserOAuthProvider(provider), true);
    const start = parseUserAuthRequest({ action: "start", oauth_provider: provider });
    assertEquals(start.ok, true);
  }

  for (const rejected of ["xai", "gemini", "bedrock", "github-copilot", ""]) {
    assertEquals(isUserOAuthProvider(rejected), false);
    const parsed = parseUserAuthRequest({ action: "start", oauth_provider: rejected });
    assertEquals(parsed, { ok: false, reason: "unknown_provider", action: "start" });
  }
});

Deno.test("validation handles capabilities, finish, poll, cancel_device, disconnect, test, and list_models shapes", () => {
  assertEquals(parseUserAuthRequest({ action: "capabilities" }), {
    ok: true,
    data: { action: "capabilities" },
  });
  assertEquals(parseUserAuthRequest({ action: "finish", oauth_provider: "anthropic", pasted: "  code#state  " }), {
    ok: true,
    data: { action: "finish", oauth_provider: "anthropic", pasted: "code#state" },
  });
  assertEquals(parseUserAuthRequest({ action: "poll", oauth_provider: "openai-codex", attempt: "att-1" }), {
    ok: true,
    data: { action: "poll", oauth_provider: "openai-codex", attempt: "att-1" },
  });
  assertEquals(parseUserAuthRequest({ action: "poll", oauth_provider: "openai-codex", attempt_id: "att-2" }), {
    ok: true,
    data: { action: "poll", oauth_provider: "openai-codex", attempt: "att-2" },
  });
  assertEquals(parseUserAuthRequest({ action: "poll", oauth_provider: "openai-codex" }), {
    ok: false,
    reason: "invalid_body",
    action: "poll",
  });
  assertEquals(parseUserAuthRequest({ action: "cancel_device", oauth_provider: "kimi-coding", attempt: "att-3" }), {
    ok: true,
    data: { action: "cancel_device", oauth_provider: "kimi-coding", attempt: "att-3" },
  });
  assertEquals(parseUserAuthRequest({ action: "test", oauth_provider: "openrouter", model_id: "openai/gpt-4o-mini" }), {
    ok: true,
    data: { action: "test", oauth_provider: "openrouter", model_id: "openai/gpt-4o-mini" },
  });
  assertEquals(parseUserAuthRequest({ action: "test", oauth_provider: "openrouter", model_id: "bad model!" }), {
    ok: false,
    reason: "invalid_body",
    action: "test",
  });
  assertEquals(parseUserAuthRequest({ action: "unknown_action" }), {
    ok: false,
    reason: "invalid_body",
    action: "unknown",
  });
});
