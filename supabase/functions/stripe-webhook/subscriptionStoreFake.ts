import type {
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
  missingUsers = new Set<string>();
  calls: StoreMethodName[] = [];

  private failures = new Map<StoreMethodName, Error>();

  failOn(method: StoreMethodName, error: Error = new Error(`${method} failed`)): void {
    this.failures.set(method, error);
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
    this.referrals.push(input);
  }
}
