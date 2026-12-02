import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  asUuid,
  emptyToNull,
  firstPriceId,
  invoiceSubscriptionId,
  type StripeSubscriptionLike,
} from "./metadata.ts";

Deno.test("emptyToNull: trims and maps empty/whitespace/non-string to null", () => {
  assertEquals(emptyToNull(""), null);
  assertEquals(emptyToNull("   \t\n "), null);
  assertEquals(emptyToNull(null), null);
  assertEquals(emptyToNull(undefined), null);
  assertEquals(emptyToNull(123), null);
  assertEquals(emptyToNull({}), null);
  assertEquals(emptyToNull("  abc  "), "abc");
});

Deno.test("asUuid: accepts valid UUIDs and rejects non-UUIDs", () => {
  const valid = "f54f150c-1234-4abc-8def-0123456789ab";
  assertEquals(asUuid(valid), valid);
  assertEquals(asUuid(`  ${valid}  `), valid);
  assertEquals(asUuid("F54F150C-1234-4ABC-8DEF-0123456789AB"), "F54F150C-1234-4ABC-8DEF-0123456789AB");
  assertEquals(asUuid(""), null);
  assertEquals(asUuid("   "), null);
  assertEquals(asUuid("abc"), null);
  assertEquals(asUuid("f54f150c"), null);
  assertEquals(asUuid(null), null);
});

Deno.test("invoiceSubscriptionId: handles 2024-06-20 string, basil nested, expanded objects, and missing", () => {
  // 2024-06-20 shape
  assertEquals(invoiceSubscriptionId({ subscription: "sub_123" }), "sub_123");
  // Expanded object on legacy shape
  assertEquals(invoiceSubscriptionId({ subscription: { id: "sub_exp_123" } }), "sub_exp_123");
  // 2025-08-27.basil shape (string)
  assertEquals(
    invoiceSubscriptionId({ parent: { subscription_details: { subscription: "sub_basil_123" } } }),
    "sub_basil_123",
  );
  // 2025-08-27.basil shape (expanded object)
  assertEquals(
    invoiceSubscriptionId({
      parent: { subscription_details: { subscription: { id: "sub_basil_exp" } } },
    }),
    "sub_basil_exp",
  );
  // Missing or empty
  assertEquals(invoiceSubscriptionId({}), null);
  assertEquals(invoiceSubscriptionId({ subscription: "" }), null);
  assertEquals(invoiceSubscriptionId(null), null);
});

Deno.test("firstPriceId: returns first item price id or null", () => {
  const subWithPrice: StripeSubscriptionLike = {
    id: "sub_1",
    status: "active",
    customer: "cus_1",
    cancel_at_period_end: false,
    metadata: {},
    items: { data: [{ price: { id: "price_abc" } }] },
  };
  assertEquals(firstPriceId(subWithPrice), "price_abc");

  const subWithoutPrice: StripeSubscriptionLike = {
    id: "sub_2",
    status: "active",
    customer: "cus_2",
    cancel_at_period_end: false,
    metadata: {},
    items: { data: [] },
  };
  assertEquals(firstPriceId(subWithoutPrice), null);
});
