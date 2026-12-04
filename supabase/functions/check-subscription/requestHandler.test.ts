import {
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  handleCheckSubscriptionRequest,
  loadPriceToPlanSlugCatalog,
  scrubEmailsFromMessage,
  type AuthenticatedSupabaseClient,
  type PriceCatalogClient,
  type PriceCatalogRow,
} from "./requestHandler.ts";
import { resetOfferEligibilityCache } from "./offerEligibility.ts";
import type { CheckSubscriptionStripeClient } from "./subscriptionStatusCheck.ts";

function makeCatalogClient(
  rows: PriceCatalogRow[] | null,
  error: { message: string } | null = null,
): PriceCatalogClient {
  return {
    from: () => ({
      select: () => Promise.resolve({ data: rows, error }),
    }),
  };
}

function makeUserClient(opts: {
  claimsError?: { message: string } | null;
  userId?: string;
  userEmail?: string;
  dbRows?: Array<{ stripe_customer_id: string | null; stripe_subscription_id: string | null }>;
  dbError?: { message: string } | null;
}): AuthenticatedSupabaseClient {
  return {
    auth: {
      // deno-lint-ignore require-await
      getClaims: async () => ({
        data: opts.claimsError
          ? null
          : { claims: { sub: opts.userId ?? "user-1", email: opts.userEmail ?? "alice@example.com" } },
        error: opts.claimsError ?? null,
      }),
    },
    from: () => ({
      select: () => ({
        eq: () =>
          Promise.resolve({
            data: opts.dbError ? null : (opts.dbRows ?? []),
            error: opts.dbError ?? null,
          }),
      }),
    }),
  };
}

Deno.test("loadPriceToPlanSlugCatalog loads object/array joins and fails open on error", async () => {
  const loaded = await loadPriceToPlanSlugCatalog(
    makeCatalogClient([
      { stripe_price_id: "price_custom_pro", subscription_plans: { slug: " Pro " } },
      { stripe_price_id: "price_custom_ent", subscription_plans: [{ slug: "ENTERPRISE" }] },
      { stripe_price_id: "price_missing_plan", subscription_plans: null },
    ]),
  );
  assertEquals(loaded, {
    price_custom_pro: "pro",
    price_custom_ent: "enterprise",
  });

  const logs: string[] = [];
  const errored = await loadPriceToPlanSlugCatalog(
    makeCatalogClient(null, { message: "permission denied" }),
    (step) => logs.push(step),
  );
  assertEquals(errored, undefined);
  assertEquals(logs, ["Price catalog lookup failed, falling back to static map"]);

  const throwingClient: PriceCatalogClient = {
    from: () => ({
      select: () => Promise.reject(new Error("connection reset")),
    }),
  };
  assertEquals(await loadPriceToPlanSlugCatalog(throwingClient), undefined);
});

Deno.test("handleCheckSubscriptionRequest wires DB price catalog and fails open when catalog fails", async () => {
  resetOfferEligibilityCache();
  const dynamicPrice = "price_catalog_only_ent";

  const stripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [{ id: "cus_1" }], has_more: false }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({
        data: [
          {
            id: "sub_catalog",
            status: "active",
            customer: "cus_1",
            cancel_at_period_end: false,
            items: {
              data: [
                {
                  price: { id: dynamicPrice, product: "prod_ent" },
                  current_period_end: 1_850_000_000,
                },
              ],
            },
          },
        ],
        has_more: false,
      }),
    },
  };

  const okRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
      body: JSON.stringify({ include_offer_eligibility: false }),
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () =>
        makeCatalogClient([
          { stripe_price_id: dynamicPrice, subscription_plans: { slug: "enterprise" } },
        ]),
      hasStripeConfigured: true,
      createStripeClient: () => stripe,
      logStep: () => {},
    },
  );
  assertEquals(okRes.status, 200);
  const okBody = await okRes.json();
  assertEquals(okBody.subscribed, true);
  assertEquals(okBody.plan_slug, "enterprise");

  // Failing catalog lookup must not break the endpoint
  const fallbackRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () => makeCatalogClient(null, { message: "catalog timeout" }),
      hasStripeConfigured: true,
      createStripeClient: () => stripe,
      logStep: () => {},
    },
  );
  assertEquals(fallbackRes.status, 200);
  const fallbackBody = await fallbackRes.json();
  assertEquals(fallbackBody.subscribed, true);
  assertEquals(fallbackBody.plan_slug, null);
});

Deno.test("handleCheckSubscriptionRequest scrubs all email addresses in logs and before sanitizeErrorMessage", async () => {
  assertEquals(
    scrubEmailsFromMessage(
      "Error for Alice@Example.com and bob.smith+1@corp.co.uk",
      "alice@example.com",
    ),
    "Error for A***@Example.com and b***@corp.co.uk",
  );

  const logDetails: string[] = [];
  const callerEmail = "Alice.Caller@Example.COM";
  const thirdPartyEmail = "other.person@vendor.io";

  // "Invalid request ..." matches SAFE_ERROR_PATTERNS in _shared/errorSanitizer.ts,
  // proving email scrubbing runs BEFORE sanitizeErrorMessage evaluates the error.
  const res = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({ userEmail: callerEmail }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => {
            throw new Error(`Invalid request for ${callerEmail} (cc ${thirdPartyEmail})`);
          },
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      logStep: (step, details) => {
        logDetails.push(`${step}:${JSON.stringify(details ?? null)}`);
      },
    },
  );

  assertEquals(res.status, 500);
  const body = await res.json();
  const combinedLogs = logDetails.join("\n");

  assertEquals(combinedLogs.toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(combinedLogs.toLowerCase().includes(thirdPartyEmail.toLowerCase()), false);
  assertEquals(String(body.error).toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(String(body.error).toLowerCase().includes(thirdPartyEmail.toLowerCase()), false);
  assertEquals(body.error, "Invalid request for A***@Example.COM (cc o***@vendor.io)");
});

Deno.test("handleCheckSubscriptionRequest wraps logStep with safeLogStep across catalog and status check", async () => {
  const callerEmail = "Secret.User@Example.COM";
  const leakedEmail = "leaked.admin@vendor.org";
  const logEntries: string[] = [];

  const res = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({ userEmail: callerEmail }),
      createServiceRoleClient: () =>
        makeCatalogClient(null, { message: `Catalog failed for ${callerEmail}` }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      checkStatus: async (input) => {
        input.logStep?.(`Status note for ${callerEmail}`, {
          nested: { ownerEmail: leakedEmail, note: `Contact ${callerEmail}` },
        });
        return {
          subscribed: false,
          product_id: null,
          price_id: null,
          plan_slug: null,
          subscription_end: null,
          cancel_at_period_end: false,
        };
      },
      logStep: (step, details) => {
        logEntries.push(`${step}:${JSON.stringify(details ?? null)}`);
      },
    },
  );

  assertEquals(res.status, 200);
  const combinedLogs = logEntries.join("\n");
  assertEquals(combinedLogs.toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(combinedLogs.toLowerCase().includes(leakedEmail.toLowerCase()), false);
  assertEquals(combinedLogs.includes("S***@Example.COM"), true);
  assertEquals(combinedLogs.includes("l***@vendor.org"), true);
});
