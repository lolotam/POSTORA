# Stripe Webhook Runbook (Issue #562, Phase A)

## Event Flow

1. `stripe-webhook/index.ts` reads the raw request body (`req.text()`) and passes it with `stripe-signature` to `verifyEvent.ts`, which verifies the HMAC using `await stripe.webhooks.constructEventAsync(..., Stripe.createSubtleCryptoProvider())`.
   - Invalid signature -> `400 {"error":"Invalid signature"}`.
   - Any other verifier failure -> `500 {"error":"Signature verification unavailable"}`.
2. `eventLedger.ts` calls `public.claim_stripe_webhook_event(p_event_id, p_event_type)`:
   - `duplicate` -> `200 {"received":true,"duplicate":true}`.
   - `in_progress` -> `409 {"error":"Event is being processed"}` (Stripe retries).
   - `claimed` -> runs `handleStripeEvent`.
3. `handlers.ts` retrieves the live subscription from Stripe (`stripe.subscriptions.retrieve(id)`) and reconciles `user_subscriptions`, `user_roles`, and `user_quotas` through `syncSubscriptionFromStripe` (`subscriptionSync.ts`).
   - Required DB writes (`user_subscriptions`, `user_roles`, `user_quotas`) throw on failure, causing `failEvent`, a first-attempt admin alert (`attempts === 1`), and HTTP `500 {"error":"Webhook processing failed"}` so Stripe retries.
   - Referrals and subscription emails are best-effort and never fail the event.

## Ledger Statuses (`public.stripe_webhook_events`)

- `received`: Claimed and currently running. If older than 120 seconds (`p_stale_seconds`), a retry reclaims it.
- `processed`: Handled and persisted. Future deliveries return `200` duplicate.
- `ignored`: Intentionally skipped (e.g. `unhandled_type`, `handled_by_invoice_paid`, `not_a_subscription_invoice`, `not_current_subscription`, `missing_metadata`). `error` records the ignore reason. Future deliveries return `200` duplicate.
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
2. Snapshot affected tables (`user_subscriptions`, `user_roles`, `user_quotas`, `stripe_webhook_events` data-only + schema-only) and keep the receipt.
3. Run the three §5.1 pre-check queries; all must return 0 rows.
4. Apply `supabase/migrations/20261202120000_stripe_webhook_562.sql` on production.
5. Verify constraints, 6 seeded rows in `subscription_plan_prices`, and new ledger columns.
6. Run the `claim_stripe_webhook_event` self-test and delete the selftest row.
7. Merge to `main` and verify deployed edge functions match the commit SHA256 hashes (`docs/runbooks/deploy-edge-function.md`).
8. Resend the failed live checkout event (`evt_1UhfMB07RNvknHFc77jZ79Hg`) from the Stripe dashboard (after adding `customer.subscription.updated` to the live endpoint).
9. Confirm HTTP `200`, `processed` ledger row, intact `user_subscriptions`, `subscriber` role, and Pro quotas.
10. Reconcile any active/past_due Stripe subscriptions missed before deployment.
11. Monitor the ledger after 24 hours and after the next renewal.

## Rollback

1. Revert the merge commit on `main` (and redeploy edge functions if needed).
2. Only if schema rollback is also required after code revert, run `docs/runbooks/sql/20261202120000_stripe_webhook_562_rollback.sql`.
3. Restore table data from the snapshot only if a row was wrongly mutated.
