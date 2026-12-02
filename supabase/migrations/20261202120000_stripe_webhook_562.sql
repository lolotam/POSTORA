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

-- 3. A Stripe subscription belongs to at most one row, and snapshots carry a monotonic timestamp.
CREATE UNIQUE INDEX IF NOT EXISTS user_subscriptions_stripe_subscription_id_key
  ON public.user_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

ALTER TABLE public.user_subscriptions
  ADD COLUMN IF NOT EXISTS stripe_snapshot_at timestamptz;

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
REVOKE ALL ON TABLE public.stripe_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.stripe_webhook_events TO service_role;

-- 5. Atomic claim. One statement decides whether this delivery may run the handler.
CREATE OR REPLACE FUNCTION public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text,
  p_stale_seconds integer DEFAULT 120
)
RETURNS TABLE (claim_outcome text, claim_attempts integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_attempts integer;
  v_status text;
BEGIN
  IF p_stale_seconds IS NULL OR p_stale_seconds < 0 THEN
    RAISE EXCEPTION 'p_stale_seconds must be non-negative' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.stripe_webhook_events AS e (event_id, event_type, status, claimed_at, attempts)
  VALUES (p_event_id, p_event_type, 'received', pg_catalog.now(), 1)
  ON CONFLICT (event_id) DO UPDATE
    SET status = 'received',
        claimed_at = pg_catalog.now(),
        attempts = e.attempts + 1,
        error = NULL
    WHERE e.status = 'failed'
       OR (e.status = 'received'
           AND (e.claimed_at IS NULL
                OR e.claimed_at < pg_catalog.now() - pg_catalog.make_interval(secs => p_stale_seconds)))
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

-- 6. Atomic subscription + role + quota-override reconciliation in one transaction.
--    Serializes per user_id via advisory xact lock, checks auth.users existence before upsert
--    (so plan/coupon FK 23503 errors still raise), enforces the current-subscription guard
--    and monotonic snapshot timestamp under lock, handles dual (user + subscriber) rows
--    without 23505, and never demotes admins.
CREATE OR REPLACE FUNCTION public.reconcile_stripe_subscription(
  p_user_id uuid,
  p_plan_id uuid,
  p_status text,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_current_period_start timestamptz,
  p_current_period_end timestamptz,
  p_cancel_at_period_end boolean,
  p_coupon_id uuid DEFAULT NULL,
  p_clear_coupon boolean DEFAULT false,
  p_expected_current_subscription_id text DEFAULT NULL,
  p_snapshot_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing public.user_subscriptions%ROWTYPE;
  v_has_existing boolean := false;
  v_entitling boolean;
  v_was_entitling boolean;
  v_plan_changed_or_created boolean;
  v_lost_entitlement boolean;
  v_effective_coupon_id uuid;
  v_snapshot_at timestamptz := COALESCE(p_snapshot_at, pg_catalog.now());
BEGIN
  IF p_status NOT IN ('active', 'past_due', 'cancelled', 'expired') THEN
    RAISE EXCEPTION 'Invalid subscription status: %', p_status USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('stripe_sub:' || p_user_id::text));

  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
    RETURN 'user_missing';
  END IF;

  SELECT * INTO v_existing
  FROM public.user_subscriptions
  WHERE user_id = p_user_id
  FOR UPDATE;
  v_has_existing := FOUND;

  v_entitling := p_status IN ('active', 'past_due');

  IF NOT v_entitling THEN
    IF NOT v_has_existing OR v_existing.stripe_subscription_id IS DISTINCT FROM p_stripe_subscription_id THEN
      RETURN 'not_current_subscription';
    END IF;
  ELSIF v_has_existing
    AND v_existing.stripe_subscription_id IS NOT NULL
    AND v_existing.stripe_subscription_id <> p_stripe_subscription_id
    AND v_existing.status IN ('active', 'past_due')
    AND (
      p_expected_current_subscription_id IS NULL
      OR v_existing.stripe_subscription_id IS DISTINCT FROM p_expected_current_subscription_id
    ) THEN
    RETURN 'not_current_subscription';
  END IF;

  IF v_has_existing
    AND v_existing.stripe_snapshot_at IS NOT NULL
    AND v_snapshot_at < v_existing.stripe_snapshot_at THEN
    RETURN 'stale_snapshot';
  END IF;

  v_was_entitling := v_has_existing AND v_existing.status IN ('active', 'past_due');
  v_plan_changed_or_created := (NOT v_has_existing) OR (v_existing.plan_id IS DISTINCT FROM p_plan_id);
  v_lost_entitlement := v_was_entitling AND NOT v_entitling;

  v_effective_coupon_id := CASE
    WHEN p_clear_coupon OR (v_has_existing AND v_existing.stripe_subscription_id IS DISTINCT FROM p_stripe_subscription_id)
      THEN p_coupon_id
    ELSE COALESCE(p_coupon_id, v_existing.coupon_id)
  END;

  INSERT INTO public.user_subscriptions (
    user_id,
    plan_id,
    status,
    stripe_customer_id,
    stripe_subscription_id,
    current_period_start,
    current_period_end,
    cancel_at_period_end,
    coupon_id,
    stripe_snapshot_at
  )
  VALUES (
    p_user_id,
    p_plan_id,
    p_status,
    p_stripe_customer_id,
    p_stripe_subscription_id,
    p_current_period_start,
    p_current_period_end,
    COALESCE(p_cancel_at_period_end, false),
    v_effective_coupon_id,
    v_snapshot_at
  )
  ON CONFLICT (user_id) DO UPDATE
    SET plan_id = EXCLUDED.plan_id,
        status = EXCLUDED.status,
        stripe_customer_id = EXCLUDED.stripe_customer_id,
        stripe_subscription_id = EXCLUDED.stripe_subscription_id,
        current_period_start = EXCLUDED.current_period_start,
        current_period_end = EXCLUDED.current_period_end,
        cancel_at_period_end = EXCLUDED.cancel_at_period_end,
        coupon_id = EXCLUDED.coupon_id,
        stripe_snapshot_at = EXCLUDED.stripe_snapshot_at,
        updated_at = pg_catalog.now();

  IF v_entitling THEN
    IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_user_id AND role = 'admin'::public.app_role) THEN
      NULL;
    ELSIF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_user_id AND role = 'subscriber'::public.app_role) THEN
      DELETE FROM public.user_roles
      WHERE user_id = p_user_id AND role = 'user'::public.app_role;
    ELSIF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_user_id AND role = 'user'::public.app_role) THEN
      UPDATE public.user_roles
         SET role = 'subscriber'::public.app_role,
             updated_at = pg_catalog.now()
       WHERE user_id = p_user_id
         AND role = 'user'::public.app_role;
    ELSE
      INSERT INTO public.user_roles (user_id, role)
      VALUES (p_user_id, 'subscriber'::public.app_role)
      ON CONFLICT (user_id, role) DO NOTHING;
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_user_id AND role = 'user'::public.app_role) THEN
      DELETE FROM public.user_roles
      WHERE user_id = p_user_id AND role = 'subscriber'::public.app_role;
    ELSE
      UPDATE public.user_roles
         SET role = 'user'::public.app_role,
             updated_at = pg_catalog.now()
       WHERE user_id = p_user_id
         AND role = 'subscriber'::public.app_role;
    END IF;
  END IF;

  IF v_plan_changed_or_created OR v_lost_entitlement THEN
    INSERT INTO public.user_quotas (
      user_id,
      max_profiles,
      max_social_accounts,
      max_posts_per_month,
      max_posts_per_day,
      max_media_uploads_per_day,
      updated_at
    )
    VALUES (
      p_user_id,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      pg_catalog.now()
    )
    ON CONFLICT (user_id) DO UPDATE
      SET max_profiles = NULL,
          max_social_accounts = NULL,
          max_posts_per_month = NULL,
          max_posts_per_day = NULL,
          max_media_uploads_per_day = NULL,
          updated_at = pg_catalog.now();
  END IF;

  RETURN 'synced';
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_stripe_subscription(
  uuid, uuid, text, text, text, timestamptz, timestamptz, boolean, uuid, boolean, text, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_stripe_subscription(
  uuid, uuid, text, text, text, timestamptz, timestamptz, boolean, uuid, boolean, text, timestamptz
) TO service_role;

-- 7. Atomic, idempotent referral reward + profile attribution.
CREATE OR REPLACE FUNCTION public.record_stripe_referral(
  p_referrer_id uuid,
  p_referred_user_id uuid,
  p_referral_code text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_referrer_id IS NULL OR p_referred_user_id IS NULL OR p_referrer_id = p_referred_user_id THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.referrals WHERE referred_user_id = p_referred_user_id
  ) THEN
    RETURN;
  END IF;

  INSERT INTO public.referrals (
    referrer_id,
    referred_user_id,
    referral_code,
    status,
    reward_amount,
    completed_at
  )
  VALUES (
    p_referrer_id,
    p_referred_user_id,
    p_referral_code,
    'completed',
    10.00,
    pg_catalog.now()
  )
  ON CONFLICT (referral_code) DO NOTHING;

  UPDATE public.profiles
     SET referred_by = p_referrer_id
   WHERE id = p_referred_user_id
     AND referred_by IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.record_stripe_referral(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_stripe_referral(uuid, uuid, text) TO service_role;

-- 7b. Per-checkout-session deduplication for welcome emails and referral side effects
--     across checkout.session.completed and checkout.session.async_payment_succeeded.
CREATE TABLE IF NOT EXISTS public.stripe_checkout_side_effects (
  checkout_session_id text PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at          timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.stripe_checkout_side_effects ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.stripe_checkout_side_effects FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.stripe_checkout_side_effects TO service_role;

CREATE OR REPLACE FUNCTION public.claim_stripe_checkout_side_effects(
  p_checkout_session_id text,
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_checkout_session_id IS NULL OR p_checkout_session_id = '' OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_checkout_session_id and p_user_id are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.stripe_checkout_side_effects (checkout_session_id, user_id)
  VALUES (p_checkout_session_id, p_user_id)
  ON CONFLICT (checkout_session_id) DO NOTHING;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_stripe_checkout_side_effects(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_stripe_checkout_side_effects(text, uuid) TO service_role;

-- 8. Stripe price -> plan. subscription_plans stores no price id.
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
REVOKE ALL ON TABLE public.subscription_plan_prices FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.subscription_plan_prices TO service_role;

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
ON CONFLICT (stripe_price_id) DO UPDATE
  SET plan_id = EXCLUDED.plan_id,
      billing_interval = EXCLUDED.billing_interval,
      is_promo = EXCLUDED.is_promo
  WHERE public.subscription_plan_prices.plan_id IS DISTINCT FROM EXCLUDED.plan_id
     OR public.subscription_plan_prices.billing_interval IS DISTINCT FROM EXCLUDED.billing_interval
     OR public.subscription_plan_prices.is_promo IS DISTINCT FROM EXCLUDED.is_promo;
