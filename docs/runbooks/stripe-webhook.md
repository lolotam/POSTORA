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
   - `ensureFirstMonthCoupon` retrieves `postora_pro_first_month_5` first and creates it only on `404` / `resource_missing` (handling concurrent `resource_already_exists` by re-retrieving). Any other Stripe error or mismatched coupon terms fails closed and aborts checkout — never falling back to silent full price or `price_1TMF1a07RNvknHFcuZUDzZSb`.
3. **Eligibility (checked server-side)**:
   - Plan is `pro` and interval is `monthly`.
   - Total active Stripe subscribers `< 100` (`PROMO_USER_LIMIT`).
   - User has never had a Stripe subscription before (checked via `user_subscriptions.stripe_subscription_id` in Postgres and `stripe.subscriptions.list({ customer, status: "all", limit: 1 })` across all matching Stripe customers).
   - `check-subscription` exposes `first_month_offer_eligible` and `promo_remaining_slots` (failing closed to `false` / `0` on lookup error) so `useSubscription()` and the pricing UI show `"$5 first month, then $19.99/month"` when eligible and `"$19.99/month"` otherwise.
4. **No coupon stacking**:
   - When the first-month offer applies, `stripe-checkout` ignores any client-sent `coupon_code`, sets `discounts: [{ coupon: "postora_pro_first_month_5" }]`, and omits `allow_promotion_codes` (Stripe Checkout rejects combining `discounts` and `allow_promotion_codes`). The UI also hides `CouponInput` while the offer applies.
5. **Out of scope**: Pro yearly (`price_1TMF1W07RNvknHFce9mxczSu` / `price_1TMF1b07RNvknHFckI9I49oD`) and Business plans (`price_1TMF1X07RNvknHFcCXqavjD7` / `price_1TMF1Y07RNvknHFcnV3Lan1K`) are unchanged.
