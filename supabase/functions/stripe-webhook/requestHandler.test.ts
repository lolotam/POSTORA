import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import type { HandleResult, StripeEventLike } from "./handlers.ts";
import { handleWebhookRequest, type WebhookRequestDeps } from "./requestHandler.ts";
import { verifyStripeEvent, type VerifyResult } from "./verifyEvent.ts";
import {
  makeTestStripeKey,
  makeTestWebhookSecret,
  signStripePayload,
} from "./testSignHelper.ts";

const handlerSigningKey = makeTestWebhookSecret("handler");

function makeFakeEvent(id = "evt_1", type = "checkout.session.completed"): Stripe.Event {
  return {
    id,
    object: "event",
    type,
    data: { object: {} },
  } as unknown as Stripe.Event;
}

function makeDeps(overrides: Partial<WebhookRequestDeps> = {}) {
  const calls: string[] = [];
  const failedEvents: Array<{ eventId: string; attempts: number; message: string }> = [];
  const ignoredEvents: Array<{ eventId: string; attempts: number; reason: string }> = [];
  const completedEvents: Array<{ eventId: string; attempts: number }> = [];
  const loggedEvents: Array<{ level: string; eventType: string; message: string }> = [];
  const alerts: Array<{ eventType: string; message: string; eventId?: string }> = [];

  const deps: WebhookRequestDeps = {
    hasConfig: true,
    // deno-lint-ignore require-await
    verifyEvent: async (): Promise<VerifyResult> => ({ ok: true, event: makeFakeEvent() }),
    // deno-lint-ignore require-await
    claimEvent: async () => {
      calls.push("claimEvent");
      return { outcome: "claimed", attempts: 1 };
    },
    // deno-lint-ignore require-await
    completeEvent: async (eventId, attempts) => {
      calls.push("completeEvent");
      completedEvents.push({ eventId, attempts });
    },
    // deno-lint-ignore require-await
    ignoreEvent: async (eventId, attempts, reason) => {
      calls.push("ignoreEvent");
      ignoredEvents.push({ eventId, attempts, reason });
    },
    // deno-lint-ignore require-await
    failEvent: async (eventId, attempts, message) => {
      calls.push("failEvent");
      failedEvents.push({ eventId, attempts, message });
    },
    // deno-lint-ignore require-await
    handleEvent: async (_event: StripeEventLike, _attempts: number): Promise<HandleResult> => {
      calls.push("handleEvent");
      return { outcome: "processed", userId: "user_1" };
    },
    logStep: () => {},
    // deno-lint-ignore require-await
    logWebhookEvent: async (level, eventType, message) => {
      loggedEvents.push({ level, eventType, message });
    },
    // deno-lint-ignore require-await
    sendFailureAlert: async (eventType, message, eventId) => {
      alerts.push({ eventType, message, eventId });
    },
    ...overrides,
  };

  return { deps, calls, failedEvents, ignoredEvents, completedEvents, loggedEvents, alerts };
}

function makeReq(headers: Record<string, string> = {}, body = "{}", method = "POST"): Request {
  return new Request("https://example.invalid/functions/v1/stripe-webhook", {
    method,
    headers,
    body: method === "OPTIONS" ? undefined : body,
  });
}

Deno.test("OPTIONS returns 200", async () => {
  const { deps } = makeDeps();
  const res = await handleWebhookRequest(makeReq({}, "", "OPTIONS"), deps);
  assertEquals(res.status, 200);
});

Deno.test("missing config returns 500", async () => {
  const { deps } = makeDeps({ hasConfig: false });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "Webhook is not configured" });
});

Deno.test("missing stripe-signature header returns 400", async () => {
  const { deps } = makeDeps();
  const res = await handleWebhookRequest(makeReq({}), deps);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "Missing signature" });
});

Deno.test("invalid_signature returns 400 and does not call handler", async () => {
  const { deps, calls } = makeDeps({
    // deno-lint-ignore require-await
    verifyEvent: async () => ({
      ok: false,
      reason: "invalid_signature",
      detail: "StripeSignatureVerificationError: mismatch",
    }),
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=bad" }), deps);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "Invalid signature" });
  assertEquals(calls.includes("handleEvent"), false);
  assertEquals(calls.includes("claimEvent"), false);
});

Deno.test("verification_unavailable returns 500 and does not call handler", async () => {
  const { deps, calls } = makeDeps({
    // deno-lint-ignore require-await
    verifyEvent: async () => ({
      ok: false,
      reason: "verification_unavailable",
      detail: "Error: subtle crypto unavailable",
    }),
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "Signature verification unavailable" });
  assertEquals(calls.includes("handleEvent"), false);
});

Deno.test("claim duplicate returns 200 with duplicate: true and skips handler", async () => {
  const { deps, calls } = makeDeps({
    // deno-lint-ignore require-await
    claimEvent: async () => ({ outcome: "duplicate", attempts: 1 }),
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { received: true, duplicate: true });
  assertEquals(calls.includes("handleEvent"), false);
});

Deno.test("claim in_progress returns 409 and skips handler", async () => {
  const { deps, calls } = makeDeps({
    // deno-lint-ignore require-await
    claimEvent: async () => ({ outcome: "in_progress", attempts: 1 }),
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 409);
  assertEquals(await res.json(), { error: "Event is being processed" });
  assertEquals(calls.includes("handleEvent"), false);
});

Deno.test("claim throws returns 500, logs persistent error + failure alert, and skips handler", async () => {
  const { deps, calls, loggedEvents, alerts } = makeDeps({
    // deno-lint-ignore require-await
    claimEvent: async () => {
      throw new Error("DB connection failed");
    },
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "Webhook processing failed" });
  assertEquals(calls.includes("handleEvent"), false);
  assertEquals(loggedEvents.length, 1);
  assertEquals(loggedEvents[0].level, "error");
  assertEquals(alerts.length, 1);
});

Deno.test("handler processed calls completeEvent with attempts and returns 200", async () => {
  const { deps, completedEvents } = makeDeps();
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { received: true });
  assertEquals(completedEvents, [{ eventId: "evt_1", attempts: 1 }]);
});

Deno.test("handler ignored calls ignoreEvent with attempts and reason and returns 200", async () => {
  const { deps, ignoredEvents } = makeDeps({
    // deno-lint-ignore require-await
    handleEvent: async () => ({ outcome: "ignored", reason: "unhandled_type" }),
  });
  const res = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { received: true });
  assertEquals(ignoredEvents, [{ eventId: "evt_1", attempts: 1, reason: "unhandled_type" }]);
});

Deno.test("handler throw marks failEvent with attempts, redacts secrets, hides raw message from body, alerts only when attempts === 1", async () => {
  const secretErrMsg = "upsertForUser failed: 42P10 with Bearer my_secret_token_value";

  const firstAttempt = makeDeps({
    // deno-lint-ignore require-await
    claimEvent: async () => ({ outcome: "claimed", attempts: 1 }),
    // deno-lint-ignore require-await
    handleEvent: async () => {
      throw new Error(secretErrMsg);
    },
  });
  const r1 = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), firstAttempt.deps);
  assertEquals(r1.status, 500);
  const body1 = await r1.text();
  assertEquals(body1.includes("42P10"), false);
  assertEquals(JSON.parse(body1), { error: "Webhook processing failed" });
  assertEquals(firstAttempt.failedEvents[0].attempts, 1);
  assertEquals(firstAttempt.failedEvents[0].message.includes("my_secret_token_value"), false);
  assertEquals(firstAttempt.failedEvents[0].message.includes("[REDACTED]"), true);
  assertEquals(firstAttempt.alerts.length, 1);

  const thirdAttempt = makeDeps({
    // deno-lint-ignore require-await
    claimEvent: async () => ({ outcome: "claimed", attempts: 3 }),
    // deno-lint-ignore require-await
    handleEvent: async () => {
      throw new Error("DB timeout");
    },
  });
  const r3 = await handleWebhookRequest(makeReq({ "stripe-signature": "t=1,v1=a" }), thirdAttempt.deps);
  assertEquals(r3.status, 500);
  assertEquals(thirdAttempt.failedEvents, [{ eventId: "evt_1", attempts: 3, message: "DB timeout" }]);
  assertEquals(thirdAttempt.alerts.length, 0);
});

Deno.test("end-to-end with real verifyStripeEvent and HMAC signature returns 200", async () => {
  const stripe = new Stripe(makeTestStripeKey(), {
    apiVersion: "2025-08-27.basil",
  });
  const payload = JSON.stringify({
    id: "evt_e2e_1",
    object: "event",
    type: "payment_intent.succeeded",
    created: 1700000000,
    data: { object: { id: "pi_1" } },
  });
  const signature = await signStripePayload(
    payload,
    handlerSigningKey,
    Math.floor(Date.now() / 1000),
  );

  const { deps, completedEvents, ignoredEvents } = makeDeps({
    verifyEvent: (body, sig) => verifyStripeEvent(stripe, body, sig, handlerSigningKey),
    // deno-lint-ignore require-await
    handleEvent: async (event) => {
      assertEquals(event.id, "evt_e2e_1");
      return { outcome: "ignored", reason: "unhandled_type" };
    },
  });

  const res = await handleWebhookRequest(
    makeReq({ "stripe-signature": signature }, payload),
    deps,
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { received: true });
  assertEquals(completedEvents, []);
  assertEquals(ignoredEvents, [{ eventId: "evt_e2e_1", attempts: 1, reason: "unhandled_type" }]);
});
