import { emptyToNull, extractStripeId, type StripeSubscriptionLike } from "./metadata.ts";
import { mapStripeSubscriptionStatus, resolveSubscriptionPeriod } from "./subscriptionStatus.ts";

/**
 * Maximum number of Stripe customers fetched when paginating by email.
 */
export const MAX_STRIPE_CUSTOMERS_PER_EMAIL = 200;

/**
 * Maximum number of subscriptions fetched per Stripe customer.
 */
export const MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER = 1000;

/**
 * Default request-wide maximum number of Stripe API calls permitted per
 * billing status or checkout request.
 */
export const DEFAULT_STRIPE_MAX_CALLS = 300;

export interface StripeListPage<T extends { id: string }> {
  data: T[];
  has_more?: boolean;
}

export interface StripeCustomerLike {
  id: string;
  deleted?: boolean;
  metadata?: Record<string, string | null | undefined> | null;
}

export interface StripeClientLike {
  customers: {
    list(params: {
      email: string;
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<StripeCustomerLike>>;
    retrieve?(id: string): Promise<StripeCustomerLike>;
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

/**
 * Normalizes an email address to canonical trimmed lowercase before creating
 * new Stripe customer records.
 */
export function normalizeStripeCustomerEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Returns ordered email variants to query against Stripe's case-sensitive
 * `customers.list({ email })` filter:
 * - `[]` when non-string or blank
 * - `[trimmed]` when already lowercase (1 email lookup query)
 * - `[trimmed, lowered]` when mixed-case so both exact-case legacy customers
 *   and canonical lowercase customers are queried.
 */
export function getStripeEmailLookupVariants(
  email: string | null | undefined,
): string[] {
  if (typeof email !== "string") return [];
  const trimmed = email.trim();
  if (!trimmed) return [];
  const lowered = trimmed.toLowerCase();
  return trimmed === lowered ? [trimmed] : [trimmed, lowered];
}

export function isStripeNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; code?: string };
  return err.statusCode === 404 || err.code === "resource_missing";
}

async function inspectStoredCustomer(params: {
  stripe: { customers: { retrieve?(id: string): Promise<StripeCustomerLike> } };
  customerId: string;
  userId: string;
  foreignCustomerIds: Set<string>;
  missingCustomerIds: Set<string>;
  runOp: <T>(op: () => Promise<T>) => Promise<T>;
  checkBudget?: () => void;
  onMissing?: (customerId: string) => void;
  onForeign?: (customerId: string) => void;
}): Promise<void> {
  try {
    // Preserve the SDK `this` receiver by invoking retrieve on `params.stripe.customers`.
    const retrieved = await params.runOp(() => {
      if (typeof params.stripe.customers.retrieve !== "function") {
        throw new Error("Stripe customers.retrieve is not available");
      }
      return params.stripe.customers.retrieve(params.customerId);
    });
    if (retrieved.deleted === true) {
      params.missingCustomerIds.add(params.customerId);
      params.onMissing?.(params.customerId);
      return;
    }
    const ownerId = extractMetadataUserId(retrieved.metadata);
    if (ownerId !== null && ownerId !== params.userId) {
      params.foreignCustomerIds.add(params.customerId);
      params.onForeign?.(params.customerId);
    }
  } catch (error) {
    if (isStripeNotFoundError(error)) {
      params.checkBudget?.();
      params.missingCustomerIds.add(params.customerId);
      params.onMissing?.(params.customerId);
      return;
    }
    throw error;
  }
}

/**
 * Validates DB-stored Stripe customer IDs not already seen in email lookup.
 * Excludes deleted/404 customers and customers explicitly owned by another user.
 */
export async function validateStoredStripeCustomers(params: {
  stripe: { customers: { retrieve?(id: string): Promise<StripeCustomerLike> } };
  storedCustomerIds: readonly string[];
  resolvedByEmailIds: ReadonlySet<string>;
  foreignCustomerIds: Set<string>;
  missingCustomerIds: Set<string>;
  userId: string;
  concurrency?: number;
  runOperation?: <T>(op: () => Promise<T>) => Promise<T>;
  checkBudget?: () => void;
  onMissing?: (customerId: string) => void;
  onForeign?: (customerId: string) => void;
}): Promise<string[]> {
  const batchSize = params.concurrency ?? 5;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }

  const uniqueStoredCustomerIds = Array.from(new Set(params.storedCustomerIds));

  if (typeof params.stripe.customers.retrieve === "function") {
    const unresolvedIds = uniqueStoredCustomerIds.filter(
      (id) =>
        !params.resolvedByEmailIds.has(id) &&
        !params.foreignCustomerIds.has(id) &&
        !params.missingCustomerIds.has(id),
    );
    const runOp = params.runOperation ?? (<T>(op: () => Promise<T>) => op());

    for (let i = 0; i < unresolvedIds.length; i += batchSize) {
      params.checkBudget?.();
      const batch = unresolvedIds.slice(i, i + batchSize);
      await Promise.all(
        batch.map((customerId) =>
          inspectStoredCustomer({
            stripe: params.stripe,
            customerId,
            userId: params.userId,
            foreignCustomerIds: params.foreignCustomerIds,
            missingCustomerIds: params.missingCustomerIds,
            runOp,
            checkBudget: params.checkBudget,
            onMissing: params.onMissing,
            onForeign: params.onForeign,
          })
        ),
      );
      params.checkBudget?.();
    }
  }

  return uniqueStoredCustomerIds.filter(
    (id) => !params.missingCustomerIds.has(id) && !params.foreignCustomerIds.has(id),
  );
}

/**
 * Confirms whether a stored customer whose page-1 `subscriptions.list` failed
 * with not-found is genuinely missing/deleted in Stripe.
 * When `customers.retrieve` is unavailable, page-1 not-found on a stored customer
 * is treated as missing; when available, `customers.retrieve` must confirm
 * `deleted === true` or 404 before discarding the customer.
 */
export async function confirmStoredCustomerMissing(params: {
  stripe: { customers: { retrieve?(id: string): Promise<StripeCustomerLike> } };
  customerId: string;
  runOperation?: <T>(op: () => Promise<T>) => Promise<T>;
}): Promise<boolean> {
  if (typeof params.stripe.customers.retrieve !== "function") {
    return true;
  }
  const runOp = params.runOperation ?? (<T>(op: () => Promise<T>) => op());
  try {
    const retrieved = await runOp(() => {
      if (typeof params.stripe.customers.retrieve !== "function") {
        throw new Error("Stripe customers.retrieve is not available");
      }
      return params.stripe.customers.retrieve(params.customerId);
    });
    return retrieved.deleted === true;
  } catch (error) {
    if (isStripeNotFoundError(error)) {
      return true;
    }
    throw error;
  }
}

export async function isStripeCustomerForeignOrDeleted(params: {
  stripe: { customers: { retrieve?(id: string): Promise<StripeCustomerLike> } };
  customerId: string;
  expectedUserId: string;
  foreignCustomerIds: Set<string>;
  knownCustomerIds: Set<string>;
  runOperation?: <T>(op: () => Promise<T>) => Promise<T>;
  checkBudget?: () => void;
  onForeign?: (customerId: string) => void;
}): Promise<boolean> {
  if (params.foreignCustomerIds.has(params.customerId)) {
    return true;
  }
  if (
    params.knownCustomerIds.has(params.customerId) ||
    typeof params.stripe.customers.retrieve !== "function"
  ) {
    return false;
  }
  const runOp = params.runOperation ?? (<T>(op: () => Promise<T>) => op());
  try {
    const customer = await runOp(() => {
      if (typeof params.stripe.customers.retrieve !== "function") {
        throw new Error("Stripe customers.retrieve is not available");
      }
      return params.stripe.customers.retrieve(params.customerId);
    });
    if (customer.deleted === true) {
      return true;
    }
    const customerOwner = extractMetadataUserId(customer.metadata);
    if (customerOwner !== null && customerOwner !== params.expectedUserId) {
      params.foreignCustomerIds.add(params.customerId);
      params.onForeign?.(params.customerId);
      return true;
    }
    params.knownCustomerIds.add(params.customerId);
    return false;
  } catch (error) {
    if (isStripeNotFoundError(error)) {
      params.checkBudget?.();
      return true;
    }
    throw error;
  }
}

export async function collectStripePages<T extends { id: string }>(
  fetchPage: (startingAfter?: string) => Promise<StripeListPage<T>>,
  maxItems = MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
): Promise<T[]> {
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new RangeError("maxItems must be a positive integer");
  }

  const items: T[] = [];
  const seenCursors = new Set<string>();
  let startingAfter: string | undefined;

  while (true) {
    const page = await fetchPage(startingAfter);
    items.push(...page.data);
    if (items.length > maxItems) {
      throw new Error(
        `Stripe list pagination exceeded safety cap (${maxItems} items)`,
      );
    }
    if (!page.has_more) break;
    if (page.data.length === 0) {
      throw new Error("Stripe list pagination returned an empty page while has_more remained true");
    }
    if (items.length >= maxItems) {
      throw new Error(
        `Stripe list pagination exceeded safety cap (${maxItems} items) while has_more remained true`,
      );
    }
    const nextCursor = page.data[page.data.length - 1].id;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw new Error("Stripe list pagination returned an empty or repeated cursor while has_more remained true");
    }
    seenCursors.add(nextCursor);
    startingAfter = nextCursor;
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
