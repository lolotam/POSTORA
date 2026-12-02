-- Rollback for supabase/migrations/20261202120000_stripe_webhook_562.sql (issue #562).
-- Run ONLY after the webhook / sync-user-quotas / backfill-subscription code has been reverted,
-- because the new code requires every object dropped below.

DROP FUNCTION IF EXISTS public.claim_stripe_checkout_side_effects(text, uuid);
DROP TABLE IF EXISTS public.stripe_checkout_side_effects;
DROP FUNCTION IF EXISTS public.record_stripe_referral(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.reconcile_stripe_subscription(
  uuid, uuid, text, text, text, timestamptz, timestamptz, boolean, uuid, boolean, text, timestamptz
);
DROP FUNCTION IF EXISTS public.claim_stripe_webhook_event(text, text, integer);
DROP TABLE IF EXISTS public.subscription_plan_prices;
ALTER TABLE public.stripe_webhook_events DROP CONSTRAINT IF EXISTS stripe_webhook_events_status_check;
ALTER TABLE public.stripe_webhook_events DROP COLUMN IF EXISTS claimed_at, DROP COLUMN IF EXISTS attempts;
ALTER TABLE public.user_subscriptions DROP COLUMN IF EXISTS stripe_snapshot_at;
DROP INDEX IF EXISTS public.user_subscriptions_stripe_subscription_id_key;
ALTER TABLE public.user_subscriptions DROP CONSTRAINT IF EXISTS user_subscriptions_user_id_key;
-- stripe_webhook_events itself predates this migration and is kept.
