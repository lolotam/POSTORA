import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { defaultCredentialDeps, getFreshOAuthCredential } from "./credentials.ts";
import { AiOAuthError } from "./errors.ts";
import {
  mintZaiProjectToken,
  pollDeviceAuthorization,
  refreshKimiCredentials,
  refreshMiniMaxCredentials,
  startDeviceAuthorization,
} from "./deviceClients.ts";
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

Deno.test("Z.ai first login matches plan-oauth.js Authorization scheme per call and handles partial expiry fields", async () => {
  const now = 1_700_000_000_000;
  const authHeaders: Array<{ method: string; path: string; auth: string | null }> = [];
  const minted = await mintZaiProjectToken(
    async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      authHeaders.push({ method, path, auth: new Headers(init?.headers).get("authorization") });
      if (path === "/api/auth/z/login") return Response.json({ data: { access_token: "biz-first" } });
      if (path === "/api/biz/customer/getCustomerInfo") {
        return Response.json({
          data: {
            organizations: [{
              organizationId: "org_1",
              organizationName: "默认机构",
              projects: [{ projectId: "proj_1", projectName: "默认项目" }],
            }],
          },
        });
      }
      if (path.endsWith("/api_keys") && method === "GET") {
        return Response.json({ data: [] });
      }
      if (path.endsWith("/api_keys") && method === "POST") {
        return Response.json({ data: { apiKey: "created-key-1" } });
      }
      if (path.endsWith("/access_tokens") && method === "POST") {
        return Response.json({
          data: {
            enable: true,
            tokenType: "Bearer",
            accessToken: "proj-tok-1",
            // expiresAt intentionally omitted: finite expiresIn alone must succeed.
            expiresIn: 3600,
          },
        });
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    "z-oauth-1",
    now,
  );

  assertEquals(authHeaders, [
    { method: "POST", path: "/api/auth/z/login", auth: null },
    { method: "GET", path: "/api/biz/customer/getCustomerInfo", auth: "biz-first" },
    { method: "GET", path: "/api/biz/v1/organization/org_1/projects/proj_1/api_keys", auth: "Bearer biz-first" },
    { method: "POST", path: "/api/biz/v1/organization/org_1/projects/proj_1/api_keys", auth: "Bearer biz-first" },
    {
      method: "POST",
      path: "/api/biz/v1/organization/org_1/projects/proj_1/api_keys/created-key-1/access_tokens",
      auth: "Bearer biz-first",
    },
  ]);
  assertEquals(minted.credentials.location, {
    organizationId: "org_1",
    projectId: "proj_1",
    apiKeyId: "created-key-1",
  });
  assertEquals(minted.credentials.expires, now + 3_600_000 - 300_000);

  // Missing both expiry fields surfaces the caller's errorCode (refresh_failed vs exchange_failed).
  const refreshErr = await assertRejects(
    () =>
      mintZaiProjectToken(
        async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "biz-2" } });
          return Response.json({ data: { enable: true, tokenType: "Bearer", accessToken: "proj-2" } });
        },
        "z-oauth-1",
        now,
        { location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" }, errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(refreshErr.code, "refresh_failed");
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
    const deps = defaultPiCallDeps({
      allowedModels: {
        "minimax-code": ["MiniMax-M3.1-Flash"],
        "kimi-coding": ["kimi-for-coding"],
        "zai-coding": ["glm-4.7"],
      },
    });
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
      defaultPiCallDeps({ allowedModels: { "kimi-coding": ["kimi-for-coding"] } }),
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
      defaultPiCallDeps({ allowedModels: { "openai-codex": ["gpt-5.4-codex"] } }),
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

Deno.test("deviceClients honors provider backoff intervals > 30s, expires if wait exceeds lifetime, and redacts tokens/codes in errors", async () => {
  const now = 1_700_000_000_000;
  const started = await startDeviceAuthorization(
    "kimi-coding",
    async () =>
      Response.json({
        device_code: "dc_1",
        user_code: "UC-1",
        verification_uri: "https://auth.kimi.ai/device",
        interval: 45,
        expires_in: 120,
      }),
    now,
  );
  assertEquals(started.intervalSec, 45);

  const slowed = await pollDeviceAuthorization(
    started.attempt,
    async () => Response.json({ error: "slow_down", interval: 55 }, { status: 400 }),
    now + 45_000,
  );
  assertEquals(slowed, { status: "slow_down", intervalSec: 55 });

  const expiredWait = await pollDeviceAuthorization(
    { ...started.attempt, intervalSec: 55 },
    async () => Response.json({ error: "slow_down", interval: 80 }, { status: 400 }),
    now + 60_000,
  );
  assertEquals(expiredWait.status, "expired");

  const embeddedJwt = `${btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${
    btoa(JSON.stringify({ sub: "123456" }))
  }.sig`;
  const zaiErr = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () =>
          Response.json(
            { error: `Bearer ${embeddedJwt}` },
            { status: 500 },
          ),
        "z-refresh-secret",
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiErr.code, "refresh_failed");
  assertEquals(zaiErr.message.includes(embeddedJwt), false);
  assertEquals(zaiErr.message, "Z.ai request failed (500)");
});

Deno.test("Issue #685: a local cooldown exhaustion is marked apart from a provider-reported spent code", async () => {
  const now = 1_700_000_000_000;
  const attempt = {
    kind: "device_code" as const,
    provider: "kimi-coding" as const,
    intervalSec: 5,
    nextPollAt: now,
    expiresAtMs: now + 60_000,
    verificationUri: "https://auth.kimi.ai/device",
    userCode: "UC-1",
    deviceCode: "dc_1",
  };

  // A slow_down whose next permitted poll would fall past the deadline is a
  // LOCAL calculation: the provider never said the device code was spent.
  const local = await pollDeviceAuthorization(
    attempt,
    async () => Response.json({ error: "slow_down", interval: 90 }, { status: 400 }),
    now,
  );
  assert(local.status === "expired", "the local cooldown exhaustion must expire the session");
  assertEquals(local.localCooldownExhausted, true);

  // A slow_down that still fits into the session stays a slow_down.
  const slowed = await pollDeviceAuthorization(
    attempt,
    async () => Response.json({ error: "slow_down", interval: 10 }, { status: 400 }),
    now,
  );
  assertEquals(slowed, { status: "slow_down", intervalSec: 10 });

  // The provider reporting the code as spent carries no local flag.
  const spent = await pollDeviceAuthorization(
    attempt,
    async () => Response.json({ error: "expired_token" }, { status: 400 }),
    now,
  );
  assert(spent.status === "expired", "a provider-reported expiry must expire the session");
  assertEquals(spent.localCooldownExhausted, undefined);
});

Deno.test("MiniMax device poll maps a redeemed device code to expired and an explicit refusal to denied", async () => {
  const now = 1_700_000_000_000;
  const started = await startDeviceAuthorization(
    "minimax-code",
    async (_input, init) => {
      const form = new URLSearchParams(String(init?.body));
      return Response.json({
        state: form.get("state"),
        user_code: "MM-1",
        verification_uri: "https://account.minimax.io/login",
        expired_in: now + 600_000,
        interval: 2000,
      });
    },
    now,
  );
  assertEquals(started.intervalSec, 2);

  // A single-use device code that another worker already redeemed answers with
  // `invalid_grant`: the session is spent, not refused by the user.
  const redeemed = await pollDeviceAuthorization(
    started.attempt,
    async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    now,
  );
  assertEquals(redeemed.status, "expired");

  // An explicit refusal stays a denial.
  const refused = await pollDeviceAuthorization(
    started.attempt,
    async () => Response.json({ error: "access_denied" }, { status: 400 }),
    now,
  );
  assertEquals(refused.status, "denied");

  // The already-expired code keeps its own mapping.
  const expired = await pollDeviceAuthorization(
    started.attempt,
    async () => Response.json({ error: "expired_token" }, { status: 400 }),
    now,
  );
  assertEquals(expired.status, "expired");
});

Deno.test("deviceClients refresh and poll errors strip short opaque credentials from echoed error codes and messages", async () => {
  const now = 1_700_000_000_000;
  const shortCred = "abc123";

  // Refresh path (Z.ai project token mint) where upstream echoes shortCred in BOTH code and message.
  const zaiLoginErr = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () =>
          Response.json(
            { error: { code: shortCred, message: `rejected ${shortCred}` } },
            { status: 500 },
          ),
        shortCred,
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiLoginErr.code, "refresh_failed");
  assertEquals(zaiLoginErr.message.includes(shortCred), false);
  assertEquals(zaiLoginErr.message, "Z.ai request failed (500)");

  // Refresh path where the intermediate business access token is shortCred and /access_tokens echoes it.
  const zaiBizErr = await assertRejects(
    () =>
      mintZaiProjectToken(
        async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: shortCred } });
          return Response.json(
            { error: { code: shortCred, message: `bad token ${shortCred}` } },
            { status: 502 },
          );
        },
        "z-refresh-outer",
        now,
        {
          location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" },
          errorCode: "refresh_failed",
        },
      ),
    AiOAuthError,
  );
  assertEquals(zaiBizErr.code, "refresh_failed");
  assertEquals(zaiBizErr.message.includes(shortCred), false);
  assertEquals(zaiBizErr.message, "Z.ai request failed (502)");

  // Device poll path (Kimi) where error_description echoes the device_code.
  const kimiPollErr = await assertRejects(
    () =>
      pollDeviceAuthorization(
        {
          kind: "device_code",
          provider: "kimi-coding",
          intervalSec: 5,
          nextPollAt: now,
          expiresAtMs: now + 60_000,
          verificationUri: "https://auth.kimi.ai/device",
          userCode: "UC-1",
          deviceCode: shortCred,
        },
        async () =>
          Response.json(
            { error: "invalid_request", error_description: `device code ${shortCred} invalid` },
            { status: 400 },
          ),
        now,
      ),
    AiOAuthError,
  );
  assertEquals(kimiPollErr.code, "exchange_failed");
  assertEquals(kimiPollErr.message.includes(shortCred), false);
  assert(kimiPollErr.message.includes("[REDACTED]"));
});

Deno.test("Codex 403/404 pending fallback does not mask structured OAuth outcomes", async () => {
  const now = 1_700_000_000_000;
  const attempt = {
    kind: "device_code" as const,
    provider: "openai-codex" as const,
    intervalSec: 5,
    nextPollAt: now,
    expiresAtMs: now + 60_000,
    verificationUri: "https://auth.openai.com/codex/device",
    userCode: "WXYZ-1234",
    deviceAuthId: "da_codex_1",
  };

  for (const [label, status, body, expectedStatus] of [
    ["403 access_denied nested", 403, { error: { code: "access_denied" } }, "denied"],
    ["404 expired_token string", 404, { error: "expired_token" }, "expired"],
    ["403 slow_down nested", 403, { error: { code: "slow_down" } }, "slow_down"],
    ["404 pending code", 404, { error: { code: "deviceauth_authorization_pending" } }, "pending"],
    ["403 empty body fallback", 403, null, "pending"],
    ["404 detail fallback", 404, { detail: "not ready" }, "pending"],
  ] as const) {
    const res = await pollDeviceAuthorization(
      attempt,
      async () => body === null ? new Response("", { status }) : Response.json(body, { status }),
      now,
    );
    assertEquals(res.status, expectedStatus, label);
    if (expectedStatus === "slow_down" && res.status === "slow_down") {
      assertEquals(res.intervalSec, 10, label);
    }
  }
});

Deno.test("Z.ai ignores an empty default organization and selects a valid project in another organization", async () => {
  const now = 1_700_000_000_000;
  const requestedPaths: string[] = [];
  const minted = await mintZaiProjectToken(
    async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      requestedPaths.push(`${method} ${path}`);
      if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "za-biz-1" } });
      if (path === "/api/biz/customer/getCustomerInfo") {
        return Response.json({
          data: {
            organizations: [
              { organizationId: "org_empty", organizationName: "默认机构", projects: [] },
              { organizationId: "org_malformed", organizationName: "malformed", projects: "not-an-array" },
              { organizationId: "", organizationName: "invalid-org", projects: [{ projectId: "bad_proj" }] },
              {
                organizationId: "org_valid",
                organizationName: 123,
                projects: [
                  { projectId: "", projectName: "默认项目" },
                  { projectId: "proj_valid", projectName: { bad: true } },
                ],
              },
            ],
          },
        });
      }
      if (path === "/api/biz/v1/organization/org_valid/projects/proj_valid/api_keys" && method === "GET") {
        return Response.json({ data: [{ name: "postora-coding-plan", apiKey: "ak-1" }] });
      }
      if (path.endsWith("/access_tokens")) {
        return Response.json({
          data: { enable: true, tokenType: "Bearer", accessToken: "pk-1", expiresIn: 3600 },
        });
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    "za-oa-1",
    now,
  );

  assertEquals(minted.credentials.location, {
    organizationId: "org_valid",
    projectId: "proj_valid",
    apiKeyId: "ak-1",
  });
  assertEquals(minted.credentials.access, "pk-1");
  assert(requestedPaths.includes("GET /api/biz/v1/organization/org_valid/projects/proj_valid/api_keys"));
});

Deno.test("Codex 403/404 body read abort, timeout, or stream failure propagates instead of falling back to pending", async () => {
  const now = 1_700_000_000_000;
  const attempt = {
    kind: "device_code" as const,
    provider: "openai-codex" as const,
    intervalSec: 5,
    nextPollAt: now,
    expiresAtMs: now + 60_000,
    verificationUri: "https://auth.openai.com/codex/device",
    userCode: "WXYZ-1234",
    deviceAuthId: "da_codex_1",
  };

  for (const status of [403, 404] as const) {
    const controller = new AbortController();
    const res = new Response("{}", { status });
    Object.defineProperty(res, "text", {
      value: () => {
        controller.abort(new DOMException("aborted during body read", "AbortError"));
        return Promise.reject(new DOMException("aborted during body read", "AbortError"));
      },
    });
    await assertRejects(
      () => pollDeviceAuthorization(attempt, async () => res, now, controller.signal),
      AiOAuthError,
    );

    const timeoutRes = new Response("{}", { status });
    Object.defineProperty(timeoutRes, "text", {
      value: () => Promise.reject(new DOMException("body read timed out", "TimeoutError")),
    });
    await assertRejects(
      () => pollDeviceAuthorization(attempt, async () => timeoutRes, now),
      AiOAuthError,
    );

    const streamErrRes = new Response("{}", { status });
    Object.defineProperty(streamErrRes, "text", {
      value: () => Promise.reject(new TypeError("stream disconnected")),
    });
    const streamErr = await assertRejects(
      () => pollDeviceAuthorization(attempt, async () => streamErrRes, now),
      AiOAuthError,
    );
    assertEquals(streamErr.code, "exchange_failed");
    assert(streamErr.message.includes("stream disconnected"));
  }
});

Deno.test("Issue #597: unreadable or non-revocation refresh responses stay retryable; only definitive rejections classify reauth_required", async () => {
  const now = 1_700_000_000_000;
  const brokenResponse = (status: number) => {
    const res = new Response("{}", { status });
    Object.defineProperty(res, "text", {
      value: () => Promise.reject(new TypeError("stream disconnected")),
    });
    return res;
  };

  for (const status of [400, 401, 403]) {
    const mmBroken = await assertRejects(
      () => refreshMiniMaxCredentials(async () => brokenResponse(status), "mm-ref", now),
      AiOAuthError,
    );
    assertEquals(mmBroken.code, "refresh_failed");

    const kmBroken = await assertRejects(
      () => refreshKimiCredentials(async () => brokenResponse(status), "km-ref", now),
      AiOAuthError,
    );
    assertEquals(kmBroken.code, "refresh_failed");

    for (const body of [{ error: "invalid_request" }, { error: "invalid_client" }, {}]) {
      const mmNonRevoked = await assertRejects(
        () => refreshMiniMaxCredentials(async () => Response.json(body, { status }), "mm-ref", now),
        AiOAuthError,
      );
      assertEquals(mmNonRevoked.code, "refresh_failed");

      const kmNonRevoked = await assertRejects(
        () => refreshKimiCredentials(async () => Response.json(body, { status }), "km-ref", now),
        AiOAuthError,
      );
      assertEquals(kmNonRevoked.code, "refresh_failed");
    }

    const mmRevoked = await assertRejects(
      () => refreshMiniMaxCredentials(async () => Response.json({ error: "invalid_grant" }, { status }), "mm-ref", now),
      AiOAuthError,
    );
    assertEquals(mmRevoked.code, "reauth_required");

    const kmRevoked = await assertRejects(
      () => refreshKimiCredentials(async () => Response.json({ error: "invalid_grant" }, { status }), "km-ref", now),
      AiOAuthError,
    );
    assertEquals(kmRevoked.code, "reauth_required");
  }

  // Z.ai login endpoint: unreadable 401/403 and readable 403 without invalid_grant stay retryable.
  for (const status of [401, 403]) {
    const zaiLoginBroken = await assertRejects(
      () =>
        mintZaiProjectToken(
          async () => brokenResponse(status),
          "za-ref",
          now,
          { errorCode: "refresh_failed" },
        ),
      AiOAuthError,
    );
    assertEquals(zaiLoginBroken.code, "refresh_failed");
  }

  const zaiLogin403 = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () => Response.json({ error: "access_denied" }, { status: 403 }),
        "za-ref",
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiLogin403.code, "refresh_failed");

  // Z.ai login readable 401 definitively rejects the stored OAuth token.
  const zaiLogin401 = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () => Response.json({ message: "Unauthorized" }, { status: 401 }),
        "za-ref",
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiLogin401.code, "reauth_required");

  // Z.ai downstream project-token 401/403 stays retryable unless structured invalid_grant confirms revocation.
  for (const status of [401, 403]) {
    const zaiProjectErr = await assertRejects(
      () =>
        mintZaiProjectToken(
          async (input) => {
            const path = new URL(String(input)).pathname;
            if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "biz-1" } });
            return Response.json({ error: "forbidden_project" }, { status });
          },
          "za-ref",
          now,
          {
            location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" },
            errorCode: "refresh_failed",
          },
        ),
      AiOAuthError,
    );
    assertEquals(zaiProjectErr.code, "refresh_failed");
  }

  const zaiProjectInvalidGrant = await assertRejects(
    () =>
      mintZaiProjectToken(
        async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "biz-1" } });
          return Response.json({ error: "invalid_grant" }, { status: 403 });
        },
        "za-ref",
        now,
        {
          location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" },
          errorCode: "refresh_failed",
        },
      ),
    AiOAuthError,
  );
  assertEquals(zaiProjectInvalidGrant.code, "reauth_required");
});

Deno.test("Issue #597 round 2: a 2xx MiniMax refresh and a non-JSON Z.ai 401 classify as retryable unless revocation is explicit", async () => {
  const now = 1_700_000_000_000;

  // A 200 is not proof of a live grant: only an explicit revocation signal may
  // classify reauth_required. Everything else stays retryable.
  const retryableBodies: unknown[] = [{}, [], { error: "invalid_client" }, { status: "error" }];
  for (const body of retryableBodies) {
    const err = await assertRejects(
      () => refreshMiniMaxCredentials(async () => Response.json(body), "mm-ref", now),
      AiOAuthError,
    );
    assertEquals(err.code, "refresh_failed");
  }

  for (const body of [{ error: "invalid_grant" }, { status: "expired" }]) {
    const err = await assertRejects(
      () => refreshMiniMaxCredentials(async () => Response.json(body), "mm-ref", now),
      AiOAuthError,
    );
    assertEquals(err.code, "reauth_required");
  }

  // Z.ai /api/auth/z/login: a status-only 401 only revokes when the provider
  // actually answered with a parsed JSON object.
  const zaiLogin = (response: Response) =>
    mintZaiProjectToken(async () => response, "za-tok", now, { errorCode: "refresh_failed" });

  for (
    const response of [
      new Response("", { status: 401 }),
      new Response("<html><body>proxy gateway</body></html>", { status: 401 }),
      new Response('{"message":"Unauth', { status: 401 }),
    ]
  ) {
    const err = await assertRejects(() => zaiLogin(response), AiOAuthError);
    assertEquals(err.code, "refresh_failed");
  }

  const revoked = await assertRejects(
    () => zaiLogin(Response.json({ message: "Unauthorized" }, { status: 401 })),
    AiOAuthError,
  );
  assertEquals(revoked.code, "reauth_required");
});

Deno.test("Issue #597 round 3: MiniMax 2xx revocation precedes envelope validation and non-success status never writes Vault", async () => {
  const now = 1_700_000_000_000;

  // Explicit revocation paired with failing MiniMax envelope codes must still classify reauth_required.
  for (
    const body of [
      { error: "invalid_grant", base_resp: { status_code: 1004 } },
      { status: "expired", code: 401 },
      { status: "denied", base_resp: { status_code: 1001 } },
      { status: "revoked", code: 403 },
      { error: "expired_token", base_resp: { status_code: 1004 } },
    ]
  ) {
    const err = await assertRejects(
      () => refreshMiniMaxCredentials(async () => Response.json(body), "mm-ref", now),
      AiOAuthError,
    );
    assertEquals(err.code, "reauth_required");
  }

  // Non-success 2xx bodies — even with access_token and valid future expired_in — must fail
  // retryably and never overwrite Vault credentials via complete_ai_oauth_refresh.
  const runCredentialRefresh = async (responseBody: Record<string, unknown>) => {
    const rpcCalls: string[] = [];
    const stored = { access: "mm-old", refresh: "mm-ref-old", expires: 1, status: "connected" };
    let leaseToken: string | null = null;
    const admin = {
      rpc(name: string, args: Record<string, unknown>) {
        rpcCalls.push(name);
        const promise = (() => {
          if (name === "get_ai_oauth_credentials") return Promise.resolve({ data: { ...stored }, error: null });
          if (name === "claim_ai_oauth_refresh") {
            leaseToken = "lease-1";
            return Promise.resolve({ data: leaseToken, error: null });
          }
          if (name === "complete_ai_oauth_refresh") {
            assertEquals(args.p_lease_token, leaseToken);
            const creds = args.p_credentials as { access: string; refresh: string; expires: number };
            stored.access = creds.access;
            stored.refresh = creds.refresh;
            stored.expires = creds.expires;
            return Promise.resolve({ data: true, error: null });
          }
          if (name === "fail_ai_oauth_refresh") {
            if (args.p_reauth === true) stored.status = "reauth_required";
            return Promise.resolve({ data: true, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        })();
        return Object.assign(promise, { abortSignal: () => promise });
      },
    };
    const deps = defaultCredentialDeps(admin as never, async () => Response.json(responseBody));
    return {
      run: () => getFreshOAuthCredential(deps, "minimax-code"),
      rpcCalls,
      stored,
    };
  };

  const futureExpiry = Date.now() + 3_600_000;
  for (
    const nonSuccessBody of [
      { status: "pending", access_token: "mm-bad", expired_in: futureExpiry },
      { status: "error", access_token: "mm-bad", expired_in: futureExpiry },
      { access_token: "mm-bad", expired_in: futureExpiry },
    ]
  ) {
    const harness = await runCredentialRefresh(nonSuccessBody);
    const err = await assertRejects(harness.run, AiOAuthError);
    assertEquals(err.code, "refresh_failed");
    assertEquals(harness.rpcCalls.includes("complete_ai_oauth_refresh"), false);
    assertEquals(harness.stored.access, "mm-old");
    assertEquals(harness.stored.status, "connected");
  }

  const successHarness = await runCredentialRefresh({
    status: "success",
    access_token: "mm-fresh",
    expired_in: futureExpiry,
  });
  const ok = await successHarness.run();
  assertEquals(ok.apiKey, "mm-fresh");
  assertEquals(successHarness.rpcCalls.includes("complete_ai_oauth_refresh"), true);
  assertEquals(successHarness.stored.access, "mm-fresh");
});

Deno.test("Issue #597 round 3: Z.ai /api/auth/z/login 401 only revokes on explicit revocation or unstructured JSON", async () => {
  const now = 1_700_000_000_000;
  const zaiLogin = (response: Response) =>
    mintZaiProjectToken(async () => response, "za-tok", now, { errorCode: "refresh_failed" });

  // Structured transient/server errors on /api/auth/z/login 401 stay retryable.
  for (
    const body of [
      { error: "temporarily_unavailable" },
      { error: "server_error" },
      { error: { message: "upstream timeout" } },
      { error: "Service unavailable" },
      { error: {} },
      [],
    ]
  ) {
    const err = await assertRejects(() => zaiLogin(Response.json(body, { status: 401 })), AiOAuthError);
    assertEquals(err.code, "refresh_failed");
  }

  // Explicit login token-revocation codes and unstructured 401 JSON objects revoke.
  for (
    const body of [
      { error: "invalid_grant" },
      { error: "invalid_token" },
      { error: "expired_token" },
      { error: "token_expired" },
      { code: 401, message: "Unauthorized", error: null },
      { message: "Unauthorized" },
    ]
  ) {
    const err = await assertRejects(() => zaiLogin(Response.json(body, { status: 401 })), AiOAuthError);
    assertEquals(err.code, "reauth_required");
  }

  // Downstream /api/biz/* 401/403 stays retryable even with invalid_token (only invalid_grant revokes).
  for (const status of [401, 403]) {
    const bizErr = await assertRejects(
      () =>
        mintZaiProjectToken(
          async (input) => {
            const path = new URL(String(input)).pathname;
            if (path === "/api/auth/z/login") return Response.json({ data: { accessToken: "biz-1" } });
            return Response.json({ error: "invalid_token" }, { status });
          },
          "za-tok",
          now,
          { location: { organizationId: "o1", projectId: "p1", apiKeyId: "k1" }, errorCode: "refresh_failed" },
        ),
      AiOAuthError,
    );
    assertEquals(bizErr.code, "refresh_failed");
  }
});

Deno.test("Issue #567: refresh clients decide reauth from raw error code and use fixed diagnostics for encoded Z.ai/Codex transport errors", async () => {
  const now = 1_700_000_000_000;

  // 1. Noncanonical uppercase INVALID_GRANT stays retryable; canonical invalid_grant revokes even if token is a substring.
  const kimiUpper = await assertRejects(
    () => refreshKimiCredentials(async () => Response.json({ error: "INVALID_GRANT" }, { status: 500 }), "km-ref", now),
    AiOAuthError,
  );
  assertEquals(kimiUpper.code, "refresh_failed");

  const kimiShortSecret = await assertRejects(
    () => refreshKimiCredentials(async () => Response.json({ error: "invalid_grant" }, { status: 400 }), "grant", now),
    AiOAuthError,
  );
  assertEquals(kimiShortSecret.code, "reauth_required");

  const mmUpper = await assertRejects(
    () => refreshMiniMaxCredentials(async () => Response.json({ error: "INVALID_GRANT" }), "mm-ref", now),
    AiOAuthError,
  );
  assertEquals(mmUpper.code, "refresh_failed");

  const mmShortSecret = await assertRejects(
    () => refreshMiniMaxCredentials(async () => Response.json({ error: "invalid_grant" }), "grant", now),
    AiOAuthError,
  );
  assertEquals(mmShortSecret.code, "reauth_required");

  const zaiUpper = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () => Response.json({ error: "INVALID_TOKEN" }, { status: 401 }),
        "za-tok",
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiUpper.code, "refresh_failed");

  const zaiShortSecret = await assertRejects(
    () =>
      mintZaiProjectToken(
        async () => Response.json({ error: "invalid_token" }, { status: 401 }),
        "token",
        now,
        { errorCode: "refresh_failed" },
      ),
    AiOAuthError,
  );
  assertEquals(zaiShortSecret.code, "reauth_required");

  // 2. Z.ai transport failure with URL-encoded apiKeyId in the thrown URL never leaks either raw or encoded key.
  const specialApiKeyId = "ak/special+key=1";
  const encodedApiKeyId = encodeURIComponent(specialApiKeyId);
  const zaiTransportErr = await assertRejects(
    () =>
      mintZaiProjectToken(
        async (input) => {
          const url = String(input);
          if (url.endsWith("/api/auth/z/login")) return Response.json({ data: { accessToken: "biz-1" } });
          throw new TypeError(`fetch failed for ${url}`);
        },
        "za-tok",
        now,
        {
          location: { organizationId: "org_1", projectId: "proj_1", apiKeyId: specialApiKeyId },
          errorCode: "refresh_failed",
        },
      ),
    AiOAuthError,
  );
  assertEquals(zaiTransportErr.code, "refresh_failed");
  assertEquals(zaiTransportErr.message.includes(specialApiKeyId), false);
  assertEquals(zaiTransportErr.message.includes(encodedApiKeyId), false);
  assertEquals(zaiTransportErr.message, "Z.ai request failed");

  // 3. Codex token exchange transport failure never leaks authorization_code or code_verifier.
  const codexAttempt = {
    kind: "device_code" as const,
    provider: "openai-codex" as const,
    intervalSec: 5,
    nextPollAt: now,
    expiresAtMs: now + 60_000,
    verificationUri: "https://auth.openai.com/codex/device",
    userCode: "CODE-1",
    deviceAuthId: "da_1",
  };
  const codexExchangeErr = await assertRejects(
    () =>
      pollDeviceAuthorization(
        codexAttempt,
        async (input) => {
          const url = String(input);
          if (url.endsWith("/deviceauth/token")) {
            return Response.json({ authorization_code: "secret_auth_code_99", code_verifier: "secret_verifier_99" });
          }
          throw new TypeError("failed posting code=secret_auth_code_99&code_verifier=secret_verifier_99");
        },
        now,
      ),
    AiOAuthError,
  );
  assertEquals(codexExchangeErr.code, "exchange_failed");
  assertEquals(codexExchangeErr.message.includes("secret_auth_code_99"), false);
  assertEquals(codexExchangeErr.message.includes("secret_verifier_99"), false);

  // 4. OAuth error formatters redact status numbers when a short numeric credential matches the HTTP status.
  const numericAuthErr = await assertRejects(
    () =>
      pollDeviceAuthorization(
        { ...codexAttempt, deviceAuthId: "da_status", userCode: "UC-STATUS" },
        async (input) => {
          if (String(input).endsWith("/deviceauth/token")) {
            return Response.json({ authorization_code: "400", code_verifier: "ver_status" });
          }
          return Response.json({ error: "invalid_grant", error_description: "bad code" }, { status: 400 });
        },
        now,
      ),
    AiOAuthError,
  );
  assertEquals(numericAuthErr.code, "exchange_failed");
  assertEquals(numericAuthErr.message.includes("400"), false);
  assert(numericAuthErr.message.includes("[REDACTED]"));

  const numericRefreshErr = await assertRejects(
    () =>
      refreshKimiCredentials(
        async () => Response.json({ error: "server_error" }, { status: 503 }),
        "503",
        now,
      ),
    AiOAuthError,
  );
  assertEquals(numericRefreshErr.code, "refresh_failed");
  assertEquals(numericRefreshErr.message.includes("503"), false);
  assert(numericRefreshErr.message.includes("[REDACTED]"));
});
