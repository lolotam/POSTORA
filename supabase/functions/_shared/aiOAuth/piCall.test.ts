import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { callCodingPlanBearer, callPiOAuth, CODING_PLAN_ENDPOINTS, defaultPiCallDeps, extractStreamErrorInfo, sanitizeHttpStatus, type PiCallDeps } from "./piCall.ts";
import { OAuthContinuation, type TranscriptMessage } from "./toolTranscript.ts";

interface Captured {
  model: unknown;
  context: {
    systemPrompt?: string;
    messages: Array<Record<string, unknown>>;
  };
  options: { apiKey: string; signal: AbortSignal; temperature?: number; maxTokens?: number };
}

/** Stub deps that capture what callPiOAuth builds and returns a canned assistant. */
function captureDeps(assistantOverride?: Record<string, unknown>): { deps: PiCallDeps; captured: Captured } {
  const captured: Captured = {
    model: undefined,
    context: { messages: [] },
    options: { apiKey: "", signal: new AbortController().signal },
  };
  const deps: PiCallDeps = {
    getModel: (provider, modelId) => ({ provider, id: modelId }),
    complete: async (model, context, options) => {
      captured.model = model;
      captured.context = context as Captured["context"];
      captured.options = options;
      return {
        content: [{ type: "text", text: "hi" }],
        stopReason: "stop",
        usage: { input: 11, output: 7, totalTokens: 18 },
        ...assistantOverride,
      } as never;
    },
  };
  return { deps, captured };
}

const BODY = {
  messages: [
    { role: "system", content: "S" },
    { role: "user", content: "U1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "U2" },
  ],
  temperature: 0.4,
  max_tokens: 128,
};

Deno.test("maps system and chat turns into pi context", async () => {
  const { deps, captured } = captureDeps();

  await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 1000);

  assertEquals(captured.context.systemPrompt, "S");
  assertEquals(captured.context.messages.length, 3);

  const user1 = captured.context.messages[0];
  assertEquals(user1.role, "user");
  assertEquals(user1.content, "U1");
  assertEquals(typeof user1.timestamp, "number");

  const assistant = captured.context.messages[1];
  assertEquals(assistant.role, "assistant");
  assertEquals(assistant.content, [{ type: "text", text: "A1" }]);
  assertEquals(assistant.stopReason, "stop");
  assertEquals((assistant.usage as Record<string, number>).input, 0);
  assertEquals((assistant.usage as Record<string, number>).totalTokens, 0);

  const user2 = captured.context.messages[2];
  assertEquals(user2.role, "user");
  assertEquals(user2.content, "U2");

  assertEquals((captured.model as Record<string, string>).id, "claude-sonnet-4-5");
});

Deno.test("multiple system messages join with a blank line", async () => {
  const { deps, captured } = captureDeps();
  await callPiOAuth(
    deps,
    "anthropic",
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "system", content: "first" },
        { role: "system", content: "second" },
        { role: "user", content: "go" },
      ],
    },
    "key-1",
    1000,
  );
  assertEquals(captured.context.systemPrompt, "first\n\nsecond");
  assertEquals(captured.context.messages.length, 1);
});

Deno.test("array-form OpenAI content parts join into text", async () => {
  const { deps, captured } = captureDeps();
  await callPiOAuth(
    deps,
    "anthropic",
    "claude-sonnet-4-5",
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "part one" }, { type: "text", text: " part two" }],
        },
      ],
    },
    "key-1",
    1000,
  );
  assertEquals(captured.context.messages[0].content, "part one part two");
});

Deno.test("returns OpenAI-shaped response", async () => {
  const { deps } = captureDeps();

  const response = await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 1000);
  assertEquals(response.status, 200);
  const json = await response.json();
  assertEquals(json.choices[0].message.role, "assistant");
  assertEquals(json.choices[0].message.content, "hi");
  assertEquals(json.usage.prompt_tokens, 11);
  assertEquals(json.usage.completion_tokens, 7);
  assertEquals(json.usage.total_tokens, 18);
});

Deno.test("body with tools returns 422 without calling complete", async () => {
  const { deps, captured } = captureDeps();
  let completeCalls = 0;
  const guardedDeps: PiCallDeps = {
    getModel: deps.getModel,
    complete: async (...args) => {
      completeCalls++;
      return deps.complete(...args);
    },
  };

  const response = await callPiOAuth(
    guardedDeps,
    "anthropic",
    "claude-sonnet-4-5",
    { ...BODY, tools: [{ type: "function", function: { name: "x" } }] },
    "key-1",
    1000,
  );

  assertEquals(response.status, 422);
  assertEquals((await response.json()).error.code, "tools_unsupported");
  assertEquals(completeCalls, 0);
  assertEquals(captured.model, undefined);
});

Deno.test("unknown model returns 424 without calling complete", async () => {
  let completeCalls = 0;
  const deps: PiCallDeps = {
    getModel: () => undefined,
    complete: async () => {
      completeCalls++;
      throw new Error("must not be called");
    },
  };

  const response = await callPiOAuth(deps, "anthropic", "not-a-model", BODY, "key-1", 1000);
  assertEquals(response.status, 424);
  assertEquals(completeCalls, 0);
});

Deno.test("stopReason error returns 502 with redacted error text", async () => {
  const { deps } = captureDeps({ stopReason: "error", errorMessage: "provider exploded with key sk-ant-secret-1" });

  const response = await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "sk-ant-secret-1", 1000);
  assertEquals(response.status, 502);
  const body = await response.text();
  assert(!body.includes("sk-ant-secret-1"), "the api key must never appear in the response body");
  assert(body.includes("[REDACTED]"));
});

Deno.test("thrown provider error returns 502 and never throws", async () => {
  const deps: PiCallDeps = {
    getModel: () => ({ id: "m" }),
    complete: async () => {
      throw new Error("network down with key sk-ant-secret-2");
    },
  };
  const response = await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "sk-ant-secret-2", 1000);
  assertEquals(response.status, 502);
  const body = await response.text();
  assert(!body.includes("sk-ant-secret-2"));
});

Deno.test("timeout error returns 504", async () => {
  const deps: PiCallDeps = {
    getModel: () => ({ id: "m" }),
    complete: async (_model, _context, options) => {
      const timeout = new Error("The operation was aborted due to timeout") as Error & { name: string };
      timeout.name = "TimeoutError";
      void options.signal;
      throw timeout;
    },
  };
  const response = await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 5);
  assertEquals(response.status, 504);
});

Deno.test("passes temperature and the output cap as temperature/maxTokens", async () => {
  const { deps, captured } = captureDeps();
  await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 1000);
  assertEquals(captured.options.temperature, 0.4);
  assertEquals(captured.options.maxTokens, 128);
  assertEquals(captured.options.apiKey, "key-1");
  assert(captured.options.signal instanceof AbortSignal);
});

Deno.test("max_completion_tokens is honoured as the output cap", async () => {
  const { deps, captured } = captureDeps();
  const { max_tokens: _dropped, ...rest } = BODY;
  await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", { ...rest, max_completion_tokens: 64 }, "key-1", 1000);
  assertEquals(captured.options.maxTokens, 64);
});

Deno.test("a Codex request with an output cap is refused, since pi-ai cannot enforce it", async () => {
  const { deps, captured } = captureDeps();
  const { max_tokens: _dropped, ...rest } = BODY;
  const capped = await callPiOAuth(deps, "openai-codex", "gpt-5.2-codex", { ...rest, max_completion_tokens: 200 }, "k", 1000);
  assertEquals(capped.status, 422);
  assertEquals((await capped.json()).error.code, "max_tokens_unsupported");
  assertEquals(captured.model, undefined, "complete must not run");

  const uncapped = await callPiOAuth(deps, "openai-codex", "gpt-5.2-codex", rest, "k", 1000);
  assertEquals(uncapped.status, 200);
});

Deno.test("prompt_tokens includes cached prompt tokens", async () => {
  const { deps } = captureDeps({ usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 50, totalTokens: 1060 } });
  const response = await callPiOAuth(deps, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 1000);
  const json = await response.json();
  assertEquals(json.usage.prompt_tokens, 1050);
  assertEquals(json.usage.total_tokens, 1060);
});

Deno.test("defaultPiCallDeps resolves a real pi model and rejects unlisted ids with 424", async () => {
  const deps = defaultPiCallDeps();
  const model = deps.getModel("openai", "gpt-4o-mini") as Record<string, unknown> | undefined;
  assert(model !== undefined, "pi-ai getModel must resolve gpt-4o-mini");
  assertEquals(model.id, "gpt-4o-mini");
  assertEquals(deps.getModel("openai", "not-a-real-model"), undefined);
  assertEquals(deps.getModel("anthropic", "not-a-real-claude-model"), undefined);
  assertEquals(deps.getModel("zai-coding", "not-a-real-zai-model"), undefined);

  const refused = await callPiOAuth(deps, "anthropic", "not-a-real-claude-model", BODY, "key-1", 1000);
  assertEquals(refused.status, 424);

  const allowedDeps = defaultPiCallDeps({
    allowedModels: {
      "zai-coding": [{ id: "glm-future-9", contextWindow: 200_000 }],
    },
  });
  const allowedModel = allowedDeps.getModel("zai-coding", "glm-future-9") as Record<string, unknown> | undefined;
  assert(allowedModel !== undefined);
  assertEquals(allowedModel.contextWindow, 200_000);
  assertEquals(allowedDeps.getModel("zai-coding", "other-model"), undefined);
});

Deno.test("Issue #597 round 2: an explicit allowlist gates pi-ai's bundled models before any inference", async () => {
  // Without an allowlist the bundled snapshot still resolves, as before.
  assert(defaultPiCallDeps().getModel("anthropic", "claude-sonnet-4-5") !== undefined);

  // An empty allowlist is an eligibility decision: the bundled model must not leak through.
  const gated = defaultPiCallDeps({ allowedModels: { anthropic: [] } });
  assertEquals(gated.getModel("anthropic", "claude-sonnet-4-5"), undefined);

  const refused = await callPiOAuth(gated, "anthropic", "claude-sonnet-4-5", BODY, "key-1", 1000);
  assertEquals(refused.status, 424);

  // An allowlisted bundled model still resolves to the real pi-ai model.
  const allowed = defaultPiCallDeps({ allowedModels: { anthropic: ["claude-sonnet-4-5"] } });
  assert(allowed.getModel("anthropic", "claude-sonnet-4-5") !== undefined);

  // A provider with no allowlist entry keeps the previous behaviour.
  assert(gated.getModel("openai", "gpt-4o-mini") !== undefined);
});

Deno.test("piCall sanitizes Unicode header diagnostics, marks local 422s, and drops token-shaped upstream codes", async () => {
  const { deps: unicodeDeps } = captureDeps({
    errorMessage: "upstream failure 日本語 🚀 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_val",
    stopReason: "error",
  });
  const unicodeRes = await callPiOAuth(
    unicodeDeps,
    "anthropic",
    "claude-sonnet-4-5",
    { ...BODY, tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }] },
    "key-1",
    1000,
    undefined,
    { toolsEnabled: true },
  );
  assertEquals(unicodeRes.status, 422);
  assertEquals(unicodeRes.headers.get("x-oauth-local-refusal"), "1");
  const detailHeader = unicodeRes.headers.get("x-oauth-error-detail") ?? "";
  assert(!detailHeader.includes("sig_val"));
  assert(/^[\x20-\x7E]*$/.test(detailHeader));

  const original = globalThis.fetch;
  const secretCode = ["sk", "ant", "secret", "token", "1234567890"].join("-");
  globalThis.fetch = async () =>
    Response.json(
      { error: { code: secretCode, message: "bad entity" } },
      { status: 422 },
    );
  try {
    const compatDeps = defaultPiCallDeps({ allowedModels: { "kimi-coding": ["kimi-for-coding"] } });
    const upstream422 = await callPiOAuth(
      compatDeps,
      "kimi-coding",
      "kimi-for-coding",
      { messages: [{ role: "user", content: "hi" }] },
      "key-1",
      1000,
    );
    assertEquals(upstream422.status, 422);
    assertEquals(upstream422.headers.get("x-oauth-local-refusal"), null);
    const body = await upstream422.json();
    assertEquals(body.error.code, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("piCall strips short opaque request credentials echoed in upstream error code, type, and message across compat and stream paths", async () => {
  const shortCred = "abc123";
  const original = globalThis.fetch;

  // 1. OpenAI-compatible inference error (e.g. kimi-coding): code AND message contain shortCred.
  globalThis.fetch = async () =>
    Response.json(
      { error: { code: shortCred, type: `type_${shortCred}`, message: `invalid credential ${shortCred}` } },
      { status: 401 },
    );
  try {
    const compatDeps = defaultPiCallDeps({ allowedModels: { "kimi-coding": ["kimi-for-coding"] } });
    const compatRes = await callPiOAuth(
      compatDeps,
      "kimi-coding",
      "kimi-for-coding",
      { messages: [{ role: "user", content: "hi" }] },
      shortCred,
      1000,
    );
    assertEquals(compatRes.status, 401);
    const compatText = await compatRes.text();
    assert(!compatText.includes(shortCred), "short credential must never survive in compat error response");
    const compatJson = JSON.parse(compatText);
    assertEquals(compatJson.error.code, undefined);
    assert(compatJson.error.message.includes("[REDACTED]"));
  } finally {
    globalThis.fetch = original;
  }

  // 2. MiniMax base_resp error where status_code and status_msg echo a short numeric credential.
  const numericCred = "40199";
  globalThis.fetch = async () =>
    Response.json({ base_resp: { status_code: 40199, status_msg: `bad key ${numericCred}` } });
  try {
    const mmDeps = defaultPiCallDeps({ allowedModels: { "minimax-code": ["MiniMax-M3.1-Flash"] } });
    const mmRes = await callPiOAuth(
      mmDeps,
      "minimax-code",
      "MiniMax-M3.1-Flash",
      { messages: [{ role: "user", content: "hi" }] },
      numericCred,
      1000,
    );
    assertEquals(mmRes.status, 502);
    const mmText = await mmRes.text();
    assert(!mmText.includes(numericCred));
    const mmJson = JSON.parse(mmText);
    assertEquals(mmJson.error.code, undefined);
    assert(mmJson.error.message.includes("[REDACTED]"));
  } finally {
    globalThis.fetch = original;
  }

  // 3. Anthropic SSE stream error event where error.code AND error.message echo shortCred.
  const sseBody = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-5", stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: shortCred, code: shortCred, message: `stream rejected ${shortCred}` } })}\n\n`,
  ].join("");
  globalThis.fetch = async () =>
    new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  try {
    const streamDeps = defaultPiCallDeps();
    const streamRes = await callPiOAuth(
      streamDeps,
      "anthropic",
      "claude-sonnet-4-5",
      { messages: [{ role: "user", content: "hi" }] },
      shortCred,
      1000,
    );
    assertEquals(streamRes.status, 422);
    assertEquals(streamRes.headers.get("x-oauth-local-refusal"), "1");
    const detailHeader = streamRes.headers.get("x-oauth-error-detail");
    const codeHeader = streamRes.headers.get("x-oauth-upstream-code");
    const streamText = await streamRes.text();
    assert(detailHeader !== null && detailHeader.includes("stream rejected") && detailHeader.includes("[REDACTED]"));
    assert(!detailHeader.includes(shortCred), "stream detail header must not leak short credential");
    assertEquals(codeHeader, null);
    assert(!streamText.includes(shortCred), "stream response body must not leak short credential");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Issue #567: numeric stream status outside HTTP range or matching credential is omitted, and raw compat bodies are not echoed", async () => {
  const original = globalThis.fetch;

  // 1. Direct numeric status validation: out-of-range and credential-matching statuses are dropped.
  assertEquals(sanitizeHttpStatus(40199, "key-1"), undefined);
  assertEquals(sanitizeHttpStatus(404.5, "key-1"), undefined);
  assertEquals(sanitizeHttpStatus(429, "429"), undefined);
  assertEquals(sanitizeHttpStatus(429, "key-1"), 429);

  assertEquals(
    extractStreamErrorInfo({ error: { status: 40199, errorMessage: "rate limited" } }, "key-1").upstreamStatus,
    undefined,
  );
  assertEquals(
    extractStreamErrorInfo({ error: { status: 429, errorMessage: "rate limited" } }, "429").upstreamStatus,
    undefined,
  );
  assertEquals(
    extractStreamErrorInfo({ error: { status: 429, errorMessage: "rate limited" } }, "key-1").upstreamStatus,
    429,
  );

  // 2. End-to-end SSE stream error: HTTP status in message is omitted when it matches apiKey, preserved otherwise.
  for (const [cred, expectHeader] of [
    ["429", null],
    ["key-1", "429"],
  ] as const) {
    const sseBody = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-5", stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
      `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "HTTP 429: rate limited" } })}\n\n`,
    ].join("");
    globalThis.fetch = async () =>
      new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    try {
      const res = await callPiOAuth(
        defaultPiCallDeps(),
        "anthropic",
        "claude-sonnet-4-5",
        { messages: [{ role: "user", content: "hi" }] },
        cred,
        1000,
      );
      assertEquals(res.status, 422);
      assertEquals(res.headers.get("x-oauth-upstream-status"), expectHeader);
    } finally {
      globalThis.fetch = original;
    }
  }

  // 2. Non-2xx compat response without error.message/msg uses fixed diagnostic rather than echoing raw body.
  const encodedCred = "cred/with\\slash";
  globalThis.fetch = async () =>
    new Response(`raw-text ${JSON.stringify(encodedCred)} ${encodeURIComponent(encodedCred)}`, { status: 500 });
  try {
    const res = await callPiOAuth(
      defaultPiCallDeps({ allowedModels: { "kimi-coding": ["kimi-for-coding"] } }),
      "kimi-coding",
      "kimi-for-coding",
      { messages: [{ role: "user", content: "hi" }] },
      encodedCred,
      1000,
    );
    assertEquals(res.status, 500);
    const json = await res.json();
    assertEquals(json.error.message, "Upstream HTTP 500 (status 500)");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Issue #567 round 2: extracts HTTP status from untruncated redacted text past 500 chars across all piCall paths", async () => {
  const longPrefix = `${"detail ".repeat(80)}tail `;
  assert(longPrefix.length > 500);

  // 1. Stream error info extracts status after char 500 and still truncates detail to 300.
  const streamInfo = extractStreamErrorInfo(
    { error: { errorMessage: `${longPrefix}HTTP 429 rate limited key-secret-1` } },
    "key-secret-1",
  );
  assertEquals(streamInfo.upstreamStatus, 429);
  assertEquals(streamInfo.detail.length <= 300, true);
  assertEquals(streamInfo.detail.includes("key-secret-1"), false);

  // 2. Assistant stopReason error extracts status after char 500 and truncates returned message to 500.
  const { deps: assistantErrDeps } = captureDeps({
    stopReason: "error",
    errorMessage: `${longPrefix}status 429 key-secret-2`,
  });
  const assistantRes = await callPiOAuth(assistantErrDeps, "anthropic", "claude-sonnet-4-5", BODY, "key-secret-2", 1000);
  assertEquals(assistantRes.status, 429);
  const assistantJson = await assistantRes.json();
  assertEquals(assistantJson.error.message.length <= 500, true);
  assertEquals(assistantJson.error.message.includes("key-secret-2"), false);

  // 3. Thrown provider error extracts status after char 500 and still refuses credential-matching status.
  const thrownDeps: PiCallDeps = {
    getModel: () => ({ id: "m" }),
    complete: async () => {
      throw new Error(`${longPrefix}HTTP 503 upstream overloaded`);
    },
  };
  const thrownRes = await callPiOAuth(thrownDeps, "anthropic", "claude-sonnet-4-5", BODY, "key-secret-3", 1000);
  assertEquals(thrownRes.status, 503);
  const thrownJson = await thrownRes.json();
  assertEquals(thrownJson.error.message.length <= 500, true);

  const matchingCredRes = await callPiOAuth(thrownDeps, "anthropic", "claude-sonnet-4-5", BODY, "503", 1000);
  assertEquals(matchingCredRes.status, 502);
  const matchingCredText = await matchingCredRes.text();
  assertEquals(matchingCredText.includes("503"), false);
});

Deno.test("OAuthContinuation isolates lookup and hasCodexCall between platform and user credential scopes", () => {
  const continuation = new OAuthContinuation();
  const canonical: TranscriptMessage = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "oauth_1", type: "function", function: { name: "ping", arguments: "{}" } }],
  };
  const userNative = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_user_1|item_u", name: "ping", arguments: {} }],
  };
  const platformNative = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_plat_1|item_p", name: "ping", arguments: {} }],
  };

  continuation.remember("openai-codex", "gpt-5.2-codex", canonical, userNative, "user");

  // User turn never leaks to default ("platform") or explicit "platform" lookups.
  assertEquals(continuation.lookup("openai-codex", "gpt-5.2-codex", canonical), undefined);
  assertEquals(continuation.lookup("openai-codex", "gpt-5.2-codex", canonical, "platform"), undefined);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_user_1"), false);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_user_1", "platform"), false);
  assertEquals(continuation.lookup("openai-codex", "gpt-5.2-codex", canonical, "user"), userNative);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_user_1", "user"), true);

  // Storing a platform turn for the same canonical message keeps both scopes isolated.
  continuation.remember("openai-codex", "gpt-5.2-codex", canonical, platformNative, "platform");
  assertEquals(continuation.lookup("openai-codex", "gpt-5.2-codex", canonical, "platform"), platformNative);
  assertEquals(continuation.lookup("openai-codex", "gpt-5.2-codex", canonical, "user"), userNative);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_plat_1", "platform"), true);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_plat_1", "user"), false);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_user_1", "user"), true);
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_user_1", "platform"), false);
});

Deno.test("callPiOAuth forwards scope to OAuthContinuation for toToolContext, remember, and hasCodexCall (P1-5)", async () => {
  const continuation = new OAuthContinuation();
  const priorAssistant: TranscriptMessage = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "oauth_prior", type: "function", function: { name: "ping", arguments: "{}" } }],
  };
  const platformPriorNative = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_shared|item_p", name: "ping", arguments: {} }],
  };
  continuation.remember("openai-codex", "gpt-5.2-codex", priorAssistant, platformPriorNative, "platform");

  let observedMessages: Array<Record<string, unknown>> = [];
  const deps: PiCallDeps = {
    getModel: (provider, modelId) => ({ provider, id: modelId }),
    complete: async (_model, context) => {
      observedMessages = (context as { messages: Array<Record<string, unknown>> }).messages;
      // Returning call_shared|item_u under "user" scope must succeed even though
      // "platform" scope already saw call_shared|item_p!
      return {
        content: [{ type: "toolCall", id: "call_shared|item_u", name: "ping", arguments: {} }],
        stopReason: "toolUse",
        usage: { input: 5, output: 3, totalTokens: 8 },
      };
    },
  };

  const res = await callPiOAuth(
    deps,
    "openai-codex",
    "gpt-5.2-codex",
    {
      messages: [
        { role: "user", content: "hi" },
        priorAssistant,
        { role: "tool", tool_call_id: "oauth_prior", content: "pong" },
      ],
      tools: [{ type: "function", function: { name: "ping", description: "p", parameters: { type: "object", properties: {} } } }],
    },
    "tok-user",
    1000,
    undefined,
    { toolsEnabled: true, continuation, scope: "user" },
  );
  assertEquals(res.status, 200);
  // toToolContext under "user" scope must NOT pull platformPriorNative ("call_shared|item_p").
  const assistantHistoryContent = observedMessages[1].content as Array<{ id?: string }>;
  assert(assistantHistoryContent[0].id !== "call_shared|item_p");
  assertEquals(continuation.hasCodexCall("gpt-5.2-codex", "call_shared", "user"), true);
});

Deno.test("callCodingPlanBearer routes moonshot, zai, and minimax to fixed coding endpoints with redirect=error and MiniMax think stripping", async () => {
  const original = globalThis.fetch;
  try {
    for (
      const [provider, expectedUrl, rawText, expectedText, expectSplit] of [
        ["moonshot", CODING_PLAN_ENDPOINTS.moonshot, "kimi ok", "kimi ok", false],
        ["zai", CODING_PLAN_ENDPOINTS.zai, "zai ok", "zai ok", false],
        ["minimax", CODING_PLAN_ENDPOINTS.minimax, "<think>internal</think>minimax ok", "minimax ok", true],
      ] as const
    ) {
      let seenUrl = "";
      let seenRedirect: RequestRedirect | undefined;
      let seenBody: Record<string, unknown> = {};
      globalThis.fetch = async (input, init) => {
        seenUrl = String(input);
        seenRedirect = init?.redirect;
        seenBody = JSON.parse(String(init?.body));
        return Response.json({
          choices: [{ message: { content: rawText }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        });
      };
      const res = await callCodingPlanBearer(
        provider,
        "test-model",
        { messages: [{ role: "user", content: "hello" }], temperature: 0.2, max_tokens: 100 },
        "user-key",
        1000,
      );
      assertEquals(res.status, 200);
      assertEquals(seenUrl, expectedUrl);
      assertEquals(seenRedirect, "error");
      assertEquals(seenBody.reasoning_split, expectSplit ? true : undefined);
      const json = await res.json();
      assertEquals(json.choices[0].message.content, expectedText);
    }
  } finally {
    globalThis.fetch = original;
  }
});
