import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  collectStripePages,
  confirmStoredCustomerMissing,
  extractMetadataUserId,
  getStripeEmailLookupVariants,
  isStripeCustomerForeignOrDeleted,
  isStripeNotFoundError,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
  MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
  normalizeStripeCustomerEmail,
  type StripeCustomerLike,
  validateStoredStripeCustomers,
} from "./subscriptionSelection.ts";

Deno.test("constants define expected safety caps", () => {
  assertEquals(MAX_STRIPE_CUSTOMERS_PER_EMAIL, 200);
  assertEquals(MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER, 1000);
});

Deno.test("extractMetadataUserId prefers supabase_user_id and trims whitespace", () => {
  assertEquals(extractMetadataUserId(null), null);
  assertEquals(extractMetadataUserId(undefined), null);
  assertEquals(extractMetadataUserId({}), null);
  assertEquals(
    extractMetadataUserId({ supabase_user_id: "  u-1  ", user_id: "u-2" }),
    "u-1",
  );
  assertEquals(
    extractMetadataUserId({ supabase_user_id: "   ", user_id: "  u-2 " }),
    "u-2",
  );
  assertEquals(extractMetadataUserId({ supabase_user_id: "", user_id: null }), null);
});

Deno.test("normalizeStripeCustomerEmail trims whitespace and lowercases", () => {
  assertEquals(normalizeStripeCustomerEmail("buyer@example.com"), "buyer@example.com");
  assertEquals(normalizeStripeCustomerEmail("  Buyer@Example.COM  "), "buyer@example.com");
  assertEquals(normalizeStripeCustomerEmail("   "), "");
});

Deno.test("getStripeEmailLookupVariants handles blank, lowercase, and mixed-case emails", () => {
  assertEquals(getStripeEmailLookupVariants(null), []);
  assertEquals(getStripeEmailLookupVariants(undefined), []);
  assertEquals(getStripeEmailLookupVariants(""), []);
  assertEquals(getStripeEmailLookupVariants("   "), []);
  assertEquals(getStripeEmailLookupVariants("buyer@example.com"), ["buyer@example.com"]);
  assertEquals(
    getStripeEmailLookupVariants("  Buyer@Example.com  "),
    ["Buyer@Example.com", "buyer@example.com"],
  );
});

Deno.test("isStripeNotFoundError matches statusCode 404 or code resource_missing only", () => {
  assertEquals(isStripeNotFoundError({ statusCode: 404 }), true);
  assertEquals(isStripeNotFoundError({ code: "resource_missing" }), true);
  assertEquals(isStripeNotFoundError({ statusCode: 404, code: "other" }), true);
  assertEquals(isStripeNotFoundError({ statusCode: 500, code: "api_error" }), false);
  assertEquals(isStripeNotFoundError(new Error("resource_missing")), false);
  assertEquals(isStripeNotFoundError("resource_missing"), false);
  assertEquals(isStripeNotFoundError(null), false);
  assertEquals(isStripeNotFoundError(undefined), false);
});

Deno.test("validateStoredStripeCustomers skips resolved IDs, classifies deleted/404/foreign, and preserves receiver", async () => {
  const retrievedIds: string[] = [];
  const missingEvents: string[] = [];
  const foreignEvents: string[] = [];
  let budgetChecks = 0;

  const customersApi = {
    marker: "receiver-ok",
    retrieve(this: { marker: string }, id: string): Promise<StripeCustomerLike> {
      assertEquals(this.marker, "receiver-ok");
      retrievedIds.push(id);
      if (id === "cus_deleted") {
        return Promise.resolve({ id, deleted: true });
      }
      if (id === "cus_404") {
        return Promise.reject(Object.assign(new Error("No such customer"), { statusCode: 404 }));
      }
      if (id === "cus_foreign") {
        return Promise.resolve({ id, metadata: { supabase_user_id: "other-user" } });
      }
      if (id === "cus_owned") {
        return Promise.resolve({ id, metadata: { user_id: "owner-1" } });
      }
      return Promise.resolve({ id, metadata: {} });
    },
  };

  const foreignCustomerIds = new Set<string>(["cus_known_foreign"]);
  const missingCustomerIds = new Set<string>(["cus_known_missing"]);
  const resolvedByEmailIds = new Set<string>(["cus_email"]);

  const retained = await validateStoredStripeCustomers({
    stripe: { customers: customersApi },
    storedCustomerIds: [
      "cus_email",
      "cus_known_foreign",
      "cus_known_missing",
      "cus_deleted",
      "cus_404",
      "cus_foreign",
      "cus_owned",
      "cus_untagged",
    ],
    resolvedByEmailIds,
    foreignCustomerIds,
    missingCustomerIds,
    userId: "owner-1",
    concurrency: 2,
    checkBudget: () => {
      budgetChecks += 1;
    },
    onMissing: (id) => missingEvents.push(id),
    onForeign: (id) => foreignEvents.push(id),
  });

  assertEquals(retrievedIds.sort(), ["cus_404", "cus_deleted", "cus_foreign", "cus_owned", "cus_untagged"]);
  assertEquals(retained, ["cus_email", "cus_owned", "cus_untagged"]);
  assertEquals(missingEvents.sort(), ["cus_404", "cus_deleted"]);
  assertEquals(foreignEvents, ["cus_foreign"]);
  assertEquals(missingCustomerIds.has("cus_deleted"), true);
  assertEquals(missingCustomerIds.has("cus_404"), true);
  assertEquals(foreignCustomerIds.has("cus_foreign"), true);
  // 3 batches (6 checks) + 1 check after 404 catch.
  assertEquals(budgetChecks, 7);
});

Deno.test("validateStoredStripeCustomers rethrows non-404 errors", async () => {
  await assertRejects(
    () =>
      validateStoredStripeCustomers({
        stripe: {
          customers: {
            retrieve: () =>
              Promise.reject(Object.assign(new Error("Stripe unavailable"), { statusCode: 503 })),
          },
        },
        storedCustomerIds: ["cus_err"],
        resolvedByEmailIds: new Set(),
        foreignCustomerIds: new Set(),
        missingCustomerIds: new Set(),
        userId: "owner-1",
      }),
    Error,
    "Stripe unavailable",
  );
});

Deno.test("validateStoredStripeCustomers filters using existing sets when retrieve is unavailable", async () => {
  const retained = await validateStoredStripeCustomers({
    stripe: { customers: {} },
    storedCustomerIds: ["cus_ok", "cus_missing", "cus_foreign"],
    resolvedByEmailIds: new Set(),
    foreignCustomerIds: new Set(["cus_foreign"]),
    missingCustomerIds: new Set(["cus_missing"]),
    userId: "owner-1",
  });
  assertEquals(retained, ["cus_ok"]);
});

Deno.test("validateStoredStripeCustomers rejects invalid concurrency with RangeError", async () => {
  for (const concurrency of [0, -1, Number.NaN, 1.5]) {
    await assertRejects(
      () =>
        validateStoredStripeCustomers({
          stripe: { customers: {} },
          storedCustomerIds: ["cus_1"],
          resolvedByEmailIds: new Set(),
          foreignCustomerIds: new Set(),
          missingCustomerIds: new Set(),
          userId: "owner-1",
          concurrency,
        }),
      RangeError,
      "concurrency must be a positive integer",
    );
  }
});

Deno.test("validateStoredStripeCustomers deduplicates duplicate storedCustomerIds", async () => {
  let retrieveCalls = 0;
  const retained = await validateStoredStripeCustomers({
    stripe: {
      customers: {
        retrieve: async (id) => {
          retrieveCalls += 1;
          return { id, metadata: { supabase_user_id: "owner-1" } };
        },
      },
    },
    storedCustomerIds: ["cus_dup", "cus_dup", "cus_dup"],
    resolvedByEmailIds: new Set(),
    foreignCustomerIds: new Set(),
    missingCustomerIds: new Set(),
    userId: "owner-1",
  });
  assertEquals(retrieveCalls, 1);
  assertEquals(retained, ["cus_dup"]);
});

Deno.test("confirmStoredCustomerMissing handles absent retrieve, deleted, active, 404, and non-404", async () => {
  assertEquals(
    await confirmStoredCustomerMissing({ stripe: { customers: {} }, customerId: "cus_1" }),
    true,
  );
  assertEquals(
    await confirmStoredCustomerMissing({
      stripe: { customers: { retrieve: async (id) => ({ id, deleted: true }) } },
      customerId: "cus_1",
    }),
    true,
  );
  assertEquals(
    await confirmStoredCustomerMissing({
      stripe: { customers: { retrieve: async (id) => ({ id, deleted: false }) } },
      customerId: "cus_1",
    }),
    false,
  );
  assertEquals(
    await confirmStoredCustomerMissing({
      stripe: {
        customers: {
          retrieve: async () => {
            throw Object.assign(new Error("missing"), { code: "resource_missing" });
          },
        },
      },
      customerId: "cus_1",
    }),
    true,
  );
  await assertRejects(
    () =>
      confirmStoredCustomerMissing({
        stripe: {
          customers: {
            retrieve: async () => {
              throw Object.assign(new Error("rate limited"), { statusCode: 429 });
            },
          },
        },
        customerId: "cus_1",
      }),
    Error,
    "rate limited",
  );
});

Deno.test("isStripeCustomerForeignOrDeleted handles caches, foreign owner, deleted, 404, and non-404", async () => {
  const foreign = new Set<string>(["cus_cached_foreign"]);
  const known = new Set<string>(["cus_cached_known"]);
  const onForeignEvents: string[] = [];
  let retrieveCount = 0;

  const baseParams = {
    expectedUserId: "user-a",
    foreignCustomerIds: foreign,
    knownCustomerIds: known,
    onForeign: (id: string) => onForeignEvents.push(id),
  };

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_cached_foreign",
      stripe: {
        customers: {
          retrieve: async (id) => {
            retrieveCount += 1;
            return { id };
          },
        },
      },
    }),
    true,
  );
  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_cached_known",
      stripe: {
        customers: {
          retrieve: async (id) => {
            retrieveCount += 1;
            return { id };
          },
        },
      },
    }),
    false,
  );
  assertEquals(retrieveCount, 0);

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_no_retrieve",
      stripe: { customers: {} },
    }),
    false,
  );

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_del",
      stripe: { customers: { retrieve: async (id) => ({ id, deleted: true }) } },
    }),
    true,
  );

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_other",
      stripe: {
        customers: {
          retrieve: async (id) => ({ id, metadata: { supabase_user_id: "user-b" } }),
        },
      },
    }),
    true,
  );
  assertEquals(foreign.has("cus_other"), true);
  assertEquals(onForeignEvents, ["cus_other"]);

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_mine",
      stripe: {
        customers: {
          retrieve: async (id) => ({ id, metadata: { user_id: "user-a" } }),
        },
      },
    }),
    false,
  );
  assertEquals(known.has("cus_mine"), true);

  let budgetChecks = 0;
  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_404",
      checkBudget: () => {
        budgetChecks += 1;
      },
      stripe: {
        customers: {
          retrieve: async () => {
            throw Object.assign(new Error("not found"), { statusCode: 404 });
          },
        },
      },
    }),
    true,
  );
  assertEquals(budgetChecks, 1);

  assertEquals(
    await isStripeCustomerForeignOrDeleted({
      ...baseParams,
      customerId: "cus_resource_missing",
      stripe: {
        customers: {
          retrieve: async () => {
            throw Object.assign(new Error("missing"), { code: "resource_missing" });
          },
        },
      },
    }),
    true,
  );

  await assertRejects(
    () =>
      isStripeCustomerForeignOrDeleted({
        ...baseParams,
        customerId: "cus_429",
        stripe: {
          customers: {
            retrieve: async () => {
              throw Object.assign(new Error("rate limited"), { statusCode: 429 });
            },
          },
        },
      }),
    Error,
    "rate limited",
  );

  await assertRejects(
    () =>
      isStripeCustomerForeignOrDeleted({
        ...baseParams,
        customerId: "cus_500",
        stripe: {
          customers: {
            retrieve: async () => {
              throw Object.assign(new Error("server error"), { statusCode: 500 });
            },
          },
        },
      }),
    Error,
    "server error",
  );
});

Deno.test("collectStripePages paginates normally with starting_after until has_more is false", async () => {
  const cursors: Array<string | undefined> = [];
  const items = await collectStripePages<{ id: string }>(async (startingAfter) => {
    cursors.push(startingAfter);
    if (!startingAfter) {
      return { data: [{ id: "id_1" }, { id: "id_2" }], has_more: true };
    }
    return { data: [{ id: "id_3" }], has_more: false };
  }, 10);

  assertEquals(cursors, [undefined, "id_2"]);
  assertEquals(items, [{ id: "id_1" }, { id: "id_2" }, { id: "id_3" }]);
});

Deno.test("collectStripePages returns empty array for empty page with has_more false", async () => {
  const items = await collectStripePages<{ id: string }>(
    async () => ({ data: [], has_more: false }),
    10,
  );
  assertEquals(items, []);
});

Deno.test("collectStripePages fails closed when has_more is true with an empty page", async () => {
  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(async (startingAfter) => {
        if (!startingAfter) {
          return { data: [{ id: "id_1" }], has_more: true };
        }
        return { data: [], has_more: true };
      }, 10),
    Error,
  );
});

Deno.test("collectStripePages enforces MAX_STRIPE_CUSTOMERS_PER_EMAIL cap", async () => {
  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(async (startingAfter) => {
        const start = startingAfter ? Number(startingAfter.slice(4)) + 1 : 0;
        const data = Array.from({ length: 100 }, (_, i) => ({ id: `cus_${start + i}` }));
        return { data, has_more: true };
      }, MAX_STRIPE_CUSTOMERS_PER_EMAIL),
    Error,
    `exceeded safety cap (${MAX_STRIPE_CUSTOMERS_PER_EMAIL} items)`,
  );
});

Deno.test("collectStripePages enforces MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER cap", async () => {
  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(async (startingAfter) => {
        const start = startingAfter ? Number(startingAfter.slice(4)) + 1 : 0;
        const data = Array.from({ length: 100 }, (_, i) => ({ id: `sub_${start + i}` }));
        return { data, has_more: true };
      }, MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER),
    Error,
    `exceeded safety cap (${MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER} items)`,
  );
});

Deno.test("collectStripePages throws when page pushes total above cap or repeats cursor", async () => {
  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(
        async () => ({ data: [{ id: "1" }, { id: "2" }, { id: "3" }], has_more: false }),
        2,
      ),
    Error,
    "exceeded safety cap (2 items)",
  );

  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(
        async () => ({ data: [{ id: "" }], has_more: true }),
        10,
      ),
    Error,
    "empty or repeated cursor",
  );

  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(
        async () => ({ data: [{ id: "same_cursor" }], has_more: true }),
        10,
      ),
    Error,
    "repeated cursor",
  );
});

Deno.test("collectStripePages rejects non-adjacent cursor cycle and stops on page 3", async () => {
  const pages = [
    { data: [{ id: "A" }], has_more: true },
    { data: [{ id: "B" }], has_more: true },
    { data: [{ id: "A" }], has_more: true },
    { data: [{ id: "C" }], has_more: true },
  ];
  let pageCalls = 0;

  await assertRejects(
    () =>
      collectStripePages<{ id: string }>(async () => {
        const page = pages[pageCalls];
        pageCalls += 1;
        return page;
      }, 10),
    Error,
    "empty or repeated cursor",
  );

  assertEquals(pageCalls, 3);
});

Deno.test("collectStripePages rejects invalid maxItems with RangeError", async () => {
  for (const maxItems of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assertRejects(
      () =>
        collectStripePages<{ id: string }>(
          async () => ({ data: [], has_more: false }),
          maxItems,
        ),
      RangeError,
      "maxItems must be a positive integer",
    );
  }
});
