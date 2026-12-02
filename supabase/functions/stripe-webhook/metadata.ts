const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StripeSubscriptionLike {
  id: string;
  status: string;
  customer: string | { id: string } | null;
  cancel_at_period_end: boolean;
  metadata?: Record<string, string | undefined> | null;
  items?: {
    data?: Array<{
      price?: { id?: string | null } | null;
      current_period_start?: number | null;
      current_period_end?: number | null;
    }> | null;
  } | null;
  current_period_start?: number | null;
  current_period_end?: number | null;
}

export function emptyToNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asUuid(value: unknown): string | null {
  const str = emptyToNull(value);
  if (str === null) return null;
  return UUID_RE.test(str) ? str : null;
}

export function extractStripeId(value: unknown): string | null {
  const direct = emptyToNull(value);
  if (direct !== null) return direct;
  if (value !== null && typeof value === "object" && "id" in value) {
    return emptyToNull((value as { id?: unknown }).id);
  }
  return null;
}

export function invoiceSubscriptionId(invoice: unknown): string | null {
  if (invoice === null || typeof invoice !== "object") return null;
  const record = invoice as {
    subscription?: unknown;
    parent?: { subscription_details?: { subscription?: unknown } | null } | null;
  };
  return (
    extractStripeId(record.subscription) ??
    extractStripeId(record.parent?.subscription_details?.subscription)
  );
}

export function firstPriceId(subscription: StripeSubscriptionLike): string | null {
  return emptyToNull(subscription.items?.data?.[0]?.price?.id);
}
