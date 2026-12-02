import type {
  ReconcileSubscriptionInput,
  ReconcileSubscriptionOutcome,
  SubscriptionRow,
  SubscriptionStore,
  SubscriptionWrite,
} from "./subscriptionStore.ts";

export interface FakeQuotaOverrides {
  max_profiles: number | null;
  max_social_accounts: number | null;
  max_posts_per_month: number | null;
  max_posts_per_day: number | null;
  max_media_uploads_per_day: number | null;
}

export interface FakeReferralRecord {
  referrerId: string;
  referredUserId: string;
  referralCode: string;
  checkoutSessionId?: string | null;
}

export type StoreMethodName = keyof SubscriptionStore;

export class FakeSubscriptionStore implements SubscriptionStore {
  subscriptionsByUser = new Map<string, SubscriptionRow>();
  writesByUser = new Map<string, SubscriptionWrite>();
  rolesByUser = new Map<string, string>();
  prices = new Map<string, string>();
  plans = new Set<string>();
  coupons = new Set<string>();
  overridesByUser = new Map<string, FakeQuotaOverrides>();
  referrersByCode = new Map<string, string>();
  referrals: FakeReferralRecord[] = [];
  claimedCheckoutSessions = new Map<string, string>();
  completedCheckoutReferrals = new Set<string>();
  welcomeEmailClaimed = new Set<string>();
  welcomeEmailSent = new Set<string>();
  missingUsers = new Set<string>();
  calls: StoreMethodName[] = [];

  private failures = new Map<StoreMethodName, Error>();

  failOn(method: StoreMethodName, error: Error = new Error(`${method} failed`)): void {
    this.failures.set(method, error);
  }

  clearFailure(method: StoreMethodName): void {
    this.failures.delete(method);
  }

  private checkFailure(method: StoreMethodName): void {
    this.calls.push(method);
    const err = this.failures.get(method);
    if (err) throw err;
  }

  // deno-lint-ignore require-await
  async findBySubscriptionId(id: string): Promise<SubscriptionRow | null> {
    this.checkFailure("findBySubscriptionId");
    for (const row of this.subscriptionsByUser.values()) {
      if (row.stripe_subscription_id === id) return { ...row };
    }
    return null;
  }

  // deno-lint-ignore require-await
  async findByUserId(userId: string): Promise<SubscriptionRow | null> {
    this.checkFailure("findByUserId");
    const row = this.subscriptionsByUser.get(userId);
    return row ? { ...row } : null;
  }

  // deno-lint-ignore require-await
  async reconcileSubscription(input: ReconcileSubscriptionInput): Promise<ReconcileSubscriptionOutcome> {
    this.checkFailure("reconcileSubscription");
    const {
      row,
      clearCoupon = false,
      expectedCurrentSubscriptionId = null,
      snapshotAt = new Date().toISOString(),
    } = input;

    if (this.missingUsers.has(row.user_id)) {
      return "user_missing";
    }

    const existing = this.subscriptionsByUser.get(row.user_id);
    const prevWrite = this.writesByUser.get(row.user_id);
    const entitling = row.status === "active" || row.status === "past_due";

    if (!entitling) {
      if (!existing || existing.stripe_subscription_id !== row.stripe_subscription_id) {
        return "not_current_subscription";
      }
    } else if (
      existing &&
      existing.stripe_subscription_id !== null &&
      existing.stripe_subscription_id !== row.stripe_subscription_id &&
      (existing.status === "active" || existing.status === "past_due") &&
      (!expectedCurrentSubscriptionId ||
        existing.stripe_subscription_id !== expectedCurrentSubscriptionId)
    ) {
      return "not_current_subscription";
    }

    const effectiveSnapshotIso = snapshotAt ?? new Date().toISOString();
    if (existing?.stripe_snapshot_at) {
      const existingMs = Date.parse(existing.stripe_snapshot_at);
      const nextMs = Date.parse(effectiveSnapshotIso);
      if (Number.isFinite(existingMs) && Number.isFinite(nextMs) && nextMs < existingMs) {
        if (
          row.coupon_id &&
          existing.stripe_subscription_id === row.stripe_subscription_id &&
          prevWrite &&
          !prevWrite.coupon_id
        ) {
          this.writesByUser.set(row.user_id, { ...prevWrite, coupon_id: row.coupon_id });
        }
        return "stale_snapshot";
      }
    }

    const wasEntitling = Boolean(
      existing && (existing.status === "active" || existing.status === "past_due"),
    );
    const planChangedOrCreated = !existing || existing.plan_id !== row.plan_id;
    const lostEntitlement = wasEntitling && !entitling;

    const effectiveCouponId =
      clearCoupon || (existing && existing.stripe_subscription_id !== row.stripe_subscription_id)
        ? row.coupon_id
        : (row.coupon_id ?? prevWrite?.coupon_id);

    const nextWrite: SubscriptionWrite = { ...row };
    if (effectiveCouponId) {
      nextWrite.coupon_id = effectiveCouponId;
    } else {
      delete nextWrite.coupon_id;
    }

    this.writesByUser.set(row.user_id, nextWrite);
    this.subscriptionsByUser.set(row.user_id, {
      user_id: row.user_id,
      plan_id: row.plan_id,
      status: row.status,
      stripe_customer_id: row.stripe_customer_id,
      stripe_subscription_id: row.stripe_subscription_id,
      stripe_snapshot_at: effectiveSnapshotIso,
      cancel_at_period_end: row.cancel_at_period_end,
    });

    const currentRole = this.rolesByUser.get(row.user_id);
    if (entitling) {
      if (!currentRole || currentRole === "user") {
        this.rolesByUser.set(row.user_id, "subscriber");
      }
    } else if (currentRole === "subscriber") {
      this.rolesByUser.set(row.user_id, "user");
    }

    if (planChangedOrCreated || lostEntitlement) {
      this.overridesByUser.set(row.user_id, {
        max_profiles: null,
        max_social_accounts: null,
        max_posts_per_month: null,
        max_posts_per_day: null,
        max_media_uploads_per_day: null,
      });
    }

    return "synced";
  }

  // deno-lint-ignore require-await
  async claimCheckoutSideEffects(checkoutSessionId: string, userId: string): Promise<boolean> {
    this.checkFailure("claimCheckoutSideEffects");
    if (this.welcomeEmailSent.has(checkoutSessionId) || this.welcomeEmailClaimed.has(checkoutSessionId)) {
      return false;
    }
    this.claimedCheckoutSessions.set(checkoutSessionId, userId);
    this.welcomeEmailClaimed.add(checkoutSessionId);
    return true;
  }

  // deno-lint-ignore require-await
  async completeCheckoutWelcomeEmail(checkoutSessionId: string, succeeded = true): Promise<void> {
    this.checkFailure("completeCheckoutWelcomeEmail");
    this.welcomeEmailClaimed.delete(checkoutSessionId);
    if (succeeded) {
      this.welcomeEmailSent.add(checkoutSessionId);
    }
  }

  // deno-lint-ignore require-await
  async upsertForUser(row: SubscriptionWrite): Promise<"written" | "user_missing"> {
    this.checkFailure("upsertForUser");
    if (this.missingUsers.has(row.user_id)) {
      return "user_missing";
    }
    this.writesByUser.set(row.user_id, { ...row });
    this.subscriptionsByUser.set(row.user_id, {
      user_id: row.user_id,
      plan_id: row.plan_id,
      status: row.status,
      stripe_customer_id: row.stripe_customer_id,
      stripe_subscription_id: row.stripe_subscription_id,
      cancel_at_period_end: row.cancel_at_period_end,
    });
    return "written";
  }

  // deno-lint-ignore require-await
  async planIdForPrice(priceId: string): Promise<string | null> {
    this.checkFailure("planIdForPrice");
    return this.prices.get(priceId) ?? null;
  }

  // deno-lint-ignore require-await
  async planExists(planId: string): Promise<boolean> {
    this.checkFailure("planExists");
    return this.plans.has(planId);
  }

  // deno-lint-ignore require-await
  async couponExists(couponId: string): Promise<boolean> {
    this.checkFailure("couponExists");
    return this.coupons.has(couponId);
  }

  // deno-lint-ignore require-await
  async promoteToSubscriber(userId: string): Promise<void> {
    this.checkFailure("promoteToSubscriber");
    const current = this.rolesByUser.get(userId);
    if (!current || current === "user") {
      this.rolesByUser.set(userId, "subscriber");
    }
  }

  // deno-lint-ignore require-await
  async demoteSubscriber(userId: string): Promise<void> {
    this.checkFailure("demoteSubscriber");
    if (this.rolesByUser.get(userId) === "subscriber") {
      this.rolesByUser.set(userId, "user");
    }
  }

  // deno-lint-ignore require-await
  async clearQuotaOverrides(userId: string): Promise<void> {
    this.checkFailure("clearQuotaOverrides");
    this.overridesByUser.set(userId, {
      max_profiles: null,
      max_social_accounts: null,
      max_posts_per_month: null,
      max_posts_per_day: null,
      max_media_uploads_per_day: null,
    });
  }

  // deno-lint-ignore require-await
  async findReferrerId(referralCode: string): Promise<string | null> {
    this.checkFailure("findReferrerId");
    return this.referrersByCode.get(referralCode) ?? null;
  }

  // deno-lint-ignore require-await
  async recordReferral(input: FakeReferralRecord): Promise<void> {
    this.checkFailure("recordReferral");
    if (input.checkoutSessionId && this.completedCheckoutReferrals.has(input.checkoutSessionId)) {
      return;
    }
    if (this.referrals.some((entry) => entry.referredUserId === input.referredUserId)) {
      return;
    }
    this.referrals.push(input);
    if (input.checkoutSessionId) {
      this.completedCheckoutReferrals.add(input.checkoutSessionId);
    }
  }
}
