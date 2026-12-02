# Stripe webhook repair (issue #562): implementation plan

- **Date:** 2026-12-02
- **Issue:** lolotam/POSTORA#562
- **Branch:** `fix/stripe-webhook-562` (from `origin/main` `16c85946`)
- **Delivery tier:** HEAVY (money plus a migration), set by the owner.
- **Status:** plan only. Nothing in this document has been implemented.

## 0. Rules for the implementer

Required reading before any edit:

- `ARCHITECTURE.md`, in particular §12 (entrypoint is an adapter), §13, §16 and §17 (no secrets or raw errors in logs or responses), §23 (migrations, RLS, generated types), §24 (service role), §33 and §34 (tests, testable business rules), §35 (no cosmetic refactors), §38 (billing is enforced server-side), and the "Zero Dead Modules" rule in §1.
- `CLAUDE.md` → "Delivery tiers" → HEAVY, and `docs/decisions/2026-11-19-delivery-tiers.md`.
- Every file under `supabase/functions/stripe-webhook/`.

HEAVY obligations:

- The implementer finishes the code and tests, then runs `clean-code-guard`, `test-guard` and `waleed-security-reviewer`.
- The manager runs the plan debate round before implementation starts, and one `/code-review` on the whole PR at the end.
- The PR contains a migration and money logic, so it merges only after Waleed's card approval.
- Waleed applies the migration. Nobody else runs DDL on production.
- Production stays read-only for the implementer: no Stripe writes, no DB writes.
- Never log or print `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, the `stripe-signature` header or the raw event body.
- Refer to the affected customer only as user id prefix `f54f150c`.

The work is split into two PRs:

- **Phase A** (this branch): make the webhook work and keep subscription state correct. No owner decision blocks it.
- **Phase B** (separate PR, blocked on owner answers in §10): make the early-bird offer bill $5 once and the regular price afterwards.

## 1. Root cause and evidence

All evidence below was read on production on 2026-12-02 with read-only queries (DB `SELECT`, Stripe `GET`).

### 1.1 Why every delivery fails

- `supabase/functions/stripe-webhook/index.ts:181` calls the synchronous `stripe.webhooks.constructEvent(...)`.
- With `stripe@18.5.0` from esm.sh under Deno, that call always throws `SubtleCryptoProvider cannot be used in a synchronous context. Use await constructEventAsync(...)`.
- The bare `catch {}` at lines 183–186 reports the throw as `400 {"error":"Invalid signature"}`.
- Stripe shows exactly that response for live event `evt_1UhfMB07RNvknHFc77jZ79Hg` (`checkout.session.completed`).
- Ruled out: the container's `STRIPE_WEBHOOK_SECRET` matches the live endpoint secret, `STRIPE_SECRET_KEY` is a live key, and the deployed `index.ts` equals main `fe383c48`.

### 1.2 What fails next, once verification passes

`stripe_webhook_events` has 0 rows, so nothing after line 186 has ever run in production. Reading the code against the production schema gives these failures:

| # | Location | Failure |
|---|----------|---------|
| F1 | `index.ts:249-262` | `upsert(..., { onConflict: "user_id" })` on `user_subscriptions`. The table has only `PRIMARY KEY (id)`, so Postgres answers `42P10`. |
| F2 | `index.ts:280-287` | The same `onConflict: "user_id"` on `user_roles`, which has `UNIQUE (user_id, role)` only. Also `42P10`. |
| F3 | `index.ts:264-266` and most other writes | A failed write is logged, then the event is marked `processed` and answered with 200. Stripe never retries, so the customer stays unpaid-for. |
| F4 | `index.ts:17-24` | `PRICE_TO_PLAN` holds four price ids of an older Stripe account (`…0hJJ11XlNO…`). None exists in the live account `acct_1Pizfk07RNvknHFc`, so a plan change resolves to nothing. |
| F5 | `index.ts:258-259` | The period is written as "now" to "now + 30 days". That is wrong for yearly plans and wrong whenever the event is processed late or replayed. |
| F6 | `index.ts:574-577` | Cancellation runs `update user_roles set role = 'user' where user_id = …` with no role filter. It would demote an admin who cancels a subscription. |
| F7 | `index.ts:199-219` | A duplicate delivery that finds status `received` runs the handler again while the first run may still be in progress. |
| F8 | `index.ts:627` | `invoice.subscription` is read directly. The SDK types follow API `2025-08-27.basil`, where the field moved to `invoice.parent.subscription_details.subscription`. Event payloads arrive in the endpoint's version (`2024-06-20`), so the runtime value exists today, but the code does not type-check and breaks if the endpoint version changes. |
| F9 | `index.ts:534-541` | The cancellation email is sent on every `customer.subscription.updated` event while `cancel_at_period_end` is true, not once. |
| F10 | `index.ts:649-653` | A successful renewal does nothing. Together with the endpoint not subscribing to `customer.subscription.updated` (§8), `current_period_end` never advances and `past_due` never returns to `active`. |
| F11 | `index.ts:237, 257` | `coupon_id` arrives as `""`. The current `couponId || null` handles that, but a non-empty value that is not a row in `coupons` breaks the foreign key. Keep the empty-string handling and add validation. |

The same two broken upserts (F1, F2) and the same stale price map (F4) also live in:

- `supabase/functions/sync-user-quotas/syncUserQuotas.ts:9-14, 141-159, 186-194`
- `supabase/functions/backfill-subscription/index.ts:11-16, 154-167, 184-191`

### 1.3 Production schema facts the design relies on

- `user_subscriptions`: 10 rows, 10 distinct users, 0 users with more than one row, all `active`. 2 rows carry a `stripe_subscription_id` (both distinct); 8 are admin grants with a null id. `plan_id` is `NOT NULL`. Status check allows `active`, `cancelled`, `expired`, `past_due`.
- `user_roles`: 97 rows, 0 users with more than one row (`admin` 2, `subscriber` 8, `user` 87). `handle_new_user_role()` inserts one `user` row at signup. `src/pages/admin/AdminUsers.tsx:768-769` deletes all rows of a user and inserts one. `get_user_role()` picks the highest of several rows, but production holds one row per user.
- `user_quotas` has `UNIQUE (user_id)`, so its upserts are valid.
- Trigger `on_subscription_change` (`AFTER INSERT OR UPDATE OF plan_id` on `user_subscriptions`) already clears a user's quota overrides on insert and on a real plan change (`20260823140300_quota_writers_clear_overrides.sql`).
- `effective_user_quotas()` entitles a user while `user_subscriptions.status` is `active` or `past_due`.
- `subscription_plans` has no Stripe price or product column: `free`, `pro` (19.99 / 199.99), `business` (49.99 / 499.99).
- `stripe_webhook_events` exists on production (`event_id` PK, `event_type`, `received_at DEFAULT now()`, `processed_at`, `status DEFAULT 'received'`, `error`; RLS on, no policies, grants to `service_role` only). It was created by `supabase/manual-sql/20260627180000_stripe_webhook_events.sql`, not by a file under `supabase/migrations/`, and it is part of the harness baseline `supabase/tests/baseline_schema.sql`.
- Production has no `supabase_migrations.schema_migrations` ledger. Migrations are applied by hand, so the SQL must be idempotent.
- No SQL function inserts into `user_subscriptions`. The only TypeScript insert is `AdminUsers.tsx:711`, which runs only when the user has no row. A unique key on `user_id` is therefore safe for every existing writer.

### 1.4 State of the affected customer `f54f150c`

- `user_subscriptions`: `active`, plan `pro`, linked to `sub_…jLms43`, `current_period_end = 2027-01-01 00:55:38+00`, quota overrides all null.
- `user_roles`: still `user`.
- Stripe retries failed live deliveries for about three days, so the failed events of 2026-12-01 will probably be redelivered right after the merge. §4 shows why that replay is safe.

## 2. Answer to the "$5 first month, then $19" question

**The subscription will renew at $5.00 every month. It will never bill $19 as built today.**

Evidence (Stripe `GET`, API version `2024-06-20`):

- `GET /v1/subscriptions/sub_1UhfM907RNvknHFcQijLms43`: status `active`, one item, price `…UDzZSb`, `unit_amount = 500` USD, interval `month`, `discount = null`, `schedule = null`, `trial_end = null`, period 2026-12-01 00:55:38 UTC to 2027-01-01 00:55:38 UTC.
- `GET /v1/invoices/upcoming?subscription=…`: `amount_due = 500`, `subtotal = 500`, `total = 500`, no discount amounts, one line of 500 for 2027-01-01 to 2027-02-01.
- `supabase/functions/stripe-checkout/index.ts:25-31, 104-124`: while fewer than 100 subscriptions are active, checkout swaps the line item to `PROMO_PRICE_IDS.pro.monthly`, a **recurring $5.00/month price**. No coupon, trial or schedule is involved.
- Active live prices: Pro $19.99/month (`…qtIPiG`), Pro $199.99/year (`…mxczSu`), Business $49.99/month (`…qavjD7`), Business $499.99/year (`…3Lan1K`), promo Pro $5.00/month (`…UDzZSb`), promo Pro $99.99/year (`…9I49oD`).

Related facts the owner should know:

- The regular price is **$19.99**, not $19. The landing page shows "$19" struck through.
- `src/components/landing/LandingPricing.tsx:33-36` advertises "$5 per month" with no "first month" wording, and Stripe Checkout showed the customer "$5.00 per month".
- The yearly promo has the same shape: $99.99 every year, not once.
- The Stripe call that lists every subscription was refused twice because its approval prompt timed out, so the number of customers on a promo price is **not verified**. The database links only 2 rows to Stripe subscriptions, but §7 step 10 explains why that count cannot be trusted.

The fix is Phase B (§9). It needs owner decisions (§10, Q1–Q4) and owner-only Stripe changes (§8).

## 3. Design

### 3.1 Principles

1. **Stripe is the source of truth, not the event.** Every handled event retrieves the live subscription from Stripe and writes its status, period, price and cancel flag. Events may arrive late, twice or out of order and still converge on the right row.
2. **One reconciliation function** (`syncSubscriptionFromStripe`) serves checkout, subscription and invoice events.
3. **Required writes throw.** A failed subscription, role or quota write marks the event `failed` and answers 5xx so Stripe retries. Emails, `system_logs`, referrals and coupon bookkeeping stay best-effort.
4. **An event is claimed atomically** before any side effect, so a concurrent duplicate cannot run the handler twice.
5. **`index.ts` becomes a thin adapter** (ARCHITECTURE §12). Decisions live in modules that are tested with fakes (§34).

### 3.2 Files

All paths are under `supabase/functions/stripe-webhook/` unless stated.

| File | Action | Responsibility |
|------|--------|----------------|
| `verifyEvent.ts` | new | Async signature verification. |
| `metadata.ts` | new | Pure: empty-string and UUID handling for Stripe metadata; invoice → subscription id. |
| `subscriptionStore.ts` | new | The port (interface) the business logic needs from the database. |
| `supabaseSubscriptionStore.ts` | new | The Supabase implementation of that port. Every failed query throws. |
| `subscriptionSync.ts` | new | `syncSubscriptionFromStripe`: user, plan, status, role and override decisions. |
| `eventLedger.ts` | new | Claim, complete, ignore and fail an event in `stripe_webhook_events`. |
| `handlers.ts` | new | `handleStripeEvent`: dispatch by event type. |
| `index.ts` | rewrite to an adapter | HTTP, verification, ledger, response mapping. |
| `subscriptionStatus.ts`, `overrideClearing.ts` | unchanged | Reused as they are. |
| `index.test.ts` | unchanged | Existing integration tests (skipped without env). |
| `../sync-user-quotas/syncUserQuotas.ts` | edit | Use the store for price → plan and for the role. |
| `../backfill-subscription/index.ts` | edit | The same two fixes, plus the period read. |
| `supabase/migrations/20261202120000_stripe_webhook_562.sql` | new | §5. |
| `supabase/tests/stripe_webhook_562.sql`, `scripts/db-harness.sh`, `supabase/tests/README.md` | new / edit | SQL suite for the schema contract (Task 3b). |
| `docs/runbooks/sql/20261202120000_stripe_webhook_562_rollback.sql` | new | §5.3. |
| `src/integrations/supabase/types.ts` | edit | New table, columns and function (ARCHITECTURE §23). |
| `.github/workflows/ci.yml` | edit | One new step in `deno-service-suites` (§6.3). |

Other functions already import across function folders (`sync-user-quotas` imports `../stripe-webhook/subscriptionStatus.ts`), so the same pattern is used here instead of moving billing rules into `_shared` (ARCHITECTURE §40 lists billing logic as a bad shared module).

### 3.3 Plan resolution

`subscription_plans` stores no price id, and each live price belongs to a different Stripe product, so neither a price column lookup nor a product lookup exists today. The migration adds a small mapping table `subscription_plan_prices` (§5) seeded with the six live price ids.

Resolution order for a subscription:

1. The price id of the first subscription item, looked up in `subscription_plan_prices`.
2. `plan_id` from the checkout session metadata or from `subscription.metadata.plan_id`, accepted only when it is a UUID that exists in `subscription_plans`. (`stripe-checkout` writes it at `index.ts:284-290`.)
3. The `plan_id` already stored on the user's row.
4. Otherwise unresolved.

The price comes first because a plan switch changes the price while the metadata keeps the plan chosen at checkout.

An unresolved plan with no existing row throws `plan_unresolved` (the row needs a `plan_id`), which marks the event `failed` and alerts the admin. Adding the missing price row lets Stripe's retry succeed. An unresolved plan with an existing row keeps that row's plan and logs a warning.

### 3.4 Role semantics

Production holds exactly one `user_roles` row per user, and the signup trigger and the admin UI both write that shape. The webhook therefore **updates the existing row in place** and never adds a second row:

- **Promote** (subscription is `active` or `past_due`): `update user_roles set role = 'subscriber' where user_id = $1 and role = 'user'`. If the user has no row at all, insert one `subscriber` row. An `admin` or `subscriber` row is left alone.
- **Demote** (subscription is `cancelled` or `expired`): `update user_roles set role = 'user' where user_id = $1 and role = 'subscriber'`. An `admin` row is never touched (fixes F6).

No `user_roles` migration is needed. `UNIQUE (user_id, role)` stays as it is.

### 3.5 `syncSubscriptionFromStripe` (in `subscriptionSync.ts`)

```ts
export interface SyncHints {
  userId?: string | null;      // checkout session metadata
  planId?: string | null;      // checkout session metadata
  couponId?: string | null;    // checkout session metadata, already validated
}

export type SyncResult =
  | { outcome: "synced"; userId: string; status: PermittedSubscriptionStatus; planId: string }
  | { outcome: "ignored"; reason: "no_user" | "not_current_subscription" | "user_missing" };

export async function syncSubscriptionFromStripe(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hints: SyncHints = {},
): Promise<SyncResult>
```

Steps, in this order:

1. `rowBySub = store.findBySubscriptionId(subscription.id)`.
2. `userId = rowBySub?.user_id ?? hints.userId ?? asUuid(subscription.metadata?.user_id)`. None → `ignored: no_user`.
3. `existing = rowBySub ?? store.findByUserId(userId)`.
4. `status = mapStripeSubscriptionStatus(subscription.status)`; `entitling = status === "active" || status === "past_due"`.
5. **Current-subscription guard.** A subscription that is not entitling (`cancelled` or `expired`) may write only to a row that already carries that same `stripe_subscription_id`. In every other case return `ignored: not_current_subscription` and write nothing. That covers three situations:
   - no row yet: a never-activated or already-ended subscription must not create an `expired` row (the insert trigger would clear the user's overrides);
   - a row with a null `stripe_subscription_id`: 8 of the 10 production rows are admin grants, and a Stripe cancellation must not end a grant, demote the role or clear overrides;
   - a row linked to a different subscription: the end of an old subscription must not overwrite a newer one.

   An entitling subscription always writes. When it replaces a row linked to a different non-null subscription id, log a warning (R11).
6. Resolve `planId` as in §3.3.
7. `store.upsertForUser({...})` with `onConflict: "user_id"`: `user_id`, `plan_id`, `status`, `stripe_customer_id`, `stripe_subscription_id`, `current_period_start`, `current_period_end` (both from `resolveSubscriptionPeriod`), `cancel_at_period_end`. Include `coupon_id` only when `hints.couponId` is non-null, so a later event never erases it. A foreign-key violation (`23503`, the user was deleted) returns `ignored: user_missing`. Any other error throws.
8. Role: promote when `entitling`, otherwise demote (§3.4).
9. Overrides: call `store.clearQuotaOverrides(userId)` when `shouldClearQuotaOverrides({ previousPlanId: existing?.plan_id ?? null, resolvedPlanId: planId, subscriptionWriteFailed: false })` is true, or when `existing` was entitling and the new status is not. The database trigger already clears on insert and plan change; this call keeps the cancellation case and is idempotent.
10. Return `synced` with the user id, the written status and the plan id.

`StripeSubscriptionLike` is a local structural type with only the fields read (`id`, `status`, `customer`, `cancel_at_period_end`, `metadata`, `items.data[].price.id`, item-level and top-level period fields). The live `Stripe.Subscription` is assignable to it, and tests build plain objects.

### 3.6 Event handling (in `handlers.ts`)

```ts
export interface HandlerDeps {
  store: SubscriptionStore;
  retrieveSubscription: (id: string) => Promise<StripeSubscriptionLike>;
  sendEmail: (type: string, userId: string, data: Record<string, unknown>) => Promise<void>;
  log: (step: string, details?: unknown) => void;
}

export type HandleResult =
  | { outcome: "processed"; userId?: string }
  | { outcome: "ignored"; reason: string; userId?: string };

export async function handleStripeEvent(deps: HandlerDeps, event: StripeEventLike): Promise<HandleResult>
```

| Event type | Behaviour |
|------------|-----------|
| `checkout.session.completed` | Ignore unless `mode === "subscription"` and `session.subscription` is set (credit purchases use checkout too). Read `user_id` and `plan_id` with `asUuid`; missing → `ignored: missing_metadata`. `coupon_id` → `asUuid`, then `store.couponExists`, else null. Retrieve the subscription, then sync with the hints. After a `synced` result, process the referral (existing logic, `referral_code` through `emptyToNull`) and then send `subscription_created`, in that order and both best-effort. These two run on this event type only, because `customer.subscription.created` usually arrives first and must not consume them. The ledger makes the event run once. |
| `customer.subscription.created`, `.updated`, `.deleted` | Retrieve the live subscription by id, then sync. For `.updated`, send `subscription_cancelled` only when `event.data.previous_attributes.cancel_at_period_end === false` and the live value is true (fixes F9). |
| `invoice.paid` | `subscriptionId = invoiceSubscriptionId(invoice)`; none → `ignored: not_a_subscription_invoice`. Retrieve and sync. This advances the period on renewal and returns `past_due` to `active` (fixes F10). |
| `invoice.payment_failed` | The same resolve, retrieve and sync, then send `payment_failed` when the sync returned a user. Stripe reports the subscription as `past_due`, which the status map keeps entitled. |
| `invoice.payment_succeeded` | `ignored: handled_by_invoice_paid`. Both events fire for one payment; only one is processed. |
| anything else | `ignored: unhandled_type`. |

`retrieveSubscription` failing (network, Stripe 5xx) throws, so the event fails and Stripe retries.

### 3.7 `index.ts` request flow

1. `OPTIONS` → 200 (unchanged).
2. Missing `STRIPE_WEBHOOK_SECRET` or `STRIPE_SECRET_KEY` → 500 `{"error":"Webhook is not configured"}`.
3. Missing `stripe-signature` → 400.
4. `body = await req.text()` (raw body, never re-serialised).
5. `verifyStripeEvent(stripe, body, signature, secret)`:
   - `invalid_signature` → 400 `{"error":"Invalid signature"}`.
   - `verification_unavailable` (any other throw) → 500 `{"error":"Signature verification unavailable"}`. A broken verifier must never again look like a bad signature.
6. `claimEvent(event.id, event.type)`:
   - `duplicate` → 200 `{"received":true,"duplicate":true}`.
   - `in_progress` → 409 `{"error":"Event is being processed"}`, so Stripe retries later.
   - A ledger error → 500. The handler does not run without a claim.
7. `handleStripeEvent(deps, event)`.
8. `processed` → `completeEvent`; `ignored` → `ignoreEvent(reason)`; both answer 200 `{"received":true}`.
9. On a throw: `failEvent(event.id, sanitized message)`, `logWebhookEvent("error", …)`, and the admin alert only on the first attempt (`attempts === 1`), then 500 `{"error":"Webhook processing failed"}`. The response no longer returns the raw error message (ARCHITECTURE §16).

Keep `logWebhookEvent`, `sendWebhookFailureAlert` and `sendSubscriptionEmail` in `index.ts` with their current behaviour. They are passed into the handler through `HandlerDeps`.

## 4. Replay and idempotency

- A redelivery of a `processed` or `ignored` event is answered with 200 and does nothing.
- A redelivery of a `failed` event, or of a `received` event older than 120 seconds (a crashed run), is claimed again and re-run.
- Every handler is idempotent because it writes the live Stripe state through an upsert on `user_id`.
- The welcome email and the referral belong to `checkout.session.completed` alone and run last. The ledger lets that event complete once, so they happen once. If a run fails after them and is retried, the email can be sent a second time; the referral cannot, because `referrals.referral_code` is unique.

**Replay of the `f54f150c` events** (expected within Stripe's retry window, or by the owner's "Resend"):

| Field | Before | After the replay |
|-------|--------|------------------|
| `plan_id` | pro | pro (price `…UDzZSb` maps to pro) |
| `status` | active | active (live Stripe status) |
| `stripe_subscription_id` | `…jLms43` | unchanged |
| `current_period_end` | 2027-01-01 00:55:38+00 | the same value, read from Stripe |
| quota overrides | all null | untouched (the plan did not change) |
| referral | none (`referral_code` is empty) | none |
| welcome email | never sent | sent once (Q7) |
| `user_roles.role` | `user` | `subscriber` |

The row keeps every value. Two things change: the role moves to `subscriber`, which matches the other paying users and is what `useSubscription.tsx:174` reads, and the customer receives the `subscription_created` email they never got. Neither is an extra grant. The other failed events of that checkout (`customer.subscription.created`, `invoice.paid` and the unhandled types) converge on the same row or are ignored.

## 5. Migration

File: `supabase/migrations/20261202120000_stripe_webhook_562.sql`. Waleed applies it **before** the merge. It is idempotent and fails closed on duplicates.

### 5.1 Pre-check (run by hand first; every query must return 0 rows)

```sql
-- Users with more than one subscription row.
SELECT user_id, count(*) FROM public.user_subscriptions GROUP BY user_id HAVING count(*) > 1;

-- Stripe subscription ids attached to more than one row.
SELECT stripe_subscription_id, count(*) FROM public.user_subscriptions
WHERE stripe_subscription_id IS NOT NULL
GROUP BY stripe_subscription_id HAVING count(*) > 1;

-- Referred users with more than one reward row.
SELECT referred_user_id, count(*) FROM public.referrals
WHERE referred_user_id IS NOT NULL
GROUP BY referred_user_id HAVING count(*) > 1;

-- Plans the seed expects.
SELECT s.slug FROM (VALUES ('pro'), ('business')) AS s(slug)
WHERE NOT EXISTS (SELECT 1 FROM public.subscription_plans p WHERE p.slug = s.slug);
```

Result on 2026-12-02: 0 duplicate users, 0 duplicate subscription ids (2 distinct of 2), both plans present.

### 5.2 Migration SQL

```sql
-- Issue #562: constraints and bookkeeping the Stripe webhook relies on.
-- Idempotent: production has no migration ledger and this file is applied by hand.

-- 1. Fail closed if the data cannot carry the new unique keys.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.user_subscriptions GROUP BY user_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'user_subscriptions has users with more than one row; resolve before adding the unique key';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.user_subscriptions
    WHERE stripe_subscription_id IS NOT NULL
    GROUP BY stripe_subscription_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'user_subscriptions has a stripe_subscription_id on more than one row';
  END IF;
END $$;

-- 2. One subscription row per user. This is the arbiter for upsert(onConflict: "user_id").
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_subscriptions'::regclass
      AND conname = 'user_subscriptions_user_id_key'
  ) THEN
    ALTER TABLE public.user_subscriptions
      ADD CONSTRAINT user_subscriptions_user_id_key UNIQUE (user_id);
  END IF;
END $$;

-- 3. A Stripe subscription belongs to at most one row.
CREATE UNIQUE INDEX IF NOT EXISTS user_subscriptions_stripe_subscription_id_key
  ON public.user_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

-- 4. The event ledger (created by supabase/manual-sql/20260627180000_stripe_webhook_events.sql).
ALTER TABLE public.stripe_webhook_events
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.stripe_webhook_events'::regclass
      AND conname = 'stripe_webhook_events_status_check'
  ) THEN
    ALTER TABLE public.stripe_webhook_events
      ADD CONSTRAINT stripe_webhook_events_status_check
      CHECK (status IN ('received', 'processed', 'ignored', 'failed'));
  END IF;
END $$;

-- Service role only: RLS on, no policies, no client grants.
ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_webhook_events FROM anon, authenticated;

-- 5. Atomic claim. One statement decides whether this delivery may run the handler.
CREATE OR REPLACE FUNCTION public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text,
  p_stale_seconds integer DEFAULT 120
)
RETURNS TABLE (claim_outcome text, claim_attempts integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_attempts integer;
  v_status text;
BEGIN
  INSERT INTO public.stripe_webhook_events AS e (event_id, event_type, status, claimed_at, attempts)
  VALUES (p_event_id, p_event_type, 'received', now(), 1)
  ON CONFLICT (event_id) DO UPDATE
    SET status = 'received',
        claimed_at = now(),
        attempts = e.attempts + 1,
        error = NULL
    WHERE e.status = 'failed'
       OR (e.status = 'received'
           AND (e.claimed_at IS NULL
                OR e.claimed_at < now() - make_interval(secs => p_stale_seconds)))
  RETURNING e.attempts INTO v_attempts;

  IF v_attempts IS NOT NULL THEN
    RETURN QUERY SELECT 'claimed'::text, v_attempts;
    RETURN;
  END IF;

  SELECT e.status, e.attempts INTO v_status, v_attempts
  FROM public.stripe_webhook_events e
  WHERE e.event_id = p_event_id;

  RETURN QUERY SELECT
    CASE WHEN v_status IN ('processed', 'ignored') THEN 'duplicate' ELSE 'in_progress' END,
    COALESCE(v_attempts, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_stripe_webhook_event(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_stripe_webhook_event(text, text, integer) TO service_role;

-- 6. Stripe price -> plan. subscription_plans stores no price id.
CREATE TABLE IF NOT EXISTS public.subscription_plan_prices (
  stripe_price_id  text PRIMARY KEY,
  plan_id          uuid NOT NULL REFERENCES public.subscription_plans(id) ON DELETE CASCADE,
  billing_interval text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  is_promo         boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_subscription_plan_prices_plan_id
  ON public.subscription_plan_prices (plan_id);

ALTER TABLE public.subscription_plan_prices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.subscription_plan_prices FROM anon, authenticated;

INSERT INTO public.subscription_plan_prices (stripe_price_id, plan_id, billing_interval, is_promo)
SELECT v.stripe_price_id, p.id, v.billing_interval, v.is_promo
FROM (VALUES
  ('price_1TMF1W07RNvknHFcjDqtIPiG', 'pro',      'month', false),
  ('price_1TMF1W07RNvknHFce9mxczSu', 'pro',      'year',  false),
  ('price_1TMF1X07RNvknHFcCXqavjD7', 'business', 'month', false),
  ('price_1TMF1Y07RNvknHFcnV3Lan1K', 'business', 'year',  false),
  ('price_1TMF1a07RNvknHFcuZUDzZSb', 'pro',      'month', true),
  ('price_1TMF1b07RNvknHFckI9I49oD', 'pro',      'year',  true)
) AS v(stripe_price_id, slug, billing_interval, is_promo)
JOIN public.subscription_plans p ON p.slug = v.slug
ON CONFLICT (stripe_price_id) DO NOTHING;
```

Task 3b proves this file against the harness database, including a second application. The function's output columns are named `claim_outcome` and `claim_attempts` so they cannot be confused with the table's `attempts` column inside the function body.

The six price ids are copied from `stripe-checkout/index.ts:14-31` and were checked against the live account by id suffix, amount and interval (§2).

Step 4 alters the existing ledger table and does not create it. The table is on production and in the harness baseline; an environment built without the manual SQL file needs that file first.

Compatibility with the code that is deployed today: it fails at signature verification before any query, so applying the migration first changes nothing for it. The admin UI updates a user's subscription row in place and inserts only when none exists.

### 5.3 Rollback SQL

File: `docs/runbooks/sql/20261202120000_stripe_webhook_562_rollback.sql`. Run it only after the code has been reverted, because the new code needs every object below.

```sql
DROP FUNCTION IF EXISTS public.claim_stripe_webhook_event(text, text, integer);
DROP TABLE IF EXISTS public.subscription_plan_prices;
ALTER TABLE public.stripe_webhook_events DROP CONSTRAINT IF EXISTS stripe_webhook_events_status_check;
ALTER TABLE public.stripe_webhook_events DROP COLUMN IF EXISTS claimed_at, DROP COLUMN IF EXISTS attempts;
DROP INDEX IF EXISTS public.user_subscriptions_stripe_subscription_id_key;
ALTER TABLE public.user_subscriptions DROP CONSTRAINT IF EXISTS user_subscriptions_user_id_key;
-- stripe_webhook_events itself predates this migration and is kept.
```

The rollback needs no data step: it drops the status check, and the previous code only distinguishes `processed` from everything else.

## 6. Phase A tasks

Work test-first: write each task's tests, watch them fail, then implement.

### Task 1: signature verification

`verifyEvent.ts`:

```ts
import Stripe from "https://esm.sh/stripe@18.5.0";

export type VerifyResult =
  | { ok: true; event: Stripe.Event }
  | { ok: false; reason: "invalid_signature" | "verification_unavailable"; detail: string };

const cryptoProvider = Stripe.createSubtleCryptoProvider();

export async function verifyStripeEvent(
  stripe: Stripe,
  body: string,
  signature: string,
  secret: string,
): Promise<VerifyResult> {
  try {
    const event = await stripe.webhooks.constructEventAsync(body, signature, secret, undefined, cryptoProvider);
    return { ok: true, event };
  } catch (error) {
    const isSignatureError = error instanceof Stripe.errors.StripeSignatureVerificationError;
    return {
      ok: false,
      reason: isSignatureError ? "invalid_signature" : "verification_unavailable",
      detail: sanitizeVerifyError(error),
    };
  }
}
```

`sanitizeVerifyError` returns the error's class name and the first 200 characters of its message. It never reads the error's `header` or `payload` properties, and the caller never logs the secret, the signature header or the body.

In `index.ts`, replace lines 179–186 with the call above and the two response mappings from §3.7 step 5. Log `detail` through `logStep`.

Tests, `verifyEvent.test.ts` (real SDK, real HMAC, no mocks):

- Helper `signStripePayload(body, secret, timestampSeconds)` builds `t=<ts>,v1=<hex>` where the hex is HMAC-SHA256 of `` `${ts}.${body}` `` keyed with the UTF-8 bytes of the whole secret string (including the `whsec_` prefix), computed with `crypto.subtle`.
- A body signed with a fixture secret (`whsec_test_fixture_…`, never a real one) and the current time → `ok: true`, and `event.id` and `event.type` equal the body's values.
- The same signature with one changed byte in the body → `invalid_signature`.
- The right body signed with a different secret → `invalid_signature`.
- A timestamp 10 minutes old → `invalid_signature` (Stripe's default tolerance is 300 seconds).
- A header without a `v1` part → `invalid_signature`.
- Regression for the root cause: calling the synchronous `stripe.webhooks.constructEvent` with the valid body and signature throws. Assert the throw and that it is **not** a `StripeSignatureVerificationError`, so a future SDK bump that changes this is noticed. If the installed SDK no longer throws, delete this one test and say so in the PR.
- `detail` never contains the secret or the signature string.

### Task 2: metadata helpers

`metadata.ts` (pure):

- `emptyToNull(value: unknown): string | null` — trims; `""`, whitespace, `null`, `undefined` and non-strings → `null`.
- `asUuid(value: unknown): string | null` — `emptyToNull`, then a UUID regex; anything else → `null`.
- `invoiceSubscriptionId(invoice: unknown): string | null` — reads `invoice.subscription` and then `invoice.parent.subscription_details.subscription`; each may be a string or an object with a string `id`.
- `firstPriceId(subscription: StripeSubscriptionLike): string | null`.

Tests, `metadata.test.ts`: `""` → null; `"  "` → null; a valid UUID → itself; `"abc"` → null through `asUuid`; the invoice id from the `2024-06-20` shape, from the basil shape, from an expanded object, and null when both are absent.

### Task 3: the store

`subscriptionStore.ts` declares:

```ts
export interface SubscriptionRow {
  user_id: string;
  plan_id: string;
  status: string;
  stripe_subscription_id: string | null;
  cancel_at_period_end: boolean | null;
}

export interface SubscriptionWrite {
  user_id: string;
  plan_id: string;
  status: PermittedSubscriptionStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  coupon_id?: string;
}

export interface SubscriptionStore {
  findBySubscriptionId(id: string): Promise<SubscriptionRow | null>;
  findByUserId(userId: string): Promise<SubscriptionRow | null>;
  upsertForUser(row: SubscriptionWrite): Promise<"written" | "user_missing">;
  planIdForPrice(priceId: string): Promise<string | null>;
  planExists(planId: string): Promise<boolean>;
  couponExists(couponId: string): Promise<boolean>;
  promoteToSubscriber(userId: string): Promise<void>;
  demoteSubscriber(userId: string): Promise<void>;
  clearQuotaOverrides(userId: string): Promise<void>;
  findReferrerId(referralCode: string): Promise<string | null>;
  recordReferral(input: { referrerId: string; referredUserId: string; referralCode: string }): Promise<void>;
}
```

`supabaseSubscriptionStore.ts` exports `createSupabaseSubscriptionStore(supabase)`:

- Every method checks `error` and throws `new Error("<operation> failed: " + error.code)`. The message carries the Postgres code, not the row data.
- `upsertForUser` uses `.upsert(row, { onConflict: "user_id" })`. Error code `23503` → `"user_missing"`; any other error throws.
- `promoteToSubscriber` and `demoteSubscriber` follow §3.4 exactly: the guarded `update … .eq("role", "user")` with `.select("id")`, and the insert only when the user has no row at all.
- `clearQuotaOverrides` upserts `CLEARED_QUOTA_OVERRIDES` on `user_quotas` with `onConflict: "user_id"`. Move the constant from `index.ts:30-36` into this file.
- `recordReferral` keeps the current insert (`index.ts:361-381`), including the `referred_by` update.

This adapter is the only file in the webhook that names tables. The original failures F1 and F2 were mismatches between the code and the schema, which fakes cannot catch, so the adapter's statements are rehearsed against real Postgres in Task 3b. `deno check` must pass on the file.

### Task 3b: SQL suite for the schema contract

New suite `supabase/tests/stripe_webhook_562.sql`, added to the `SUITES` array in `scripts/db-harness.sh` and to the table in `supabase/tests/README.md`. Follow the existing suites: one transaction, synthetic fixtures, labelled `ASSERT`s, `ROLLBACK`, sentinel last. The harness baseline is schema-only, so the suite inserts its own `auth.users`, `subscription_plans` and `subscription_plan_prices` fixture rows.

Assertions:

- `INSERT INTO user_subscriptions … ON CONFLICT (user_id) DO UPDATE` inserts, then updates the same row; a plain second insert for the same user fails with `23505`.
- Two rows with the same non-null `stripe_subscription_id` fail with `23505`; two rows with a null id are allowed.
- An upsert for a user id that is not in `auth.users` fails with `23503`.
- Role statements of §3.4: `user` → `subscriber`; an `admin` row is unchanged by promote and by demote; demote changes only a `subscriber` row; a user with no row gets one `subscriber` row.
- `claim_stripe_webhook_event`: first call `claimed, 1`; second call `in_progress, 1`; after status `failed` → `claimed, 2` with `error` reset to null; after `claimed_at` is moved 10 minutes back on a `received` row → `claimed`; after `processed` → `duplicate`; after `ignored` → `duplicate`.
- The status check rejects an unknown status.
- Price lookup: a fixture price returns its plan; an unknown price returns no row.
- Grant surface: under `SET ROLE anon` and `SET ROLE authenticated`, selecting from `stripe_webhook_events` and `subscription_plan_prices` and executing `claim_stripe_webhook_event` are all denied.

Run `scripts/db-harness.sh` locally before pushing. The harness applies the migration once; also apply the migration file a second time by hand in the same database and confirm it succeeds and changes nothing.

### Task 4: reconciliation

`subscriptionSync.ts` implements §3.5. Tests, `subscriptionSync.test.ts`, use an in-memory `SubscriptionStore` fake defined in `subscriptionStoreFake.ts` (a `.ts` test-support file, not a `.test.ts`, so both test files can import it). The fake keeps maps for subscriptions, roles, prices, plans and overrides, and can be told to throw from a named method.

Cases:

1. New paying user: no row, price mapped → row written with the plan, `active`, the Stripe ids and the item-level period; role `user` → `subscriber`.
2. Yearly subscription: `current_period_end` equals the item's value, a year ahead, not "now + 30 days".
3. Replay of an already-upgraded customer (the `f54f150c` shape: row exists with the same subscription id and plan, role `user`, an admin override present): the row keeps its values, the override is **not** cleared, role becomes `subscriber`.
4. Plan from metadata: unknown price, `metadata.plan_id` valid and existing → that plan.
5. Plan precedence: mapped price says business, metadata says pro → business.
6. Unknown price, no metadata, existing row → the existing plan is kept.
7. Unknown price, no metadata, no row → throws `plan_unresolved`.
8. Metadata `plan_id` that is not a UUID or not an existing plan is not used.
9. No user anywhere → `ignored: no_user`, nothing written.
10. `past_due` → status `past_due`, role stays `subscriber`, overrides untouched.
11. `canceled` for the subscription the row is linked to → status `cancelled`, role `subscriber` → `user`, overrides cleared.
12. Cancellation for an admin: the role stays `admin`.
13. Promotion for an admin: the role stays `admin`.
14. A user with no role row is given one `subscriber` row.
15. Guard, different subscription: the row holds subscription B, a `canceled` subscription A arrives → `ignored: not_current_subscription`; row, role and overrides unchanged.
16. Guard, admin grant: the row is `active` with a null `stripe_subscription_id`, role `subscriber`, an override set; a `canceled` subscription arrives for that user → `ignored: not_current_subscription`; row, role and override unchanged.
17a. Guard, no row: an `incomplete_expired` subscription for a user with no row → `ignored: not_current_subscription`, nothing inserted.
17b. Replacement: the row holds a cancelled subscription A, an `active` subscription B arrives → the row moves to B.
17c. A paid subscription for a user holding an admin grant (null id): the row takes the Stripe subscription id and the paid plan.
17. Plan change pro → business: plan updated, overrides cleared.
18. `coupon_id` is written when the hint has one, and is absent from the write when the hint is null.
19. `upsertForUser` returns `user_missing` → `ignored: user_missing`, and no role or quota call is made.
20. `upsertForUser` throws → the error propagates and no role or quota call is made.
21. `promoteToSubscriber` throws → the error propagates.
22. Unknown Stripe status (`paused`) on the linked subscription → `expired`, not entitling.

### Task 5: the ledger

`eventLedger.ts`:

```ts
export type ClaimOutcome = "claimed" | "duplicate" | "in_progress";

export async function claimEvent(supabase, eventId: string, eventType: string):
  Promise<{ outcome: ClaimOutcome; attempts: number }>;   // rpc("claim_stripe_webhook_event"); reads claim_outcome and claim_attempts from the single returned row; throws on error or an empty result
export async function completeEvent(supabase, eventId: string): Promise<void>;          // status processed, processed_at now
export async function ignoreEvent(supabase, eventId: string, reason: string): Promise<void>; // status ignored, error = reason, processed_at now
export async function failEvent(supabase, eventId: string, message: string): Promise<void>;  // status failed, error = first 1000 chars
```

`completeEvent` and `ignoreEvent` throw on a database error, so the event answers 5xx and is retried; the handlers are idempotent. `failEvent` never throws (it runs inside the error path) and logs its own failure.

Tests, `eventLedger.test.ts`, with a minimal fake that records the `rpc` and `update` calls: the RPC name and arguments; the three outcomes are passed through; an RPC error throws; `failEvent` truncates to 1000 characters and swallows its own error.

The claim's SQL behaviour is proven by the suite in Task 3b and checked once more on production in §7 step 6.

### Task 6: dispatch

`handlers.ts` implements §3.6. Tests, `handlers.test.ts`, use the store fake, a fake `retrieveSubscription` (a map of id → subscription, able to throw) and a recording `sendEmail`.

Cases:

1. `checkout.session.completed` with the live metadata shape (`user_id`, `plan_id`, `plan_slug: "pro"`, `price_type: "monthly"`, `coupon_id: ""`, `referral_code: ""`, `client_reference_id: null`) → row written, `coupon_id` absent from the write, no referral lookup, one `subscription_created` email.
2. `customer.subscription.created` handled first, then `checkout.session.completed` for the same subscription → the row is written once by the first and unchanged by the second; the welcome email and the referral are produced by the checkout event, exactly once, and none by the subscription event.
3. Checkout with `mode: "payment"` → `ignored`, nothing retrieved.
4. Checkout without `user_id` or with a non-UUID `plan_id` → `ignored: missing_metadata`.
5. Checkout with a `coupon_id` UUID that does not exist → written without `coupon_id`.
6. Checkout with a valid referral code of another user → one referral recorded; a self-referral → none.
7. A failing `recordReferral` or `sendEmail` does not fail the event.
8. `customer.subscription.deleted` arriving **before** checkout (no row, metadata has the user): the live subscription is `canceled` → `ignored: not_current_subscription`, nothing written. The later checkout event for the same cancelled subscription is ignored the same way and sends no welcome email.
9. `customer.subscription.updated` with `previous_attributes.cancel_at_period_end === false` and live `true` → one `subscription_cancelled` email with the period end date; without that previous attribute → no email.
10. `invoice.paid` for a renewal → `current_period_end` advances; a `past_due` row returns to `active`.
11. `invoice.paid` without a subscription (a credit purchase) → `ignored: not_a_subscription_invoice`.
12. `invoice.payment_failed` → status `past_due`, one `payment_failed` email, role unchanged.
13. `invoice.payment_succeeded` → `ignored: handled_by_invoice_paid`, nothing retrieved.
14. An unknown type (`payment_intent.succeeded`) → `ignored: unhandled_type`.
15. `retrieveSubscription` throws → the error propagates (the adapter answers 5xx).
16. The handler uses the **live** subscription, not the event snapshot: the event says `active`, the retrieve says `canceled` → `cancelled` is written.

### Task 7: rewrite `index.ts` as the adapter

Follow §3.7. Concretely:

- Delete `PRICE_TO_PLAN` (lines 16–24) and `CLEARED_QUOTA_OVERRIDES` (lines 26–36; it moves to the store).
- Keep `logStep`, `logWebhookEvent`, `sendWebhookFailureAlert`, `sendSubscriptionEmail` (lines 38–149).
- Replace lines 151–700 with the flow in §3.7. The whole `switch` (lines 229–658) moves into `handlers.ts` and `subscriptionSync.ts`.
- `retrieveSubscription = (id) => stripe.subscriptions.retrieve(id)`.
- The error response body is the fixed string from §3.7 step 9. The detailed message goes to `logStep`, `system_logs` and `stripe_webhook_events.error` only.
- `logWebhookEvent` currently enriches `system_logs.metadata` with the user's email and full name (lines 54–70). Leave it; it is existing behaviour and out of scope (ARCHITECTURE §35).

To keep the response mapping testable without `Deno.serve`, put steps 2–9 in an exported `handleWebhookRequest(req, deps)` in a new `requestHandler.ts`, and let `index.ts` build the real dependencies and call it. Tests, `requestHandler.test.ts`, with fake dependencies:

- No signature header → 400. No secret → 500.
- `invalid_signature` → 400 and the handler is not called. `verification_unavailable` → 500 and the handler is not called.
- Claim `duplicate` → 200 with `duplicate: true`, handler not called. Claim `in_progress` → 409, handler not called. Claim throws → 500, handler not called.
- Handler `processed` → 200 and `completeEvent` called. Handler `ignored` → 200 and `ignoreEvent` called with the reason.
- Handler throws → 500, `failEvent` called with the message, the response body does not contain the message, the alert is sent when `attempts === 1` and not when `attempts === 3`.
- One end-to-end case with the real `verifyStripeEvent` and a body signed by the Task 1 helper → 200.

### Task 8: `sync-user-quotas` and `backfill-subscription`

Both share F1, F2 and F4.

`sync-user-quotas/syncUserQuotas.ts`:

- Remove `PRICE_TO_PLAN` (lines 9–14). Resolve the plan with `store.planIdForPrice(priceId)`, falling back to `asUuid(activeSubscription.metadata?.plan_id)` checked with `store.planExists`. Keep `planSlug` for the return value and logs by selecting `slug` for the resolved id.
- Lines 141–159: the upsert becomes valid once the migration is applied. Leave it.
- Lines 186–194: replace the `user_roles` upsert with `store.promoteToSubscriber(userId)`.
- Update `syncUserQuotas.test.ts` for the new resolution and add a case where the price is the promo price and the result is `pro`.

`backfill-subscription/index.ts`:

- Remove `PRICE_TO_PLAN` (lines 11–16) and resolve the plan the same way.
- Lines 162–163 and 223 read `subscription.current_period_start` and `current_period_end` at the top level, which is undefined under the pinned API version and makes `toISOString()` throw. Use `resolveSubscriptionPeriod(subscription)`.
- Lines 185–191: replace the role upsert with `store.promoteToSubscriber(profile.id)`.

If the reviewer wants a smaller PR, this task can move to its own follow-up PR, but the migration makes both files half-working, so the default is to keep it here. Say which was done in the PR body.

### Task 9: types, CI, docs

- `src/integrations/supabase/types.ts`: add `subscription_plan_prices`, the two new `stripe_webhook_events` columns (and the table itself if it is missing from the file), and `claim_stripe_webhook_event` under `Functions`.
- `.github/workflows/ci.yml`, job `deno-service-suites`, new step "Typecheck and test the Stripe webhook":

  ```bash
  set -euo pipefail
  fn="supabase/functions"
  deno check --node-modules-dir=none "${fn}/stripe-webhook/index.ts" "${fn}/sync-user-quotas/index.ts" "${fn}/backfill-subscription/index.ts"
  deno test --node-modules-dir=none \
    "${fn}/stripe-webhook/verifyEvent.test.ts" "${fn}/stripe-webhook/metadata.test.ts" \
    "${fn}/stripe-webhook/subscriptionSync.test.ts" "${fn}/stripe-webhook/eventLedger.test.ts" \
    "${fn}/stripe-webhook/handlers.test.ts" "${fn}/stripe-webhook/requestHandler.test.ts" \
    "${fn}/stripe-webhook/subscriptionStatus.test.ts" "${fn}/stripe-webhook/overrideClearing.test.ts" \
    "${fn}/sync-user-quotas/syncUserQuotas.test.ts"
  ```

  The test files are listed one by one because `index.test.ts` in the same folder is an integration suite. No CI step runs the stripe-webhook or sync-user-quotas tests today, so this is their first CI run: execute the exact command locally first and add only the permission flags it proves necessary (the Stripe SDK may need `--allow-env`). If `deno check` on an entrypoint fails for a reason that existed before this branch, report the error in the PR instead of adding `--no-check`.
- `docs/runbooks/stripe-webhook.md` (new, short): the event flow, the ledger statuses, how to read a `failed` row, how to add a price to `subscription_plan_prices`, and the rollout and rollback steps of §7.
- Run `graphify update .` after the code changes.

## 7. Rollout order (Phase A)

1. **Gates.** CI green on the exact head commit, the three implementer guard skills run, the manager's `/code-review` done, review bots handled, Waleed's card approval for the merge and the migration.
2. **Snapshot.** Dump the affected tables and keep the receipt (file name, size, SHA-256, row counts):
   `pg_dump --data-only --table=public.user_subscriptions --table=public.user_roles --table=public.user_quotas --table=public.stripe_webhook_events --table=public.referrals`, plus a schema-only dump of those tables and a pre-replay snapshot of `SELECT id, referred_by FROM public.profiles WHERE referred_by IS NOT NULL` (plus any target user ids about to be replayed).
3. **Pre-check.** Run the three queries of §5.1. All must return 0 rows.
4. **Migration.** Waleed applies `20261202120000_stripe_webhook_562.sql` in a single transaction (`psql -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/migrations/20261202120000_stripe_webhook_562.sql`).
5. **Post-migration check (read-only).**
   - `user_subscriptions_user_id_key` and `user_subscriptions_stripe_subscription_id_key` exist, and `stripe_snapshot_at` exists on `user_subscriptions`.
   - `subscription_plan_prices` has 6 rows, 4 for pro and 2 for business.
   - `stripe_webhook_events` has `claimed_at` and `attempts`; `stripe_checkout_side_effects` exists with `service_role`-only grants.
   - `reconcile_stripe_subscription`, `record_stripe_referral`, and `claim_stripe_checkout_side_effects` exist with `EXECUTE` granted only to `service_role`.
6. **Claim check.** Waleed (or the manager with his approval, since it writes one row and deletes it) runs:
   `select * from claim_stripe_webhook_event('evt_selftest_562', 'selftest');` → `claimed, 1`; again at once → `in_progress, 1`; then `delete from stripe_webhook_events where event_id = 'evt_selftest_562';`.
7. **Merge.** The merge to `main` syncs the edge functions within about two minutes. Confirm the deployed `stripe-webhook`, `sync-user-quotas`, and `backfill-subscription` hashes equal the merged commit's files (`docs/runbooks/deploy-edge-function.md`).
8. **Verification with a real signed event.** A Stripe test-mode event cannot verify: the function holds one secret, the live one. Use one of:
   - **Preferred:** after confirming `customer.subscription.updated`, `checkout.session.async_payment_succeeded`, and `invoice.paid` are enabled on the live endpoint, in the Stripe dashboard "Resend" the failed delivery of `evt_1UhfMB07RNvknHFc77jZ79Hg`. §4 shows the replay is safe. Stripe may already have retried it on its own.
   - **Alternative:** "Send test event" on the live endpoint, if the dashboard offers it. Its fake checkout session has no metadata, so the expected result is 200 and a ledger row with status `ignored`.
9. **Confirm (read-only).**
   - Stripe shows `200` for the delivery, and confirm an `invoice.paid` delivery updates the stored subscription period.
   - `select event_id, event_type, status, attempts, error from stripe_webhook_events order by received_at desc limit 10;` shows the event as `processed` (or `ignored` for the test event) with `attempts = 1`.
   - The `f54f150c` row still has plan pro, `active`, the same subscription id and `current_period_end = 2027-01-01 00:55:38+00`; its role is now `subscriber`; `effective_user_quotas` still returns the Pro limits.
   - No `failed` rows. If there are any, read `error` and stop.
10. **Reconcile what the webhook never saw.** Cursor-paginate ALL Stripe subscriptions (`GET /v1/subscriptions?status=all&limit=100` looping with `starting_after`, never stopping after page 1, reporting only id suffix, status, price suffix, amount and interval) and compare against `user_subscriptions.stripe_subscription_id`:
    - Any entitling Stripe subscription (`active`, `trialing`, `past_due`, `unpaid`) without an up-to-date local row: run the repaired `sync-user-quotas` (or `backfill-subscription`) rather than relying only on webhook replay, because legacy failed-write events previously marked `processed` return `200` duplicate without re-running reconciliation.
    - Also inspect every locally entitling Stripe-linked row (`user_subscriptions WHERE status IN ('active', 'past_due') AND stripe_subscription_id IS NOT NULL`, leaving manual admin grants with `NULL stripe_subscription_id` untouched) against live Stripe state and reconcile any missed cancellations/expirations.
    - This paginated list also gives the exact number of customers on a promo price, which Q4 needs.
11. **Watch.** Check the ledger again after 24 hours and after the 2027-01-01 renewal of `sub_…jLms43`.

**Rollback.** Revert the merge commit on `main`; the sync restores the previous function, which answers 400 again, and Stripe keeps retrying for about three days, so no event is lost inside that window. Then, only if the schema must also go, Waleed runs the rollback SQL of §5.3. If a replay wrongly mutates any row (including `referrals` or `profiles.referred_by`), restore only the affected rows from the pre-migration snapshot (delete mistaken `referrals` rows created after the snapshot and restore prior `profiles.referred_by`), and record which rows changed.

## 8. Owner-only steps

Stripe dashboard (nobody else changes Stripe):

1. **Add `customer.subscription.updated` and `checkout.session.async_payment_succeeded` to the live endpoint's event list, and verify `invoice.paid` is enabled.** `customer.subscription.updated` covers plan changes, cancel-at-period-end set outside the app, `past_due` → `unpaid` transitions, and period changes; `checkout.session.async_payment_succeeded` activates delayed payment methods whose checkout initially arrives `incomplete`; `invoice.paid` (not `invoice.payment_succeeded`, which the handler ignores) drives renewal period reconciliation.
2. Optional: remove events the handler ignores (`payment_intent.succeeded`, `charge.refunded`, `subscription_schedule.*`, `invoice.payment_succeeded`). They are harmless and each adds one `ignored` ledger row.
3. "Resend" the failed checkout event after the merge (§7 step 8).
4. Phase B, after the answers in §9: create the intro coupons and, if Q4 says so, change the existing early-bird subscriptions (§9).

Database and deploy: apply the migration (§7 step 4), approve the merge card.

## 9. Phase B: "$5 for the first month, then the regular price" (separate PR)

Blocked on Q1–Q4 in §10. The recommended shape:

- Checkout always uses the **regular** recurring price (`…qtIPiG` monthly, `…mxczSu` yearly).
- While the early-bird offer applies, checkout adds a Stripe coupon with `duration: once`:
  - monthly: `amount_off = 1499` USD → first invoice $5.00, then $19.99;
  - yearly: `amount_off = 10000` USD → first invoice $99.99, then $199.99.
- The owner creates both coupons once in the dashboard with fixed ids (for example `EARLYBIRD_PRO_MONTHLY`, `EARLYBIRD_PRO_YEARLY`). Checkout references them; it does not create coupons.
- The promo prices `…UDzZSb` and `…9I49oD` stay active and mapped, because existing subscriptions use them, but checkout stops selling them.

Code changes in `supabase/functions/stripe-checkout/index.ts`:

- Lines 13–33: read the regular price for the plan and interval from `subscription_plan_prices` (`is_promo = false`) instead of `PRICE_IDS`; delete `PROMO_PRICE_IDS`.
- Lines 104–124: keep the eligibility check, but set `earlyBirdCouponId` instead of swapping `priceId`.
- Lines 262–296: when `earlyBirdCouponId` is set, send `discounts: [{ coupon: earlyBirdCouponId }]` and omit `allow_promotion_codes`. The implementer must confirm in the current Stripe docs that Checkout rejects `discounts` together with `allow_promotion_codes` and accepts only one discount, which is how line 273 already treats it.
- Add `early_bird: "true"` to the session and subscription metadata.
- Tests: extract the line-item and discount decision into a pure function and test eligible monthly, eligible yearly, not eligible, and the coupon-code interaction decided in Q3.

Points to verify during Phase B, not assumed here:

- The session has `adaptive_pricing.enabled: true`. Confirm a fixed-amount USD coupon is accepted when Checkout presents another currency. If it is not, use `percent_off = 75` (monthly → $5.00) and `percent_off = 50` (yearly → $100.00, one cent above today's $99.99).
- The eligibility count (`stripe.subscriptions.list({ status: "active", limit: 100 })`, line 108) counts every active subscription of every plan.

Frontend: `src/components/landing/LandingPricing.tsx:33-41` and the in-app pricing page must say what is billed, for example "$5 first month, then $19.99/month". The exact wording is the owner's (Q2).

Existing early-bird subscribers: `sub_…jLms43` renews at $5.00 on 2027-01-01 00:55 UTC. Moving it to $19.99 is an owner-side Stripe change (update the subscription item to the regular price with `proration_behavior: none`, effective at the next renewal). That customer accepted "$5.00 per month" at checkout, so this is a business and customer-communication decision (Q4), not a code task.

## 10. Risks and open questions

Each question lists the options and a recommendation. Phase A does not wait for Q1–Q4. Q5–Q7 have defaults that Phase A follows unless the owner says otherwise.

**Q1. Is the early-bird price $5 once, or $5 for as long as the customer stays?**
- (a) $5 for the first period only, then the regular price. This is what the owner stated. → Phase B as written.
- (b) $5 for life for the first 100 users. → No code change; only the wording stays.
- Recommendation: (a), confirmed in writing before Phase B starts, because it changes what customers are charged.

**Q2. Regular price shown as "$19" but billed $19.99.**
- (a) Keep $19.99 and correct the page to "$19.99".
- (b) Create a new $19.00 price in Stripe and map it.
- Recommendation: (a). It needs no Stripe change and no new price mapping.

**Q3. Early-bird and a coupon code on the same checkout.** Checkout takes one discount.
- (a) Early-bird wins; the coupon field is rejected with a clear message while the offer applies.
- (b) A supplied coupon replaces the early-bird discount.
- Recommendation: (a). The coupon path is currently broken anyway (R6).

**Q4. Existing subscribers on the $5 recurring price (at least `f54f150c`; the full count comes from §7 step 10).**
- (a) Honour $5/month for them; change nothing.
- (b) Move them to $19.99 from the next renewal, after notifying them.
- Recommendation: (a) for anyone who was shown "$5.00 per month" at checkout, unless the owner decides otherwise. If (b), it must happen before 2027-01-01 00:55 UTC.

**Q5. A unique key on `user_roles (user_id)`?**
- (a) No. Keep `UNIQUE (user_id, role)` and write roles with guarded updates (§3.4).
- (b) Add `UNIQUE (user_id)` to lock in one role per user.
- Recommendation: (a). It needs no schema change, and (b) would forbid a multi-role model the schema was designed to allow.

**Q6. Where the price → plan mapping lives.**
- (a) A database table `subscription_plan_prices` (this plan).
- (b) A shared TypeScript constant imported by checkout, webhook and the repair functions.
- Recommendation: (a). The brief asked for no hard-coded table, and a new Stripe price then needs one row, not a deploy. Cost: one more table and one more query per event.

**Q7. The late welcome email for `f54f150c`.** The replay of their checkout event sends the `subscription_created` email one to three days after the payment.
- (a) Send it. It is the confirmation they never received.
- (b) Suppress it: skip the welcome email when `event.created` is more than 48 hours old.
- Recommendation: (a). Option (b) is one condition in `handlers.ts` plus one test if the owner prefers it.

Risks:

- **R1. The replay arrives before anyone watches.** Stripe retries on its own schedule. Mitigation: §4 shows the replay keeps the row and changes only the role and the welcome email; step 9 of §7 checks it.
- **R2. Two concurrent deliveries of one event.** Mitigation: the atomic claim; the second answers 409 and is retried.
- **R3. A run dies after the claim.** The row stays `received`. Mitigation: a claim older than 120 seconds can be taken again.
- **R4. Out-of-order events.** Mitigation: every handler reads the live subscription; the current-subscription guard (§3.5 step 5) protects a newer subscription and admin grants.
- **R5. Stripe API unavailable during a webhook.** The event fails, answers 500 and is retried by Stripe. The handler makes one Stripe call per handled event.
- **R6. Coupon path in `stripe-checkout` reads columns that do not exist.** It uses `discount_percent`, `valid_until`, `max_uses` and `current_uses` (`index.ts:172, 181, 187, 305`); production has `discount_type`, `discount_amount`, `expires_at`, `max_redemptions` and `total_redemptions`. A percentage coupon would be applied as a dollar amount, expiry and usage limits are never enforced, and the usage counter update fails silently. Not fixed here; file a separate issue. Option: fix it inside Phase B, since that PR edits the same lines.
- **R7. `referrals.referral_code` is `UNIQUE`,** and the webhook stores the referrer's code in it, so a referrer's second referral fails with `23505`. The referral write is best-effort, so the subscription is unaffected. Not fixed here; file a separate issue.
- **R8. Advertised limits differ from `subscription_plans`** (issue #562, owner comment: the page says 10 profiles and unlimited posts for Pro; the plan row gives 15 profiles, 30 accounts, 30 posts a day, 500 a month). Out of scope; the webhook grants whatever the plan row says.
- **R9. Admin alert volume.** A permanently failing event is retried for three days. Mitigation: the alert is sent on the first attempt only; later attempts are visible in `stripe_webhook_events.attempts`.
- **R10. `deno check` on the entrypoints may surface older type errors** in files that were never type-checked in CI. Mitigation: fix what this branch touches and report the rest.
- **R11. Two live subscriptions for one user.** `stripe-checkout` blocks a second one by customer email, but it can still happen. The row follows the most recent entitling event and a warning is logged; billing cleanup is manual.
- **R12. Not verified:** the full list of Stripe subscriptions and their prices. The list call was refused twice on an approval timeout. §7 step 10 closes this.

## 11. Out of scope

- Granting anything to customer `f54f150c`; the owner already upgraded them by hand.
- Changing the endpoint's API version or the SDK version.
- The credit-purchase flow (`create-payment`).
- Fixing R6, R7 and R8.
- Any Stripe write.
