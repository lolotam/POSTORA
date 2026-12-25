# Stripe Webhook Runbook (Issue #562, Phase A)

## Event Flow

1. `stripe-webhook/index.ts` reads the raw request body (`req.text()`) and passes it with `stripe-signature` to `verifyEvent.ts`, which verifies the HMAC using `await stripe.webhooks.constructEventAsync(..., Stripe.createSubtleCryptoProvider())`.
   - Invalid signature -> `400 {"error":"Invalid signature"}`.
   - Any other verifier failure -> `500 {"error":"Signature verification unavailable"}`.
2. `eventLedger.ts` calls `public.claim_stripe_webhook_event(p_event_id, p_event_type)`:
   - `duplicate` -> `200 {"received":true,"duplicate":true}`.
   - `in_progress` -> `409 {"error":"Event is being processed"}` (Stripe retries).
   - `claimed` -> runs `handleStripeEvent(deps, event, claim.attempts)`. Terminal ledger updates (`completeEvent`, `ignoreEvent`, `failEvent`) fence on `attempts = claim.attempts AND status = 'received'`, so a stale timed-out worker cannot overwrite a retry claim.
   - `claimEvent` or verifier unavailability (`verification_unavailable`) writes a persistent `system_logs` error row (and alerts admin on `claimEvent` failure) before returning HTTP `500`.
3. `handlers.ts` retrieves the live subscription from Stripe (`stripe.subscriptions.retrieve(id)`) and atomically reconciles `user_subscriptions`, `user_roles`, and `user_quotas` in Postgres through `public.reconcile_stripe_subscription` (via `syncSubscriptionFromStripe`), passing the pre-fetch `snapshotAt` timestamp so older concurrent snapshots return `stale_snapshot` and never overwrite newer state.
   - `checkout.session.completed` and `checkout.session.async_payment_succeeded` share the same checkout path; if Stripe reports `subscription.status === "incomplete"`, retries are thrown up to `MAX_INCOMPLETE_CHECKOUT_ATTEMPTS` (`5`) and then marked `ignored` (`subscription_still_incomplete`) so an abandoned async checkout does not retry forever.
   - Before demoting on cancellation/expiry, `syncSubscriptionFromStripe` checks `stripe.subscriptions.list` for another entitling subscription on the customer, and refuses to overwrite an active linked subscription unless Stripe confirms the linked subscription is no longer entitling and SQL verifies `p_expected_current_subscription_id` still matches under advisory lock.
   - Checkout side effects (atomic `public.record_stripe_referral` + welcome email) are deduplicated per Checkout Session ID via `public.claim_stripe_checkout_side_effects` so `checkout.session.completed` and `checkout.session.async_payment_succeeded` cannot trigger twice, and run only when the reconciled subscription matches the session's subscription and is entitling (`active` | `past_due`). `payment_failed` emails run only when the invoiced subscription itself resolves to `past_due`. Both referrals and emails are best-effort and never fail the event.

## Ledger Statuses (`public.stripe_webhook_events`)

- `received`: Claimed and currently running. If older than 120 seconds (`p_stale_seconds`), a retry reclaims it.
- `processed`: Handled and persisted. Future deliveries return `200` duplicate.
- `ignored`: Intentionally skipped (e.g. `unhandled_type`, `handled_by_invoice_paid`, `not_a_subscription_invoice`, `not_current_subscription`, `stale_snapshot`, `missing_metadata`, `subscription_still_incomplete`). `error` records the ignore reason. Future deliveries return `200` duplicate.
- `failed`: Handler or ledger completion threw. `error` holds up to 1000 chars. Stripe retries automatically reclaim the row and reset `error` to `NULL`.

## Reading a `failed` Row

```sql
SELECT event_id, event_type, attempts, claimed_at, error
FROM public.stripe_webhook_events
WHERE status = 'failed'
ORDER BY received_at DESC
LIMIT 20;
```

Also inspect `system_logs` where `source = 'stripe-webhook'` and `level = 'error'`.

## Adding a Stripe Price to `public.subscription_plan_prices`

`subscription_plan_prices` maps live Stripe `price_*` IDs to `subscription_plans.id` without a code deploy:

```sql
INSERT INTO public.subscription_plan_prices (stripe_price_id, plan_id, billing_interval, is_promo)
SELECT 'price_NEW_ID', p.id, 'month', false
FROM public.subscription_plans p
WHERE p.slug = 'pro'
ON CONFLICT (stripe_price_id) DO NOTHING;
```

## Rollout Order (Phase A)

1. Confirm all CI gates, guard passes, `/code-review`, and Waleed's merge card approval.
2. Snapshot affected tables (`user_subscriptions`, `user_roles`, `user_quotas`, `stripe_webhook_events`, `referrals`, and `profiles (id, referred_by)` data-only + schema-only) before replaying live checkout events, and keep the receipt.
3. Run the four §5.1 pre-check queries; all must return 0 rows.
4. Apply `supabase/migrations/20261202120000_stripe_webhook_562.sql` in a single transaction on production (`psql -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/migrations/20261202120000_stripe_webhook_562.sql`) so schema, constraint, and RPC changes commit or roll back atomically.
5. Verify constraints (`user_subscriptions_user_id_key`, `user_subscriptions_stripe_subscription_id_key`, `referrals_referred_user_id_key`), 6 seeded rows in `subscription_plan_prices`, `reconcile_stripe_subscription` / `record_stripe_referral` / `claim_stripe_checkout_side_effects` / `complete_stripe_checkout_welcome_email` (`service_role` only) and `admin_set_user_role_and_plan` (`authenticated` admin-guarded + `service_role`) grants, `stripe_snapshot_at`, `stripe_checkout_side_effects`, and new ledger columns.
6. Run the `claim_stripe_webhook_event` self-test and delete the selftest row.
7. Merge to `main` and verify deployed edge functions (`stripe-webhook`, `sync-user-quotas`, `backfill-subscription`) match the commit SHA256 hashes (`docs/runbooks/deploy-edge-function.md`).
8. In the Stripe dashboard on the live endpoint:
   - Ensure `customer.subscription.updated`, `checkout.session.async_payment_succeeded`, and `invoice.paid` are enabled (and verify `invoice.paid` rather than relying on `invoice.payment_succeeded`, which is ignored).
   - Resend the failed live checkout event (`evt_1UhfMB07RNvknHFc77jZ79Hg`).
9. Confirm HTTP `200`, `processed` ledger row, intact `user_subscriptions`, `subscriber` role, and Pro quotas, plus confirm an `invoice.paid` delivery updates the stored period.
10. Reconcile missed grants, missed cancellations, and any historically mis-marked `processed` events using full cursor pagination:
    - Page through ALL Stripe subscriptions (`GET /v1/subscriptions?status=all&limit=100` looping with `starting_after`) and cross-check every `active`, `trialing`, `past_due`, and `unpaid` subscription against `user_subscriptions.stripe_subscription_id` (repair missing rows via `sync-user-quotas` or `backfill-subscription`, not just event replay, because legacy events previously marked `processed` will return `200` duplicate).
    - Also inspect every locally entitling Stripe-linked row (`user_subscriptions WHERE status IN ('active', 'past_due') AND stripe_subscription_id IS NOT NULL`, leaving manual admin grants with `NULL stripe_subscription_id` untouched) against current Stripe state and reconcile any missed cancellations/expirations.
11. Monitor the ledger and `system_logs` after 24 hours and after the next renewal.

## Rollback

1. Revert the merge commit on `main` (and redeploy edge functions if needed).
2. Only if schema rollback is also required after code revert, run `docs/runbooks/sql/20261202120000_stripe_webhook_562_rollback.sql`.
3. Restore wrongly mutated rows from the pre-migration snapshot, including deleting any mistaken `referrals` row created during replay and restoring the prior `profiles.referred_by` value for the affected `referred_user_id`.

---

# Stripe Phase B: Pro First-Month Offer (`stripe-checkout` & `check-subscription`)

## Behavior

1. **Regular Pro monthly price**: `stripe-checkout` always bills Pro monthly at `price_1TMF1W07RNvknHFcjDqtIPiG` ($19.99/month). The legacy $5/month forever price (`price_1TMF1a07RNvknHFcuZUDzZSb`) is never used for new checkouts, but stays mapped in `public.subscription_plan_prices` and `useSubscription.tsx` so existing $5/month subscribers keep their plan and recognition.
2. **First-month $5 discount (`postora_pro_first_month_5`)**:
   - Eligible new customers receive Stripe coupon `postora_pro_first_month_5` (`amount_off: 1499`, `currency: "usd"`, `duration: "once"`, restricted via `applies_to.products` to the Pro product derived from `price_1TMF1W07RNvknHFcjDqtIPiG`).
   - `ensureFirstMonthCoupon` resolves the Pro product ID first (failing closed if missing — never creating an unrestricted coupon), retrieves `postora_pro_first_month_5` with `expand: ["applies_to"]`, verifies `applies_to.products` is exactly `[<Pro product>]` (a coupon also scoped to another product is rejected), and creates it only on `404` / `resource_missing` (handling concurrent `resource_already_exists` by re-retrieving). Any other Stripe error or mismatched coupon terms fails closed and aborts checkout — never falling back to silent full price or `price_1TMF1a07RNvknHFcuZUDzZSb`.
3. **Eligibility & duplicate guard (checked server-side)**:
   - Duplicate check paginates `status: "all"` across retained customers (plus unseen non-foreign stored `stripe_subscription_id` rows) and rejects any non-terminal subscription (`active`, `trialing`, `past_due`, `unpaid`, `incomplete`, `paused`).
   - Offer eligibility requires: plan `pro`, interval `monthly`, total active Stripe subscribers `< 100` (`PROMO_USER_LIMIT`), and no prior Stripe subscription (trimmed non-empty `user_subscriptions.stripe_subscription_id` in Postgres or any prior subscription found during full `stripe.subscriptions.list({ customer, status: "all", limit: 100 })` pagination across retained customers, reused via `hasPriorStripeSubscription` in both `stripe-checkout` and `check-subscription` without a separate `limit: 1` query).
   - `check-subscription` evaluates offer eligibility only when `include_offer_eligibility: true` is sent (so 60s dashboard polling incurs no extra Stripe list calls), caches the global active-subscriber slot count in-memory for 5 minutes, and isolates any Stripe 429/DB error to `first_month_offer_eligible: false, promo_remaining_slots: 0` without failing the main subscription status response.
4. **No coupon stacking**:
   - When the first-month offer applies, `stripe-checkout` ignores any client-sent `coupon_code`, sets `discounts: [{ coupon: "postora_pro_first_month_5" }]`, and omits `allow_promotion_codes` (Stripe Checkout rejects combining `discounts` and `allow_promotion_codes`). On the pricing UI, `CouponInput` stays hidden on Pro monthly while remaining available for Business monthly and yearly plans.
5. **Out of scope**: Pro yearly (`price_1TMF1W07RNvknHFce9mxczSu` / `price_1TMF1b07RNvknHFckI9I49oD`, including its fallback to regular yearly price on slot-check failure) and Business plans (`price_1TMF1X07RNvknHFcCXqavjD7` / `price_1TMF1Y07RNvknHFcnV3Lan1K`) are unchanged.

---

# Shared Billing Primitives & Billing Hardening (Issue #589, Parts 1–3)

1. **Active in `stripe-webhook`, `sync-user-quotas`, and `backfill-subscription` (Part 1)**:
   - **Timestamp range safety (`toIsoTimestamp`)**: `stripe-webhook/subscriptionStatus.ts` validates epoch seconds before constructing `Date` instances, returning `null` for non-finite or out-of-range values instead of throwing `RangeError` from `toISOString()`.
   - **Fail-closed Stripe list pagination (`collectStripePages`)**: `stripe-webhook/subscriptionSelection.ts` validates `maxItems` as a positive integer, enforces safety caps (`MAX_STRIPE_CUSTOMERS_PER_EMAIL = 200`, `MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER = 1000`), and throws when Stripe returns `has_more: true` with an empty `data` page, an empty cursor, or any repeated `starting_after` cursor via `Set`-based full cursor cycle rejection (catching multi-hop cycles such as `A -> B -> A`, not just adjacent cursor repeats).
2. **Active in `check-subscription` (`#589` Part 2, `#573`, `#800`) and `stripe-checkout` (`#589` Part 3, `#798`, `#800`)** (owner-approved 3-part `#589` delivery (`A2`, 2026-12-25) and `#800` hardening follow-ups):
   - `_shared/billingLogRedaction.ts`: linear-time email masking, Stripe customer/session/secret-key/webhook-secret/checkout-and-portal-URL/Bearer/JWT scrubbing, recursive key and value redaction, and bounded non-PII error diagnostics (active in both `check-subscription` and `stripe-checkout`, scrubbing structured logs and typed `CheckoutUserError` client error messages while unexpected errors return sanitized generic HTTP `500` responses).
   - `_shared/requestBudget.ts`: validated wall-clock deadline and call-count budget (`maxCalls`) via `createOperationBudget`, plus bounded batch concurrency (`runInBoundedBatches`). Both `check-subscription` and `stripe-checkout` enforce the shared wall-clock deadline (`10_000ms`), streaming request-body read cancellation (JWT verification, request-body reads, and Postgres lookups run under the wall-clock budget without `countCall`), bounded concurrency (`5`), per-email/per-customer pagination caps, and symmetric `maxCalls` (`DEFAULT_STRIPE_MAX_CALLS = 300`, exported via `DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS` and `DEFAULT_CHECKOUT_MAX_STRIPE_CALLS`) across all Stripe API calls (including `offerEligibility` Stripe lookups in `check-subscription`). Exceeding `300` Stripe API calls depends on total paginated list pages, retained customers, and stored-customer/fallback-subscription retrievals (plus uncached offer-slot lookups) rather than raw customer or subscription record count alone, and fails closed with HTTP `500` rather than issuing unbounded Stripe requests.
   - `stripe-webhook/subscriptionSelection.ts`: deduplicated stored-customer validation and fail-closed deletion/ownership checks (`collectStripePages`, `validateStoredStripeCustomers`, `confirmStoredCustomerMissing`, `isStripeCustomerForeignOrDeleted`, `DEFAULT_STRIPE_MAX_CALLS`) active in both `check-subscription` and `stripe-checkout`. Production `index.ts` in both functions passes a real Stripe SDK client providing `customers.retrieve` and `subscriptions.retrieve` (preserving SDK `this` receivers); omission is for legacy test-stub compatibility only.
   - **Unified offer-eligibility & conflict-precedence parity (`check-subscription` & `stripe-checkout`, `#798`, `#800`)**: The temporary Part 2 parity bridge in `check-subscription` (`hasUncheckedCustomerPages`) has been removed (`hasUncheckedCustomerPages: false`) now that both endpoints share identical rules: verified JWT `claims.email` is strictly required in both endpoints as the sole authoritative email for Stripe customer lookup and customer creation (never unverified `profiles.email`, with missing `user.email` rejected with HTTP `401` in `stripe-checkout` as well), Stripe `customers.list({ email })` queries `getStripeEmailLookupVariants(claims.email)` (1 email lookup query (1+ paginated API pages) for already-lowercase emails, exact-case + lowercase variants for mixed-case emails against Stripe's case-sensitive email filter, bounded by a combined `MAX_STRIPE_CUSTOMERS_PER_EMAIL = 200` unique-customer cap via `collectStripePages` and failing closed beyond `200` or on malformed cursors), and duplicate `customer.id` records returned across email lookup variants are never discarded before inspecting their flags — `deleted === true` and foreign ownership (`ownerId !== null && ownerId !== userId`) are accumulated across all returned snapshots first and always take exclusion precedence over `tagged` or `untagged` matches in both endpoints. New Stripe customers are created with canonical lowercase email via `normalizeStripeCustomerEmail`, trimmed non-empty `stripe_subscription_id` and `stripe_customer_id` handling, exclusion of deleted (`deleted === true` / 404) and foreign-owned customers (`foreignCustomerIds`) without listing their subscriptions or retrieving stored `stripe_subscription_id` rows tied to confirmed foreign customers, and raw prior-subscription history checks across all retained customers. In `stripe-checkout`, post-session `incrementCouponUses` runs outside the request budget under an independent `2_000ms` timeout (`COUPON_INCREMENT_TIMEOUT_MS`) so DB stalls or errors never fail an already-created Checkout session.
   - **Stripe write idempotency (`stripe-checkout`, `#800`)**: `stripe-checkout` passes deterministic `{ idempotencyKey }` options (derived via Web Crypto SHA-256 `deriveStripeIdempotencyKey(prefix, parts)` in `<= 80` ASCII chars) to `stripe.customers.create` (`postora_cust_*`), `stripe.coupons.create` (`postora_cpn_*`), and `stripe.checkout.sessions.create` (`postora_sess_*`), binding every request-shaping input alongside an attempt scope. Callers may supply an optional `Idempotency-Key` HTTP header (listed in `Access-Control-Allow-Headers`) or `idempotency_key` JSON body field matching `/^[A-Za-z0-9_.:-]{1,128}$/` (`client:<key>`, stable across minute boundaries; empty, whitespace, non-string, malformed, or `> 128`-char keys fail closed with HTTP `400` `"Invalid idempotency key"`, and mismatched header vs body keys fail closed with HTTP `400` `"Conflicting idempotency key"`). When omitted, `stripe-checkout` scopes keys to a `60_000ms` server time bucket (`CHECKOUT_IDEMPOTENCY_BUCKET_MS`) derived from `requestStartMs` to deduplicate double-clicks and late-completing retries within the 60s window.
3. **Live `public.coupons` schema alignment & hardening in `stripe-checkout` (`#801`, `R6`, `#800`)**:
   - `stripe-checkout` explicitly selects live columns on `public.coupons` (`id, code, discount_type, discount_amount, trial_days, max_redemptions, total_redemptions, max_per_user, min_plan_value, applicable_plans, valid_from, expires_at`) and `public.subscription_plans` (`id, slug, name, price_monthly, price_yearly`), replacing legacy non-existent columns (`discount_percent`, `valid_until`, `max_uses`, `current_uses`).
   - Numeric strings are parsed strictly as base-10 decimals (`/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/`, rejecting hex/binary/octal/scientific strings such as `"0x10"` or `"1e2"`, trailing dots, and blank strings). Client coupons validate fail-closed against `valid_from` (`nowMs < validFromMs`) and `expires_at` (`nowMs >= expiresAtMs`, matching SQL `expires_at > NOW()`), with empty-string timestamps (`""`) failing closed via `Date.parse` (`NaN`) rather than being treated as unset.
   - `total_redemptions`, `max_redemptions`, and `max_per_user` require non-negative safe integers: malformed negative or non-integer values fail closed with `"Invalid or expired coupon code"`, while `0` or exhausted limits (`total_redemptions >= max_redemptions`, `userRedemptions >= max_per_user`) return the usage-limit message. Pure `resolveValidatedCouponDiscount` runs before `max_per_user` so `free_trial` and malformed discount rows reject with HTTP `400` without an unnecessary `coupon_redemptions` query, and `countUserCouponRedemptions` strictly requires a non-negative safe integer `count` on `{ count: "exact", head: true }` queries with zero `data.length` fallback (throwing `"Coupon redemption count unavailable"` if `count` is `null` or malformed).
   - `applicable_plans` enforces case-insensitive trimmed matching against `plan.slug` or `plan.id`, while `min_plan_value` compares against the effective checkout price (`PRO_YEARLY_PROMO_PRICE_USD = $99.99` when `PRO_YEARLY_PROMO_PRICE_ID` is selected, otherwise the selected interval's positive `price_monthly` / `price_yearly`, failing closed when missing or `<= 0`).
   - Discount resolution enforces exact 2-decimal precision (`Math.round(v * 100) / 100 === v`) for both `percentage` (`(0, 100]` -> `percent_off`) and `fixed` (`1 <= amountOffCents <= 99_999_999` (`MAX_STRIPE_COUPON_AMOUNT_OFF_CENTS`) -> `amount_off` in USD cents with `currency: "usd"`), fails closed with `"Plan price unavailable for fixed coupon"` (sanitized HTTP `500`, creating `0` Stripe coupons or Checkout sessions) whenever a `fixed` coupon is used and the effective checkout price is unavailable (`null` or `<= 0`, and not `PRO_YEARLY_PROMO_PRICE_ID`), caps `fixed` discounts to the effective checkout price so Stripe `amount_off` and `CheckoutResult.discount_amount` always agree, truncates Stripe coupon `name` (`Promo: <code>`) to `40` Unicode code points (`MAX_STRIPE_COUPON_NAME_LENGTH = 40` via `truncateCodePoints`, never splitting astral surrogate pairs), rejects `free_trial` coupons fail-closed (never creating a `$0` Stripe coupon), and updates `total_redemptions` (`total_redemptions + 1`) post-session; atomic coupon redemption reservation and `coupon_redemptions` persistence remain tracked under `#574`.
