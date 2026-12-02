import type { PermittedSubscriptionStatus } from "./subscriptionStatus.ts";

export interface SubscriptionRow {
  user_id: string;
  plan_id: string;
  status: string;
  stripe_customer_id?: string | null;
  stripe_subscription_id: string | null;
  cancel_at_period_end: boolean | null;
}

export interface SubscriptionWrite {
  user_id: string;
  plan_id: string;
  status: PermittedSubscriptionStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  coupon_id?: string;
}

export type ReconcileSubscriptionOutcome =
  | "synced"
  | "user_missing"
  | "not_current_subscription";

export interface ReconcileSubscriptionInput {
  row: SubscriptionWrite;
  clearCoupon?: boolean;
  allowRelink?: boolean;
}

export interface SubscriptionStore {
  findBySubscriptionId(id: string): Promise<SubscriptionRow | null>;
  findByUserId(userId: string): Promise<SubscriptionRow | null>;
  reconcileSubscription(input: ReconcileSubscriptionInput): Promise<ReconcileSubscriptionOutcome>;
  upsertForUser(row: SubscriptionWrite): Promise<"written" | "user_missing">;
  planIdForPrice(priceId: string): Promise<string | null>;
  planExists(planId: string): Promise<boolean>;
  couponExists(couponId: string): Promise<boolean>;
  promoteToSubscriber(userId: string): Promise<void>;
  demoteSubscriber(userId: string): Promise<void>;
  clearQuotaOverrides(userId: string): Promise<void>;
  findReferrerId(referralCode: string): Promise<string | null>;
  recordReferral(input: {
    referrerId: string;
    referredUserId: string;
    referralCode: string;
  }): Promise<void>;
}
