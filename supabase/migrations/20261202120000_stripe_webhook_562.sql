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
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempts integer;
  v_status text;
BEGIN
  IF p_stale_seconds IS NULL OR p_stale_seconds < 0 THEN
    RAISE EXCEPTION 'p_stale_seconds must be non-negative' USING ERRCODE = '22023';
  END IF;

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
ON CONFLICT (stripe_price_id) DO NOTHING;
