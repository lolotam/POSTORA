-- Atomically consume live AI OAuth login state and store credentials under a
-- per-provider transaction advisory lock shared with disconnect (Issue #675).
--
-- Before: loginFlow.ts deleted the claimed/polled public.oauth_states row in
-- one PostgREST statement and called public.save_ai_oauth_credentials in a
-- second RPC. If an admin disconnected after the state delete committed,
-- cancelPendingProviderLogins found no state row left to delete and
-- delete_ai_oauth_connection ran before save_ai_oauth_credentials re-created
-- the connection row and Vault secret.
--
-- Rollout & cutover protocol (AGENTS.md Rule 2):
--   1. Pause scheduled automatic edge deploys (/etc/dokploy/postora-edge-deploy.paused)
--      AND acquire/release postora-edge-deploy.sh's flock lock (failing closed on lock
--      timeout so no already-running scheduled deploy can still ship loginFlow.ts)
--      before merging or applying the migration.
--   2. Stop admission of new `finish` / `poll` requests on legacy Edge workers BEFORE
--      draining (set system_settings.value = 'false'::jsonb WHERE key =
--      'feature_ai_provider_oauth', which makes handler.ts refuse start/finish/poll
--      with 409 oauth_disabled while leaving disconnect enabled), then wait for any
--      already-admitted in-flight `finish` / `poll` requests to drain.
--   3. Snapshot DB, apply this migration (public.save_ai_oauth_credentials stays
--      intact for compatibility and public.delete_ai_oauth_connection keeps its exact
--      (text) -> void signature), and confirm PostgREST schema reload.
--   4. Unpause / run postora-edge-deploy.sh so all serving workers run the atomic
--      handlers, then restore `feature_ai_provider_oauth` to its prior value.
BEGIN;

CREATE OR REPLACE FUNCTION public.consume_state_and_save_ai_oauth_credentials(
  p_state text,
  p_oauth_provider text,
  p_provider_code text,
  p_user uuid,
  p_expected_return_to text,
  p_expected_code_verifier text,
  p_credentials jsonb,
  p_account_label text,
  p_expires_at timestamptz,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_consumed text;
  v_secret uuid;
  v_row_state text;
  v_row_return_to text;
  v_row_verifier text;
  v_row_expires_at timestamptz;
  v_cutoff timestamptz;
  v_cutoff_ms bigint;
BEGIN
  IF coalesce(btrim(p_state), '') = ''
     OR coalesce(btrim(p_oauth_provider), '') = ''
     OR coalesce(btrim(p_provider_code), '') = ''
     OR p_user IS NULL
     OR p_credentials IS NULL
     OR (p_expected_return_to IS NULL AND p_expected_code_verifier IS NULL) THEN
    RAISE EXCEPTION 'consume_state_and_save_ai_oauth_credentials: invalid parameters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Serialize login completion and disconnect per OAuth provider even when no
  -- ai_provider_oauth_connections row exists yet.
  PERFORM pg_advisory_xact_lock(hashtext('ai_oauth_conn'), hashtext(p_oauth_provider));

  -- Lock the matching state row FIRST so any cutoff check runs AFTER waiting on
  -- any concurrent state-row transaction (e.g., an uncommitted cancel/release).
  SELECT state, return_to, code_verifier, expires_at
    INTO v_row_state, v_row_return_to, v_row_verifier, v_row_expires_at
    FROM public.oauth_states
   WHERE state = p_state
     AND provider_code = p_oauth_provider
     AND scope_kind = 'platform'
     AND user_id = p_user
     FOR UPDATE;

  v_cutoff := greatest(coalesce(p_now, clock_timestamp()), clock_timestamp());
  v_cutoff_ms := floor(extract(epoch FROM v_cutoff) * 1000)::bigint;

  IF v_row_state IS NOT NULL
     AND (p_expected_return_to IS NULL OR v_row_return_to = p_expected_return_to)
     AND (p_expected_code_verifier IS NULL OR v_row_verifier = p_expected_code_verifier)
     AND v_row_expires_at > v_cutoff
     AND (
       p_expected_code_verifier IS NULL
       OR left(btrim(coalesce(v_row_return_to, '')), 1) <> '{'
       OR nullif(btrim(v_row_return_to::jsonb->>'leaseUntilMs'), '') IS NULL
       OR (v_row_return_to::jsonb->>'leaseUntilMs')::bigint > v_cutoff_ms
     ) THEN
    DELETE FROM public.oauth_states
     WHERE state = p_state
       AND provider_code = p_oauth_provider
       AND scope_kind = 'platform'
       AND user_id = p_user
    RETURNING state INTO v_consumed;
  END IF;

  IF v_consumed IS NULL THEN
    IF v_row_state IS NOT NULL AND v_row_expires_at <= v_cutoff THEN
      DELETE FROM public.oauth_states
       WHERE state = p_state
         AND provider_code = p_oauth_provider
         AND scope_kind = 'platform'
         AND user_id = p_user;
    END IF;
    RETURN false;
  END IF;

  SELECT credentials_secret_id INTO v_secret
    FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = p_oauth_provider
   FOR UPDATE;

  IF v_secret IS NULL THEN
    v_secret := vault.create_secret(p_credentials::text, 'ai_oauth_' || p_oauth_provider);
  ELSE
    PERFORM vault.update_secret(v_secret, p_credentials::text);
  END IF;

  INSERT INTO public.ai_provider_oauth_connections AS c
    (oauth_provider, provider_code, credentials_secret_id, status, account_label, expires_at,
     refresh_lock_until, refresh_lease_token, last_refresh_error, connected_by, updated_at)
  VALUES
    (p_oauth_provider, p_provider_code, v_secret, 'connected', p_account_label, p_expires_at,
     NULL, NULL, NULL, p_user, now())
  ON CONFLICT (oauth_provider) DO UPDATE SET
    provider_code = EXCLUDED.provider_code,
    credentials_secret_id = EXCLUDED.credentials_secret_id,
    status = 'connected',
    account_label = COALESCE(EXCLUDED.account_label, c.account_label),
    expires_at = EXCLUDED.expires_at,
    refresh_lock_until = NULL,
    refresh_lease_token = NULL,
    last_refresh_error = NULL,
    connected_by = COALESCE(EXCLUDED.connected_by, c.connected_by),
    updated_at = now();

  RETURN true;
END $fn$;

CREATE OR REPLACE FUNCTION public.delete_ai_oauth_connection(p_oauth_provider text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_secret uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ai_oauth_conn'), hashtext(coalesce(p_oauth_provider, '')));

  DELETE FROM public.oauth_states
   WHERE provider_code = p_oauth_provider
     AND scope_kind = 'platform';

  DELETE FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = p_oauth_provider
  RETURNING credentials_secret_id INTO v_secret;

  IF v_secret IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret;
  END IF;
END $fn$;

REVOKE ALL ON FUNCTION public.consume_state_and_save_ai_oauth_credentials(
  text, text, text, uuid, text, text, jsonb, text, timestamptz, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_state_and_save_ai_oauth_credentials(
  text, text, text, uuid, text, text, jsonb, text, timestamptz, timestamptz
) TO service_role;

REVOKE ALL ON FUNCTION public.delete_ai_oauth_connection(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_ai_oauth_connection(text) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
