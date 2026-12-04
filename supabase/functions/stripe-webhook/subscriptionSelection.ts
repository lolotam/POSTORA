import { emptyToNull, extractStripeId, type StripeSubscriptionLike } from "./metadata.ts";
import { mapStripeSubscriptionStatus, resolveSubscriptionPeriod } from "./subscriptionStatus.ts";

/**
 * Maximum number of Stripe customers fetched when paginating by email.
 */
export const MAX_STRIPE_CUSTOMERS_PER_EMAIL = 200;

export interface StripeListPage<T extends { id: string }> {
  data: T[];
  has_more?: boolean;
}

export interface StripeCustomerLike {
  id: string;
  metadata?: Record<string, string | null | undefined> | null;
}

export interface StripeClientLike {
  customers: {
    list(params: {
      email: string;
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<StripeCustomerLike>>;
  };
  subscriptions: {
    list(params: {
      customer: string;
      status: "all";
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<StripeSubscriptionLike>>;
    retrieve?(id: string): Promise<StripeSubscriptionLike>;
  };
}

export function extractMetadataUserId(
  metadata?: Record<string, string | null | undefined> | null,
): string | null {
  if (!metadata) return null;
  return emptyToNull(metadata.supabase_user_id) ?? emptyToNull(metadata.user_id);
}

export function isStripeNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; code?: string };
  return err.statusCode === 404 || err.code === "resource_missing";
}

export async function collectStripePages<T extends { id: string }>(
  fetchPage: (startingAfter?: string) => Promise<StripeListPage<T>>,
  maxItems = 1000,
): Promise<T[]> {
  const items: T[] = [];
  let startingAfter: string | undefined;

  while (true) {
    const page = await fetchPage(startingAfter);
    items.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
    if (items.length >= maxItems) {
      throw new Error(
        `Stripe list pagination exceeded safety cap (${maxItems} items) while has_more remained true`,
      );
    }
    startingAfter = page.data[page.data.length - 1].id;
  }

  return items;
}

export async function listAllCustomerSubscriptions(
  stripe: Pick<StripeClientLike, "subscriptions">,
  customerId: string,
): Promise<StripeSubscriptionLike[]> {
  return await collectStripePages((startingAfter) =>
    stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
}

/**
 * Resolves the authoritative Stripe customer for an account without allowing ambiguous
 * or cross-owner email lookups to override or hijack another user's Stripe customer.
 */
export async function resolveExclusiveStripeCustomerId(
  stripe: StripeClientLike,
  email: string,
  linkedCustomerId?: string | null,
  linkedSubscriptionId?: string | null,
  expectedUserId?: string,
): Promise<string | null> {
  if (linkedCustomerId) {
    return linkedCustomerId;
  }

  if (linkedSubscriptionId && stripe.subscriptions.retrieve) {
    try {
      const sub = await stripe.subscriptions.retrieve(linkedSubscriptionId);
      const subOwner = extractMetadataUserId(sub.metadata);
      if (expectedUserId && subOwner && subOwner !== expectedUserId) {
        throw new Error(`Stripe subscription ${sub.id} belongs to another user`);
      }
      const subCustomerId = extractStripeId(sub.customer);
      if (subCustomerId) return subCustomerId;
    } catch (error) {
      if (!isStripeNotFoundError(error)) throw error;
    }
    return null;
  }

  const customers = await collectStripePages(
    (startingAfter) =>
      stripe.customers.list({
        email,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    MAX_STRIPE_CUSTOMERS_PER_EMAIL,
  );

  if (customers.length === 0) return null;

  if (expectedUserId) {
    const ownedByTarget = customers.filter(
      (customer) => extractMetadataUserId(customer.metadata) === expectedUserId,
    );
    if (ownedByTarget.length === 1) {
      return ownedByTarget[0].id;
    }
    if (ownedByTarget.length > 1) {
      throw new Error(
        `Ambiguous Stripe customer lookup for ${email}: found ${ownedByTarget.length} matching customers`,
      );
    }
  }

  if (customers.length > 1) {
    throw new Error(
      `Ambiguous Stripe customer lookup for ${email}: found ${customers.length} customers`,
    );
  }

  const onlyCustomer = customers[0];
  const customerOwner = extractMetadataUserId(onlyCustomer.metadata);
  if (expectedUserId && customerOwner && customerOwner !== expectedUserId) {
    throw new Error(
      `Stripe customer ${onlyCustomer.id} belongs to another user`,
    );
  }

  return onlyCustomer.id;
}

/**
 * Enforces subscription metadata ownership on every candidate (whether fetched via
 * email lookup or via an existing stored customer link).
 */
export function filterOwnedSubscriptions(
  subs: readonly StripeSubscriptionLike[],
  expectedUserId: string,
): StripeSubscriptionLike[] {
  return subs.filter((sub) => {
    const subOwner = extractMetadataUserId(sub.metadata);
    if (subOwner && subOwner !== expectedUserId) {
      throw new Error(
        `Stripe subscription ${sub.id} belongs to another user`,
      );
    }
    return true;
  });
}

/**
 * Loads owned Stripe subscriptions for a customer and retrieves any locally linked
 * subscription omitted by the list before choosing deterministically, so a still-active
 * linked subscription on a stale customer link is never skipped or replaced.
 */
export async function resolveEntitlingSubscriptionForUser(params: {
  stripe: StripeClientLike;
  customerId: string | null;
  expectedUserId: string;
  linkedSubscriptionId?: string | null;
}): Promise<{
  ownedSubs: StripeSubscriptionLike[];
  match: StripeSubscriptionLike | null;
  linkedFallback: StripeSubscriptionLike | null;
}> {
  const { stripe, customerId, expectedUserId, linkedSubscriptionId } = params;
  const allSubs = customerId
    ? await listAllCustomerSubscriptions(stripe, customerId)
    : [];
  const ownedSubs = filterOwnedSubscriptions(allSubs, expectedUserId);

  let linkedFallback: StripeSubscriptionLike | null = null;
  if (
    linkedSubscriptionId &&
    !ownedSubs.some((sub) => sub.id === linkedSubscriptionId) &&
    stripe.subscriptions.retrieve
  ) {
    try {
      const retrieved = await stripe.subscriptions.retrieve(linkedSubscriptionId);
      const subOwner = extractMetadataUserId(retrieved.metadata);
      if (subOwner && subOwner !== expectedUserId) {
        throw new Error(`Stripe subscription ${retrieved.id} belongs to another user`);
      }
      linkedFallback = retrieved;
    } catch (error) {
      if (!isStripeNotFoundError(error)) throw error;
    }
  }

  const candidates = linkedFallback ? [linkedFallback, ...ownedSubs] : ownedSubs;
  const match = pickBestEntitlingSubscription(candidates, {
    preferredSubId: linkedSubscriptionId,
  });

  return { ownedSubs, match, linkedFallback };
}

function periodEndMs(subscription: StripeSubscriptionLike): number {
  const endIso = resolveSubscriptionPeriod(subscription).end;
  if (!endIso) return 0;
  const parsed = Date.parse(endIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Selects the best entitling Stripe subscription. When preferredSubId is supplied
 * and remains entitling, it is preserved rather than swapped to another subscription.
 */
export function pickBestEntitlingSubscription(
  subs: readonly StripeSubscriptionLike[],
  options: { excludedSubId?: string | null; preferredSubId?: string | null } = {},
): StripeSubscriptionLike | null {
  const { excludedSubId, preferredSubId } = options;
  const eligible = subs.filter((candidate) => {
    if (excludedSubId && candidate.id === excludedSubId) return false;
    const mapped = mapStripeSubscriptionStatus(candidate.status);
    return mapped === "active" || mapped === "past_due";
  });

  if (eligible.length === 0) return null;

  if (preferredSubId) {
    const preferred = eligible.find((candidate) => candidate.id === preferredSubId);
    if (preferred) return preferred;
  }

  eligible.sort((a, b) => {
    const aActive = mapStripeSubscriptionStatus(a.status) === "active" ? 1 : 0;
    const bActive = mapStripeSubscriptionStatus(b.status) === "active" ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;

    const periodDiff = periodEndMs(b) - periodEndMs(a);
    if (periodDiff !== 0) return periodDiff;

    return b.id.localeCompare(a.id);
  });

  return eligible[0];
}
