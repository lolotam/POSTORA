import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError } from "./errors.ts";
import { refreshKimiCredentials, refreshMiniMaxCredentials, mintZaiProjectToken } from "./deviceClients.ts";
import { callPiOAuth, defaultPiCallDeps } from "./piCall.ts";

Deno.test("Kimi and MiniMax refresh preserves rotated tokens and maps 401/invalid_grant to reauth_required", async () => {
  const now = 1_700_000_000_000;
  const kimi = await refreshKimiCredentials(
    async () => Response.json({ access_token: "k-new", refresh_token: "k-ref-2", expires_in: 3600 }),
    "k-ref-1",
    now,
  );
  assertEquals(kimi.credentials.access, "k-new");
  assertEquals(kimi.credentials.refresh, "k-ref-2");

  const kimiRevoked = await assertRejects(
    () =>
      refreshKimiCredentials(
        async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
        "k-ref-1",
        now,
      ),
    AiOAuthError,
  );
  assertEquals(kimiRevoked.code, "reauth_required");

  const mm = await refreshMiniMaxCredentials(
    async () =>
      Response.json({
        status: "success",
        access_token: "mm-new",
        expired_in: now + 3_600_000,
      }),
    "mm-ref-keep",
    now,
  );
  assertEquals(mm.credentials.access, "mm-new");
  assertEquals(mm.credentials.refresh, "mm-ref-keep");
});

Deno.test("Z.ai refresh reuses saved location to mint a fresh project access token", async () => {
  const now = 1_700_000_000_000;
  const calledPaths: string[] = [];
  const minted = await mintZaiProjectToken(
    async (input) => {
      const path = new URL(String(input)).pathname;
      calledPaths.push(path);
      if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "biz-2" } });
      if (path.endsWith("/access_tokens")) {
        return Response.json({
          data: {
            enable: true,
            tokenType: "Bearer",
            accessToken: "zai-proj-2",
            expiresAt: Math.floor((now + 3_600_000) / 1000),
            expiresIn: 3600,
          },
        });
      }
      throw new Error(`unexpected ${path}`);
    },
    "z-oauth-refresh",
    now,
    {
      location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" },
      errorCode: "refresh_failed",
    },
  );
  assertEquals(calledPaths, [
    "/api/auth/z/login",
    "/api/biz/v1/organization/o1/projects/p1/api_keys/k1/access_tokens",
  ]);
  assertEquals(minted.credentials.access, "zai-proj-2");
  assertEquals(minted.credentials.refresh, "z-oauth-refresh");
});

Deno.test("callPiOAuth routes Kimi, MiniMax, and Z.ai through coding endpoints and strips think blocks", async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    requests.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body,
    });
    if (url.includes("minimax.io")) {
      return Response.json({
        choices: [{ message: { content: "<think>internal</think>Final answer" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      });
    }
    return Response.json({
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    });
  };

  try {
    const deps = defaultPiCallDeps();
    const mmRes = await callPiOAuth(deps, "minimax-code", "MiniMax-M3.1-Flash", { messages: [{ role: "user", content: "hi" }] }, "mm-tok", 2000);
    assertEquals(mmRes.status, 200);
    assertEquals((await mmRes.json()).choices[0].message.content, "Final answer");

    const kimiRes = await callPiOAuth(deps, "kimi-coding", "kimi-for-coding", { messages: [{ role: "user", content: "hi" }] }, "kimi-tok", 2000);
    assertEquals(kimiRes.status, 200);

    const zaiRes = await callPiOAuth(deps, "zai-coding", "glm-4.7", { messages: [{ role: "user", content: "hi" }] }, "zai-tok", 2000);
    assertEquals(zaiRes.status, 200);

    assertEquals(requests[0].url, "https://api.minimax.io/v1/chat/completions");
    assertEquals(requests[0].body.reasoning_split, true);
    assertEquals(requests[1].url, "https://api.kimi.ai/coding/v1/chat/completions");
    assertEquals(requests[2].url, "https://api.z.ai/api/coding/paas/v4/chat/completions");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("callPiOAuth preserves sanitized upstream status and code on OpenAI-compatible HTTP failures", async () => {
  const original = globalThis.fetch;
  const secret = "kimi-secret-xyz";
  globalThis.fetch = async () =>
    Response.json(
      { error: { code: "rate_limit_exceeded", message: `quota hit for ${secret}` } },
      { status: 429 },
    );
  try {
    const res = await callPiOAuth(
      defaultPiCallDeps(),
      "kimi-coding",
      "kimi-for-coding",
      { messages: [{ role: "user", content: "hi" }] },
      secret,
      2000,
    );
    assertEquals(res.status, 429);
    const body = await res.json();
    assertEquals(body.error.code, "rate_limit_exceeded");
    assertEquals(body.error.status, 429);
    assert(body.error.message.includes("quota hit"));
    assert(!JSON.stringify(body).includes(secret));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Codex inference rewrites originator header to codex_cli_rs while preserving existing fetch contracts", async () => {
  const original = globalThis.fetch;
  let capturedOriginator: string | null = null;
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const token = `${encode({ alg: "none" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_1" } })}.sig`;

  globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    capturedOriginator = headers.get("originator");
    const msg = { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "OK" }], status: "completed" };
    const events = [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", item: { ...msg, content: [] } },
      { type: "response.content_part.added", part: { type: "output_text", text: "" } },
      { type: "response.output_text.delta", delta: "OK" },
      { type: "response.output_item.done", item: msg },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  try {
    const res = await callPiOAuth(
      defaultPiCallDeps(),
      "openai-codex",
      "gpt-5.4-codex",
      { messages: [{ role: "user", content: "hi" }] },
      token,
      2000,
    );
    assertEquals(res.status, 200);
    assertEquals(capturedOriginator, "codex_cli_rs");
  } finally {
    globalThis.fetch = original;
  }
});
