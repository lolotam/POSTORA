import { assertEquals, assertRejects, assertThrows } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { assertProviderUrl, providerFetch } from './providerUrlPolicy.ts';
import { redactProviderError, sanitizeErrorCode, sanitizeHeaderValue } from './ai-routing-errors.ts';

Deno.test('the seeded Moonshot endpoint passes the exact-host policy', () => {
  assertEquals(assertProviderUrl('https://api.moonshot.ai/v1').hostname, 'api.moonshot.ai');
  assertThrows(() => assertProviderUrl('https://api.moonshot.ai.evil.test/v1'));
});

Deno.test('provider URLs reject private, metadata, disguised and arbitrary hosts', () => {
  for (const url of ['http://api.openai.com/v1', 'https://127.0.0.1', 'https://10.0.0.1',
    'https://172.16.0.1', 'https://192.168.1.1', 'https://169.254.169.254/latest/meta-data',
    'https://[::1]', 'https://[fe80::1]', 'https://[::ffff:127.0.0.1]',
    'https://localhost', 'https://metadata.google.internal', 'https://2130706433',
    'https://0177.0.0.1', 'https://api.openai.com.evil.test', 'https://evil.test',
    'https://api.openai.com:8443', 'https://user:secret@api.openai.com']) {
    assertThrows(() => assertProviderUrl(url));
  }
  assertEquals(assertProviderUrl('https://api.openai.com/v1').hostname, 'api.openai.com');
});

Deno.test('provider transport refuses redirects without following them', async () => {
  let calls = 0;
  const transport = providerFetch((async (_input, init) => {
    calls++;
    assertEquals(init?.redirect, 'error');
    return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } });
  }) as typeof fetch);
  await assertRejects(() => transport('https://api.openai.com/v1'), Error, 'redirects');
  assertEquals(calls, 1);
  await assertRejects(() => transport('https://localhost/'));
  assertEquals(calls, 1);
});

Deno.test('standalone and whitespace credential parameters are redacted', () => {
  for (const boundary of ['', ' ', '?', '&', '\n']) {
    for (const key of ['api_key', 'api-key', 'token', 'access_token', 'secret', 'password', 'auth']) {
      assertEquals(redactProviderError(`${boundary}${key}=encoded%2Bvalue`, 'other-key'), `${boundary}${key}=[REDACTED]`);
    }
  }
});

Deno.test('redactProviderError strips Bearer, JWT, hex/base64 tokens before truncating, and sanitizeErrorCode/HeaderValue harden codes and headers', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.signature_part_here';
  const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const padding = `${'x'.repeat(174)} `;
  const crossBoundary = `${padding}Bearer secret_token_spanning_200_boundary`;
  const redactedTruncated = redactProviderError(crossBoundary, '', 200);
  assertEquals(redactedTruncated.includes('secret_token'), false);
  assertEquals(redactedTruncated.includes('[REDACTED]'), true);
  assertEquals(redactedTruncated.length <= 200, true);

  const combined = redactProviderError(`err Bearer tok123456 jwt=${jwt} hex=${hex} {"refresh_token":"rt-secret-val"}`, '');
  assertEquals(combined.includes('tok123456'), false);
  assertEquals(combined.includes(jwt), false);
  assertEquals(combined.includes(hex), false);
  assertEquals(combined.includes('rt-secret-val'), false);

  assertEquals(sanitizeErrorCode('rate_limit_exceeded'), 'rate_limit_exceeded');
  assertEquals(sanitizeErrorCode('HTTP.429-retry'), 'http.429-retry');
  assertEquals(sanitizeErrorCode(jwt), undefined);
  assertEquals(sanitizeErrorCode('Bearer tok123456'), undefined);
  assertEquals(sanitizeErrorCode(["sk", "ant", "api03", "1234567890abcdef"].join("-")), undefined);
  assertEquals(sanitizeErrorCode('a'.repeat(65)), undefined);
  assertEquals(sanitizeHeaderValue('line1\r\nline2 中文🚀'), 'line1 line2');
});

Deno.test('sanitizeErrorCode and redactProviderError strip short non-token-shaped known credentials before normalizing or truncating', () => {
  const shortCred = 'abc123';
  assertEquals(sanitizeErrorCode(shortCred, shortCred), undefined);
  assertEquals(sanitizeErrorCode('ABC123', shortCred), undefined);
  assertEquals(sanitizeErrorCode(`err_${shortCred}_denied`, [shortCred]), undefined);
  assertEquals(sanitizeErrorCode('rate_limit_exceeded', [shortCred]), 'rate_limit_exceeded');
  assertEquals(
    redactProviderError('upstream code abc123 and secondary xyz789', ['abc', 'abc123', 'xyz789'], 100),
    'upstream code [REDACTED] and secondary [REDACTED]',
  );
});

Deno.test('Issue #567: redactProviderError strips URL-encoded, mixed-case percent escapes, and JSON-escaped forms without choking on lone surrogates', () => {
  const sampleValue = 'test-token-MixedCase+/="1"\\2';
  const urlEncodedUpper = encodeURIComponent(sampleValue);
  const urlEncodedLower = urlEncodedUpper.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());
  let escapeIndex = 0;
  const urlEncodedMixed = urlEncodedUpper.replace(/%[0-9A-F]{2}/g, (hex) =>
    (escapeIndex++ % 2 === 0 ? hex.toLowerCase() : hex.toUpperCase()),
  );
  const jsonEscaped = JSON.stringify(sampleValue).slice(1, -1);
  const slashEscaped = jsonEscaped.replace(/\//g, '\\/');

  for (const encoded of [urlEncodedUpper, urlEncodedLower, urlEncodedMixed, jsonEscaped, slashEscaped]) {
    const out = redactProviderError(`failed calling path/${encoded}/tokens`, sampleValue, 200);
    assertEquals(out.includes(encoded), false, `encoded form ${encoded} must be redacted`);
    assertEquals(out.includes('[REDACTED]'), true);
  }

  // Literal character case must remain exact (only %XX hex digits match case-insensitively).
  const wrongLiteralCase = urlEncodedLower.replace('MixedCase', 'mixedcase');
  const untouched = redactProviderError(`failed calling path/${wrongLiteralCase}/tokens`, sampleValue, 200);
  assertEquals(untouched.includes(wrongLiteralCase), true);

  // Unpaired UTF-16 surrogates in knownSecrets must never throw URIError and must still redact literal secret.
  const loneHigh = 'test-surrogate-\uD800-part';
  const loneLow = 'test-surrogate-\uDC00-part';
  assertEquals(redactProviderError(`failed ${loneHigh} end`, loneHigh, 200), 'failed [REDACTED] end');
  assertEquals(redactProviderError(`failed ${loneLow} end`, loneLow, 200), 'failed [REDACTED] end');
  assertEquals(sanitizeErrorCode('rate_limit_exceeded', [loneHigh, loneLow]), 'rate_limit_exceeded');
});

Deno.test('the AtlasCloud host passes the exact-host policy', () => {
  assertEquals(assertProviderUrl('https://api.atlascloud.ai/api/v1').hostname, 'api.atlascloud.ai');
  assertThrows(() => assertProviderUrl('https://api.atlascloud.ai.evil.test/api/v1'));
});
