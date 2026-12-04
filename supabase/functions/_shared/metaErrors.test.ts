import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { isPermanentMetaError, classifyMetaFailure, parseMetaError } from "./metaErrors.ts";

Deno.test("OAuthException code 190 is a permanent auth failure", () => {
  assertEquals(
    isPermanentMetaError({ type: "OAuthException", code: 190, transient: false }),
    true,
  );
});

Deno.test("each documented permanent subcode escalates", () => {
  for (const sub of [458, 460, 463, 467]) {
    assertEquals(
      isPermanentMetaError({ type: "OAuthException", code: 200, error_subcode: sub, transient: false }),
      true,
      `subcode ${sub} should be permanent`,
    );
  }
});

Deno.test("an unrelated ID containing 190 is NOT permanent", () => {
  // The regression guard for the substring trap: PERMANENT_AUTH_ERRORS matches
  // substrings, so a numeric code in that list would match this message and latch
  // a healthy account to needs_reauth forever.
  assertEquals(
    isPermanentMetaError({
      type: "OAuthException",
      code: 100,
      message: "(#100) Object with ID '1190345' does not exist",
      transient: false,
    }),
    false,
  );
});

Deno.test("a transient failure is never permanent, whatever its code", () => {
  assertEquals(isPermanentMetaError({ type: "OAuthException", code: 190, transient: true }), false);
});

Deno.test("parseMetaError extracts the sanitized fields and marks 5xx transient", () => {
  const permanent = parseMetaError(400, {
    error: { type: "OAuthException", code: 190, error_subcode: 463, message: "Session expired" },
  });
  assertEquals(permanent.type, "OAuthException");
  assertEquals(permanent.code, 190);
  assertEquals(permanent.error_subcode, 463);
  assertEquals(permanent.transient, false);

  assertEquals(parseMetaError(503, { error: { message: "upstream" } }).transient, true);
});

Deno.test("a rate limit is transient, so three of them cannot latch an account", () => {
  // 429 is not >= 500. Without explicit handling this reads as a hard failure and, after
  // three, crosses the ceiling and retires a healthy account.
  for (const code of [4, 17, 32, 613]) {
    assertEquals(
      parseMetaError(429, { error: { type: "OAuthException", code, message: "rate limited" } }).transient,
      true,
      `code ${code} is a rate limit and must be transient`,
    );
  }
});

Deno.test("structured permanent evidence outranks a 5xx status", () => {
  // A revoked grant reported alongside a server error must not be retried forever.
  assertEquals(
    parseMetaError(500, {
      error: { type: "OAuthException", code: 190, error_subcode: 463, message: "Session expired" },
    }).transient,
    false,
  );
});

Deno.test("parseMetaError survives a body with no error object", () => {
  const e = parseMetaError(200, { nonsense: true });
  assertEquals(e.transient, false);
  assertEquals(e.code, undefined);
});

Deno.test("each failure code is classified by what retrying it can achieve", () => {
  const expected: Array<[number, string]> = [
    [4, "rate_limit"], [17, "rate_limit"], [32, "rate_limit"], [613, "rate_limit"],
    [1, "transient"], [2, "transient"],
    [10, "auth"], [102, "auth"], [190, "auth"], [200, "auth"],
    [100, "request"], [210, "request"], [9007, "request"],
  ];
  for (const [code, kind] of expected) {
    assertEquals(classifyMetaFailure({ code }), kind, `code ${code}`);
  }
  assertEquals(classifyMetaFailure({ code: 9007, is_transient: true }), "transient");
  assertEquals(classifyMetaFailure({ type: "OAuthException", code: 100, error_subcode: 463 }), "auth");
});

Deno.test("an ordinary refusal is a request failure even when Meta types it OAuthException", () => {
  // Meta labels "Invalid parameter" (code 100) an OAuthException as well, so the type alone
  // must never read as an auth failure: that is what a refused cover looks like.
  assertEquals(classifyMetaFailure({ type: "OAuthException", code: 100 }), "request");
  assertEquals(classifyMetaFailure({}), "request");
});

Deno.test("the HTTP status turns an ordinary code into a transient failure, but never outranks structured evidence", () => {
  for (const status of [408, 425, 429, 500, 503]) {
    assertEquals(classifyMetaFailure({ code: 100 }, status), "transient", `status ${status}`);
    assertEquals(classifyMetaFailure({}, status), "transient", `unclassified body status ${status}`);
  }
  assertEquals(classifyMetaFailure({ code: 100 }, 400), "request");
  assertEquals(classifyMetaFailure({ type: "OAuthException", code: 190 }, 500), "auth");
  assertEquals(classifyMetaFailure({ code: 4 }, 429), "rate_limit");
});

Deno.test("bare HTTP 401 and 403 classify as auth unless explicitly rate-limited or transient", () => {
  for (const status of [401, 403]) {
    assertEquals(classifyMetaFailure({}, status), "auth", `empty body HTTP ${status}`);
    assertEquals(classifyMetaFailure({ is_transient: false }, status), "auth", `non-transient HTTP ${status}`);
  }
  assertEquals(classifyMetaFailure({ code: 4 }, 403), "rate_limit");
  assertEquals(classifyMetaFailure({ code: 2 }, 403), "transient");
  assertEquals(classifyMetaFailure({ is_transient: true }, 403), "transient");
});

Deno.test("structured non-auth Graph error codes under HTTP 403 classify as request failures", () => {
  assertEquals(classifyMetaFailure({ code: 210 }, 403), "request");
  assertEquals(classifyMetaFailure({ code: 100 }, 403), "request");
  assertEquals(classifyMetaFailure({ code: 190 }, 403), "auth");
  assertEquals(classifyMetaFailure({ code: 210 }, 503), "transient");
});

Deno.test("HTTP 401 classifies as auth even when Meta attaches an unrecognized numeric Graph code", () => {
  assertEquals(classifyMetaFailure({ code: 100 }, 401), "auth");
  assertEquals(classifyMetaFailure({ code: 210 }, 401), "auth");
  assertEquals(classifyMetaFailure({ code: 4 }, 401), "rate_limit");
  assertEquals(classifyMetaFailure({ code: 2 }, 401), "transient");
  assertEquals(classifyMetaFailure({ is_transient: true }, 401), "transient");
});
