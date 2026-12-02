-- SQL contract suite for issue #562 (Phase A).
-- Proves supabase/migrations/20261202120000_stripe_webhook_562.sql:
--   - user_subscriptions_user_id_key & user_subscriptions_stripe_subscription_id_key
--   - reconcile_stripe_subscription() atomic upsert + role sync + override clear + guard
--   - missing user returns 'user_missing', invalid plan/coupon raises 23503
--   - dual (user + subscriber) role transitions without 23505; admin never demoted
--   - claim_stripe_webhook_event() state machine, stale takeover, and fenced settlement
--   - record_stripe_referral() atomic insert + profile attribution
--   - stripe_webhook_events_status_check & subscription_plan_prices seed/lookup
--   - least-privilege grant surface (anon / authenticated denied; service_role allowed)
--   - idempotent re-application of the migration itself
--
-- Runs as supabase_admin inside one rolled-back transaction against the
-- baseline-plus-delta harness database.

\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

BEGIN;

-- Synthetic plans (baseline_schema.sql is schema-only).
INSERT INTO public.subscription_plans (id, name, slug, price_monthly, price_yearly)
VALUES
  ('a1111111-1111-4111-8111-111111111111', 'Pro', 'pro', 19.99, 199.99),
  ('a2222222-2222-4222-8222-222222222222', 'Business', 'business', 49.99, 499.99)
ON CONFLICT (slug) DO NOTHING;

-- Re-apply the migration inside this transaction to prove idempotency and to
-- seed subscription_plan_prices against the synthetic plans above.
\ir ../migrations/20261202120000_stripe_webhook_562.sql

-- Synthetic auth users (on_auth_user_created_role inserts role = 'user' for each).
INSERT INTO auth.users (id, email)
VALUES
  ('b1111111-1111-4111-8111-111111111111', 'sw562-u1@example.invalid'),
  ('b2222222-2222-4222-8222-222222222222', 'sw562-u2@example.invalid'),
  ('b3333333-3333-4333-8333-333333333333', 'sw562-u3@example.invalid'),
  ('b4444444-4444-4444-8444-444444444444', 'sw562-u4@example.invalid'),
  ('b5555555-5555-4555-8555-555555555555', 'sw562-u5@example.invalid');

UPDATE public.user_roles
   SET role = 'admin'
 WHERE user_id = 'b2222222-2222-4222-8222-222222222222';

DELETE FROM public.user_roles
 WHERE user_id = 'b4444444-4444-4444-8444-444444444444';

-- Dual-role user (holds both 'user' and 'subscriber', allowed by UNIQUE (user_id, role)).
INSERT INTO public.user_roles (user_id, role)
VALUES ('b5555555-5555-4555-8555-555555555555', 'subscriber')
ON CONFLICT (user_id, role) DO NOTHING;

-- 1. user_subscriptions unique constraints and FK behavior.
DO $user_subs_contract$
DECLARE
  v_pro_id uuid;
  v_biz_id uuid;
  v_row_id_1 uuid;
  v_row_id_2 uuid;
  v_sqlstate text;
BEGIN
  SELECT id INTO v_pro_id FROM public.subscription_plans WHERE slug = 'pro';
  SELECT id INTO v_biz_id FROM public.subscription_plans WHERE slug = 'business';

  INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
  VALUES ('b1111111-1111-4111-8111-111111111111', v_pro_id, 'active', 'sub_test_562_1')
  ON CONFLICT (user_id) DO UPDATE
    SET plan_id = EXCLUDED.plan_id,
        status = EXCLUDED.status,
        stripe_subscription_id = EXCLUDED.stripe_subscription_id
  RETURNING id INTO v_row_id_1;

  INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
  VALUES ('b1111111-1111-4111-8111-111111111111', v_biz_id, 'active', 'sub_test_562_1')
  ON CONFLICT (user_id) DO UPDATE
    SET plan_id = EXCLUDED.plan_id,
        status = EXCLUDED.status,
        stripe_subscription_id = EXCLUDED.stripe_subscription_id
  RETURNING id INTO v_row_id_2;

  ASSERT v_row_id_1 = v_row_id_2,
    'ON CONFLICT (user_id) DO UPDATE must keep the same row id';

  BEGIN
    INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
    VALUES ('b1111111-1111-4111-8111-111111111111', v_pro_id, 'active', 'sub_test_562_other');
    RAISE EXCEPTION 'expected unique_violation on duplicate user_id';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23505', format('expected 23505, got %s', v_sqlstate);
  END;

  BEGIN
    INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
    VALUES ('b2222222-2222-4222-8222-222222222222', v_pro_id, 'active', 'sub_test_562_1');
    RAISE EXCEPTION 'expected unique_violation on duplicate stripe_subscription_id';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23505', format('expected 23505, got %s', v_sqlstate);
  END;

  INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
  VALUES
    ('b2222222-2222-4222-8222-222222222222', v_pro_id, 'active', NULL),
    ('b3333333-3333-4333-8333-333333333333', v_pro_id, 'active', NULL);

  BEGIN
    INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
    VALUES ('99999999-9999-4999-8999-999999999999', v_pro_id, 'active', 'sub_test_562_missing')
    ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status;
    RAISE EXCEPTION 'expected foreign_key_violation for missing user_id';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23503', format('expected 23503, got %s', v_sqlstate);
  END;
END $user_subs_contract$;

-- 2. Atomic reconcile_stripe_subscription RPC: upsert, role sync, override clear, guard, FK separation.
DO $reconcile_contract$
DECLARE
  v_pro_id uuid;
  v_biz_id uuid;
  v_res text;
  v_sub_status text;
  v_sub_id text;
  v_max_profiles integer;
  v_role_count integer;
  v_sub_role_count integer;
  v_admin_role_count integer;
  v_sqlstate text;
BEGIN
  SELECT id INTO v_pro_id FROM public.subscription_plans WHERE slug = 'pro';
  SELECT id INTO v_biz_id FROM public.subscription_plans WHERE slug = 'business';

  -- Missing user returns 'user_missing'.
  v_res := public.reconcile_stripe_subscription(
    '99999999-9999-4999-8999-999999999999',
    v_pro_id, 'active', 'cus_m', 'sub_m', now(), now() + interval '30 days', false, NULL, true, NULL, now()
  );
  ASSERT v_res = 'user_missing', format('expected user_missing, got %s', v_res);

  -- Invalid plan_id raises foreign_key_violation (23503), NOT user_missing.
  BEGIN
    PERFORM public.reconcile_stripe_subscription(
      'b4444444-4444-4444-8444-444444444444',
      '99999999-9999-4999-8999-999999999998',
      'active', 'cus_4', 'sub_4', now(), now() + interval '30 days', false, NULL, true, NULL, now()
    );
    RAISE EXCEPTION 'expected 23503 for non-existent plan_id';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23503', format('expected 23503, got %s', v_sqlstate);
  END;

  -- User with no role row (u4): reconcile creates sub, inserts subscriber role, clears overrides.
  INSERT INTO public.user_quotas (user_id, max_profiles)
  VALUES ('b4444444-4444-4444-8444-444444444444', 77)
  ON CONFLICT (user_id) DO UPDATE SET max_profiles = EXCLUDED.max_profiles;

  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_pro_id, 'active', 'cus_4', 'sub_4', now(), now() + interval '30 days', false, NULL, true, NULL,
    '2026-12-02T10:00:00Z'::timestamptz
  );
  ASSERT v_res = 'synced', format('u4 initial sync expected synced, got %s', v_res);

  SELECT count(*), count(*) FILTER (WHERE role = 'subscriber'::public.app_role)
    INTO v_role_count, v_sub_role_count
    FROM public.user_roles
   WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_role_count = 1 AND v_sub_role_count = 1,
    format('u4 expected 1 subscriber role row, got total=%s sub=%s', v_role_count, v_sub_role_count);

  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_max_profiles IS NULL, 'initial sync must clear quota overrides';

  -- Replay on u4 with equal/newer snapshot preserves a deliberate admin override.
  UPDATE public.user_quotas SET max_profiles = 99 WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_pro_id, 'active', 'cus_4', 'sub_4', now(), now() + interval '30 days', false, NULL, false, NULL,
    '2026-12-02T10:05:00Z'::timestamptz
  );
  ASSERT v_res = 'synced';
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_max_profiles = 99, 'same-plan active replay must preserve deliberate override';

  -- Older snapshot for u4 is refused ('stale_snapshot') leaving status, plan, and override untouched.
  INSERT INTO public.coupons (id, code, discount_type, discount_amount)
  VALUES ('c5620000-0000-4000-8000-000000000001', 'SAVE562', 'percentage', 20.00)
  ON CONFLICT (id) DO NOTHING;

  -- Stale snapshot with valid coupon on same subscription preserves coupon without overwriting status/overrides.
  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_biz_id, 'past_due', 'cus_4', 'sub_4', now() - interval '10 days', now(), false,
    'c5620000-0000-4000-8000-000000000001', false, NULL,
    '2026-12-02T10:02:00Z'::timestamptz
  );
  ASSERT v_res = 'stale_snapshot', format('expected stale_snapshot, got %s', v_res);
  SELECT status INTO v_sub_status FROM public.user_subscriptions WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_sub_status = 'active', format('stale snapshot must not change status, got %s', v_sub_status);
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_max_profiles = 99, 'stale snapshot must preserve deliberate override';
  ASSERT (
    SELECT coupon_id FROM public.user_subscriptions WHERE user_id = 'b4444444-4444-4444-8444-444444444444'
  ) = 'c5620000-0000-4000-8000-000000000001', 'stale checkout snapshot must preserve null coupon_id on matching sub';

  -- Different active subscription without matching expected_current_subscription_id is refused.
  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_biz_id, 'active', 'cus_4', 'sub_4_other', now(), now() + interval '30 days', false, NULL, true, NULL,
    '2026-12-02T10:06:00Z'::timestamptz
  );
  ASSERT v_res = 'not_current_subscription', format('expected not_current_subscription, got %s', v_res);

  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_biz_id, 'active', 'cus_4', 'sub_4_other', now(), now() + interval '30 days', false, NULL, true, 'sub_wrong',
    '2026-12-02T10:06:00Z'::timestamptz
  );
  ASSERT v_res = 'not_current_subscription', format('mismatched expected sub id must refuse, got %s', v_res);
  SELECT stripe_subscription_id INTO v_sub_id FROM public.user_subscriptions WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_sub_id = 'sub_4', 'refused relink must keep sub_4';

  -- Matching expected_current_subscription_id permits relink cleanly.
  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_biz_id, 'active', 'cus_4', 'sub_4_other', now(), now() + interval '30 days', false, NULL, true, 'sub_4',
    '2026-12-02T10:07:00Z'::timestamptz
  );
  ASSERT v_res = 'synced', format('matching expected sub id should sync, got %s', v_res);
  SELECT stripe_subscription_id INTO v_sub_id FROM public.user_subscriptions WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_sub_id = 'sub_4_other';

  -- Same-plan cancellation clears override and demotes subscriber -> user in one transaction.
  UPDATE public.user_quotas SET max_profiles = 55 WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  v_res := public.reconcile_stripe_subscription(
    'b4444444-4444-4444-8444-444444444444',
    v_biz_id, 'cancelled', 'cus_4', 'sub_4_other', now(), now() + interval '30 days', true, NULL, false, NULL,
    '2026-12-02T10:08:00Z'::timestamptz
  );
  ASSERT v_res = 'synced';
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_max_profiles IS NULL, 'cancellation must clear quota override atomically';
  SELECT count(*) FILTER (WHERE role = 'user'::public.app_role)
    INTO v_role_count
    FROM public.user_roles WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_role_count = 1, 'cancellation must demote subscriber to user';

  -- Admin (u2) holding a grant (NULL stripe_subscription_id) stays admin on promote & ignored cancel.
  v_res := public.reconcile_stripe_subscription(
    'b2222222-2222-4222-8222-222222222222',
    v_pro_id, 'cancelled', 'cus_2', 'sub_2_old', now(), now(), false, NULL, false, NULL, now()
  );
  ASSERT v_res = 'not_current_subscription', 'cancel must not overwrite admin grant';

  v_res := public.reconcile_stripe_subscription(
    'b2222222-2222-4222-8222-222222222222',
    v_pro_id, 'active', 'cus_2', 'sub_2_paid', now(), now() + interval '30 days', false, NULL, true, NULL, now()
  );
  ASSERT v_res = 'synced';
  SELECT count(*) FILTER (WHERE role = 'admin'::public.app_role)
    INTO v_admin_role_count
    FROM public.user_roles WHERE user_id = 'b2222222-2222-4222-8222-222222222222';
  ASSERT v_admin_role_count = 1, 'admin role must survive paid promotion';

  v_res := public.reconcile_stripe_subscription(
    'b2222222-2222-4222-8222-222222222222',
    v_pro_id, 'cancelled', 'cus_2', 'sub_2_paid', now(), now(), false, NULL, false, NULL, now() + interval '1 second'
  );
  ASSERT v_res = 'synced';
  SELECT count(*) FILTER (WHERE role = 'admin'::public.app_role)
    INTO v_admin_role_count
    FROM public.user_roles WHERE user_id = 'b2222222-2222-4222-8222-222222222222';
  ASSERT v_admin_role_count = 1, 'admin role must never be demoted on cancel';

  -- Dual-role user (u5 holds both 'user' and 'subscriber'): promote & demote without 23505.
  v_res := public.reconcile_stripe_subscription(
    'b5555555-5555-4555-8555-555555555555',
    v_pro_id, 'active', 'cus_5', 'sub_5', now(), now() + interval '30 days', false, NULL, true, NULL, now()
  );
  ASSERT v_res = 'synced';
  SELECT count(*), count(*) FILTER (WHERE role = 'subscriber'::public.app_role)
    INTO v_role_count, v_sub_role_count
    FROM public.user_roles WHERE user_id = 'b5555555-5555-4555-8555-555555555555';
  ASSERT v_role_count = 1 AND v_sub_role_count = 1,
    format('dual-role promote expected 1 subscriber, got total=%s sub=%s', v_role_count, v_sub_role_count);

  INSERT INTO public.user_roles (user_id, role)
  VALUES ('b5555555-5555-4555-8555-555555555555', 'user')
  ON CONFLICT (user_id, role) DO NOTHING;

  v_res := public.reconcile_stripe_subscription(
    'b5555555-5555-4555-8555-555555555555',
    v_pro_id, 'cancelled', 'cus_5', 'sub_5', now(), now(), false, NULL, false, NULL, now() + interval '1 second'
  );
  ASSERT v_res = 'synced';
  SELECT count(*), count(*) FILTER (WHERE role = 'user'::public.app_role)
    INTO v_role_count, v_sub_role_count
    FROM public.user_roles WHERE user_id = 'b5555555-5555-4555-8555-555555555555';
  ASSERT v_role_count = 1 AND v_sub_role_count = 1,
    format('dual-role demote expected 1 user, got total=%s user=%s', v_role_count, v_sub_role_count);

  SELECT status INTO v_sub_status FROM public.user_subscriptions WHERE user_id = 'b5555555-5555-4555-8555-555555555555';
  ASSERT v_sub_status = 'cancelled';
END $reconcile_contract$;

-- 3. claim_stripe_webhook_event state machine, fenced settlement, & status check.
DO $ledger_contract$
DECLARE
  v_outcome text;
  v_attempts integer;
  v_error text;
  v_fenced_rows integer;
  v_sqlstate text;
BEGIN
  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'claimed' AND v_attempts = 1;

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'in_progress' AND v_attempts = 1;

  UPDATE public.stripe_webhook_events
     SET status = 'failed', error = 'previous transient failure'
   WHERE event_id = 'evt_sql_562_1';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  SELECT error INTO v_error
    FROM public.stripe_webhook_events
   WHERE event_id = 'evt_sql_562_1';
  ASSERT v_outcome = 'claimed' AND v_attempts = 2 AND v_error IS NULL;

  -- Stale takeover bumps attempts to 3; old attempt (2) cannot settle the row.
  UPDATE public.stripe_webhook_events
     SET claimed_at = now() - interval '10 minutes'
   WHERE event_id = 'evt_sql_562_1';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'claimed' AND v_attempts = 3;

  WITH stale_settle AS (
    UPDATE public.stripe_webhook_events
       SET status = 'processed', processed_at = now()
     WHERE event_id = 'evt_sql_562_1'
       AND attempts = 2
       AND status = 'received'
    RETURNING event_id
  )
  SELECT count(*) INTO v_fenced_rows FROM stale_settle;
  ASSERT v_fenced_rows = 0, 'fenced settlement must reject superseded attempt 2';

  UPDATE public.stripe_webhook_events
     SET status = 'processed', processed_at = now()
   WHERE event_id = 'evt_sql_562_1'
     AND attempts = 3
     AND status = 'received';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'duplicate' AND v_attempts = 3;

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_2', 'payment_intent.succeeded');
  ASSERT v_outcome = 'claimed' AND v_attempts = 1;

  UPDATE public.stripe_webhook_events
     SET status = 'ignored', error = 'unhandled_type', processed_at = now()
   WHERE event_id = 'evt_sql_562_2' AND attempts = 1 AND status = 'received';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_2', 'payment_intent.succeeded');
  ASSERT v_outcome = 'duplicate' AND v_attempts = 1;

  BEGIN
    INSERT INTO public.stripe_webhook_events (event_id, event_type, status)
    VALUES ('evt_sql_562_bad_status', 'test', 'unknown_status');
    RAISE EXCEPTION 'expected check_violation for unknown status';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23514', format('expected 23514, got %s', v_sqlstate);
  END;
END $ledger_contract$;

-- 4. Atomic, idempotent referral & checkout side-effect deduplication.
DO $referral_contract$
DECLARE
  v_referred_by uuid;
  v_ref_count integer;
  v_shared_count integer;
  v_claimed boolean;
BEGIN
  -- Two distinct referred users sharing the SAME referrer code must BOTH receive reward rows.
  PERFORM public.record_stripe_referral(
    'b1111111-1111-4111-8111-111111111111',
    'b3333333-3333-4333-8333-333333333333',
    'SHARED562',
    'cs_sql_562_u3'
  );
  PERFORM public.record_stripe_referral(
    'b1111111-1111-4111-8111-111111111111',
    'b5555555-5555-4555-8555-555555555555',
    'SHARED562',
    'cs_sql_562_u5'
  );
  -- Second call for same referred_user_id is idempotent and preserves attribution.
  PERFORM public.record_stripe_referral(
    'b4444444-4444-4444-8444-444444444444',
    'b3333333-3333-4333-8333-333333333333',
    'REF562SECOND',
    'cs_sql_562_u3_dup'
  );
  SELECT referred_by INTO v_referred_by
    FROM public.profiles WHERE id = 'b3333333-3333-4333-8333-333333333333';
  SELECT count(*) INTO v_ref_count
    FROM public.referrals WHERE referred_user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT count(*) INTO v_shared_count
    FROM public.referrals WHERE referral_code = 'SHARED562';
  ASSERT v_referred_by = 'b1111111-1111-4111-8111-111111111111' AND v_ref_count = 1;
  ASSERT v_shared_count = 2, format('two users with same referral_code expected 2 rewards, got %s', v_shared_count);

  -- Re-runnable welcome-email lease: failure releases lease; completion prevents duplicates.
  v_claimed := public.claim_stripe_checkout_side_effects('cs_sql_562_1', 'b3333333-3333-4333-8333-333333333333');
  ASSERT v_claimed = true, 'first welcome-email claim must return true';
  v_claimed := public.claim_stripe_checkout_side_effects('cs_sql_562_1', 'b3333333-3333-4333-8333-333333333333');
  ASSERT v_claimed = false, 'concurrent welcome-email claim within lease must return false';
  PERFORM public.complete_stripe_checkout_welcome_email('cs_sql_562_1', false);
  v_claimed := public.claim_stripe_checkout_side_effects('cs_sql_562_1', 'b3333333-3333-4333-8333-333333333333');
  ASSERT v_claimed = true, 'released lease after failed email send must be re-claimable';
  PERFORM public.complete_stripe_checkout_welcome_email('cs_sql_562_1', true);
  v_claimed := public.claim_stripe_checkout_side_effects('cs_sql_562_1', 'b3333333-3333-4333-8333-333333333333');
  ASSERT v_claimed = false, 'completed welcome-email send must suppress duplicates';
END $referral_contract$;

-- 5. Price lookup.
DO $price_lookup_contract$
DECLARE
  v_pro_id uuid;
  v_found_plan uuid;
  v_unknown_plan uuid;
BEGIN
  SELECT id INTO v_pro_id FROM public.subscription_plans WHERE slug = 'pro';

  SELECT plan_id INTO v_found_plan
    FROM public.subscription_plan_prices
   WHERE stripe_price_id = 'price_1TMF1a07RNvknHFcuZUDzZSb';
  ASSERT v_found_plan = v_pro_id;

  SELECT plan_id INTO v_unknown_plan
    FROM public.subscription_plan_prices
   WHERE stripe_price_id = 'price_unknown_562';
  ASSERT v_unknown_plan IS NULL;
END $price_lookup_contract$;

-- 6. Grant surface: anon and authenticated are denied; service_role succeeds.
DO $grant_surface_contract$
DECLARE
  v_role text;
  v_dummy bigint;
  v_outcome text;
  v_pro_id uuid;
BEGIN
  SELECT id INTO v_pro_id FROM public.subscription_plans WHERE slug = 'pro';

  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    EXECUTE format('SET LOCAL ROLE %I', v_role);

    BEGIN
      SELECT count(*) INTO v_dummy FROM public.stripe_webhook_events;
      RAISE EXCEPTION '% must not select from stripe_webhook_events', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      SELECT count(*) INTO v_dummy FROM public.subscription_plan_prices;
      RAISE EXCEPTION '% must not select from subscription_plan_prices', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      SELECT claim_outcome INTO v_outcome
        FROM public.claim_stripe_webhook_event('evt_denied_' || v_role, 'test');
      RAISE EXCEPTION '% must not execute claim_stripe_webhook_event', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      PERFORM public.reconcile_stripe_subscription(
        'b1111111-1111-4111-8111-111111111111',
        v_pro_id, 'active', 'cus_x', 'sub_x', now(), now(), false, NULL, true, NULL, now()
      );
      RAISE EXCEPTION '% must not execute reconcile_stripe_subscription', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      PERFORM public.record_stripe_referral(
        'b1111111-1111-4111-8111-111111111111',
        'b3333333-3333-4333-8333-333333333333',
        'DENIED562',
        NULL
      );
      RAISE EXCEPTION '% must not execute record_stripe_referral', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      PERFORM public.claim_stripe_checkout_side_effects('cs_denied_' || v_role, 'b1111111-1111-4111-8111-111111111111');
      RAISE EXCEPTION '% must not execute claim_stripe_checkout_side_effects', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      PERFORM public.complete_stripe_checkout_welcome_email('cs_denied_' || v_role, true);
      RAISE EXCEPTION '% must not execute complete_stripe_checkout_welcome_email', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      SELECT count(*) INTO v_dummy FROM public.stripe_checkout_side_effects;
      RAISE EXCEPTION '% must not select from stripe_checkout_side_effects', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    RESET ROLE;
  END LOOP;

  SET LOCAL ROLE service_role;
  SELECT claim_outcome INTO v_outcome
    FROM public.claim_stripe_webhook_event('evt_service_role_562', 'test');
  ASSERT v_outcome = 'claimed', format('service_role claim expected claimed, got %s', v_outcome);
  RESET ROLE;
END $grant_surface_contract$;

-- 7. Atomic admin_set_user_role_and_plan: non-admin rejected, CAS rollback preserves role & quotas, happy path commits together.
DO $admin_role_plan_contract$
DECLARE
  v_sub_id uuid;
  v_sub_updated_at timestamptz;
  v_pro_id uuid;
  v_biz_id uuid;
  v_sqlstate text;
  v_role public.app_role;
  v_max_profiles integer;
  v_plan_id uuid;
BEGIN
  SELECT id INTO v_pro_id FROM public.subscription_plans WHERE slug = 'pro';
  SELECT id INTO v_biz_id FROM public.subscription_plans WHERE slug = 'business';
  SELECT id, updated_at INTO v_sub_id, v_sub_updated_at
    FROM public.user_subscriptions
   WHERE user_id = 'b3333333-3333-4333-8333-333333333333';

  -- Target user starts as admin with active pro subscription and deliberate quota override.
  UPDATE public.user_roles
     SET role = 'admin'::public.app_role
   WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  INSERT INTO public.user_quotas (user_id, max_profiles)
  VALUES ('b3333333-3333-4333-8333-333333333333', 777)
  ON CONFLICT (user_id) DO UPDATE SET max_profiles = EXCLUDED.max_profiles;

  -- Authenticated caller with NULL auth.uid() must be rejected (no SECURITY DEFINER owner bypass).
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.admin_set_user_role_and_plan(
      'b3333333-3333-4333-8333-333333333333',
      'subscriber'::public.app_role,
      'business',
      true,
      v_sub_id,
      'active',
      NULL,
      v_sub_updated_at
    );
    RAISE EXCEPTION 'authenticated caller without auth.uid() must be rejected';
  EXCEPTION WHEN insufficient_privilege THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '42501', format('expected 42501, got %s', v_sqlstate);
  END;
  RESET ROLE;

  -- Non-admin authenticated user (via request.jwt.claims with real uid holding only 'user' role) cannot execute admin_set_user_role_and_plan.
  ASSERT (
    SELECT array_agg(role ORDER BY role)
      FROM public.user_roles
     WHERE user_id = 'b1111111-1111-4111-8111-111111111111'
  ) = ARRAY['user'::public.app_role], 'test setup requires b111... to have only the user role';

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub":"b1111111-1111-4111-8111-111111111111","role":"authenticated"}',
    true
  );
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.admin_set_user_role_and_plan(
      'b3333333-3333-4333-8333-333333333333',
      'subscriber'::public.app_role,
      'business',
      true,
      v_sub_id,
      'active',
      NULL,
      v_sub_updated_at
    );
    RAISE EXCEPTION 'non-admin authenticated caller must be rejected';
  EXCEPTION WHEN insufficient_privilege THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '42501', format('expected 42501, got %s', v_sqlstate);
  END;
  RESET ROLE;

  -- Admin with stale CAS tokens fails (40001) and leaves admin role + plan + quotas completely unchanged.
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
    true
  );
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.admin_set_user_role_and_plan(
      'b3333333-3333-4333-8333-333333333333',
      'subscriber'::public.app_role,
      'business',
      true,
      v_sub_id,
      'cancelled',
      NULL,
      v_sub_updated_at
    );
    RAISE EXCEPTION 'expected CAS failure on stale expected status';
  EXCEPTION WHEN serialization_failure THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '40001', format('expected 40001, got %s', v_sqlstate);
  END;
  RESET ROLE;

  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT plan_id INTO v_plan_id FROM public.user_subscriptions WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  ASSERT v_role = 'admin'::public.app_role, 'CAS rejection must leave admin role unchanged';
  ASSERT v_max_profiles = 777, 'CAS rejection must leave quota override unchanged';
  ASSERT v_plan_id = v_pro_id, 'CAS rejection must leave plan_id unchanged';

  -- Admin with matching CAS tokens updates role, plan, and quota overrides atomically.
  SET LOCAL ROLE authenticated;
  PERFORM public.admin_set_user_role_and_plan(
    'b3333333-3333-4333-8333-333333333333',
    'subscriber'::public.app_role,
    'business',
    true,
    v_sub_id,
    'active',
    NULL,
    v_sub_updated_at
  );
  RESET ROLE;

  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT plan_id INTO v_plan_id FROM public.user_subscriptions WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  ASSERT v_role = 'subscriber'::public.app_role AND v_plan_id = v_biz_id AND v_max_profiles IS NULL;

  -- Downgrade also enforces CAS tokens: if Stripe replaced the subscription concurrently,
  -- stale downgrade targets fail with 40001 and leave subscriber role & new sub intact.
  UPDATE public.user_subscriptions
     SET stripe_subscription_id = 'sub_replacement_562',
         updated_at = now() + interval '5 seconds'
   WHERE id = v_sub_id
  RETURNING updated_at INTO v_sub_updated_at;

  PERFORM set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.admin_set_user_role_and_plan(
      'b3333333-3333-4333-8333-333333333333',
      'user'::public.app_role,
      NULL,
      true,
      v_sub_id,
      'active',
      'sub_cancelled_a',
      v_sub_updated_at
    );
    RAISE EXCEPTION 'expected downgrade CAS failure when stripe_subscription_id changed';
  EXCEPTION WHEN serialization_failure THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '40001', format('expected 40001, got %s', v_sqlstate);
  END;
  RESET ROLE;

  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  ASSERT v_role = 'subscriber'::public.app_role, 'downgrade CAS failure must keep subscriber role';
  ASSERT (
    SELECT status FROM public.user_subscriptions WHERE id = v_sub_id
  ) = 'active', 'downgrade CAS failure must keep replacement subscription active';

  -- Downgrade after cancel_now already set status='cancelled' and bumped updated_at:
  -- re-read fresh CAS tokens with the same stripe_subscription_id succeed, while a different
  -- stripe_subscription_id still fails with 40001.
  UPDATE public.user_subscriptions
     SET status = 'cancelled',
         cancel_at_period_end = false,
         updated_at = now() + interval '10 seconds'
   WHERE id = v_sub_id
  RETURNING updated_at INTO v_sub_updated_at;

  INSERT INTO public.user_quotas (user_id, max_profiles)
  VALUES ('b3333333-3333-4333-8333-333333333333', 888)
  ON CONFLICT (user_id) DO UPDATE SET max_profiles = EXCLUDED.max_profiles;

  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.admin_set_user_role_and_plan(
      'b3333333-3333-4333-8333-333333333333',
      'user'::public.app_role,
      NULL,
      true,
      v_sub_id,
      'cancelled',
      'sub_different_562',
      v_sub_updated_at
    );
    RAISE EXCEPTION 'downgrade after cancel_now must still reject a different stripe_subscription_id';
  EXCEPTION WHEN serialization_failure THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '40001', format('expected 40001, got %s', v_sqlstate);
  END;

  PERFORM public.admin_set_user_role_and_plan(
    'b3333333-3333-4333-8333-333333333333',
    'user'::public.app_role,
    NULL,
    true,
    v_sub_id,
    'cancelled',
    'sub_replacement_562',
    v_sub_updated_at
  );
  RESET ROLE;
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  SELECT max_profiles INTO v_max_profiles FROM public.user_quotas WHERE user_id = 'b3333333-3333-4333-8333-333333333333';
  ASSERT v_role = 'user'::public.app_role AND v_max_profiles IS NULL;
  ASSERT (SELECT status FROM public.user_subscriptions WHERE id = v_sub_id) = 'cancelled';
END $admin_role_plan_contract$;

ROLLBACK;

\echo '=== stripe_webhook_562: ALL CHECKS PASSED ==='
