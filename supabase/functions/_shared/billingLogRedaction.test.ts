import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildSafeErrorDiagnostics,
  createEmailScrubbedLogStep,
  extractErrorMessage,
  isTimeoutError,
  maskEmail,
  scrubBillingLogDetails,
  scrubBillingText,
  scrubEmailsFromMessage,
} from "./billingLogRedaction.ts";

Deno.test("maskEmail masks local part while preserving domain", () => {
  assertEquals(maskEmail("alice@example.com"), "a***@example.com");
  assertEquals(maskEmail("  bob.smith@domain.org  "), "b***@domain.org");
  assertEquals(maskEmail("x@example.com"), "****@example.com");
});

Deno.test("maskEmail handles empty, malformed, and missing-domain values", () => {
  assertEquals(maskEmail(""), "***");
  assertEquals(maskEmail("   "), "***");
  assertEquals(maskEmail("not-an-email"), "***");
  assertEquals(maskEmail("@example.com"), "***");
  assertEquals(maskEmail("alice@"), "a***@***");
});

Deno.test("extractErrorMessage extracts text from Error, string, object, and primitives", () => {
  assertEquals(extractErrorMessage(new Error("boom")), "boom");
  assertEquals(extractErrorMessage("plain failure"), "plain failure");
  assertEquals(extractErrorMessage({ message: "object message" }), "object message");
  assertEquals(extractErrorMessage({ message: 42 }), "[object Object]");
  assertEquals(extractErrorMessage(null), "null");
  assertEquals(extractErrorMessage(undefined), "undefined");
  assertEquals(extractErrorMessage(500), "500");
});

Deno.test("scrubEmailsFromMessage masks multiple emails and preserves non-email text", () => {
  const input = "Transfer failed from alice@example.com to bob.smith@sub.domain.co (status 502)";
  assertEquals(
    scrubEmailsFromMessage(input),
    "Transfer failed from a***@example.com to b***@sub.domain.co (status 502)",
  );
  assertEquals(scrubEmailsFromMessage(""), "");
  assertEquals(scrubEmailsFromMessage("no sensitive values here"), "no sensitive values here");
});

Deno.test("scrubEmailsFromMessage scrubs knownEmail case-insensitively and escapes regex characters", () => {
  const known = "user+tag(1).test@localhost";
  const input = `Lookup failed for ${known.toUpperCase()} during sync`;
  assertEquals(
    scrubEmailsFromMessage(input, known),
    "Lookup failed for u***@localhost during sync",
  );
  assertEquals(
    scrubEmailsFromMessage("failed for OWNER@example.com", "owner@example.com"),
    "failed for o***@example.com",
  );
  assertEquals(
    scrubEmailsFromMessage("failed for OWNER@example.com", "   owner@example.com   "),
    "failed for o***@example.com",
  );
  assertEquals(
    scrubEmailsFromMessage("failed for alice@example.com", "   "),
    "failed for a***@example.com",
  );
  assertEquals(
    scrubEmailsFromMessage("failed for alice@example.com", "  \t\n  "),
    "failed for a***@example.com",
  );
});

Deno.test("scrubBillingText scrubs emails, Stripe IDs, keys, webhook secrets, checkout/portal URLs, bearer tokens, and JWTs", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
  const input = [
    "email=alice@example.com",
    "url=https://checkout.stripe.com/c/pay/cs_test_abc123?prefilled_email=x",
    "portal=https://billing.stripe.com/p/session/test_YWNjdF8xMjM",
    "session=cs_live_xyz789",
    "customer=cus_Abc123XYZ",
    "skl=sk_live_abc123XYZ",
    "skt=sk_test_def456UVW",
    "rkl=rk_live_ghi789RST",
    "rkt=rk_test_jkl012MNO",
    "wh=whsec_secret987654",
    "auth=Bearer secret_token.value-123",
    `jwt=${jwt}`,
    "note=ok",
  ].join(" ");

  const scrubbed = scrubBillingText(input, "alice@example.com");
  assertEquals(scrubbed.includes("alice@example.com"), false);
  assertEquals(scrubbed.includes("checkout.stripe.com"), false);
  assertEquals(scrubbed.includes("billing.stripe.com"), false);
  assertEquals(scrubbed.includes("cs_live_xyz789"), false);
  assertEquals(scrubbed.includes("cus_Abc123XYZ"), false);
  assertEquals(scrubbed.includes("sk_live_abc123XYZ"), false);
  assertEquals(scrubbed.includes("sk_test_def456UVW"), false);
  assertEquals(scrubbed.includes("rk_live_ghi789RST"), false);
  assertEquals(scrubbed.includes("rk_test_jkl012MNO"), false);
  assertEquals(scrubbed.includes("whsec_secret987654"), false);
  assertEquals(scrubbed.includes("secret_token.value-123"), false);
  assertEquals(scrubbed.includes(jwt), false);
  assertEquals(
    scrubbed,
    "email=a***@example.com url=[REDACTED_URL] portal=[REDACTED_URL] session=[REDACTED_SESSION] customer=[REDACTED_CUSTOMER] skl=[REDACTED_KEY] skt=[REDACTED_KEY] rkl=[REDACTED_KEY] rkt=[REDACTED_KEY] wh=[REDACTED_SECRET] auth=Bearer [REDACTED] jwt=[REDACTED_TOKEN] note=ok",
  );
});

Deno.test("scrubBillingLogDetails redacts sensitive keys, normalized variants, Dates, scrubbed keys, Errors, arrays, and deep nesting", () => {
  const err = Object.assign(new Error("failed for alice@example.com cus_Secret999"), {
    code: "ETIMEDOUT",
  });
  const validDate = new Date("2026-12-25T12:00:00.000Z");
  const invalidDate = new Date("not-a-date");
  const payload = {
    customerId: "cus_123",
    customer_id: "cus_456",
    stripe_customer_id: "cus_789",
    sessionId: "cs_test_123",
    session_id: "cs_live_456",
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_123",
    checkout_url: "https://checkout.stripe.com/c/pay/cs_456",
    URL: "https://example.com/private",
    Token: "tok_abc",
    access_token: "atk_abc",
    accessToken: "atk_def",
    refresh_token: "rtk_abc",
    refreshToken: "rtk_def",
    Authorization: "Bearer abc",
    apikey: "key_1",
    api_key: "key_2",
    apiKey: "key_3",
    "x-api-key": "key_4",
    secret: "shh",
    webhook_secret: "whsec_1",
    webhookSecret: "whsec_2",
    client_secret: "cs_sec_1",
    clientSecret: "cs_sec_2",
    private_key: "pk_1",
    privateKey: "pk_2",
    password: "pw",
    cookie: "sid=1",
    "set-cookie": "sid=2; HttpOnly",
    "alice@example.com": 1,
    validDate,
    invalidDate,
    safe: "alice@example.com cus_Abc1",
    list: ["bob@example.com", 123, true, null],
    err,
  };

  const scrubbed = scrubBillingLogDetails(payload, "alice@example.com") as Record<string, unknown>;
  for (const key of [
    "customerId",
    "customer_id",
    "stripe_customer_id",
    "sessionId",
    "session_id",
    "checkoutUrl",
    "checkout_url",
    "URL",
    "Token",
    "access_token",
    "accessToken",
    "refresh_token",
    "refreshToken",
    "Authorization",
    "apikey",
    "api_key",
    "apiKey",
    "x-api-key",
    "secret",
    "webhook_secret",
    "webhookSecret",
    "client_secret",
    "clientSecret",
    "private_key",
    "privateKey",
    "password",
    "cookie",
    "set-cookie",
  ]) {
    assertEquals(scrubbed[key], "[REDACTED]", `expected key "${key}" to be redacted`);
  }
  assertEquals("alice@example.com" in scrubbed, false);
  assertEquals(scrubbed["a***@example.com"], 1);
  assertEquals(scrubbed.validDate, "2026-12-25T12:00:00.000Z");
  assertEquals(scrubbed.invalidDate, "[Invalid Date]");
  assertEquals(scrubbed.safe, "a***@example.com [REDACTED_CUSTOMER]");
  assertEquals(scrubbed.list, ["b***@example.com", 123, true, null]);
  assertEquals(scrubbed.err, { code: "ETIMEDOUT", name: "Error", timedOut: true });

  // Depth > 8 returns "[REDACTED]"
  let nested: unknown = "leaf";
  for (let i = 0; i < 10; i++) {
    nested = { level: nested };
  }
  let cursor: unknown = scrubBillingLogDetails(nested);
  for (let i = 0; i < 9; i++) {
    if (cursor === null || typeof cursor !== "object" || !("level" in cursor)) {
      throw new Error(`expected object with 'level' at depth ${i}`);
    }
    cursor = (cursor as Record<string, unknown>).level;
  }
  assertEquals(cursor, "[REDACTED]");
});

Deno.test("scrubBillingText redacts underscore-delimited Stripe IDs, keys, secrets, and JWTs without touching negative controls", () => {
  assertEquals(scrubBillingText("cus_A_B"), "[REDACTED_CUSTOMER]");
  assertEquals(scrubBillingText("user_cus_Abc123XYZ"), "user_[REDACTED_CUSTOMER]");
  assertEquals(scrubBillingText("cus_Abc123XYZ_suffix"), "[REDACTED_CUSTOMER]");
  assertEquals(scrubBillingText("cs_test_ABC_secret_DEF"), "[REDACTED_SESSION]");
  assertEquals(scrubBillingText("sk_test_A_B"), "[REDACTED_KEY]");
  assertEquals(scrubBillingText("whsec_A_B"), "[REDACTED_SECRET]");
  assertEquals(
    scrubBillingText("token_eyJ0123456789.payload0123.sig01234567"),
    "token_[REDACTED_TOKEN]",
  );
  assertEquals(
    scrubBillingText("eyJ0123456789.payload0123.sig01234567"),
    "[REDACTED_TOKEN]",
  );

  // Negative controls must remain unchanged
  assertEquals(scrubBillingText("focus_123"), "focus_123");
  assertEquals(scrubBillingText("docs_123"), "docs_123");
  assertEquals(
    scrubBillingText("not_a_jwt.payload0123.sig01234567"),
    "not_a_jwt.payload0123.sig01234567",
  );
});

Deno.test("scrubEmailsFromMessage treats literal $ in knownEmail domain as literal text", () => {
  assertEquals(
    scrubEmailsFromMessage("err user@a$&b.com", "user@a$&b.com"),
    "err u***@a$&b.com",
  );
  assertEquals(
    scrubEmailsFromMessage("err user@a$$b.com", "user@a$$b.com"),
    "err u***@a$$b.com",
  );
});

Deno.test("scrubBillingText handles adversarial JWT-like inputs including 256k-char dot-run in linear time", () => {
  const inputs = [
    "eyJ" + "a".repeat(32000),
    "a".repeat(32000),
    "eyJ" + "a".repeat(16000) + "." + "b".repeat(16000),
    "_" + "eyJ0123456789_".repeat(2500),
    "eyJ" + "a.".repeat(128000),
  ];

  for (const input of inputs) {
    const start = performance.now();
    const result = scrubBillingText(input);
    const elapsedMs = performance.now() - start;
    assertEquals(result, input);
    assertEquals(
      elapsedMs < 100,
      true,
      `expected <100ms for input length ${input.length}, got ${elapsedMs.toFixed(2)}ms`,
    );
  }
});

Deno.test("scrubBillingText redacts Round 3 JWT prefix variants and preserves negative control", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
  const cases: Array<{ input: string; expected: string; forbidden: string }> = [
    {
      input: jwt,
      expected: "[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `token_${jwt}`,
      expected: "token_[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `token-${jwt}`,
      expected: "token-[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `auth.${jwt}`,
      expected: "auth.[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `api.v1.${jwt}`,
      expected: "api.v1.[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `ctx.token_${jwt}`,
      expected: "ctx.token_[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: `ctx.token-${jwt}`,
      expected: "ctx.token-[REDACTED_TOKEN]",
      forbidden: jwt,
    },
    {
      input: "token_eyJhbGciOiJIUzI1NiJ9_eyJabc.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      expected: "token_[REDACTED_TOKEN]",
      forbidden: "eyJhbGciOiJIUzI1NiJ9_eyJabc.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    },
    {
      input: "token_eyJshort_eyJ0123456789.payload0123.sig01234567",
      expected: "token_[REDACTED_TOKEN]",
      forbidden: "eyJ0123456789.payload0123.sig01234567",
    },
    {
      input: "eyJ0123456789.payload0123.sig01234567.extra",
      expected: "[REDACTED_TOKEN].extra",
      forbidden: "eyJ0123456789.payload0123.sig01234567",
    },
  ];

  for (const { input, expected, forbidden } of cases) {
    const scrubbed = scrubBillingText(input);
    assertEquals(scrubbed.includes(forbidden), false, `expected raw JWT absent for: ${input}`);
    assertEquals(scrubbed, expected, `unexpected redaction for: ${input}`);
  }

  // Negative control: segment after underscore is shorter than 13 chars
  const negativeControl = "a_eyJshort.payload0123.sig01234567";
  assertEquals(scrubBillingText(negativeControl), negativeControl);
});

Deno.test("extractErrorMessage and buildSafeErrorDiagnostics handle null-prototype objects safely", () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  assertEquals(extractErrorMessage(nullProto), "[Unserializable Error]");
  assertEquals(buildSafeErrorDiagnostics(nullProto), { timedOut: false });

  const nullProtoWithMsg = Object.create(null) as Record<string, unknown>;
  nullProtoWithMsg.message = "timed out";
  nullProtoWithMsg.code = "ETIMEDOUT";
  assertEquals(extractErrorMessage(nullProtoWithMsg), "timed out");
  assertEquals(buildSafeErrorDiagnostics(nullProtoWithMsg), {
    code: "ETIMEDOUT",
    timedOut: true,
  });
});

Deno.test("scrubEmailsFromMessage handles long local-part input in linear time", () => {
  const longInput = "a".repeat(20_000) + "@b";
  const start = performance.now();
  const result = scrubEmailsFromMessage(longInput);
  const elapsedMs = performance.now() - start;
  assertEquals(result, longInput);
  assertEquals(elapsedMs < 100, true, `expected <100ms, got ${elapsedMs.toFixed(2)}ms`);
});

Deno.test("isTimeoutError detects timeout flags, names, codes, and messages", () => {
  assertEquals(isTimeoutError({ timedOut: true }, "anything"), true);
  assertEquals(isTimeoutError({ name: "AbortError" }, "aborted"), true);
  assertEquals(isTimeoutError({ name: "TimeoutError" }, "stopped"), true);
  assertEquals(isTimeoutError({ code: "57014" }, "canceled"), true);
  assertEquals(isTimeoutError({ code: "ETIMEDOUT" }, "err"), true);
  assertEquals(isTimeoutError({ code: "ECONNABORTED" }, "err"), true);
  assertEquals(isTimeoutError(null, "Request timed out"), true);
  assertEquals(isTimeoutError(null, "hit deadline while fetching"), true);
  assertEquals(isTimeoutError({ name: "Error", code: "other" }, "bad request"), false);
  assertEquals(isTimeoutError(undefined, "permission denied"), false);
});

Deno.test("buildSafeErrorDiagnostics returns only non-PII structured fields", () => {
  const err = Object.assign(new TypeError("secret alice@example.com cus_123456"), {
    code: "ECONNABORTED",
  });
  const diag = buildSafeErrorDiagnostics(err);
  assertEquals(diag, { code: "ECONNABORTED", name: "TypeError", timedOut: true });
  assertEquals("message" in diag, false);

  assertEquals(
    buildSafeErrorDiagnostics({ code: "resource_missing", name: "StripeError", message: "bob@x.com" }),
    { code: "resource_missing", name: "StripeError", timedOut: false },
  );
  assertEquals(
    buildSafeErrorDiagnostics("deadline exceeded for secret@example.com"),
    { timedOut: true },
  );
  assertEquals(
    buildSafeErrorDiagnostics({
      code: `owner@example.com ${"c".repeat(150)}`,
      name: `cus_Secret999 ${"n".repeat(150)}`,
    }, "owner@example.com"),
    {
      code: `o***@example.com ${"c".repeat(150)}`.slice(0, 120),
      name: `[REDACTED_CUSTOMER] ${"n".repeat(150)}`.slice(0, 120),
      timedOut: false,
    },
  );
  const longDiag = buildSafeErrorDiagnostics({
    code: "x".repeat(200),
    name: "y".repeat(200),
  });
  assertEquals(longDiag.code?.length, 120);
  assertEquals(longDiag.name?.length, 120);
  assertEquals(buildSafeErrorDiagnostics({ code: 123, name: null }), { timedOut: false });
  assertEquals(buildSafeErrorDiagnostics(null), { timedOut: false });
});

Deno.test("createEmailScrubbedLogStep scrubs step and details using getKnownEmail", () => {
  const recorded: Array<{ step: string; details?: unknown }> = [];
  const logStep = createEmailScrubbedLogStep(
    (step, details) => {
      recorded.push(details === undefined ? { step } : { step, details });
    },
    () => "owner@example.com",
  );

  logStep("Looking up owner@example.com cus_ABC123");
  logStep("Fetched session cs_test_999", {
    note: "for OWNER@example.com",
    customerId: "cus_ABC123",
  });

  assertEquals(recorded, [
    { step: "Looking up o***@example.com [REDACTED_CUSTOMER]" },
    {
      step: "Fetched session [REDACTED_SESSION]",
      details: {
        note: "for o***@example.com",
        customerId: "[REDACTED]",
      },
    },
  ]);

  const noEmailRecorded: Array<{ step: string; details?: unknown }> = [];
  const logStepNoGetter = createEmailScrubbedLogStep((step, details) => {
    noEmailRecorded.push({ step, details });
  });
  logStepNoGetter("step for jane@example.com", { email: "jane@example.com" });
  assertEquals(noEmailRecorded, [
    { step: "step for j***@example.com", details: { email: "j***@example.com" } },
  ]);

  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
  const jwtRecorded: Array<{ step: string; details?: unknown }> = [];
  const jwtLogStep = createEmailScrubbedLogStep((step, details) => {
    jwtRecorded.push({ step, details });
  });
  jwtLogStep(`header ctx.token_${jwt} and token-${jwt}`, {
    primary: `ctx.token_${jwt}`,
    secondary: `token-${jwt}`,
  });
  assertEquals(jwtRecorded, [
    {
      step: "header ctx.token_[REDACTED_TOKEN] and token-[REDACTED_TOKEN]",
      details: {
        primary: "ctx.token_[REDACTED_TOKEN]",
        secondary: "token-[REDACTED_TOKEN]",
      },
    },
  ]);
  assertEquals(JSON.stringify(jwtRecorded).includes(jwt), false);
});

Deno.test("#796 regression: redacts chained JWTs, signature _eyJ, embedded Stripe tokens, and 256k chains in linear time", () => {
  const jwt1 = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMTExMTExMTExIn0.sigOne1234567890";
  const jwt2 = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyMjIyMjIyMjIyIn0.sigTwo1234567890";
  const jwt3 = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIzMzMzMzMzMzMzIn0.sigThree12345678";

  // 1) Underscore-chained JWTs
  const underscoreChained = `${jwt1}_${jwt2}`;
  const underscoreScrubbed = scrubBillingText(underscoreChained);
  assertEquals(underscoreScrubbed.includes(jwt1), false);
  assertEquals(underscoreScrubbed.includes(jwt2), false);
  assertEquals(underscoreScrubbed, "[REDACTED_TOKEN]_[REDACTED_TOKEN]");

  // 2) Hyphen-chained JWTs
  const hyphenChained = `${jwt1}-${jwt2}`;
  const hyphenScrubbed = scrubBillingText(hyphenChained);
  assertEquals(hyphenScrubbed.includes(jwt1), false);
  assertEquals(hyphenScrubbed.includes(jwt2), false);
  assertEquals(hyphenScrubbed, "[REDACTED_TOKEN]-[REDACTED_TOKEN]");

  // 3) 3-way chained JWTs with prefix and trailing suffix
  const threeWay = `ctx.token_${jwt1}-${jwt2}_${jwt3}.extra`;
  const threeWayScrubbed = scrubBillingText(threeWay);
  assertEquals(threeWayScrubbed.includes(jwt1), false);
  assertEquals(threeWayScrubbed.includes(jwt2), false);
  assertEquals(threeWayScrubbed.includes(jwt3), false);
  assertEquals(
    threeWayScrubbed,
    "ctx.token_[REDACTED_TOKEN]-[REDACTED_TOKEN]_[REDACTED_TOKEN].extra",
  );

  // 4) Single JWT containing _eyJ... inside its signature stays fully redacted
  const jwtWithEyJInSig = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigStart_eyJinsideSig123456";
  const sigEyJScrubbed = scrubBillingText(jwtWithEyJInSig);
  assertEquals(sigEyJScrubbed.includes("sigStart_eyJinsideSig123456"), false);
  assertEquals(sigEyJScrubbed, "[REDACTED_TOKEN]");

  // 5) JWT containing _cs_, _cus_, and _whsec_ inside payload/signature redacts completely (pattern ordering)
  const jwtWithEmbeddedStripe =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx_cs_1234567890_cus_1234567890In0.sig_whsec_abc123_end";
  const embeddedScrubbed = scrubBillingText(jwtWithEmbeddedStripe);
  assertEquals(embeddedScrubbed.includes("cs_1234567890"), false);
  assertEquals(embeddedScrubbed.includes("cus_1234567890"), false);
  assertEquals(embeddedScrubbed.includes("whsec_abc123"), false);
  assertEquals(embeddedScrubbed, "[REDACTED_TOKEN]");

  // 6) 256k-char chained JWTs redact completely in linear time (< 100ms)
  const unit = `${jwt1}_`;
  const repeatCount = Math.ceil(256_000 / unit.length);
  const longChain = Array.from({ length: repeatCount }, () => jwt1).join("_");
  const expectedLongChain = Array.from({ length: repeatCount }, () => "[REDACTED_TOKEN]").join("_");
  const start = performance.now();
  const longResult = scrubBillingText(longChain);
  const elapsedMs = performance.now() - start;
  assertEquals(longResult, expectedLongChain);
  assertEquals(
    elapsedMs < 100,
    true,
    `expected <100ms for ${longChain.length}-char chained JWTs, got ${elapsedMs.toFixed(2)}ms`,
  );
});
