-- ============================================================================
-- scripts/ops/revert-instagram-capability-bootstrap.sql
--
-- Undo ONE Instagram capability bootstrap install, for ONE social account.
--
-- WHAT THIS IS
--   The `analytics-legacy-bootstrap` worker installs five things together: a
--   `facebook_user_credential_bindings` row, a `facebook_user_credentials`
--   row, an `instagram_account_capabilities` row, a connection fence and an
--   `analytics_legacy_bootstrap_jobs` row (plus a receipt and audit rows).
--   Deleting only the capability row would leave a protected account that
--   the refresh path refuses. This script removes the install as a whole.
--
--   It is an operator script, not a migration: it runs for one named
--   account, only when a revert has been decided, and it leaves no schema
--   behind. The implementation lives in a session-local (pg_temp) function,
--   so nothing survives the psql session that ran it.
--
-- INPUTS (three, and each answers a different question)
--   revert_social_account_id  the Instagram social_account_id to revert
--   revert_install_receipt_id the receipt id of the install that is to be
--                              undone. The owner approved this receipt id on
--                              the owner card, and the run recorded it for
--                              every install. It says WHICH install this is:
--                              a run start time does not, because a second
--                              install of the same account produces the same
--                              timestamps and the same capability generation.
--   revert_run_started_at     the instant the run that committed the settings
--                              started. It says WHETHER A ROW PRE-DATED THE
--                              RUN: the install writes its rows with the
--                              transaction timestamp of the commit, which is
--                              earlier than the receipt's `installed_at`, so
--                              the receipt's timestamp is not that anchor.
--
-- USAGE
--   psql "$DATABASE_URL" \
--     -v revert_social_account_id='<uuid>' \
--     -v revert_install_receipt_id='<uuid>' \
--     -v revert_run_started_at='<iso-8601 timestamp>' \
--     -f scripts/ops/revert-instagram-capability-bootstrap.sql
--
-- WHO MAY RUN IT
--   The role that owns the migrations.
--   `meta_account_refresh_lock_scope` is SECURITY INVOKER and granted only to
--   that role, so any other role is refused by PostgreSQL before a single
--   row is read. The audit insert of step 5 needs the same role: it is
--   SECURITY INVOKER as well.
--
-- WHAT IT DOES, IN ONE TRANSACTION
--   1. Takes the lifecycle locks FIRST: `meta_account_refresh_lock_scope` for
--      the account, every account bound to its credential and the credential
--      itself, in the order the bootstrap and the refresh use. A refresh that
--      is already running makes this wait and then refuse (MAR05).
--   2. Re-reads every row under the locks and proves the rows are THIS
--      install's, BY RECEIPT ID: the named receipt exists and belongs to this
--      account, the binding's and the credential's `bootstrap_receipt_id` are
--      exactly that receipt, the credential carries the bootstrap provenance
--      and is bound to no other account, and the capability row carries the
--      install's generation reason and the receipt's generation.
--   3. Proves NOTHING PREDATES THE RUN. A row that existed before the run
--      was updated in place by the install, and this script cannot restore
--      its earlier content, so it refuses instead of deleting it. The three
--      rows must also have been INSERTED by one transaction, the one that
--      wrote the named receipt: a row another writer created before the
--      install updated it in place keeps its own created_at and cannot match
--      the other two.
--   4. Proves no protected refresh has happened: a refresh advances the
--      capability generation and replaces the reason, so the generation and
--      reason checks of step 2 fail and this script refuses.
--   5. RECORDS THE DISCARDED ATTEMPT BUDGET before the job is deleted. The
--      job's `attempt_times` array is the rolling budget that dispatch
--      counts. The script reads the timestamps inside the 24-hour window,
--      returns the latest of them and the moment that last one ages out
--      (the latest timestamp plus 24 hours), and writes an audit row with the
--      event `revert`. The audit row is written whether or not there was a
--      recent attempt: a revert with no attempt to age out still has to leave
--      a record that the destructive operation happened. When there was a
--      recent attempt, the reason carries the ageing-out moment and the
--      operator keeps the account out of every allowlist until then. The
--      script refuses when it cannot read the array.
--   6. Deletes, in foreign-key order: the binding, the credential, the
--      capability row and THE JOB. The job is deleted whether or not it
--      existed before the run; leaving it would keep a terminal
--      `installed = true` job that the dispatcher skips, so the account could
--      never be bootstrapped again. What is lost is the job's attempt
--      counters, which item 5 records before they are lost; the audit rows
--      keep the history. The connection fence is KEPT, whoever created it:
--      the unbind trigger has already advanced it, and that advance is the
--      burn that stops a later bind from handing out a connection version a
--      caller already captured. Deleting the fence would throw the burn away
--      and let the next bind recycle a stale capture. The fence holds no
--      secret and the account has no binding left, so keeping it costs
--      nothing. The receipt and the install's own audit rows are kept as the
--      record of what happened.
--
-- REFUSALS (the script changes nothing and raises)
--   REVERT_INPUT_INVALID            a missing or non-finite input
--   REVERT_INPUT_MISSING            a psql input was not supplied
--   REVERT_ACCOUNT_NOT_FOUND        no Instagram account with that id
--   REVERT_NOT_INSTALLED            the account has no credential binding
--   REVERT_RECEIPT_MISMATCH         the named receipt is not this install's
--   REVERT_NOT_BOOTSTRAP_ROWS       the rows are not this install's
--   REVERT_SHARED_CREDENTIAL        the credential is bound to another account
--   REVERT_GENERATION_MOVED         the capability generation moved after the
--                                    install: a protected refresh happened
--   REVERT_PREDATES_RUN             a row existed before the run
--   REVERT_JOB_MISSING              the install's job row is not there
--   REVERT_ATTEMPT_BUDGET_UNREADABLE  the attempt budget could not be read
--   MAR05 (from the lock scope)      another session holds the lifecycle lock
--
-- POINT OF NO RETURN
--   After the account's first protected refresh the generation and reason
--   checks fail and this script refuses. The only way back to a legacy
--   account is a reconnect.
-- ============================================================================

-- Run with -v ON_ERROR_STOP=1: a missing input below stops the script with a
-- non-zero exit instead of continuing with a half-specified revert.
\if :{?revert_define_only}
\else
  \if :{?revert_social_account_id}
  \else
    DO $required$ BEGIN
      RAISE EXCEPTION 'REVERT_INPUT_MISSING: revert_social_account_id is required (psql -v revert_social_account_id=<uuid>)';
    END $required$;
  \endif
  \if :{?revert_install_receipt_id}
  \else
    DO $required$ BEGIN
      RAISE EXCEPTION 'REVERT_INPUT_MISSING: revert_install_receipt_id is required (psql -v revert_install_receipt_id=<uuid>)';
    END $required$;
  \endif
  \if :{?revert_run_started_at}
  \else
    DO $required$ BEGIN
      RAISE EXCEPTION 'REVERT_INPUT_MISSING: revert_run_started_at is required (psql -v revert_run_started_at=<iso-8601 timestamp>)';
    END $required$;
  \endif
\endif

CREATE OR REPLACE FUNCTION pg_temp.revert_instagram_capability_bootstrap(
  p_social_account_id uuid,
  p_install_receipt_id uuid,
  p_run_started_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user_id uuid;
  v_credential_id uuid;
  v_binding public.facebook_user_credential_bindings;
  v_credential public.facebook_user_credentials;
  v_capability public.instagram_account_capabilities;
  v_receipt public.analytics_legacy_bootstrap_receipts;
  v_job public.analytics_legacy_bootstrap_jobs;
  v_fence_created_at timestamptz;
  v_lock_accounts uuid[];
  v_lock_credentials uuid[];
  v_shared bigint;
  v_window_start timestamptz;
  v_attempts_in_window bigint := 0;
  v_latest_attempt timestamptz;
  v_ages_out_at timestamptz;
  v_deleted_binding bigint := 0;
  v_deleted_capability bigint := 0;
  v_deleted_job bigint := 0;
  v_fence_version bigint;
BEGIN
  -- 1. The inputs. Nothing is read before they are proven usable.
  IF p_social_account_id IS NULL THEN
    RAISE EXCEPTION 'REVERT_INPUT_INVALID: social_account_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_install_receipt_id IS NULL THEN
    RAISE EXCEPTION 'REVERT_INPUT_INVALID: install_receipt_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_run_started_at IS NULL OR NOT isfinite(p_run_started_at) THEN
    RAISE EXCEPTION 'REVERT_INPUT_INVALID: run_started_at must be a finite timestamp' USING ERRCODE = '22023';
  END IF;

  SELECT sa.user_id INTO v_user_id
    FROM public.social_accounts AS sa
   WHERE sa.id = p_social_account_id AND sa.platform = 'instagram';
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'REVERT_ACCOUNT_NOT_FOUND: %', p_social_account_id USING ERRCODE = '22023';
  END IF;

  -- 2. Discovery, before any lock. The lock set is built from the ids the
  --    rows name, exactly as begin_analytics_legacy_bootstrap builds it.
  SELECT b.credential_id INTO v_credential_id
    FROM public.facebook_user_credential_bindings AS b
   WHERE b.social_account_id = p_social_account_id AND b.user_id = v_user_id;
  SELECT array_agg(DISTINCT id ORDER BY id) INTO v_lock_accounts FROM (
    SELECT p_social_account_id AS id
    UNION
    SELECT b.social_account_id
      FROM public.facebook_user_credential_bindings AS b
     WHERE b.credential_id = v_credential_id AND b.user_id = v_user_id
  ) AS members WHERE id IS NOT NULL;
  v_lock_credentials := CASE WHEN v_credential_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[v_credential_id] END;

  -- 3. The lifecycle locks, first. Every guard below is evaluated under them,
  --    so a refresh cannot slip between the checks and the deletes.
  PERFORM public.meta_account_refresh_lock_scope(v_user_id, v_lock_accounts, v_lock_credentials);

  -- 4. Re-read under the locks.
  SELECT * INTO v_binding
    FROM public.facebook_user_credential_bindings AS b
   WHERE b.social_account_id = p_social_account_id AND b.user_id = v_user_id;
  SELECT * INTO v_credential
    FROM public.facebook_user_credentials AS c
   WHERE c.id = v_credential_id AND c.user_id = v_user_id;
  SELECT * INTO v_capability
    FROM public.instagram_account_capabilities AS c
   WHERE c.social_account_id = p_social_account_id AND c.user_id = v_user_id;

  -- 5. The guards. Each one refuses; none of them changes anything.
  IF v_binding.social_account_id IS NULL THEN
    RAISE EXCEPTION 'REVERT_NOT_INSTALLED: % has no credential binding', p_social_account_id
      USING ERRCODE = '22023';
  END IF;

  -- The named receipt is this install's, and this account's.
  SELECT * INTO v_receipt
    FROM public.analytics_legacy_bootstrap_receipts AS r
   WHERE r.id = p_install_receipt_id;
  IF v_receipt.id IS NULL
     OR v_receipt.user_id IS DISTINCT FROM v_user_id
     OR v_receipt.social_account_id IS DISTINCT FROM p_social_account_id THEN
    RAISE EXCEPTION 'REVERT_RECEIPT_MISMATCH: the receipt % is not an install of %',
      p_install_receipt_id, p_social_account_id USING ERRCODE = '22023';
  END IF;

  -- The binding and the credential carry that receipt, and nothing else does.
  IF v_binding.evidence_source IS DISTINCT FROM 'verified_legacy_bootstrap'
     OR v_binding.bootstrap_receipt_id IS DISTINCT FROM p_install_receipt_id THEN
    RAISE EXCEPTION 'REVERT_RECEIPT_MISMATCH: the binding of % is not the named install''s',
      p_social_account_id USING ERRCODE = '22023';
  END IF;
  IF v_credential.id IS NULL
     OR v_credential.provenance_source IS DISTINCT FROM 'verified_legacy_bootstrap'
     OR v_credential.bootstrap_receipt_id IS DISTINCT FROM p_install_receipt_id
     OR v_receipt.credential_id IS DISTINCT FROM v_credential.id THEN
    RAISE EXCEPTION 'REVERT_NOT_BOOTSTRAP_ROWS: the credential of % is not the named install''s',
      p_social_account_id USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_shared
    FROM public.facebook_user_credential_bindings AS b
   WHERE b.credential_id = v_credential.id
     AND b.user_id = v_user_id
     AND b.social_account_id IS DISTINCT FROM p_social_account_id;
  IF v_shared > 0 THEN
    RAISE EXCEPTION 'REVERT_SHARED_CREDENTIAL: the credential of % is bound to % other account(s)',
      p_social_account_id, v_shared USING ERRCODE = '22023';
  END IF;

  -- A protected refresh advances the generation and replaces the reason, so
  -- this is the point-of-no-return check: after it, the only way back to a
  -- legacy account is a reconnect.
  IF v_capability.social_account_id IS NULL
     OR v_capability.generation_reason IS DISTINCT FROM 'verified_legacy_bootstrap'
     OR v_capability.credential_generation IS DISTINCT FROM v_receipt.capability_generation THEN
    RAISE EXCEPTION 'REVERT_GENERATION_MOVED: the capability generation of % moved after the install',
      p_social_account_id USING ERRCODE = '22023';
  END IF;

  -- Nothing may pre-date the run: such a row was updated in place by the
  -- install, and this script cannot restore its earlier content.
  IF v_capability.created_at < p_run_started_at
     OR v_binding.created_at < p_run_started_at
     OR v_credential.created_at < p_run_started_at THEN
    RAISE EXCEPTION 'REVERT_PREDATES_RUN: a row of % existed before the run', p_social_account_id
      USING ERRCODE = '22023';
  END IF;

  -- The three rows must have been INSERTED by one transaction: the one that
  -- wrote the named receipt. The install writes all three with that
  -- transaction's timestamp, so their created_at are equal. A row another
  -- writer created before the install updated it in place keeps its own
  -- created_at, so it cannot match the other two and the script refuses
  -- instead of deleting a row this install did not create.
  IF v_capability.created_at IS DISTINCT FROM v_binding.created_at
     OR v_binding.created_at IS DISTINCT FROM v_credential.created_at THEN
    RAISE EXCEPTION 'REVERT_NOT_BOOTSTRAP_ROWS: the rows of % were not inserted together',
      p_social_account_id USING ERRCODE = '22023';
  END IF;

  -- 6. The discarded attempt budget, read before the job is deleted.
  SELECT * INTO v_job
    FROM public.analytics_legacy_bootstrap_jobs AS j
   WHERE j.id = v_receipt.job_id AND j.user_id = v_user_id;
  IF v_job.id IS NULL OR v_job.social_account_id IS DISTINCT FROM p_social_account_id THEN
    RAISE EXCEPTION 'REVERT_JOB_MISSING: the job of the named install is not there'
      USING ERRCODE = '22023';
  END IF;
  IF v_job.attempt_times IS NULL THEN
    RAISE EXCEPTION 'REVERT_ATTEMPT_BUDGET_UNREADABLE: the attempt budget of % could not be read',
      p_social_account_id USING ERRCODE = '22023';
  END IF;
  v_window_start := clock_timestamp() - interval '24 hours';
  SELECT count(*), max(t) INTO v_attempts_in_window, v_latest_attempt
    FROM unnest(v_job.attempt_times) AS t
   WHERE t > v_window_start;
  IF v_attempts_in_window > 0 THEN
    -- The moment the last attempt inside the window ages out.
    v_ages_out_at := v_latest_attempt + interval '24 hours';
  END IF;
  -- The audit row is written whether or not there was a recent attempt: a
  -- revert with no attempt to age out still has to leave a record that the
  -- destructive operation happened.
  PERFORM public.analytics_bootstrap_audit(v_job.correlation_id, p_social_account_id, 'revert',
    'attempt_budget_ages_out_at=' || CASE WHEN v_ages_out_at IS NULL THEN 'none'
      ELSE to_char(v_ages_out_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END);

  -- 7. The deletes, in foreign-key order. The binding delete purges the
  --    credential that no binding is left to own, so the explicit delete is
  --    the proof that nothing is left behind.
  DELETE FROM public.facebook_user_credential_bindings
   WHERE social_account_id = p_social_account_id AND user_id = v_user_id;
  GET DIAGNOSTICS v_deleted_binding = ROW_COUNT;
  DELETE FROM public.facebook_user_credentials
   WHERE id = v_credential_id AND user_id = v_user_id;
  DELETE FROM public.instagram_account_capabilities
   WHERE social_account_id = p_social_account_id AND user_id = v_user_id;
  GET DIAGNOSTICS v_deleted_capability = ROW_COUNT;
  DELETE FROM public.analytics_legacy_bootstrap_jobs
   WHERE id = v_job.id AND user_id = v_user_id;
  GET DIAGNOSTICS v_deleted_job = ROW_COUNT;
  -- The connection fence is KEPT, whoever created it. The unbind trigger has
  -- already advanced it, and that advance is the burn: it stops a later bind
  -- from handing out a connection version a caller already captured. Deleting
  -- the fence would throw that burn away, and the next bind would start the
  -- counter afresh, so a stale capture could match the new binding. The fence
  -- holds no secret and the account has no binding left, so keeping it costs
  -- nothing and preserves the high-water mark.
  SELECT connection_version INTO v_fence_version
    FROM public.facebook_user_credential_connection_fences
   WHERE social_account_id = p_social_account_id AND user_id = v_user_id;

  RETURN jsonb_build_object(
    'status', 'reverted',
    'social_account_id', p_social_account_id,
    'install_receipt_id', p_install_receipt_id,
    'run_started_at', p_run_started_at,
    'removed', jsonb_build_object(
      'binding', v_deleted_binding,
      'credential', NOT EXISTS (
        SELECT 1 FROM public.facebook_user_credentials AS c
         WHERE c.id = v_credential_id AND c.user_id = v_user_id),
      'capability', v_deleted_capability,
      'job', v_deleted_job,
      'fence', 0),
    'retained_fence_version', v_fence_version,
    'attempt_budget', jsonb_build_object(
      'attempts_in_24h', v_attempts_in_window,
      'latest_attempt', v_latest_attempt,
      'ages_out_at', v_ages_out_at),
    'kept', jsonb_build_array('receipt', 'install audit rows', 'connection fence'));
END;
$fn$;

\if :{?revert_define_only}
\else
  BEGIN;
  SELECT pg_temp.revert_instagram_capability_bootstrap(
    :'revert_social_account_id'::uuid,
    :'revert_install_receipt_id'::uuid,
    :'revert_run_started_at'::timestamptz);
  COMMIT;
\endif
