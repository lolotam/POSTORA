import type { ClaimOutcome } from "./eventLedger.ts";
import type { HandleResult, StripeEventLike } from "./handlers.ts";
import type { VerifyResult } from "./verifyEvent.ts";

export interface WebhookRequestDeps {
  hasConfig: boolean;
  verifyEvent: (body: string, signature: string) => Promise<VerifyResult>;
  claimEvent: (eventId: string, eventType: string) => Promise<{ outcome: ClaimOutcome; attempts: number }>;
  completeEvent: (eventId: string) => Promise<void>;
  ignoreEvent: (eventId: string, reason: string) => Promise<void>;
  failEvent: (eventId: string, message: string) => Promise<void>;
  handleEvent: (event: StripeEventLike) => Promise<HandleResult>;
  logStep: (step: string, details?: unknown) => void;
  logWebhookEvent: (
    level: "info" | "warn" | "error",
    eventType: string,
    message: string,
    metadata?: Record<string, unknown>,
    userId?: string,
  ) => Promise<void>;
  sendFailureAlert: (eventType: string, errorMessage: string, eventId?: string) => Promise<void>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function processClaimedEvent(
  event: StripeEventLike,
  attempts: number,
  deps: WebhookRequestDeps,
): Promise<Response> {
  try {
    await deps.logWebhookEvent("info", event.type, "Received webhook event", { eventId: event.id });
    deps.logStep("Processing event", { type: event.type, attempts });

    const result = await deps.handleEvent(event);
    if (result.outcome === "processed") {
      await deps.completeEvent(event.id);
      await deps.logWebhookEvent(
        "info",
        event.type,
        "Successfully processed",
        { eventId: event.id },
        result.userId,
      );
    } else {
      await deps.ignoreEvent(event.id, result.reason);
      const level = result.reason === "unhandled_type" ? "warn" : "info";
      await deps.logWebhookEvent(
        level,
        event.type,
        `Ignored webhook event: ${result.reason}`,
        { eventId: event.id, reason: result.reason },
        result.userId,
      );
    }

    return jsonResponse({ received: true });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    deps.logStep("ERROR", { eventId: event.id, attempts, message: errorMessage });

    await deps.failEvent(event.id, errorMessage);
    await deps.logWebhookEvent("error", event.type, errorMessage, {
      eventId: event.id,
      attempts,
    });

    if (attempts === 1) {
      await deps.sendFailureAlert(event.type, errorMessage, event.id);
    }

    return jsonResponse({ error: "Webhook processing failed" }, 500);
  }
}

export async function handleWebhookRequest(
  req: Request,
  deps: WebhookRequestDeps,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200 });
  }

  deps.logStep("Webhook received");

  if (!deps.hasConfig) {
    return jsonResponse({ error: "Webhook is not configured" }, 500);
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return jsonResponse({ error: "Missing signature" }, 400);
  }

  let body: string;
  try {
    body = await req.text();
  } catch (error) {
    deps.logStep("ERROR reading request body", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return jsonResponse({ error: "Webhook processing failed" }, 500);
  }

  const verification = await deps.verifyEvent(body, signature);
  if (!verification.ok) {
    deps.logStep("Webhook signature verification failed", {
      reason: verification.reason,
      detail: verification.detail,
    });
    if (verification.reason === "invalid_signature") {
      return jsonResponse({ error: "Invalid signature" }, 400);
    }
    return jsonResponse({ error: "Signature verification unavailable" }, 500);
  }

  deps.logStep("Signature verified");
  const event = verification.event;

  let claim: { outcome: ClaimOutcome; attempts: number };
  try {
    claim = await deps.claimEvent(event.id, event.type);
  } catch (error) {
    deps.logStep("ERROR claiming event", {
      eventId: event.id,
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return jsonResponse({ error: "Webhook processing failed" }, 500);
  }

  if (claim.outcome === "duplicate") {
    deps.logStep("Duplicate event already settled, skipping", { eventId: event.id });
    return jsonResponse({ received: true, duplicate: true });
  }

  if (claim.outcome === "in_progress") {
    deps.logStep("Event currently in progress", { eventId: event.id });
    return jsonResponse({ error: "Event is being processed" }, 409);
  }

  return await processClaimedEvent(event, claim.attempts, deps);
}
