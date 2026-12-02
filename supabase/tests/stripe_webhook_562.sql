-- SQL contract suite for issue #562 (Phase A).
-- Proves supabase/migrations/20261202120000_stripe_webhook_562.sql:
--   - user_subscriptions_user_id_key & user_subscriptions_stripe_subscription_id_key
--   - guarded user_roles promotion / demotion statements
--   - claim_stripe_webhook_event() state machine & stale takeover
--   - stripe_webhook_events_status_check
--   - subscription_plan_prices seed & lookup
--   - least-privilege grant surface (anon / authenticated denied)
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
  ('b4444444-4444-4444-8444-444444444444', 'sw562-u4@example.invalid');

UPDATE public.user_roles
   SET role = 'admin'
 WHERE user_id = 'b2222222-2222-4222-8222-222222222222';

DELETE FROM public.user_roles
 WHERE user_id = 'b4444444-4444-4444-8444-444444444444';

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

  -- Upsert inserts, then updates the exact same row.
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

  -- Plain second insert for the same user fails with 23505.
  BEGIN
    INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
    VALUES ('b1111111-1111-4111-8111-111111111111', v_pro_id, 'active', 'sub_test_562_other');
    RAISE EXCEPTION 'expected unique_violation on duplicate user_id';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23505', format('expected 23505, got %s', v_sqlstate);
  END;

  -- Two rows with the same non-null stripe_subscription_id fail with 23505.
  BEGIN
    INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
    VALUES ('b2222222-2222-4222-8222-222222222222', v_pro_id, 'active', 'sub_test_562_1');
    RAISE EXCEPTION 'expected unique_violation on duplicate stripe_subscription_id';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23505', format('expected 23505, got %s', v_sqlstate);
  END;

  -- Two rows with NULL stripe_subscription_id (admin grants) are allowed.
  INSERT INTO public.user_subscriptions (user_id, plan_id, status, stripe_subscription_id)
  VALUES
    ('b2222222-2222-4222-8222-222222222222', v_pro_id, 'active', NULL),
    ('b3333333-3333-4333-8333-333333333333', v_pro_id, 'active', NULL);

  -- Upsert for a missing auth.users id fails with 23503.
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

-- 2. Guarded role statements (§3.4).
DO $role_contract$
DECLARE
  v_role public.app_role;
  v_count integer;
  v_updated_id uuid;
BEGIN
  -- Promote u1 (user -> subscriber).
  UPDATE public.user_roles
     SET role = 'subscriber', updated_at = now()
   WHERE user_id = 'b1111111-1111-4111-8111-111111111111'
     AND role = 'user';
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b1111111-1111-4111-8111-111111111111';
  ASSERT v_role = 'subscriber', format('u1 should be subscriber, got %s', v_role);

  -- Promote and demote leave admin (u2) untouched.
  UPDATE public.user_roles
     SET role = 'subscriber', updated_at = now()
   WHERE user_id = 'b2222222-2222-4222-8222-222222222222'
     AND role = 'user';
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b2222222-2222-4222-8222-222222222222';
  ASSERT v_role = 'admin', format('admin u2 must stay admin after promote, got %s', v_role);

  UPDATE public.user_roles
     SET role = 'user', updated_at = now()
   WHERE user_id = 'b2222222-2222-4222-8222-222222222222'
     AND role = 'subscriber';
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b2222222-2222-4222-8222-222222222222';
  ASSERT v_role = 'admin', format('admin u2 must stay admin after demote, got %s', v_role);

  -- Demote changes subscriber (u1 -> user) and leaves plain user (u3) untouched.
  UPDATE public.user_roles
     SET role = 'user', updated_at = now()
   WHERE user_id = 'b1111111-1111-4111-8111-111111111111'
     AND role = 'subscriber';
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = 'b1111111-1111-4111-8111-111111111111';
  ASSERT v_role = 'user', format('u1 should demote to user, got %s', v_role);

  UPDATE public.user_roles
     SET role = 'user', updated_at = now()
   WHERE user_id = 'b3333333-3333-4333-8333-333333333333'
     AND role = 'subscriber'
  RETURNING id INTO v_updated_id;
  ASSERT v_updated_id IS NULL, 'demote must not touch a non-subscriber row';

  -- User with no role row (u4) gets one subscriber row when guarded update affects 0 rows.
  UPDATE public.user_roles
     SET role = 'subscriber', updated_at = now()
   WHERE user_id = 'b4444444-4444-4444-8444-444444444444'
     AND role = 'user'
  RETURNING id INTO v_updated_id;
  ASSERT v_updated_id IS NULL, 'u4 starts with no role row';

  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = 'b4444444-4444-4444-8444-444444444444') THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES ('b4444444-4444-4444-8444-444444444444', 'subscriber');
  END IF;

  SELECT count(*), min(role) INTO v_count, v_role
    FROM public.user_roles
   WHERE user_id = 'b4444444-4444-4444-8444-444444444444';
  ASSERT v_count = 1 AND v_role = 'subscriber',
    format('u4 should have 1 subscriber row, got count=%s role=%s', v_count, v_role);
END $role_contract$;

-- 3. claim_stripe_webhook_event state machine & status check.
DO $ledger_contract$
DECLARE
  v_outcome text;
  v_attempts integer;
  v_error text;
  v_sqlstate text;
BEGIN
  -- First claim.
  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'claimed' AND v_attempts = 1,
    format('first claim expected (claimed, 1), got (%s, %s)', v_outcome, v_attempts);

  -- Concurrent duplicate while fresh received.
  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'in_progress' AND v_attempts = 1,
    format('second claim expected (in_progress, 1), got (%s, %s)', v_outcome, v_attempts);

  -- Failed event can be re-claimed and clears error.
  UPDATE public.stripe_webhook_events
     SET status = 'failed', error = 'previous transient failure'
   WHERE event_id = 'evt_sql_562_1';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  SELECT error INTO v_error
    FROM public.stripe_webhook_events
   WHERE event_id = 'evt_sql_562_1';
  ASSERT v_outcome = 'claimed' AND v_attempts = 2 AND v_error IS NULL,
    format('re-claim after failed expected (claimed, 2, null), got (%s, %s, %s)', v_outcome, v_attempts, v_error);

  -- Stale received (> 120s) can be taken over.
  UPDATE public.stripe_webhook_events
     SET claimed_at = now() - interval '10 minutes'
   WHERE event_id = 'evt_sql_562_1';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'claimed' AND v_attempts = 3,
    format('stale takeover expected (claimed, 3), got (%s, %s)', v_outcome, v_attempts);

  -- Processed event returns duplicate.
  UPDATE public.stripe_webhook_events
     SET status = 'processed', processed_at = now()
   WHERE event_id = 'evt_sql_562_1';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_1', 'checkout.session.completed');
  ASSERT v_outcome = 'duplicate' AND v_attempts = 3,
    format('processed event expected duplicate, got (%s, %s)', v_outcome, v_attempts);

  -- Ignored event returns duplicate.
  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_2', 'payment_intent.succeeded');
  ASSERT v_outcome = 'claimed' AND v_attempts = 1;

  UPDATE public.stripe_webhook_events
     SET status = 'ignored', error = 'unhandled_type', processed_at = now()
   WHERE event_id = 'evt_sql_562_2';

  SELECT claim_outcome, claim_attempts INTO v_outcome, v_attempts
    FROM public.claim_stripe_webhook_event('evt_sql_562_2', 'payment_intent.succeeded');
  ASSERT v_outcome = 'duplicate' AND v_attempts = 1,
    format('ignored event expected duplicate, got (%s, %s)', v_outcome, v_attempts);

  -- Status CHECK rejects unknown status.
  BEGIN
    INSERT INTO public.stripe_webhook_events (event_id, event_type, status)
    VALUES ('evt_sql_562_bad_status', 'test', 'unknown_status');
    RAISE EXCEPTION 'expected check_violation for unknown status';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    ASSERT v_sqlstate = '23514', format('expected 23514, got %s', v_sqlstate);
  END;
END $ledger_contract$;

-- 4. Price lookup.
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
  ASSERT v_found_plan = v_pro_id,
    format('promo monthly price must map to pro (%s), got %s', v_pro_id, v_found_plan);

  SELECT plan_id INTO v_unknown_plan
    FROM public.subscription_plan_prices
   WHERE stripe_price_id = 'price_unknown_562';
  ASSERT v_unknown_plan IS NULL, 'unknown price must return no row';
END $price_lookup_contract$;

-- 5. Grant surface: anon and authenticated are denied; service_role succeeds.
DO $grant_surface_contract$
DECLARE
  v_role text;
  v_dummy bigint;
  v_outcome text;
BEGIN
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

    RESET ROLE;
  END LOOP;

  SET LOCAL ROLE service_role;
  SELECT claim_outcome INTO v_outcome
    FROM public.claim_stripe_webhook_event('evt_service_role_562', 'test');
  ASSERT v_outcome = 'claimed', format('service_role claim expected claimed, got %s', v_outcome);
  RESET ROLE;
END $grant_surface_contract$;

ROLLBACK;

\echo '=== stripe_webhook_562: ALL CHECKS PASSED ==='
