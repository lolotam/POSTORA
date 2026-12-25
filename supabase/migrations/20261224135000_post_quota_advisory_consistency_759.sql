-- ============================================================================
-- The advisory quota hints share one snapshot (#759).
--
-- Plan: docs/superpowers/plans/2026-12-24-post-quota-advisory-consistency-759.md
-- Spec: docs/specs/2026-12-24-post-quota-advisory-consistency-759.md
--
-- WHAT THIS MIGRATION DOES
--   It replaces the BODIES of the two advisory functions that counted through
--   the VOLATILE counters: public.post_quota_check_service
--   (uuid, timestamptz, uuid) and public.admin_post_quota_usage(uuid[]).
--   The daily, monthly and TikTok counts are inlined into both bodies with
--   the exact predicates of post_quota_usage() and
--   post_tiktok_daily_usage() of 20261219185000_post_quota_reservation_
--   races_731.sql. It adds no table, no column, no trigger and no function,
--   and it changes no signature, no owner, no search path, no privilege and
--   no setting: CREATE OR REPLACE keeps the ownership and the ACL of an
--   existing function.
--
-- WHY
--   Since #731 the admission counters post_quota_usage() and
--   post_tiktok_daily_usage() are VOLATILE, so an admission trigger that
--   waited for the quota row counts fresh committed state. But a VOLATILE
--   call pushes a fresh SPI snapshot on every statement, so the STABLE
--   advisory functions answered with a bucket (the timezone, the day, the
--   month, the resets) computed under their own snapshot S0 and counts read
--   under a later snapshot S1. A timezone save or a post committed while the
--   hint was being read made the answer mix two snapshots. Inlining the
--   counts with the timezone of the same answer puts every field of one
--   response under the one snapshot of the calling statement.
--
-- FIDELITY
--   Everything that is not a count is the bytes of
--   20261209100000_post_quota_reservation_schema.sql: the mode, the limits,
--   the overrides, the plan, the admin bypass, the timezone and its source,
--   the resets, the creation_date branch, the null-user answer and the JSON
--   contracts. The inlined counts are the bytes of the two VOLATILE counters
--   of #731, with the zone read from this function's own snapshot (v_tz,
--   b.tz) instead of a fresh read. post_quota_usage() and
--   post_tiktok_daily_usage() themselves are NOT touched here: admission
--   keeps its fresh-read-after-lock-wait semantics.
--
-- WHAT IT DOES NOT DO
--   * It enables nothing. post_quota_rollout stays
--     {"mode":"creation_date","public_guard":false} and tiktok_daily_post_cap
--     stays {"enabled":false,"limit":10}; PR 3a and PR 3b remain on HOLD.
--   * It changes no admission path, no lock protection and no refusal code:
--     #760's PT409 behavior is untouched.
--
-- LOCKING
--   SET lock_timeout = '3s', as in #731 and #760: it bounds the wait of the
--   apply itself and is not a persistent change of any setting.
-- ============================================================================


SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.post_quota_check_service(
  p_user_id         uuid,
  p_at              timestamptz,
  p_exclude_post_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode        text := public.post_quota_mode();
  v_daily_limit integer;
  v_month_limit integer;
  v_ov_day      integer;
  v_ov_month    integer;
  v_limit_source text;
  v_plan_slug   text;
  v_plan_name   text;
  v_has_plan    boolean := false;
  v_unlimited   boolean;
  v_allowed     boolean;
  v_scope       text := 'daily';
  v_tz          text;
  v_raw_tz      text;
  v_tz_source   text := 'default';
  v_day         date;
  v_month       date;
  v_m1          date;
  v_daily_used  integer := 0;
  v_month_used  integer := 0;
  v_resets_day    timestamptz;
  v_resets_month timestamptz;
  v_is_admin    boolean := false;
  v_cap         jsonb;
  v_cap_limit   integer := 0;
  v_tiktok      jsonb := '[]'::jsonb;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false, 'mode', v_mode, 'scope', 'daily',
      'unlimited', false, 'limit_source', 'fallback',
      'timezone', 'UTC', 'timezone_source', 'default', 'requested', 0,
      'daily', jsonb_build_object('limit', 0, 'used', 0),
      'monthly', jsonb_build_object('limit', 0, 'used', 0),
      'tiktok', '[]'::jsonb);
  END IF;

  SELECT e.max_posts_per_day, e.max_posts_per_month
    INTO v_daily_limit, v_month_limit
    FROM public.effective_user_quotas(p_user_id) e;

  SELECT uq.max_posts_per_day, uq.max_posts_per_month
    INTO v_ov_day, v_ov_month
    FROM public.user_quotas uq
   WHERE uq.user_id = p_user_id;

  -- The plan that carries the entitlement. The predicate and the tie-breaker
  -- are the ones of effective_user_quotas(), so the name and the limit always
  -- come from the same plan.
  SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
    FROM public.subscription_plans sp
   WHERE sp.id = (
     SELECT us.plan_id FROM public.user_subscriptions us
      WHERE us.user_id = p_user_id AND us.status IN ('active', 'past_due')
      ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
      LIMIT 1);

  IF v_plan_slug IS NULL THEN
    SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
      FROM public.subscription_plans sp
     WHERE sp.slug = 'free'
     LIMIT 1;
  END IF;

  v_has_plan := (v_plan_slug IS NOT NULL);

  -- WHY the three sources and not two: an override is a column of
  -- user_quotas, a plan is a subscription (or the free plan), and a user with
  -- neither falls back to the default limits of effective_user_quotas().
  IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
    v_limit_source := 'override';
  ELSIF v_has_plan THEN
    v_limit_source := 'plan';
  ELSE
    v_limit_source := 'fallback';
  END IF;

  v_is_admin := public.has_role(p_user_id, 'admin'::public.app_role);

  -- WHY both limits must be -1 for the account to be unlimited: one unlimited
  -- scope and one finite scope is a finite account, and the finite scope is
  -- the one that must refuse.
  v_unlimited := ((v_daily_limit = -1 AND v_month_limit = -1) OR v_is_admin);

  -- The timezone. An empty string is a missing value, not a zone, and a zone
  -- the validator rejects is the default, not the profile.
  SELECT preferred_timezone INTO v_raw_tz
    FROM public.profiles WHERE id = p_user_id;
  v_tz := public.post_quota_timezone(p_user_id);
  IF v_raw_tz IS NOT NULL
     AND btrim(v_raw_tz) <> ''
     AND v_tz = btrim(v_raw_tz) THEN
    v_tz_source := 'profile';
  END IF;

  -- The buckets. In creation_date mode the answer is today's: the UTC day and
  -- month of the database and the creation-date counts. In reservation mode
  -- the bucket is the local day and month of the target instant.
  IF v_mode = 'reservation' THEN
    v_day   := (COALESCE(p_at, now()) AT TIME ZONE v_tz)::date;
    v_month := date_trunc('month', COALESCE(p_at, now()) AT TIME ZONE v_tz)::date;
    v_m1    := (v_month + interval '1 month')::date;
    -- WHY the counts are inlined here and not read through post_quota_usage():
    -- that counter is VOLATILE since #731, so admission re-reads committed
    -- state after waiting for the quota row lock, but a VOLATILE call pushes
    -- a fresh snapshot, and this advisory would then mix the bucket of its
    -- own snapshot with counts of a later one. The predicates below are the
    -- bytes of post_quota_usage() of #731, with v_tz read above from the
    -- same snapshot, so every field of the answer shares one snapshot.
    -- WHY the coarse instant bounds: the exact local filter is not sargable,
    -- so the index cannot be used on reservation_at alone. The +-15h window
    -- is wider than any real UTC offset, so it never drops a row the exact
    -- filter would keep, and it lets the index do the work.
    SELECT count(*)::integer INTO v_daily_used
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
       AND p.reservation_at >= (v_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
       AND p.reservation_at <  ((v_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
       AND (p.reservation_at AT TIME ZONE v_tz)::date = v_day;

    -- WHY the month is compared as a naive local calendar value on BOTH
    -- sides: converting the midnight of the month into an instant and back
    -- shifts the month boundary for every zone east or west of UTC. The
    -- naive local month is the bucket.
    SELECT count(*)::integer INTO v_month_used
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
       AND p.reservation_at >= (v_month::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
       AND p.reservation_at <  (v_m1::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
       AND date_trunc('month', p.reservation_at AT TIME ZONE v_tz)
           = date_trunc('month', v_month::timestamp);
    v_resets_day := public.post_quota_next_local_midnight(v_tz, v_day);
    -- WHY the last day of the month and not the first of the next one: the
    -- reset is the local midnight that ENDS the month, which is the midnight
    -- after the last day of the month.
    v_resets_month := public.post_quota_next_local_midnight(
      v_tz, (v_month + interval '1 month' - interval '1 day')::date);
  ELSE
    v_day   := date_trunc('day', now())::date;
    v_month := date_trunc('month', now())::date;
    v_daily_used := public.post_quota_usage_creation_date(p_user_id, 'daily');
    v_month_used := public.post_quota_usage_creation_date(p_user_id, 'monthly');
    v_resets_day := (date_trunc('day', now()) + interval '1 day');
    v_resets_month := (date_trunc('month', now()) + interval '1 month');
  END IF;

  v_allowed := true;
  IF NOT v_unlimited THEN
    -- WHY each scope is guarded by its own limit: one unlimited scope and
    -- one finite scope is a finite account, and the finite scope is the one
    -- that must refuse.
    IF v_daily_limit IS NOT NULL AND v_daily_limit <> -1
       AND v_daily_used >= v_daily_limit THEN
      v_allowed := false;
      v_scope := 'daily';
    ELSIF v_month_limit IS NOT NULL AND v_month_limit <> -1
          AND v_month_used >= v_month_limit THEN
      v_allowed := false;
      v_scope := 'monthly';
    END IF;
  END IF;

  -- The TikTok accounts of the caller, with the cap limit and the count on the
  -- target day, so the composer can show the cap before the customer submits.
  v_cap := public.post_tiktok_daily_cap_setting();
  v_cap_limit := COALESCE((v_cap ->> 'limit')::integer, 0);

  -- WHY the usage is inlined and not read through post_tiktok_daily_usage():
  -- that counter is VOLATILE since #731 and would count under a later
  -- snapshot than the timezone, the day and the limits of this answer. The
  -- two counts below are the bytes of that function of #731, with the zone
  -- v_tz of this snapshot, and they run in BOTH modes: in creation_date mode
  -- the TikTok hint still counts the reservations of the day of the answer.
  -- WHY the alias ra and never a: the accounts of the outer query are
  -- already aliased a, and post_tiktok_retry_additions must not shadow them.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'account_id', a.id,
           'account_handle', a.platform_username,
           'limit', v_cap_limit,
           'used', (
             SELECT count(*)::integer
               FROM public.posts p
              WHERE p.user_id = p_user_id
                AND p.reservation_at IS NOT NULL
                AND p.status IS DISTINCT FROM 'failed'
                AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
                AND p.reservation_at >= (v_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
                AND p.reservation_at <  ((v_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
                AND (p.reservation_at AT TIME ZONE v_tz)::date = v_day
                AND p.tiktok_reserved_account_ids IS NOT NULL
                AND a.id = ANY (p.tiktok_reserved_account_ids)
           ) + (
             SELECT count(*)::integer
               FROM public.post_tiktok_retry_additions ra
               JOIN public.posts p ON p.id = ra.post_id
              WHERE p.user_id = p_user_id
                AND p.status IS DISTINCT FROM 'failed'
                AND (p_exclude_post_id IS NULL OR ra.post_id <> p_exclude_post_id)
                AND ra.account_id = a.id
                AND ra.reserved_at >= (v_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
                AND ra.reserved_at <  ((v_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
                AND (ra.reserved_at AT TIME ZONE v_tz)::date = v_day
           )
         ) ORDER BY a.id), '[]'::jsonb)
    INTO v_tiktok
    FROM public.social_accounts a
   WHERE a.user_id = p_user_id
     AND a.platform = 'tiktok'
     AND a.is_active;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'mode', v_mode,
    'scope', v_scope,
    'unlimited', v_unlimited,
    'plan_slug', v_plan_slug,
    'plan_name', v_plan_name,
    'limit_source', v_limit_source,
    'timezone', v_tz,
    'timezone_source', v_tz_source,
    'requested', 1,
    'daily', jsonb_build_object(
      'limit', v_daily_limit, 'used', v_daily_used,
      'day', v_day, 'resets_at', v_resets_day),
    'monthly', jsonb_build_object(
      'limit', v_month_limit, 'used', v_month_used,
      'month', to_char(v_month, 'YYYY-MM'), 'resets_at', v_resets_month),
    'tiktok', v_tiktok
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_post_quota_usage(p_user_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::public.app_role) THEN
    RAISE EXCEPTION 'admin_post_quota_usage: admin role required'
      USING ERRCODE = '42501';
  END IF;

  -- WHY the zones are MATERIALIZED: the timezone of each user is read once,
  -- up front, instead of once per scope, so the day, the month and the
  -- counts of one user cannot straddle a commit that saves a new zone. The
  -- buckets and the counts below all read the materialized zone, so every
  -- field of one row shares the snapshot of this statement.
  WITH zones AS MATERIALIZED (
    SELECT u.uid,
           public.post_quota_timezone(u.uid) AS tz
      FROM unnest(COALESCE(p_user_ids, ARRAY[]::uuid[])) AS u(uid)
  ),
  buckets AS (
    SELECT z.uid,
           z.tz,
           (now() AT TIME ZONE z.tz)::date AS local_day,
           date_trunc('month', now() AT TIME ZONE z.tz)::date AS local_month,
           (date_trunc('month', now() AT TIME ZONE z.tz) + interval '1 month')::date AS local_month_next
      FROM zones z
  )
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'user_id', b.uid,
               'daily', jsonb_build_object(
                 'used', CASE
                   WHEN b.uid IS NULL THEN 0
                   ELSE (
                     SELECT count(*)::integer
                       FROM public.posts p
                      WHERE p.user_id = b.uid
                        AND p.reservation_at IS NOT NULL
                        AND p.status IS DISTINCT FROM 'failed'
                        AND p.reservation_at >= (b.local_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
                        AND p.reservation_at <  ((b.local_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
                        AND (p.reservation_at AT TIME ZONE b.tz)::date = b.local_day
                   )
                 END
               ),
               'monthly', jsonb_build_object(
                 'used', CASE
                   WHEN b.uid IS NULL THEN 0
                   ELSE (
                     SELECT count(*)::integer
                       FROM public.posts p
                      WHERE p.user_id = b.uid
                        AND p.reservation_at IS NOT NULL
                        AND p.status IS DISTINCT FROM 'failed'
                        AND p.reservation_at >= (b.local_month::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
                        AND p.reservation_at <  (b.local_month_next::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
                        AND date_trunc('month', p.reservation_at AT TIME ZONE b.tz)
                            = date_trunc('month', b.local_month::timestamp)
                   )
                 END
               )
             )
             ORDER BY b.uid
           ),
           '[]'::jsonb
         )
    INTO v_result
    FROM buckets b;

  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
