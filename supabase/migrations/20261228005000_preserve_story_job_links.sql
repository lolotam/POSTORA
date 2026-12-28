SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.sweep_background_jobs()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE v_failed int; r record;
BEGIN
  WITH exhausted AS (
    UPDATE public.background_jobs AS j
    SET status = 'failed', error = 'attempts_exhausted', claim_token = NULL,
        finished_at = now(), updated_at = now()
    WHERE j.status = 'running' AND j.claimed_at < now() - interval '3 minutes'
      AND j.attempts >= j.max_attempts
    RETURNING j.id
  ), stalled AS (
    -- A worker outage would leave a job queued forever: the exhausted-lease rule above
    -- only sees 'running' jobs. A live job's updated_at moves at every claim and every
    -- continue (at most every 3 minutes), so 15 minutes of silence means it is dead.
    UPDATE public.background_jobs AS j
    SET status = 'failed', error = 'stalled', claim_token = NULL,
        finished_at = now(), updated_at = now()
    WHERE j.status IN ('queued','running') AND j.updated_at < now() - interval '15 minutes'
    RETURNING j.id
  )
  SELECT (SELECT count(*) FROM exhausted) + (SELECT count(*) FROM stalled) INTO v_failed;

  FOR r IN SELECT b.id FROM public.whatsapp_broadcasts AS b
           WHERE b.status = 'sending'
             AND EXISTS (SELECT 1 FROM public.background_jobs AS j
                         WHERE j.kind = 'whatsapp_broadcast_chunk'
                           AND j.payload->>'broadcast_id' = b.id::text AND j.status = 'failed')
             AND NOT EXISTS (SELECT 1 FROM public.background_jobs AS j
                             WHERE j.kind = 'whatsapp_broadcast_chunk'
                               AND j.payload->>'broadcast_id' = b.id::text
                               AND j.status IN ('queued','running','succeeded'))
  LOOP
    UPDATE public.whatsapp_broadcast_recipients
    SET status = 'failed',
        error_message = CASE status WHEN 'sending' THEN 'outcome_unknown' ELSE 'broadcast_stopped' END
    WHERE broadcast_id = r.id AND status IN ('pending','sending');
    PERFORM public.refresh_whatsapp_broadcast_totals(r.id, true);
  END LOOP;

  DELETE FROM public.background_jobs AS j
  WHERE j.status IN ('succeeded','failed') AND j.finished_at < now() - interval '7 days'
    AND NOT EXISTS (SELECT 1 FROM public.instagram_story_jobs AS s
                    WHERE s.background_job_id = j.id);
  RETURN v_failed;
END $fn$;

NOTIFY pgrst, 'reload schema';
