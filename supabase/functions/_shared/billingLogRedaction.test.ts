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
});

Deno.test("scrubBillingText scrubs emails, Stripe IDs, checkout URLs, bearer tokens, and JWTs", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
  const input = [
    "email=alice@example.com",
    "url=https://checkout.stripe.com/c/pay/cs_test_abc123?prefilled_email=x",
    "session=cs_live_xyz789",
    "customer=cus_Abc123XYZ",
    "auth=Bearer secret_token.value-123",
    `jwt=${jwt}`,
    "note=ok",
  ].join(" ");

  const scrubbed = scrubBillingText(input, "alice@example.com");
  assertEquals(scrubbed.includes("alice@example.com"), false);
  assertEquals(scrubbed.includes("checkout.stripe.com"), false);
  assertEquals(scrubbed.includes("cs_live_xyz789"), false);
  assertEquals(scrubbed.includes("cus_Abc123XYZ"), false);
  assertEquals(scrubbed.includes("secret_token.value-123"), false);
  assertEquals(scrubbed.includes(jwt), false);
  assertEquals(
    scrubbed,
    "email=a***@example.com url=[REDACTED_URL] session=[REDACTED_SESSION] customer=[REDACTED_CUSTOMER] auth=Bearer [REDACTED] jwt=[REDACTED_TOKEN] note=ok",
  );
});

Deno.test("scrubBillingLogDetails redacts sensitive keys, Errors, arrays, and deep nesting", () => {
  const err = Object.assign(new Error("failed for alice@example.com cus_Secret999"), {
    code: "ETIMEDOUT",
  });
  const payload = {
    customerId: "cus_123",
    customer_id: "cus_456",
    sessionId: "cs_test_123",
    session_id: "cs_live_456",
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_123",
    URL: "https://example.com/private",
    Token: "tok_abc",
    access_token: "atk_abc",
    refresh_token: "rtk_abc",
    Authorization: "Bearer abc",
    apikey: "key_1",
    api_key: "key_2",
    secret: "shh",
    password: "pw",
    cookie: "sid=1",
    safe: "alice@example.com cus_Abc1",
    list: ["bob@example.com", 123, true, null],
    err,
  };

  const scrubbed = scrubBillingLogDetails(payload, "alice@example.com") as Record<string, unknown>;
  for (const key of [
    "customerId",
    "customer_id",
    "sessionId",
    "session_id",
    "checkoutUrl",
    "URL",
    "Token",
    "access_token",
    "refresh_token",
    "Authorization",
    "apikey",
    "api_key",
    "secret",
    "password",
    "cookie",
  ]) {
    assertEquals(scrubbed[key], "[REDACTED]", `expected key "${key}" to be redacted`);
  }
  assertEquals(scrubbed.safe, "a***@example.com [REDACTED_CUSTOMER]");
  assertEquals(scrubbed.list, ["b***@example.com", 123, true, null]);
  assertEquals(scrubbed.err, { code: "ETIMEDOUT", name: "Error", timedOut: true });

  // Depth > 8 returns "[REDACTED]"
  let nested: unknown = "leaf";
  for (let i = 0; i < 10; i++) {
    nested = { level: nested };
  }
  let cursor = scrubBillingLogDetails(nested) as Record<string, unknown>;
  for (let i = 0; i < 9; i++) {
    cursor = cursor.level as Record<string, unknown>;
  }
  assertEquals(cursor, "[REDACTED]");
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
});
