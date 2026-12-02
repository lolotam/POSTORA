import { extractStripeId, type StripeSubscriptionLike } from "./metadata.ts";
import { mapStripeSubscriptionStatus, resolveSubscriptionPeriod } from "./subscriptionStatus.ts";

export interface StripeListPage<T extends { id: string }> {
  data: T[];
  has_more?: boolean;
}

export interface StripeClientLike {
  customers: {
    list(params: {
      email: string;
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<{ id: string }>>;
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

  while (items.length < maxItems) {
    const page = await fetchPage(startingAfter);
    items.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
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
 * email lookups to override or hijack an already-linked Stripe customer/subscription.
 */
export async function resolveExclusiveStripeCustomerId(
  stripe: StripeClientLike,
  email: string,
  linkedCustomerId?: string | null,
  linkedSubscriptionId?: string | null,
): Promise<string | null> {
  if (linkedCustomerId) {
    return linkedCustomerId;
  }

  if (linkedSubscriptionId && stripe.subscriptions.retrieve) {
    try {
      const sub = await stripe.subscriptions.retrieve(linkedSubscriptionId);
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
    200,
  );

  if (customers.length === 0) return null;
  if (customers.length > 1) {
    throw new Error(
      `Ambiguous Stripe customer lookup for ${email}: found ${customers.length} customers`,
    );
  }
  return customers[0].id;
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
