import {
  asUuid,
  emptyToNull,
  extractStripeId,
  invoiceSubscriptionId,
  type StripeSubscriptionLike,
} from "./metadata.ts";
import { resolveSubscriptionPeriod } from "./subscriptionStatus.ts";
import type { SubscriptionStore } from "./subscriptionStore.ts";
import { syncSubscriptionFromStripe, type StripeSubscriptionLookup } from "./subscriptionSync.ts";

export const MAX_INCOMPLETE_CHECKOUT_ATTEMPTS = 5;

export interface HandlerDeps {
  store: SubscriptionStore;
  retrieveSubscription: (id: string) => Promise<StripeSubscriptionLike>;
  lookup?: StripeSubscriptionLookup;
  sendEmail: (type: string, userId: string, data: Record<string, unknown>) => Promise<void>;
  log: (step: string, details?: unknown) => void;
}

export type HandleResult =
  | { outcome: "processed"; userId?: string }
  | { outcome: "ignored"; reason: string; userId?: string };

export interface StripeEventLike {
  id: string;
  type: string;
  data: {
    object: unknown;
    previous_attributes?: unknown;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

async function runBestEffort(
  log: HandlerDeps["log"],
  label: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (err) {
    log(`Best-effort ${label} failed`, {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function resolveValidCoupon(
  store: SubscriptionStore,
  rawCouponId: unknown,
): Promise<string | null> {
  const couponId = asUuid(rawCouponId);
  if (!couponId) return null;
  return (await store.couponExists(couponId)) ? couponId : null;
}

async function applyReferralBestEffort(
  deps: HandlerDeps,
  userId: string,
  referralCode: string | null,
  checkoutSessionId: string | null,
): Promise<void> {
  if (!referralCode) return;
  await runBestEffort(deps.log, "referral", async () => {
    const referrerId = await deps.store.findReferrerId(referralCode);
    if (referrerId && referrerId !== userId) {
      await deps.store.recordReferral({
        referrerId,
        referredUserId: userId,
        referralCode,
        checkoutSessionId,
      });
    }
  });
}

async function handleCheckoutCompleted(
  deps: HandlerDeps,
  sessionObj: unknown,
  attempts: number,
): Promise<HandleResult> {
  const session = asRecord(sessionObj);
  const subscriptionId = session ? extractStripeId(session.subscription) : null;
  const sessionId = session ? emptyToNull(session.id) : null;
  if (!session || session.mode !== "subscription" || !subscriptionId) {
    return { outcome: "ignored", reason: "not_a_subscription_checkout" };
  }

  const metadata = asRecord(session.metadata);
  const metadataUserId = asUuid(metadata?.user_id);
  const planId = asUuid(metadata?.plan_id);
  if (!metadataUserId || !planId) {
    return { outcome: "ignored", reason: "missing_metadata" };
  }

  const snapshotAt = new Date().toISOString();
  const subscription = await deps.retrieveSubscription(subscriptionId);
  if (subscription.status === "incomplete") {
    if (attempts < MAX_INCOMPLETE_CHECKOUT_ATTEMPTS) {
      throw new Error("checkout_subscription_incomplete_retry");
    }
    deps.log("Incomplete subscription checkout exceeded max retry attempts; ignoring", {
      subscriptionId,
      userId: metadataUserId,
      attempts,
      maxAttempts: MAX_INCOMPLETE_CHECKOUT_ATTEMPTS,
    });
    return { outcome: "ignored", reason: "subscription_still_incomplete", userId: metadataUserId };
  }

  const couponId = await resolveValidCoupon(deps.store, metadata?.coupon_id);
  const syncResult = await syncSubscriptionFromStripe(
    deps.store,
    subscription,
    { userId: metadataUserId, planId, couponId, snapshotAt },
    deps.log,
    deps.lookup,
  );

  let reconciledUserId: string;
  let eligibleForCheckoutEffects = false;

  if (syncResult.outcome === "ignored") {
    if (syncResult.reason !== "stale_snapshot") {
      return {
        outcome: "ignored",
        reason: syncResult.reason,
        userId: metadataUserId,
      };
    }
    // Check the row actually stored for this subscription rather than trusting session metadata.
    const currentRow = await deps.store.findBySubscriptionId(subscription.id);
    if (
      !currentRow ||
      (currentRow.status !== "active" && currentRow.status !== "past_due")
    ) {
      return {
        outcome: "ignored",
        reason: syncResult.reason,
        userId: currentRow?.user_id,
      };
    }
    reconciledUserId = currentRow.user_id;
    eligibleForCheckoutEffects = true;
  } else {
    reconciledUserId = syncResult.userId;
    eligibleForCheckoutEffects =
      syncResult.subscriptionId === subscription.id &&
      (syncResult.status === "active" || syncResult.status === "past_due");
  }

  if (reconciledUserId !== metadataUserId) {
    deps.log("Refusing checkout side effects: reconciled owner differs from session metadata user", {
      subscriptionId: subscription.id,
      sessionId,
      reconciledUserId,
      metadataUserId,
    });
    return { outcome: "processed", userId: reconciledUserId };
  }

  if (eligibleForCheckoutEffects) {
    await applyReferralBestEffort(
      deps,
      reconciledUserId,
      emptyToNull(metadata?.referral_code),
      sessionId,
    );

    const planName = emptyToNull(metadata?.plan_name) ?? "";
    if (sessionId) {
      const claimedWelcomeEmail = await deps.store.claimCheckoutSideEffects(
        sessionId,
        reconciledUserId,
      );
      if (claimedWelcomeEmail) {
        let emailSent = false;
        try {
          await deps.sendEmail("subscription_created", reconciledUserId, { plan_name: planName });
          emailSent = true;
        } catch (err) {
          deps.log("Best-effort subscription_created email failed", {
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          await runBestEffort(deps.log, "completeCheckoutWelcomeEmail", () =>
            deps.store.completeCheckoutWelcomeEmail(sessionId, emailSent),
          );
        }
      }
    }
  }
  return { outcome: "processed", userId: reconciledUserId };
}

async function handleSubscriptionLifecycle(
  deps: HandlerDeps,
  event: StripeEventLike,
): Promise<HandleResult> {
  const subObj = asRecord(event.data.object);
  const subscriptionId = subObj ? extractStripeId(subObj.id) : null;
  if (!subscriptionId) {
    return { outcome: "ignored", reason: "missing_subscription_id" };
  }

  const snapshotAt = new Date().toISOString();
  const subscription = await deps.retrieveSubscription(subscriptionId);
  const syncResult = await syncSubscriptionFromStripe(
    deps.store,
    subscription,
    { snapshotAt },
    deps.log,
    deps.lookup,
  );
  if (syncResult.outcome === "ignored") {
    return { outcome: "ignored", reason: syncResult.reason };
  }

  const prev = asRecord(event.data.previous_attributes);
  if (
    syncResult.subscriptionId === subscription.id &&
    event.type === "customer.subscription.updated" &&
    prev?.cancel_at_period_end === false &&
    subscription.cancel_at_period_end === true
  ) {
    const endIso = resolveSubscriptionPeriod(subscription).end;
    if (endIso) {
      const endDate = new Date(endIso).toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });
      await runBestEffort(deps.log, "subscription_cancelled email", () =>
        deps.sendEmail("subscription_cancelled", syncResult.userId, { end_date: endDate }),
      );
    }
  }

  return { outcome: "processed", userId: syncResult.userId };
}

async function handleInvoiceEvent(
  deps: HandlerDeps,
  event: StripeEventLike,
): Promise<HandleResult> {
  const subscriptionId = invoiceSubscriptionId(event.data.object);
  if (!subscriptionId) {
    return { outcome: "ignored", reason: "not_a_subscription_invoice" };
  }

  const snapshotAt = new Date().toISOString();
  const subscription = await deps.retrieveSubscription(subscriptionId);
  const syncResult = await syncSubscriptionFromStripe(
    deps.store,
    subscription,
    { snapshotAt },
    deps.log,
    deps.lookup,
  );
  if (syncResult.outcome === "ignored") {
    return { outcome: "ignored", reason: syncResult.reason };
  }

  if (
    event.type === "invoice.payment_failed" &&
    syncResult.subscriptionId === subscription.id &&
    syncResult.status === "past_due"
  ) {
    await runBestEffort(deps.log, "payment_failed email", () =>
      deps.sendEmail("payment_failed", syncResult.userId, {}),
    );
  }
  return { outcome: "processed", userId: syncResult.userId };
}

export async function handleStripeEvent(
  deps: HandlerDeps,
  event: StripeEventLike,
  attempts = 1,
): Promise<HandleResult> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return await handleCheckoutCompleted(deps, event.data.object, attempts);
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return await handleSubscriptionLifecycle(deps, event);
    case "invoice.paid":
    case "invoice.payment_failed":
      return await handleInvoiceEvent(deps, event);
    case "invoice.payment_succeeded":
      return { outcome: "ignored", reason: "handled_by_invoice_paid" };
    default:
      return { outcome: "ignored", reason: "unhandled_type" };
  }
}
