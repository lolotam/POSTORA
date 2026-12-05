import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { stub } from "https://deno.land/std@0.208.0/testing/mock.ts";
import { FakeTime } from "https://deno.land/std@0.208.0/testing/time.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { callChatCompletion } from "./ai-fallback.ts";
import type { AiRoutingAdmin } from "./ai-user-routing.ts";
import { defaultPiCallDeps } from "./aiOAuth/piCall.ts";
import { runTriage, selectConnectorTools, type TriageTier } from "./agentTriage.ts";

const tier: TriageTier = { provider: "claude", model: "claude-sonnet-4-5", authMethod: "oauth", kind: "chat" };
const input = { message: "price please", history: [], connectors: [{ name: "catalogue", description: "Prices" }], askHandoff: true };

for (const status of [401, 424]) {
  Deno.test(`real API dispatcher empty-body HTTP ${status} remains visible in triage errors`, async () => {
    const selected: TriageTier = { provider: `unconfigured-${status}`, model: "triage-chat", kind: "chat" };
    const apiKey = crypto.randomUUID();
    const admin = createClient("https://database.example.test", crypto.randomUUID(), { global: { fetch: async (url) => {
      const table = new URL(String(url)).pathname.split("/").at(-1);
      return Response.json(table === "provider_api_keys" && status === 424 ? { api_key: apiKey } : null);
    } } });
    const run = await runTriage([selected], input, () => { throw new Error("chat keys belong to dispatcher"); }, 1000, fetch, Date.now,
      (active, body, timeoutMs, signal) => callChatCompletion(admin as unknown as AiRoutingAdmin, active, body, timeoutMs, signal), true);
    assertEquals(run.outcome, null);
    assertEquals(run.errors, [{ model: `${selected.provider}/${selected.model}`, error: `HTTP ${status}` }]);
  });
}

for (const scenario of ["valid JSON", "invalid JSON", "master off", "reauth"] as const) {
  Deno.test(`Triage through real subscription dispatcher: ${scenario}`, async () => {
    const reads: string[] = [];
    let inferred = false;
    const admin = createClient("https://database.example.test", crypto.randomUUID(), { global: { fetch: (url) => {
      const path = new URL(String(url)).pathname.split("/").at(-1)!;
      reads.push(path);
      const data = path === "system_settings" ? { value: scenario !== "master off" } : path === "ai_providers" ? { is_active: true } :
        path === "get_ai_oauth_credentials" ? { status: scenario === "reauth" ? "reauth_required" : "connected",
          access: crypto.randomUUID(), refresh: crypto.randomUUID(), expires: Date.now() + 3_600_000 } : null;
      return Promise.resolve(Response.json(data));
    } } });
    const run = await runTriage([tier], input, () => { throw new Error("OAuth must never resolve an API key"); }, 1500,
      fetch, Date.now, (selected, body, timeoutMs, signal) => callChatCompletion(admin as unknown as AiRoutingAdmin, selected, body,
        timeoutMs, signal, {
        pi: { ...defaultPiCallDeps(), complete: async (_model, context, options) => {
          inferred = true;
          assertEquals(options.maxTokens, 200);
          assertEquals((context as Record<string, unknown>).tools, undefined);
          return { content: [{ type: "text", text: scenario === "invalid JSON" ? "not JSON" : '{"smalltalk":0.01,"needs_knowledge":0.95}' }], stopReason: "stop" };
        } },
      }), true);
    assertEquals(reads.includes("provider_api_keys"), false);
    assertEquals(inferred, scenario === "valid JSON" || scenario === "invalid JSON");
    if (scenario === "valid JSON") assertEquals(run.outcome?.plan, { skipKnowledge: false, smalltalk: false, handoff: false, connectors: "all" });
    else {
      assertEquals(run.outcome, null);
      assertEquals(run.errors[0].error, scenario === "master off" ? "oauth_disabled" : scenario === "reauth" ? "reauth_required" : "unparseable answer");
      assertEquals(selectConnectorTools(input.connectors, null), input.connectors);
    }
  });
}

Deno.test("Triage through real subscription dispatcher: stalled credential", async () => {
  const time = new FakeTime();
  // Route AbortSignal.timeout through FakeTime's setTimeout so zero wall-clock timers run.
  const timeoutStub = stub(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("The signal timed out.", "TimeoutError")), ms);
    return controller.signal;
  });
  try {
    const reads: string[] = [];
    let inferred = false;
    let credentialSignal: AbortSignal | null | undefined;
    let credentialAborted = false;
    let markCredentialStarted!: () => void;
    const credentialStarted = new Promise<void>((resolve) => {
      markCredentialStarted = resolve;
    });
    const admin = createClient("https://database.example.test", crypto.randomUUID(), { global: { fetch: (url, init) => {
      const path = new URL(String(url)).pathname.split("/").at(-1)!;
      reads.push(path);
      if (path === "get_ai_oauth_credentials") {
        credentialSignal = init?.signal;
        markCredentialStarted();
        return new Promise((_resolve, reject) => {
          const abort = () => {
            credentialAborted = true;
            reject(new DOMException("private credential data", "AbortError"));
          };
          if (init?.signal?.aborted) abort();
          else init?.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      const data = path === "system_settings" ? { value: true } : path === "ai_providers" ? { is_active: true } : null;
      return Promise.resolve(Response.json(data));
    } } });
    let settled = false;
    const runPromise = runTriage([tier], input, () => { throw new Error("OAuth must never resolve an API key"); }, 1500,
      fetch, Date.now, (selected, body, _timeoutMs, signal) => callChatCompletion(admin as unknown as AiRoutingAdmin, selected, body,
        // Keep callOAuthTier's credential-refresh timeout well past the triage budget
        // so only the triage deadline aborts the stalled read (issue #657).
        60_000, signal, {
        pi: { ...defaultPiCallDeps(), complete: async () => {
          inferred = true;
          return { content: [{ type: "text", text: '{"smalltalk":0.01,"needs_knowledge":0.95}' }], stopReason: "stop" };
        } },
      }), true).finally(() => {
        settled = true;
      });
    await Promise.race([
      credentialStarted,
      runPromise.then(() => {
        throw new Error("triage settled before credential read started");
      }),
    ]);
    assert(credentialSignal instanceof AbortSignal, "credential RPC must receive an AbortSignal");
    assertEquals(credentialSignal.aborted, false);
    assertEquals(credentialAborted, false);
    assertEquals(settled, false);

    time.tick(1499);
    await Promise.resolve();
    assertEquals(settled, false);
    assertEquals(credentialSignal.aborted, false);

    time.tick(1);
    const run = await runPromise;
    assertEquals(settled, true);
    assertEquals(credentialSignal.aborted, true);
    assertEquals(credentialAborted, true);
    assertEquals(reads.includes("provider_api_keys"), false);
    assertEquals(inferred, false);
    assertEquals(run.outcome, null);
    assertEquals(run.errors, [{ model: `${tier.provider}/${tier.model}`, error: "triage_deadline_exceeded" }]);
    assertEquals(selectConnectorTools(input.connectors, null), input.connectors);
  } finally {
    timeoutStub.restore();
    time.restore();
  }
});
