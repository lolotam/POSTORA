-- ============================================================================
-- The quota lock refusal reaches its caller (#760).
--
-- Plan: docs/superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md
-- Evidence: docs/journeys/2026-11-01-instagram-http-fence-candidate.md
--
-- WHAT THIS MIGRATION DOES
--   It creates the two admission functions of #731 again, with the three
--   lock-refusal error codes changed: public.posts_admit_reservations() and
--   public.post_admit_retry_targets(uuid, uuid, uuid[]). It replaces the
--   BODIES of functions that already exist. It adds no table, no column, no
--   trigger and no function, and it changes no signature, no owner, no
--   search path, no privilege and no setting: CREATE OR REPLACE keeps the
--   ownership and the ACL of an existing function.
--
-- WHY
--   The #731 migration raises POST_QUOTA_LOCK_UNAVAILABLE and
--   POST_QUOTA_MODE_CHANGED with SQLSTATE 40001. PostgREST 12.2.11, the
--   version of production, retries a transaction that fails with 40001 and
--   does not return the error, so the refusal loops on the database side and
--   never reaches its caller. This migration creates the two admission
--   functions again with the three codes changed to PT409, which PostgREST
--   returns as an HTTP conflict at once.
--
-- FIDELITY
--   The messages, and everything else in both bodies, are the bytes of
--   20261219185000_post_quota_reservation_races_731.sql. The only differences
--   are the three ERRCODE lines and the three inline comments that described
--   the old code, corrected here.
--
-- WHAT IT DOES NOT DO
--   * It enables nothing. post_quota_rollout stays
--     {"mode":"creation_date","public_guard":false} and tiktok_daily_post_cap
--     stays {"enabled":false,"limit":10}; PR 3a and PR 3b remain on HOLD.
--
-- LOCKING
--   SET lock_timeout = '3s', as in #731: it bounds the wait of the apply
--   itself and is not a persistent change of any setting.
-- ============================================================================


SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.posts_admit_reservations()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode text;
  v_user record;
  v_tz   text;
  v_net  integer;
  v_used integer;
  v_used_before integer;
  v_day  date;
  v_today date;
  v_month date;
  v_daily_limit integer;
  v_month_limit integer;
  v_is_admin boolean;
  v_cap jsonb;
  v_cap_enabled boolean := false;
  v_cap_limit integer := 10;
  v_limit_source text;
  v_plan_slug text;
  v_plan_name text;
  v_ov_day integer;
  v_ov_month integer;
  v_raw_tz text;
  v_tz_source text;
  v_account uuid;
  v_handle text;
  -- Whether a bucket of this statement can grow at all, decided without a
  -- timezone and without a setting.
  v_needs_lock boolean;
  v_lock_attempt integer;
  -- Whether the quota row of THIS user was really locked. It carries the
  -- result of the lock loop out of the loop: FOUND cannot, because a FOR
  -- loop that exhausts its attempts leaves FOUND true merely for having
  -- iterated.
  v_locked boolean;
  -- The caller's lock_timeout, saved before the bounded lock waits, and the
  -- wait one attempt may take: the caller's own value when it is the shorter
  -- one, one second when it is unlimited or longer. The milliseconds come
  -- from the catalog, because current_setting returns the value WITH ITS
  -- UNIT ('150ms'); the saved string is what gets restored.
  v_saved_lock_timeout text;
  v_saved_lock_ms integer;
  v_lock_wait_ms text;
  -- The BEFORE side of the statement. It is carried as JSON so that the rest of
  -- the function reads one shape in both cases and never names a transition
  -- table that the trigger it runs under does not have.
  v_old jsonb := '[]'::jsonb;
  -- The buckets the statement touched, per user. A statement may touch more
  -- than one day, one month and one TikTok account, so the check is done for
  -- every bucket it touched, not only for today.
  v_days date[];
  v_day_deltas integer[];
  v_months date[];
  v_month_deltas integer[];
  v_accounts uuid[];
  v_account_days date[];
  v_account_deltas integer[];
  v_i integer;
  -- The index of the sibling lookup, and the net of the day and of the month
  -- a scope reads for its sibling count.
  v_j integer;
  v_day_delta integer;
  v_month_delta integer;
  -- Whether a bucket of this statement holds more than it held before it.
  v_touch boolean;
BEGIN
  -- The mode, in a statement of its own: SPI takes a fresh snapshot, so the
  -- mode this admission runs under is the mode that is committed now, not the
  -- mode that was committed when the DML statement began.
  SELECT public.post_quota_mode() INTO v_mode;

  -- Deployed inert: the legacy insert trigger keeps enforcing today's rule.
  IF v_mode <> 'reservation' THEN
    RETURN NULL;
  END IF;

  -- The BEFORE side. The INSERT trigger has no OLD table, so this statement is
  -- only ever planned and run by the UPDATE trigger; for an INSERT the side is
  -- empty and every row of the statement counts as an addition.
  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(o)), '[]'::jsonb) INTO v_old
      FROM old_rows o;
  END IF;

  FOR v_user IN
    SELECT DISTINCT u.user_id
      FROM (
        SELECT n.user_id FROM new_rows n
        UNION
        SELECT o.user_id FROM jsonb_to_recordset(v_old) AS o(user_id uuid)
      ) u
     WHERE u.user_id IS NOT NULL
     ORDER BY u.user_id
  LOOP
    -- ---------------------------------------------------------------------
    -- THE PREFILTER.
    --
    -- A row that counts now can grow a bucket in some timezone unless its
    -- BEFORE side cancels it in EVERY timezone. Three cancellations cancel in
    -- every timezone, and they are the only ones:
    --
    --   * the row the backfill has not reached yet (its rule version is still
    --     NULL): it never counted, and the exemption puts it back on the
    --     BEFORE side of the bucket it now occupies;
    --   * a row that leaves a terminal status: the same exemption, on the
    --     bucket it now occupies;
    --   * a row that counted before at the SAME instant: the two sides land in
    --     the same day and the same month whatever the zone is.
    --
    -- The TikTok scope cancels per ACCOUNT, because the exemption of a retry
    -- that leaves a terminal status covers only the accounts the row reserved
    -- before: a new destination of such a retry is a real addition.
    --
    -- The prefilter reads no setting, so a mode, a cap, a plan limit or a
    -- timezone that changes while this statement waits can never make it
    -- skip the lock.
    -- ---------------------------------------------------------------------
    SELECT (
      EXISTS (
        SELECT 1
          FROM new_rows n
         WHERE n.user_id = v_user.user_id
           AND n.reservation_at IS NOT NULL
           AND n.status IS DISTINCT FROM 'failed'
            AND NOT EXISTS (
              SELECT 1
                FROM jsonb_to_recordset(v_old)
                  AS o(id uuid, user_id uuid, reservation_at timestamptz,
                       status text, reservation_rule_version smallint)
               WHERE o.id = n.id
                 -- The BEFORE side cancels the AFTER side of THE SAME OWNER
                 -- only. A privileged reassignment moves the row to another
                 -- user: its old row must never cancel the new destination's
                 -- addition, or the destination skips the lock and its quota
                 -- is never checked.
                 AND o.user_id = n.user_id
                 AND (
                   o.reservation_rule_version IS NULL
                   OR o.status = 'failed'
                   OR (o.reservation_at = n.reservation_at
                       AND o.status IS DISTINCT FROM 'failed'
                       AND o.reservation_rule_version IS NOT NULL))))
      OR EXISTS (
        SELECT 1
          FROM new_rows n
          CROSS JOIN LATERAL unnest(COALESCE(n.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
         WHERE n.user_id = v_user.user_id
           AND n.reservation_at IS NOT NULL
           AND n.status IS DISTINCT FROM 'failed'
            AND NOT EXISTS (
              SELECT 1
                FROM jsonb_to_recordset(v_old)
                  AS o(id uuid, user_id uuid, reservation_at timestamptz,
                       status text, reservation_rule_version smallint,
                       tiktok_reserved_account_ids uuid[])
               WHERE o.id = n.id
                 -- The owner of the BEFORE side must be the owner of the
                 -- AFTER side: a reassignment to another user is a real
                 -- addition for the destination, never a cancellation.
                 AND o.user_id = n.user_id
                 AND (
                   o.reservation_rule_version IS NULL
                   OR (o.status = 'failed'
                       AND a.acct = ANY (COALESCE(o.tiktok_reserved_account_ids, ARRAY[]::uuid[])))
                   OR (o.tiktok_reserved_account_ids IS NULL
                       AND n.tiktok_reserved_account_ids IS NOT NULL
                       AND (n.status IS NULL
                            OR n.status NOT IN ('pending', 'scheduled')
                            OR public.publish_request_is_retry(n)))
                   OR (o.reservation_at = n.reservation_at
                       AND o.status IS DISTINCT FROM 'failed'
                       AND o.reservation_rule_version IS NOT NULL
                       AND a.acct = ANY (COALESCE(o.tiktok_reserved_account_ids, ARRAY[]::uuid[])))))))
      INTO v_needs_lock;

    IF NOT v_needs_lock THEN
      CONTINUE;
    END IF;

    -- ---------------------------------------------------------------------
    -- THE LOCK, in user order, BOUNDED.
    --
    -- The insert comes first on every path, so a user without a row is still
    -- serialised. The loop then proves the row is really held: an INSERT that
    -- lost to a concurrent insert leaves nothing for the SELECT to lock, and
    -- the admission would otherwise run unlocked. Each attempt is bounded by
    -- a transaction-local lock_timeout that covers the INSERT ON CONFLICT,
    -- the SELECT FOR UPDATE and the profile FOR SHARE below; only
    -- lock_not_available (55P03) is retried, three times, and the exhausted
    -- loop raises the typed PT409 instead of waiting forever or leaking the
    -- raw 55P03 of a caller's own shorter timeout. A genuine short wait is
    -- preserved: the caller's own lock_timeout is honoured when it is the
    -- shorter one, and an unlimited caller waits at most one second per
    -- attempt.
    -- PT409, not 40001: PostgREST retries a 40001 transaction and never returns it; PT409 reaches the caller as a conflict.
    --
    -- The proof is captured in v_locked, and the flag is reset for EVERY
    -- user: a FOR loop that exhausts its three attempts ends with FOUND true
    -- (true for having iterated, not for a row held), and a flag carried over
    -- from an earlier user would let this user admit without a lock.
    -- ---------------------------------------------------------------------
    v_locked := false;
    v_saved_lock_timeout := COALESCE(current_setting('lock_timeout', true), '0');
    -- The numeric milliseconds of the caller's own setting, from the catalog:
    -- current_setting would hand back a value with its unit attached.
    SELECT setting::int INTO v_saved_lock_ms
      FROM pg_catalog.pg_settings
     WHERE name = 'lock_timeout';
    v_lock_wait_ms := CASE
      WHEN COALESCE(v_saved_lock_ms, 0) BETWEEN 1 AND 1000
        THEN v_saved_lock_ms::text
      ELSE '1000'
    END;
    FOR v_lock_attempt IN 1..3 LOOP
      BEGIN
        -- The timeout is transaction-local and set inside the attempt's own
        -- subtransaction, so a caught miss rolls the SET back with the miss
        -- and the next attempt starts from the caller's setting again.
        PERFORM set_config('lock_timeout', v_lock_wait_ms, true);

        INSERT INTO public.user_quotas (user_id) VALUES (v_user.user_id)
        ON CONFLICT (user_id) DO NOTHING;
        PERFORM 1 FROM public.user_quotas WHERE user_id = v_user.user_id FOR UPDATE;
        v_locked := FOUND;
        IF v_locked THEN
          -- ---------------------------------------------------------------
          -- THE ADMISSION ZONE IS FROZEN FROM THIS LOCK ON.
          --
          -- The counters of this admission read the profile timezone again
          -- in fresh snapshots of their own, so a profile save that commits
          -- between the rule read below and a counter would make the count
          -- run in ANOTHER zone than the zone the buckets were computed
          -- with, and a full day would count as empty. The share lock
          -- serialises that save: a profile writer blocks here until this
          -- transaction ends, so the zone this statement reads after the
          -- lock is the zone every count and every error detail of this
          -- statement uses. A missing profile is a fallback to the default
          -- zone and locks nothing. The order is the quota row first and
          -- the profile second; no writer of the profile takes a quota row
          -- first, so the order cannot deadlock.
          -- ---------------------------------------------------------------
          PERFORM 1 FROM public.profiles WHERE id = v_user.user_id FOR SHARE;
        END IF;
      EXCEPTION
        WHEN lock_not_available THEN
          v_locked := false;
      END;
      EXIT WHEN v_locked;
    END LOOP;

    IF NOT v_locked THEN
      RAISE EXCEPTION 'POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.'
        USING ERRCODE = 'PT409';
    END IF;

    -- Restore the caller's setting on the exit that keeps running. The other
    -- exits raise, and an aborted transaction discards a transaction-local
    -- SET, so no exit can leave the capped timeout behind.
    PERFORM set_config('lock_timeout', v_saved_lock_timeout, true);

    -- ---------------------------------------------------------------------
    -- THE RULE THAT IS IN FORCE NOW.
    --
    -- The mode, the cap, the timezone and the admin role are re-read in one
    -- statement of their own, so each takes the fresh snapshot the lock was
    -- granted on. The plan limits are read the same way.
    --
    -- The refresh sees what was committed before this read. The profile row
    -- is share-locked (above), so the timezone cannot change again until
    -- this transaction ends; a writer of app_settings takes no lock this
    -- statement holds, so a mode or a cap committed after this read is
    -- still not seen — the refresh removes the window in which a statement
    -- that began before a committed change kept enforcing the old rule, not
    -- the window after its own read.
    -- ---------------------------------------------------------------------
    SELECT public.post_quota_mode(),
           public.post_tiktok_daily_cap_setting(),
           public.post_quota_timezone(v_user.user_id),
           public.has_role(v_user.user_id, 'admin'::public.app_role)
      INTO v_mode, v_cap, v_tz, v_is_admin;

    -- The mode was switched off while this statement waited: refuse the
    -- whole statement atomically instead of returning. Returning here would
    -- admit the rows of this statement WITHOUT ANY CHECK: the rows are
    -- already written (this is an AFTER trigger), the admission began under
    -- reservation mode, and the legacy trigger of the new mode enforces the
    -- creation date only, so a reserved post would slip through uncounted.
    -- The typed conflict is final for this statement: the database performs
    -- no automatic retry of it, and the caller decides whether to write
    -- again. A statement the caller writes again enters through the mode
    -- gate above, under the new mode, where the legacy checks decide.
    -- Everything this statement wrote is rolled back with the error, so the
    -- refusal is atomic.
    IF v_mode <> 'reservation' THEN
      RAISE EXCEPTION 'POST_QUOTA_MODE_CHANGED: the rollout mode changed while the admission waited for the quota row; retry the statement under the new mode.'
        USING ERRCODE = 'PT409';
    END IF;

    v_cap_enabled := COALESCE((v_cap ->> 'enabled')::boolean, false);
    v_cap_limit := COALESCE((v_cap ->> 'limit')::integer, 10);

    SELECT e.max_posts_per_day, e.max_posts_per_month
      INTO v_daily_limit, v_month_limit
      FROM public.effective_user_quotas(v_user.user_id) e;

    -- ---------------------------------------------------------------------
    -- THE NET CHANGE PER BUCKET, computed ONCE, from the refreshed timezone.
    --
    -- A row that leaves a terminal status is treated as having counted before
    -- (section 4.3, decision 6): it re-occupies its stored reservation and is
    -- not checked again.
    --
    -- The delta is computed over EVERY bucket the statement touched, not only
    -- over today: a bulk reschedule that moves ten posts onto one future day
    -- must be checked against that day, and a move from one month to another
    -- must be checked against the new month.
    -- ---------------------------------------------------------------------
    -- The daily buckets: every distinct local day this statement touched.
    --
    -- Every delta is kept, a net of zero and a net below zero included: the
    -- sibling scopes of §4.9 read the net of a day and of a month to report
    -- the count that was reserved BEFORE this statement. The buckets whose net
    -- is not an increase are skipped by the checks below.
    SELECT array_agg(d.day ORDER BY d.day),
           array_agg(d.delta ORDER BY d.day)
      INTO v_days, v_day_deltas
      FROM (
        SELECT b.day, SUM(b.delta)::integer AS delta
          FROM (
            -- The rows of this user that count on a local day, after the
            -- statement.
            SELECT (n.reservation_at AT TIME ZONE v_tz)::date AS day, 1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            -- The rows of this user that counted on a local day before the
            -- statement. A prior row that was 'failed' never counted, and a
            -- row the backfill has not reached yet (its rule version is still
            -- NULL) never counted either, so neither is subtracted here: the
            -- exemptions below put the row back on the BEFORE side of the
            -- bucket it occupies.
            SELECT (o.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            -- The exemptions. A row that leaves a terminal status, or a row
            -- the backfill has not reached yet, counts as having occupied the
            -- bucket it now occupies before the statement, so its net is
            -- zero and it is never checked.
            --
            -- The BEFORE row is matched BY OWNER TOO: the exemption belongs
            -- to the owner the row counted for. A privileged reassignment
            -- that moves a FAILED row to another user must not exempt the
            -- destination's addition — the row never counted for the
            -- destination, so the new day is a real growth and is checked
            -- against the destination's quota.
            SELECT (n.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, user_id uuid, status text,
                         reservation_rule_version smallint)
                  WHERE o2.id = n.id
                    AND o2.user_id = n.user_id
                    AND (o2.status = 'failed'
                         OR o2.reservation_rule_version IS NULL))
          ) b
         GROUP BY b.day
      ) d;

    -- The monthly buckets: every distinct local month this statement
    -- touched. The month is the naive local calendar month, the same value
    -- the counting function of §4.6 compares. Every delta is kept, for the
    -- same reason as the daily buckets above.
    SELECT array_agg(d.mon ORDER BY d.mon),
           array_agg(d.delta ORDER BY d.mon)
      INTO v_months, v_month_deltas
      FROM (
        SELECT b.mon, SUM(b.delta)::integer AS delta
          FROM (
            SELECT date_trunc('month', n.reservation_at AT TIME ZONE v_tz)::date AS mon, 1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            SELECT date_trunc('month', o.reservation_at AT TIME ZONE v_tz)::date AS mon, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            -- The same exemption, scoped BY OWNER, for the same reason as
            -- the daily buckets above.
            SELECT date_trunc('month', n.reservation_at AT TIME ZONE v_tz)::date AS mon, -1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, user_id uuid, status text,
                         reservation_rule_version smallint)
                  WHERE o2.id = n.id
                    AND o2.user_id = n.user_id
                    AND (o2.status = 'failed'
                         OR o2.reservation_rule_version IS NULL))
          ) b
         GROUP BY b.mon
      ) d;

    -- The TikTok buckets: every distinct (account, local day) this statement
    -- touched. A row counts for every account it reserves, so a row with two
    -- reserved accounts counts twice, once for each.
    SELECT array_agg(d.acct ORDER BY d.acct, d.day),
           array_agg(d.day ORDER BY d.acct, d.day),
           array_agg(d.delta ORDER BY d.acct, d.day)
      INTO v_accounts, v_account_days, v_account_deltas
      FROM (
        SELECT b.acct, b.day, SUM(b.delta)::integer AS delta
          FROM (
            SELECT a.acct, (n.reservation_at AT TIME ZONE v_tz)::date AS day, 1 AS delta
              FROM new_rows n
              CROSS JOIN LATERAL unnest(COALESCE(n.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            SELECT a.acct, (o.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
              CROSS JOIN LATERAL unnest(COALESCE(o.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            -- The exemptions of §4.8, on the TikTok scope. A retry that
            -- leaves a terminal status re-occupies its ORIGINAL accounts, so
            -- only the accounts it reserved before are exempted: a new
            -- destination of a retry is a real addition and is checked.
            --
            -- An unproven settlement (the targets of the row were NULL and
            -- are written by the server) is a bookkeeping write, not a new
            -- reservation, so it adds nothing.
            SELECT a.acct, (n.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM new_rows n
              CROSS JOIN LATERAL unnest(COALESCE(n.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, user_id uuid, status text,
                         reservation_rule_version smallint,
                         tiktok_reserved_account_ids uuid[])
                   WHERE o2.id = n.id
                     -- The exemption belongs to the owner the row counted
                     -- for: a failed row moved to ANOTHER user is a real
                     -- addition for the destination, never its own
                     -- re-occupation.
                     AND o2.user_id = n.user_id
                     AND (
                       -- A retry that leaves a terminal status: only the
                       -- accounts it reserved before are exempted.
                       (o2.status = 'failed'
                        AND a.acct = ANY (COALESCE(o2.tiktok_reserved_account_ids, ARRAY[]::uuid[])))
                      -- An unproven settlement: the targets are written by the
                      -- server on a row that is not pending or scheduled, or
                      -- on a queued retry.
                      OR (o2.tiktok_reserved_account_ids IS NULL
                          AND n.tiktok_reserved_account_ids IS NOT NULL
                          AND (n.status IS NULL
                               OR n.status NOT IN ('pending', 'scheduled')
                               OR public.publish_request_is_retry(n)))
                      -- A row the backfill has not reached yet never counted
                      -- for any account, so it is put back on the BEFORE side
                      -- of every account it names, exactly as the daily and
                      -- the monthly scopes do.
                      OR o2.reservation_rule_version IS NULL
                    ))
          ) b
         GROUP BY b.acct, b.day
      ) d
     WHERE d.delta > 0;

    -- ---------------------------------------------------------------------
    -- The enforced growth of this statement, under the rule that is in force.
    --
    -- A bucket that did not grow is not checked, and a statement that grew no
    -- bucket writes nothing: it keeps the lock it took and refuses nothing.
    -- ---------------------------------------------------------------------
    v_touch := false;

    FOR v_i IN 1..coalesce(array_length(v_day_deltas, 1), 0) LOOP
      IF v_day_deltas[v_i] > 0 THEN
        v_touch := true;
        EXIT;
      END IF;
    END LOOP;

    IF NOT v_touch THEN
      FOR v_i IN 1..coalesce(array_length(v_month_deltas, 1), 0) LOOP
        IF v_month_deltas[v_i] > 0 THEN
          v_touch := true;
          EXIT;
        END IF;
      END LOOP;
    END IF;

    IF NOT v_touch AND v_cap_enabled AND v_accounts IS NOT NULL THEN
      v_touch := true;
    END IF;

    IF NOT v_touch THEN
      CONTINUE;
    END IF;

    -- The plan name and the source of the limit, for the message.
    SELECT uq.max_posts_per_day, uq.max_posts_per_month
      INTO v_ov_day, v_ov_month
      FROM public.user_quotas uq
     WHERE uq.user_id = v_user.user_id;

    SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
      FROM public.subscription_plans sp
     WHERE sp.id = (
       SELECT us.plan_id FROM public.user_subscriptions us
        WHERE us.user_id = v_user.user_id AND us.status IN ('active', 'past_due')
        ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
        LIMIT 1);

    IF v_plan_slug IS NULL THEN
      SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
        FROM public.subscription_plans sp
       WHERE sp.slug = 'free'
       LIMIT 1;
    END IF;

    IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
      v_limit_source := 'override';
    ELSIF v_plan_slug IS NOT NULL THEN
      v_limit_source := 'plan';
    ELSE
      v_limit_source := 'fallback';
    END IF;

    SELECT preferred_timezone INTO v_raw_tz
      FROM public.profiles WHERE id = v_user.user_id;
    IF v_raw_tz IS NOT NULL
       AND btrim(v_raw_tz) <> ''
       AND v_tz = btrim(v_raw_tz) THEN
      v_tz_source := 'profile';
    ELSE
      v_tz_source := 'default';
    END IF;

    -- The local day of this statement, for the scopes the statement did not
    -- touch (the daily scope inside a monthly refusal, for instance).
    v_today := (now() AT TIME ZONE v_tz)::date;

    -- The daily buckets, in day order.
    IF v_days IS NOT NULL AND NOT v_is_admin
       AND v_daily_limit IS NOT NULL AND v_daily_limit <> -1 THEN
      FOR v_i IN 1..coalesce(array_length(v_days, 1), 0) LOOP
        v_day := v_days[v_i];
        v_net := v_day_deltas[v_i];

        -- A bucket that did not grow is not checked.
        IF v_net <= 0 THEN
          CONTINUE;
        END IF;

        -- The net of the month of this day, for the monthly sibling count
        -- of §4.9: the count of the month before this statement.
        v_month_delta := 0;
        FOR v_j IN 1..coalesce(array_length(v_months, 1), 0) LOOP
          IF v_months[v_j] = date_trunc('month', v_day)::date THEN
            v_month_delta := v_month_deltas[v_j];
          END IF;
        END LOOP;

        -- The count, in a statement of its own: the counter is VOLATILE, so
        -- it reads the bucket as it stands now, after the lock was granted.
        SELECT public.post_quota_usage(v_user.user_id, v_day, 'daily') INTO v_used;
        v_used_before := v_used - v_net;

        IF v_used > v_daily_limit THEN
          RAISE EXCEPTION 'POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached: your % allows % posts per day and % are already reserved for % (%). Choose another day or upgrade your plan.',
            CASE WHEN v_limit_source = 'override' THEN 'account'
                 ELSE COALESCE(v_plan_name, 'current') || ' plan' END,
            v_daily_limit, v_used_before, v_day, v_tz
            USING ERRCODE = '23514',
                  DETAIL = jsonb_build_object(
                    'allowed', false, 'mode', v_mode, 'scope', 'daily',
                    'unlimited', false,
                    'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                    'limit_source', v_limit_source,
                    'timezone', v_tz, 'timezone_source', v_tz_source,
                    'requested', v_net,
                    'daily', jsonb_build_object(
                      'limit', v_daily_limit, 'used', v_used_before,
                      'day', v_day,
                      'resets_at', public.post_quota_next_local_midnight(v_tz, v_day)),
                    'monthly', jsonb_build_object(
                      'limit', v_month_limit,
                      'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'monthly') - v_month_delta),
                      'month', to_char(v_day, 'YYYY-MM'),
                      'resets_at', public.post_quota_next_local_midnight(
                        v_tz, (date_trunc('month', v_day)::date + interval '1 month' - interval '1 day')::date)),
                    'tiktok', '[]'::jsonb);
        END IF;
      END LOOP;
    END IF;

    -- The monthly buckets, in month order.
    IF v_months IS NOT NULL AND NOT v_is_admin
       AND v_month_limit IS NOT NULL AND v_month_limit <> -1 THEN
      FOR v_i IN 1..coalesce(array_length(v_months, 1), 0) LOOP
        v_month := v_months[v_i];
        v_net := v_month_deltas[v_i];

        -- A bucket that did not grow is not checked.
        IF v_net <= 0 THEN
          CONTINUE;
        END IF;

        -- The net of today, for the daily sibling count of §4.9: the count
        -- of today before this statement.
        v_day_delta := 0;
        FOR v_j IN 1..coalesce(array_length(v_days, 1), 0) LOOP
          IF v_days[v_j] = v_today THEN
            v_day_delta := v_day_deltas[v_j];
          END IF;
        END LOOP;

        SELECT public.post_quota_usage(v_user.user_id, v_month, 'monthly') INTO v_used;
        v_used_before := v_used - v_net;

        IF v_used > v_month_limit THEN
          RAISE EXCEPTION 'POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached: your % allows % posts per month and % are already reserved for % (%). Choose another month or upgrade your plan.',
            CASE WHEN v_limit_source = 'override' THEN 'account'
                 ELSE COALESCE(v_plan_name, 'current') || ' plan' END,
            v_month_limit, v_used_before, to_char(v_month, 'YYYY-MM'), v_tz
            USING ERRCODE = '23514',
                  DETAIL = jsonb_build_object(
                    'allowed', false, 'mode', v_mode, 'scope', 'monthly',
                    'unlimited', false,
                    'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                    'limit_source', v_limit_source,
                    'timezone', v_tz, 'timezone_source', v_tz_source,
                    'requested', v_net,
                    'daily', jsonb_build_object(
                      'limit', v_daily_limit,
                      'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_today, 'daily') - v_day_delta),
                      'day', v_today,
                      'resets_at', public.post_quota_next_local_midnight(v_tz, v_today)),
                    'monthly', jsonb_build_object(
                      'limit', v_month_limit, 'used', v_used_before,
                      'month', to_char(v_month, 'YYYY-MM'),
                      'resets_at', public.post_quota_next_local_midnight(
                        v_tz, (v_month + interval '1 month' - interval '1 day')::date)),
                    'tiktok', '[]'::jsonb);
        END IF;
      END LOOP;
    END IF;

    -- The TikTok buckets, in (day, account) order. The cap is enforced for
    -- every plan and every admin (decision 10).
    IF v_cap_enabled AND v_accounts IS NOT NULL THEN
      FOR v_i IN 1..coalesce(array_length(v_accounts, 1), 0) LOOP
        v_account := v_accounts[v_i];
        v_day := v_account_days[v_i];
        v_net := v_account_deltas[v_i];

        -- A bucket that did not grow is not checked.
        IF v_net <= 0 THEN
          CONTINUE;
        END IF;

        -- The net of this day and of its month, for the daily and the
        -- monthly sibling counts of §4.9: the counts before this statement.
        v_day_delta := 0;
        FOR v_j IN 1..coalesce(array_length(v_days, 1), 0) LOOP
          IF v_days[v_j] = v_day THEN
            v_day_delta := v_day_deltas[v_j];
          END IF;
        END LOOP;

        v_month_delta := 0;
        FOR v_j IN 1..coalesce(array_length(v_months, 1), 0) LOOP
          IF v_months[v_j] = date_trunc('month', v_day)::date THEN
            v_month_delta := v_month_deltas[v_j];
          END IF;
        END LOOP;

        SELECT public.post_tiktok_daily_usage(v_user.user_id, v_account, v_day) INTO v_used;
        v_used_before := v_used - v_net;

        IF v_used > v_cap_limit THEN
          SELECT platform_username INTO v_handle
            FROM public.social_accounts WHERE id = v_account;

          RAISE EXCEPTION 'TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @% can take % posts per day and % are already reserved for % (%). Choose another day or another TikTok account.',
            COALESCE(v_handle, 'account'), v_cap_limit, v_used_before, v_day, v_tz
            USING ERRCODE = '23514',
                  DETAIL = jsonb_build_object(
                    'allowed', false, 'mode', v_mode, 'scope', 'tiktok_daily',
                    'unlimited', false,
                    'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                    'limit_source', v_limit_source,
                    'timezone', v_tz, 'timezone_source', v_tz_source,
                    'requested', v_net,
                    'account_id', v_account,
                    'account_handle', v_handle,
                    'limit', v_cap_limit, 'used', v_used_before,
                    'day', v_day,
                    'resets_at', public.post_quota_next_local_midnight(v_tz, v_day),
                    'daily', jsonb_build_object(
                      'limit', v_daily_limit,
                      'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'daily') - v_day_delta),
                      'day', v_day,
                      'resets_at', public.post_quota_next_local_midnight(v_tz, v_day)),
                    'monthly', jsonb_build_object(
                      'limit', v_month_limit,
                      'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'monthly') - v_month_delta),
                      'month', to_char(v_day, 'YYYY-MM'),
                      'resets_at', public.post_quota_next_local_midnight(
                        v_tz, (date_trunc('month', v_day)::date + interval '1 month' - interval '1 day')::date)),
                    'tiktok', jsonb_build_array(jsonb_build_object(
                      'account_id', v_account,
                      'account_handle', v_handle,
                      'limit', v_cap_limit, 'used', v_used_before,
                      'day', v_day)));
        END IF;
      END LOOP;
    END IF;

    -- The lock row is written on every admission that passed a check. Under
    -- REPEATABLE READ or SERIALIZABLE the snapshot cannot be refreshed, so a
    -- transaction that waited on the row fails with a serialization error
    -- instead of admitting on stale data.
    UPDATE public.user_quotas SET updated_at = now() WHERE user_id = v_user.user_id;
  END LOOP;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(
  p_post_id     uuid,
  p_user_id     uuid,
  p_account_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_mode text;
  v_cap  jsonb;
  v_cap_enabled boolean := false;
  v_tz   text;
  v_day  date;
  v_limit integer := 10;
  v_used  integer;
  v_new   uuid[];
  v_candidates uuid[];
  v_stored uuid[];
  v_acct  uuid;
  v_handle text;
  v_raw_tz text;
  v_tz_source text := 'default';
  v_plan_slug text;
  v_plan_name text;
  v_limit_source text := 'fallback';
  v_ov_day integer;
  v_ov_month integer;
  v_lock_attempt integer;
  -- Whether the quota row of the user was really locked. It carries the
  -- result of the lock loop out of the loop: FOUND cannot, because a FOR
  -- loop that exhausts its attempts leaves FOUND true merely for having
  -- iterated.
  v_locked boolean;
  -- The caller's lock_timeout, saved before the bounded lock waits, and the
  -- wait one attempt may take: the caller's own value when it is the shorter
  -- one, one second when it is unlimited or longer. The milliseconds come
  -- from the catalog, because current_setting returns the value WITH ITS
  -- UNIT ('150ms'); the saved string is what gets restored.
  v_saved_lock_timeout text;
  v_saved_lock_ms integer;
  v_lock_wait_ms text;
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
    FOR UPDATE;

  -- EVERY REFUSAL IS WRITTEN DOWN (AGENTS.md rule 4): a refusal that returns
  -- without a log row is an afternoon of blind debugging. The row carries the
  -- post, the reason and nothing that could identify a person or a secret.
  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'post_admit_retry_targets',
      'post',
      'warn',
      'Retry target admission refused: not_found',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  IF p_account_ids IS NULL OR cardinality(p_account_ids) = 0 THEN
    RETURN jsonb_build_object('status', 'accepted');
  END IF;

  -- -------------------------------------------------------------------------
  -- THE PRE-CLASSIFICATION OF AN UNCLASSIFIED ROW
  --
  -- A row the backfill has not reached yet (reservation_rule_version IS NULL)
  -- has no frozen TikTok targets: the column is NULL, and the evidence that
  -- would prove them (the failed platform_posts rows) is still on the table.
  --
  -- WHY it happens here: the admission below reads the stored targets to tell
  -- an ORIGINAL destination from a NEW one, and request_post_retry deletes the
  -- failed platform_posts rows right after this call. An unclassified row
  -- would therefore be read as "no original destination" and charged as an
  -- addition, and its evidence would be gone before anything could recover it.
  --
  -- The touch is the one of the backfill: the compute trigger classifies the
  -- row from the evidence that is still there, and the row is classified
  -- BEFORE anything is read from it and BEFORE anything is deleted.
  -- -------------------------------------------------------------------------
  IF v_post.reservation_rule_version IS NULL THEN
    UPDATE public.posts
       SET reservation_rule_version = NULL
     WHERE id = p_post_id
       AND user_id = p_user_id
    RETURNING * INTO v_post;
  END IF;

  -- The mode and the timezone, in a statement of their own: a fresh snapshot,
  -- so a cutover that was committed while the caller waited for the posts row
  -- is seen here.
  SELECT public.post_quota_mode(), public.post_quota_timezone(p_user_id)
    INTO v_mode, v_tz;

  v_stored := COALESCE(v_post.tiktok_reserved_account_ids, ARRAY[]::uuid[]);

  -- THE CONSERVATIVE CANDIDATES.
  --
  -- The same predicates the write uses -- the account belongs to the user, it
  -- is a TikTok account, it is not an original destination, and it is not an
  -- existing addition whose attempt already published -- with the
  -- timezone-dependent half of the addition exemption left out. The set is a
  -- superset of the additions that can be written, so an EMPTY candidate set
  -- proves that no enforced addition can be written and the quota row is not
  -- locked at all.
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[]) INTO v_candidates
    FROM public.social_accounts a
   WHERE a.id = ANY (p_account_ids)
     AND a.user_id = p_user_id
     AND a.platform = 'tiktok'
     AND NOT (a.id = ANY (v_stored))
     AND NOT (
       v_post.status IS DISTINCT FROM 'failed'
       AND EXISTS (
         SELECT 1 FROM public.post_tiktok_retry_additions x
          WHERE x.post_id = p_post_id AND x.account_id = a.id
            AND EXISTS (
              SELECT 1 FROM public.platform_posts pp
               WHERE pp.post_id = p_post_id
                 AND pp.social_account_id = a.id
                 AND pp.status = 'success')));

  IF v_mode = 'reservation' AND cardinality(v_candidates) > 0 THEN
    -- The lock: the same order and the same bounds as §4.5, the post row
    -- first and then the quota row of the user. Each attempt is bounded by a
    -- transaction-local lock_timeout that covers the INSERT ON CONFLICT, the
    -- SELECT FOR UPDATE and the profile FOR SHARE below; only
    -- lock_not_available (55P03) is retried, three times, and the exhausted
    -- loop raises the typed PT409 instead of waiting forever or leaking the
    -- raw 55P03 of a caller's own shorter timeout. The proof is captured in
    -- v_locked: a FOR loop that exhausts its three attempts ends with FOUND
    -- true (true for having iterated, not for a row held), so the check
    -- below would otherwise pass on every miss.
    -- PT409, not 40001: PostgREST retries a 40001 transaction and never returns it; PT409 reaches the caller as a conflict.
    v_locked := false;
    v_saved_lock_timeout := COALESCE(current_setting('lock_timeout', true), '0');
    -- The numeric milliseconds of the caller's own setting, from the catalog:
    -- current_setting would hand back a value with its unit attached.
    SELECT setting::int INTO v_saved_lock_ms
      FROM pg_catalog.pg_settings
     WHERE name = 'lock_timeout';
    v_lock_wait_ms := CASE
      WHEN COALESCE(v_saved_lock_ms, 0) BETWEEN 1 AND 1000
        THEN v_saved_lock_ms::text
      ELSE '1000'
    END;
    FOR v_lock_attempt IN 1..3 LOOP
      BEGIN
        -- Transaction-local, inside the attempt's subtransaction: a caught
        -- miss rolls the SET back with the miss.
        PERFORM set_config('lock_timeout', v_lock_wait_ms, true);

        INSERT INTO public.user_quotas (user_id) VALUES (p_user_id)
        ON CONFLICT (user_id) DO NOTHING;
        PERFORM 1 FROM public.user_quotas WHERE user_id = p_user_id FOR UPDATE;
        v_locked := FOUND;
        IF v_locked THEN
          -- THE ADMISSION ZONE IS FROZEN FROM THIS LOCK ON, for the same
          -- reason as §4.5: the counter of the cap check reads the profile
          -- timezone again in a fresh snapshot, and the share lock keeps a
          -- concurrent profile save from committing a new zone between this
          -- read and that count. A missing profile is a fallback to the
          -- default zone and locks nothing. The quota row is taken first
          -- and the profile second, the same order as §4.5.
          PERFORM 1 FROM public.profiles WHERE id = p_user_id FOR SHARE;
        END IF;
      EXCEPTION
        WHEN lock_not_available THEN
          v_locked := false;
      END;
      EXIT WHEN v_locked;
    END LOOP;

    IF NOT v_locked THEN
      RAISE EXCEPTION 'POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.'
        USING ERRCODE = 'PT409';
    END IF;

    -- Restore the caller's setting on the exit that keeps running. The
    -- refusal exits below raise, and an aborted transaction discards a
    -- transaction-local SET.
    PERFORM set_config('lock_timeout', v_saved_lock_timeout, true);

    -- The rule that is in force now: a cap that was switched on or off while
    -- this caller waited for the quota row is the cap this retry is judged by.
    SELECT public.post_quota_mode(),
           public.post_tiktok_daily_cap_setting(),
           public.post_quota_timezone(p_user_id)
      INTO v_mode, v_cap, v_tz;

    v_cap_enabled := COALESCE((v_cap ->> 'enabled')::boolean, false);
    v_limit := COALESCE((v_cap ->> 'limit')::integer, 10);
  END IF;

  v_day := (now() AT TIME ZONE v_tz)::date;

  -- THE AUTHORITATIVE NEW DESTINATIONS: a TikTok target that is not an
  -- original one. This is the set that is checked and the set that is written.
  --
  -- WHY an existing addition is NOT automatically exempt: the exemption of
  -- §4.8 covers an addition whose attempt is still live on THIS day. An
  -- addition on a post that has since failed was released with the failed
  -- post, so the account is checked again, and an addition of an earlier day
  -- is not an addition of today.
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[]) INTO v_new
    FROM public.social_accounts a
   WHERE a.id = ANY (p_account_ids)
     AND a.user_id = p_user_id
     AND a.platform = 'tiktok'
     AND NOT (a.id = ANY (v_stored))
     AND NOT (
       v_post.status IS DISTINCT FROM 'failed'
       AND EXISTS (
         SELECT 1 FROM public.post_tiktok_retry_additions x
          WHERE x.post_id = p_post_id AND x.account_id = a.id
            AND (
              (x.reserved_at AT TIME ZONE v_tz)::date = v_day
              OR EXISTS (
                SELECT 1 FROM public.platform_posts pp
                 WHERE pp.post_id = p_post_id
                   AND pp.social_account_id = a.id
                   AND pp.status = 'success'))));

  -- WHY the additions are recorded in BOTH modes: §4.8 line 325 requires the
  -- record in both modes, and the dispatch allowlist of the claim reads it.
  -- The cap is checked only in reservation mode and only when it is on, but
  -- the record is written either way.
  --
  -- WHY the record is written only after the cap has passed: a refused
  -- addition never became a reservation, so writing it would charge the
  -- account for a destination the retry did not get.
  IF v_mode = 'reservation' AND v_cap_enabled AND cardinality(v_new) > 0 THEN
    -- The source of the limit, for the answer of §4.8.
    SELECT uq.max_posts_per_day, uq.max_posts_per_month
      INTO v_ov_day, v_ov_month
      FROM public.user_quotas uq
     WHERE uq.user_id = p_user_id;

    -- EVERY new destination is checked: the cap is a cap on the account, so a
    -- second full account in the same statement is refused as well.
    FOREACH v_acct IN ARRAY v_new LOOP
      -- The usage is a scalar: the function returns the number, it is not a set
      -- of rows, so it is read into a variable and not counted. It is read in
      -- a statement of its own, so the count is the count of the moment the
      -- lock was granted.
      SELECT public.post_tiktok_daily_usage(p_user_id, v_acct, v_day) INTO v_used;

      IF v_used >= v_limit THEN
        SELECT platform_username INTO v_handle
          FROM public.social_accounts WHERE id = v_acct;

        SELECT preferred_timezone INTO v_raw_tz
          FROM public.profiles WHERE id = p_user_id;
        IF v_raw_tz IS NOT NULL AND btrim(v_raw_tz) <> '' AND v_tz = btrim(v_raw_tz) THEN
          v_tz_source := 'profile';
        END IF;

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

        IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
          v_limit_source := 'override';
        ELSIF v_plan_slug IS NOT NULL THEN
          v_limit_source := 'plan';
        ELSE
          v_limit_source := 'fallback';
        END IF;

        -- The refusal is written down before it is answered: the account that
        -- hit the cap and the day it hit it are what the operator needs.
        INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
        VALUES (
          'post_admit_retry_targets',
          'post',
          'warn',
          'Retry target admission refused: tiktok_daily_cap',
          COALESCE(v_post.user_id, p_user_id),
          jsonb_strip_nulls(jsonb_build_object(
            'post_id', p_post_id,
            'reason', 'tiktok_daily_cap',
            'account_id', v_acct,
            'day', v_day,
            'limit', v_limit,
            'used', v_used
          ))
        );

        RETURN jsonb_build_object(
          'status', 'refused',
          'reason', 'tiktok_daily_cap',
          'quota', jsonb_build_object(
            'allowed', false, 'mode', v_mode, 'scope', 'tiktok_daily',
            'unlimited', false, 'limit_source', v_limit_source,
            'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
            'timezone', v_tz, 'timezone_source', v_tz_source,
            'requested', 1,
            'account_id', v_acct,
            'account_handle', v_handle,
            'limit', v_limit, 'used', v_used,
            'day', v_day,
            'resets_at', public.post_quota_next_local_midnight(v_tz, v_day),
            'tiktok', jsonb_build_array(jsonb_build_object(
              'account_id', v_acct,
              'account_handle', v_handle,
              'limit', v_limit, 'used', v_used, 'day', v_day))));
      END IF;
    END LOOP;

    -- The serialization bump of §4.5: the quota row was read under its lock.
    -- The bump belongs to an ENFORCED admission, so it happens only where the
    -- quota row was really locked AND the cap was really checked: a retry in
    -- the inert mode, a retry without a new TikTok destination and a retry
    -- whose destinations are all original ones never lock the quota row and
    -- never write it.
    UPDATE public.user_quotas SET updated_at = now() WHERE user_id = p_user_id;
  END IF;

  -- THE RELEASED ADDITIONS OF A FAILED POST (§4.8).
  --
  -- WHY HERE: after the cap check, so a refused retry changes nothing, and
  -- before the additions below, so the row of a destination that IS being
  -- retried is never deleted and re-inserted with a fresh stamp.
  --
  -- WHAT IT DOES: an addition of a failed post was released with the failed
  -- post. A retry that does not select that destination again must not leave
  -- the addition behind: the row would go on counting the destination against
  -- the daily cap, and the claim would go on allowing it.
  --
  -- WHY THE SUCCESSFUL DESTINATION IS KEPT: a destination that was published,
  -- or whose outcome is uncertain, may already hold a publication. Its
  -- addition is not a reservation any more, it is the evidence of that
  -- publication, and the retry is not allowed to spend the day of that
  -- publication twice.
  IF v_post.status = 'failed' THEN
    DELETE FROM public.post_tiktok_retry_additions a
     WHERE a.post_id = p_post_id
       AND NOT (a.account_id = ANY (COALESCE(v_new, ARRAY[]::uuid[])))
       AND NOT EXISTS (
         SELECT 1 FROM public.platform_posts pp
          WHERE pp.post_id = p_post_id
            AND pp.social_account_id = a.account_id
            AND (pp.status = 'success'
                 OR pp.response_data ->> 'publish_outcome' = 'uncertain')
       );
  END IF;

  IF cardinality(v_new) > 0 THEN
    INSERT INTO public.post_tiktok_retry_additions (post_id, account_id, reserved_at)
    SELECT p_post_id, acct, now()
      FROM unnest(v_new) AS acct
    ON CONFLICT (post_id, account_id) DO UPDATE SET reserved_at = EXCLUDED.reserved_at;
  END IF;

  RETURN jsonb_build_object('status', 'accepted');
END;
$$;

NOTIFY pgrst, 'reload schema';
