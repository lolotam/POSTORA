import { assertEquals, assertMatch, assertNotEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { verifyStripeEvent } from "./verifyEvent.ts";
import {
  makeTestStripeKey,
  makeTestWebhookSecret,
  signStripePayload,
} from "./testSignHelper.ts";

const signingKey = makeTestWebhookSecret("primary");
const otherSigningKey = makeTestWebhookSecret("other");

function makeStripeClient(): Stripe {
  return new Stripe(makeTestStripeKey(), {
    apiVersion: "2025-08-27.basil",
  });
}

const SAMPLE_EVENT_BODY = JSON.stringify({
  id: "evt_test_fixture_1",
  object: "event",
  type: "checkout.session.completed",
  created: 1700000000,
  data: { object: { id: "cs_test_fixture_1" } },
});

Deno.test("verifyStripeEvent: valid HMAC signature with current timestamp returns ok and parsed event", async () => {
  const stripe = makeStripeClient();
  const now = Math.floor(Date.now() / 1000);
  const sig = await signStripePayload(SAMPLE_EVENT_BODY, signingKey, now);

  const result = await verifyStripeEvent(stripe, SAMPLE_EVENT_BODY, sig, signingKey);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.event.id, "evt_test_fixture_1");
    assertEquals(result.event.type, "checkout.session.completed");
  }
});

Deno.test("verifyStripeEvent: tampered body fails with invalid_signature", async () => {
  const stripe = makeStripeClient();
  const now = Math.floor(Date.now() / 1000);
  const sig = await signStripePayload(SAMPLE_EVENT_BODY, signingKey, now);
  const tamperedBody = SAMPLE_EVENT_BODY.replace("evt_test_fixture_1", "evt_test_fixture_2");

  const result = await verifyStripeEvent(stripe, tamperedBody, sig, signingKey);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.reason, "invalid_signature");
    assertEquals(result.detail.includes(signingKey), false);
    assertEquals(result.detail.includes(sig), false);
  }
});

Deno.test("verifyStripeEvent: body signed with wrong secret fails with invalid_signature", async () => {
  const stripe = makeStripeClient();
  const now = Math.floor(Date.now() / 1000);
  const sig = await signStripePayload(SAMPLE_EVENT_BODY, otherSigningKey, now);

  const result = await verifyStripeEvent(stripe, SAMPLE_EVENT_BODY, sig, signingKey);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.reason, "invalid_signature");
    assertEquals(result.detail.includes(signingKey), false);
    assertEquals(result.detail.includes(sig), false);
  }
});

Deno.test("verifyStripeEvent: timestamp older than tolerance fails with invalid_signature", async () => {
  const stripe = makeStripeClient();
  const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
  const sig = await signStripePayload(SAMPLE_EVENT_BODY, signingKey, tenMinutesAgo);

  const result = await verifyStripeEvent(stripe, SAMPLE_EVENT_BODY, sig, signingKey);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.reason, "invalid_signature");
  }
});

Deno.test("verifyStripeEvent: header missing v1 signature fails with invalid_signature", async () => {
  const stripe = makeStripeClient();
  const now = Math.floor(Date.now() / 1000);
  const headerWithoutV1 = `t=${now}`;

  const result = await verifyStripeEvent(stripe, SAMPLE_EVENT_BODY, headerWithoutV1, signingKey);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.reason, "invalid_signature");
    assertEquals(result.detail.includes(headerWithoutV1), false);
  }
});

Deno.test("verifyStripeEvent: unexpected non-signature error maps to verification_unavailable without leaking secret or signature", async () => {
  const brokenStripe = {
    webhooks: {
      constructEventAsync: () => {
        throw new Error(`boom with ${signingKey} Bearer tok_1234567890abcdef and v1=0123456789abcdef0123`);
      },
    },
  } as unknown as Stripe;

  const result = await verifyStripeEvent(brokenStripe, SAMPLE_EVENT_BODY, "t=1,v1=abc", signingKey);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.reason, "verification_unavailable");
    assertMatch(result.detail, /^Error:/);
    assertEquals(result.detail.includes(signingKey), false);
    assertEquals(result.detail.includes("t=1,v1=abc"), false);
    assertEquals(result.detail.includes("tok_1234567890abcdef"), false);
    assertEquals(result.detail.includes("0123456789abcdef0123"), false);
  }
});

Deno.test("regression: synchronous constructEvent throws non-signature error in Deno", async () => {
  const stripe = makeStripeClient();
  const now = Math.floor(Date.now() / 1000);
  const sig = await signStripePayload(SAMPLE_EVENT_BODY, signingKey, now);

  let caught: unknown = null;
  try {
    stripe.webhooks.constructEvent(SAMPLE_EVENT_BODY, sig, signingKey);
  } catch (err) {
    caught = err;
  }

  assertNotEquals(caught, null);
  assertEquals(caught instanceof Stripe.errors.StripeSignatureVerificationError, false);
});
