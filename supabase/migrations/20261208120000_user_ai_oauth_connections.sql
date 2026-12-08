-- User-scoped AI provider OAuth connections.
--
-- WHY THIS EXISTS: 20261112120000_ai_provider_oauth.sql stores the ADMIN's
-- subscription sign-ins (one row per OAuth provider) in
-- public.ai_provider_oauth_connections. Every user of Postora must be able to
-- connect their OWN Codex / Claude / Kimi Code / GLM / MiniMax / OpenRouter
-- account, so the same shape is needed per user. That is a different table,
-- a different Vault secret namespace, a different advisory-lock namespace and
-- a different set of RPC names: the user scope and the platform scope never
-- share a row, a secret, a lock key or an RPC.
--
-- Plan: docs/superpowers/plans/2026-12-08-user-ai-provider-oauth-subscriptions.md
-- (v2), sections 4.1 and 4.6. Slice 1 of 3.
--
-- APPLY AS supabase_admin. It owns the vault-touching functions below;
-- postgres is not a superuser on this stack, and a REVOKE by a non-owner is a
-- WARNING that changes nothing (same reason as in 20260906120000).
--
-- Wrapped in one transaction like the sibling migrations. Everything is
-- idempotent (IF NOT EXISTS / OR REPLACE / DROP-then-CREATE / ON CONFLICT) so
-- the file replays cleanly on the PG17 harness.
--
-- plpgsql, not sql, and the reason is the harness rather than taste. A
-- LANGUAGE sql body is parsed and validated when the function is CREATED, so
-- it fails with "relation vault.secrets does not exist" on a database
-- without the supabase_vault extension -- which the harness baseline
-- is. A plpgsql body is not resolved until it runs. (Same comment as
-- 20260906120000 section C; same constraint.) Every function below is plpgsql
-- for that reason, not only the ones that name vault.*.
--
-- One function, one signature. Never add an overload: a second signature
-- would double as a second write path with its own (default-open) privileges.
--
-- Rule 2 (ARCHITECTURE.md): this migration only ADDS objects. Nothing
-- deployed today reads or writes them, and the one constraint it adds to an
-- existing table (oauth_states_user_scope_has_owner) admits every row today's
-- code writes.

BEGIN;

-- ============================================================================
-- A. user_ai_oauth_connections: one Vault-backed OAuth connection per
--    (user, OAuth provider).
-- ============================================================================
-- The primary key (user_id, oauth_provider) IS the tenancy boundary. No
-- statement in any function below touches this table without user_id =
-- p_user_id in its WHERE (Rule 1).

CREATE SEQUENCE IF NOT EXISTS public.user_ai_oauth_connections_revision_seq
  AS bigint
  START WITH 1
  INCREMENT BY 1
  NO MINVALUE
  NO MAXVALUE
  CACHE 1;

REVOKE ALL ON SEQUENCE public.user_ai_oauth_connections_revision_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.user_ai_oauth_connections_revision_seq TO service_role;

CREATE TABLE IF NOT EXISTS public.user_ai_oauth_connections (
  user_id               uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  oauth_provider        text        NOT NULL,
  provider_code         text        NOT NULL,
  credentials_secret_id uuid        NOT NULL,
  status                text        NOT NULL DEFAULT 'connected',
  account_label         text,
  expires_at            timestamptz,
  revision              bigint      NOT NULL DEFAULT nextval('public.user_ai_oauth_connections_revision_seq'),
  refresh_lock_until    timestamptz,
  refresh_lease_token   uuid,
  last_refresh_error    text,
  connected_at          timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_ai_oauth_connections_pkey PRIMARY KEY (user_id, oauth_provider),
  CONSTRAINT user_ai_oauth_connections_secret_key UNIQUE (credentials_secret_id),
  CONSTRAINT user_ai_oauth_connections_status_check
    CHECK (status IN ('connected', 'reauth_required')),
  -- The (OAuth provider, ai_providers code) pair is fixed. It is a CHECK and
  -- not a foreign key to ai_providers: the pair is what the Edge layer maps
  -- to, and the FK would couple this table to the admin-editable catalog.
  CONSTRAINT user_ai_oauth_connections_provider_pair_check
    CHECK ((oauth_provider, provider_code) IN (
      ('openai-codex', 'openai'), ('anthropic', 'claude'), ('openrouter', 'openrouter'),
      ('kimi-coding', 'moonshot'), ('zai-coding', 'zai'), ('minimax-code', 'minimax'))),
  CONSTRAINT user_ai_oauth_connections_label_len CHECK (account_label IS NULL OR length(account_label) <= 200),
  CONSTRAINT user_ai_oauth_connections_error_len CHECK (last_refresh_error IS NULL OR length(last_refresh_error) <= 500)
);

ALTER TABLE public.user_ai_oauth_connections
  ALTER COLUMN revision SET DEFAULT nextval('public.user_ai_oauth_connections_revision_seq');

ALTER TABLE public.user_ai_oauth_connections ENABLE ROW LEVEL SECURITY;

-- The browser has NO grant on this table at all. Status reaches the browser
-- only through the Edge Function, so the secret id never leaves the server.
-- This is stricter than user_ai_provider_keys, which exposes a column-limited
-- view.
DROP POLICY IF EXISTS user_ai_oauth_connections_deny ON public.user_ai_oauth_connections;
CREATE POLICY user_ai_oauth_connections_deny ON public.user_ai_oauth_connections
  FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

REVOKE ALL ON public.user_ai_oauth_connections FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.user_ai_oauth_connections TO service_role;

-- updated_at: the same BEFORE UPDATE trigger the sibling tables use.
DROP TRIGGER IF EXISTS user_ai_oauth_connections_updated_at ON public.user_ai_oauth_connections;
CREATE TRIGGER user_ai_oauth_connections_updated_at
  BEFORE UPDATE ON public.user_ai_oauth_connections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================================
-- B. reclaim the Vault secret when the row goes away.
-- ============================================================================
-- The AFTER DELETE trigger deletes the secret by OLD.credentials_secret_id.
-- It covers the auth.users cascade, where no RPC runs at all. Same pattern as
-- reclaim_user_ai_provider_key_secret (20260906120000).
--
-- There is deliberately no UPDATE trigger: no write path re-points a live
-- secret id; the Edge Function upserts the secret in place under the same id.
CREATE OR REPLACE FUNCTION public.reclaim_user_ai_oauth_secret()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  DELETE FROM vault.secrets WHERE id = OLD.credentials_secret_id;
  RETURN OLD;
END;
$function$;

-- Named explicitly (not left to PUBLIC): this stack grants EXECUTE on new
-- functions to anon and authenticated by default privilege, and a bare
-- "REVOKE ... FROM PUBLIC" would leave them holding it (see 20260831150000).
REVOKE EXECUTE ON FUNCTION public.reclaim_user_ai_oauth_secret()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclaim_user_ai_oauth_secret() TO service_role;

DROP TRIGGER IF EXISTS user_ai_oauth_connections_reclaim_secret ON public.user_ai_oauth_connections;
CREATE TRIGGER user_ai_oauth_connections_reclaim_secret
  AFTER DELETE ON public.user_ai_oauth_connections
  FOR EACH ROW
  WHEN (OLD.credentials_secret_id IS NOT NULL)
  EXECUTE FUNCTION public.reclaim_user_ai_oauth_secret();

-- ============================================================================
-- C. oauth_states: a user-scope state must have an owner.
-- ============================================================================
-- oauth_states already admits scope_kind = 'user' (20260820130000) for the
-- Higgsfield flow, and that flow already sets user_id. The constraint makes
-- "a user-scope state always names its owner" a database fact instead of a
-- convention, so a user-scope state can never be consumed by, or leak to,
-- another account.
--
-- ADD CONSTRAINT validates the existing rows, so this migration STOPS if any
-- ownerless user-scope state exists in production. That is the intended
-- behaviour: it is a data defect that has to be resolved by a human before
-- the constraint goes on.
ALTER TABLE public.oauth_states
  DROP CONSTRAINT IF EXISTS oauth_states_user_scope_has_owner;
ALTER TABLE public.oauth_states
  ADD CONSTRAINT oauth_states_user_scope_has_owner
  CHECK (scope_kind <> 'user' OR user_id IS NOT NULL);

-- ============================================================================
-- D. The eleven RPCs.
-- ============================================================================
-- Every one of them takes p_user_id and refuses a NULL one. There is no
-- default and no "all users" form: a NULL user id is a caller bug, and the
-- only safe reading of it would be "every user".
--
-- The advisory lock key for one (user, OAuth provider) pair is
--   pg_advisory_xact_lock(hashtext('user_ai_oauth_conn'),
--                         hashtext(p_user_id::text || ':' || p_oauth_provider))
-- The first key differs from the platform lock's hashtext('ai_oauth_conn'),
-- so the two scopes never contend on each other. A hash collision between two
-- pairs only serialises them; every statement still filters on the real
-- user_id.

-- ----------------------------------------------------------------------------
-- D1. begin_user_ai_oauth_state: start a user-scope login.
-- ----------------------------------------------------------------------------
-- Under the pair lock: replaces this user's earlier states for this OAuth
-- provider, refuses when the user already holds six pending user-scope AI
-- states in total, then inserts the new state with scope_kind = 'user'.
--
-- "AI states" means the six OAuth provider ids below. A user-scope
-- higgsfield state is NOT one of them: it neither counts against the cap nor
-- is deleted here (its provider_code never matches).
--
-- Returns false when the cap is reached; the Edge layer maps that to the
-- too_many_pending refusal. Everything else raises.
CREATE OR REPLACE FUNCTION public.begin_user_ai_oauth_state(
  p_user_id uuid,
  p_oauth_provider text,
  p_state text,
  p_code_verifier text,
  p_redirect_uri text,
  p_return_to text,
  p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_pending integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'begin_user_ai_oauth_state: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_oauth_provider NOT IN ('anthropic','openai-codex','openrouter','kimi-coding','zai-coding','minimax-code') THEN
    RAISE EXCEPTION 'begin_user_ai_oauth_state: unknown OAuth provider: %', p_oauth_provider
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(btrim(p_state), '') = '' THEN
    RAISE EXCEPTION 'begin_user_ai_oauth_state: p_state must not be empty'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_code_verifier IS NULL OR p_redirect_uri IS NULL THEN
    RAISE EXCEPTION 'begin_user_ai_oauth_state: p_code_verifier and p_redirect_uri must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Serialises overlapping starts for the same pair for the rest of this
  -- transaction. Transaction-scoped (xact), so no cleanup path can leak it.
  PERFORM pg_advisory_xact_lock(
    hashtext('user_ai_oauth_conn'),
    hashtext(p_user_id::text || ':' || p_oauth_provider));

  -- Replace this pair's earlier states. The provider_code filter is what
  -- keeps a higgsfield user-scope state alive: its provider_code is
  -- 'higgsfield', never one of the six ids.
  DELETE FROM public.oauth_states
   WHERE scope_kind = 'user'
     AND user_id = p_user_id
     AND provider_code = p_oauth_provider;

  -- At most six pending user-scope states per user.
  --
  -- The count is over EVERY user-scope state, not only the AI ones. The plan
  -- described this as "six pending user-scope AI states", but there are
  -- exactly six AI OAuth providers, so counting only those can never reach
  -- the cap: starting a login replaces that pair's own state, and the other
  -- five providers can hold at most five states. The check would be
  -- unreachable, which ARCHITECTURE.md section 1 (Zero Dead Modules) forbids.
  --
  -- Counting every user-scope state makes the cap live and keeps its actual
  -- purpose: bounding how many sign-ins one user can have in flight. A user
  -- holding six pending states (the six AI providers, or five AI plus one
  -- higgsfield) is refused a seventh; a user below the cap is never refused,
  -- and restarting the SAME provider always works because that pair's own
  -- state was just deleted.
  --
  -- Counted after the replacement above, so restarting the same provider is
  -- never refused.
  SELECT count(*) INTO v_pending
    FROM public.oauth_states AS s
   WHERE s.scope_kind = 'user'
     AND s.user_id = p_user_id
     AND s.expires_at > now();

  IF v_pending >= 6 THEN
    RETURN false;
  END IF;

  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    (p_state, p_oauth_provider, p_code_verifier, p_redirect_uri, 'user', p_user_id,
     p_return_to, coalesce(p_expires_at, now() + interval '10 minutes'));

  RETURN true;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D2. consume_state_and_save_user_ai_oauth_credentials: finish a login.
-- ----------------------------------------------------------------------------
-- The user-scope twin of consume_state_and_save_ai_oauth_credentials
-- (20261206120000). It keeps that function's contract exactly, with the
-- tenancy predicate changed:
--
--   * SELECT ... FOR UPDATE on the state row, scoped to scope_kind = 'user'
--     AND user_id = p_user_id, so the row lock is taken BEFORE the expiry and
--     lease checks and therefore AFTER any concurrent cancel/release of the
--     same row.
--   * The same leaseUntilMs re-check the platform function performs, so a
--     device attempt whose lease has expired cannot be consumed.
--   * The state row is deleted and the credential is written in ONE
--     transaction, so a disconnect that commits between the two cannot leave
--     a live connection behind.
--   * revision = revision + 1 on every save.
--
-- Returns false and changes nothing on any mismatch.
CREATE OR REPLACE FUNCTION public.consume_state_and_save_user_ai_oauth_credentials(
  p_state text,
  p_oauth_provider text,
  p_provider_code text,
  p_user_id uuid,
  p_expected_return_to text,
  p_expected_code_verifier text,
  p_credentials jsonb,
  p_account_label text,
  p_expires_at timestamptz,
  p_now timestamptz DEFAULT clock_timestamp()
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_consumed text;
  v_secret uuid;
  v_row_state text;
  v_row_return_to text;
  v_row_verifier text;
  v_row_expires_at timestamptz;
  v_cutoff timestamptz;
  v_cutoff_ms bigint;
  v_next_revision bigint;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'consume_state_and_save_user_ai_oauth_credentials: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(btrim(p_state), '') = ''
     OR coalesce(btrim(p_oauth_provider), '') = ''
     OR coalesce(btrim(p_provider_code), '') = ''
     OR p_credentials IS NULL
     OR (p_expected_return_to IS NULL AND p_expected_code_verifier IS NULL) THEN
    RAISE EXCEPTION 'consume_state_and_save_user_ai_oauth_credentials: invalid parameters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (p_oauth_provider, p_provider_code) NOT IN (
       ('openai-codex', 'openai'), ('anthropic', 'claude'), ('openrouter', 'openrouter'),
       ('kimi-coding', 'moonshot'), ('zai-coding', 'zai'), ('minimax-code', 'minimax')) THEN
    RAISE EXCEPTION 'consume_state_and_save_user_ai_oauth_credentials: unknown provider pair: % / %',
      p_oauth_provider, p_provider_code
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Serialize login completion and disconnect per (user, OAuth provider) even
  -- when no connection row exists yet.
  PERFORM pg_advisory_xact_lock(
    hashtext('user_ai_oauth_conn'),
    hashtext(p_user_id::text || ':' || p_oauth_provider));

  -- Lock the matching state row FIRST so any cutoff check runs AFTER waiting
  -- on any concurrent state-row transaction (e.g., an uncommitted cancel).
  SELECT s.state, s.return_to, s.code_verifier, s.expires_at
    INTO v_row_state, v_row_return_to, v_row_verifier, v_row_expires_at
    FROM public.oauth_states AS s
   WHERE s.state = p_state
     AND s.provider_code = p_oauth_provider
     AND s.scope_kind = 'user'
     AND s.user_id = p_user_id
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
       AND scope_kind = 'user'
       AND user_id = p_user_id
    RETURNING state INTO v_consumed;
  END IF;

  IF v_consumed IS NULL THEN
    -- An expired state is swept here, exactly like the platform function does,
    -- so a stale state cannot linger after a failed consume.
    IF v_row_state IS NOT NULL AND v_row_expires_at <= v_cutoff THEN
      DELETE FROM public.oauth_states
       WHERE state = p_state
         AND provider_code = p_oauth_provider
         AND scope_kind = 'user'
         AND user_id = p_user_id;
    END IF;
    RETURN false;
  END IF;

  SELECT c.credentials_secret_id INTO v_secret
    FROM public.user_ai_oauth_connections AS c
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
   FOR UPDATE;

  IF v_secret IS NULL
     OR NOT EXISTS (SELECT 1 FROM vault.secrets WHERE vault.secrets.id = v_secret) THEN
    -- One secret per (user, OAuth provider). The platform secrets are named
    -- ai_oauth_<provider>, so the namespaces cannot collide. gen_random_uuid
    -- in the name keeps it unique under vault.secrets' partial unique index
    -- on name, while the row's UNIQUE(credentials_secret_id) makes sharing
    -- one secret between two rows impossible.
    v_secret := vault.create_secret(
      p_credentials::text,
      'user_ai_oauth:' || p_user_id::text || ':' || p_oauth_provider || ':' || gen_random_uuid()::text,
      'Per-user AI provider OAuth credentials'
    );
  ELSE
    PERFORM vault.update_secret(v_secret, p_credentials::text);
  END IF;

  v_next_revision := nextval('public.user_ai_oauth_connections_revision_seq');

  INSERT INTO public.user_ai_oauth_connections AS c
    (user_id, oauth_provider, provider_code, credentials_secret_id, status,
     account_label, expires_at, revision, refresh_lock_until,
     refresh_lease_token, last_refresh_error, connected_at, updated_at)
  VALUES
    (p_user_id, p_oauth_provider, p_provider_code, v_secret, 'connected',
     p_account_label, p_expires_at, v_next_revision, NULL, NULL, NULL, now(), now())
  ON CONFLICT (user_id, oauth_provider) DO UPDATE SET
    provider_code = EXCLUDED.provider_code,
    credentials_secret_id = EXCLUDED.credentials_secret_id,
    status = 'connected',
    account_label = COALESCE(EXCLUDED.account_label, c.account_label),
    expires_at = EXCLUDED.expires_at,
    revision = GREATEST(c.revision + 1, EXCLUDED.revision),
    refresh_lock_until = NULL,
    refresh_lease_token = NULL,
    last_refresh_error = NULL,
    updated_at = now();

  RETURN true;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D3. get_user_ai_oauth_credentials: the only read path for the credential.
-- ----------------------------------------------------------------------------
-- The decrypted secret merged with the row's status, revision and expiry.
-- NULL when the row does not exist. The browser never calls this.
CREATE OR REPLACE FUNCTION public.get_user_ai_oauth_credentials(
  p_user_id uuid,
  p_oauth_provider text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_credentials jsonb;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'get_user_ai_oauth_credentials: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT ds.decrypted_secret::jsonb
         || jsonb_build_object('status', c.status, 'revision', c.revision,
                               'expires_at', c.expires_at)
    INTO v_credentials
    FROM public.user_ai_oauth_connections AS c
    JOIN vault.decrypted_secrets AS ds ON ds.id = c.credentials_secret_id
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider;

  RETURN v_credentials;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D4. claim_user_ai_oauth_refresh: take the refresh single-flight lease.
-- ----------------------------------------------------------------------------
-- Returns true when the caller won the lease. The caller supplies the lease
-- token, so the value it later presents to complete/fail/release is the one
-- it already holds.
CREATE OR REPLACE FUNCTION public.claim_user_ai_oauth_refresh(
  p_user_id uuid,
  p_oauth_provider text,
  p_lease_seconds int,
  p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'claim_user_ai_oauth_refresh: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'claim_user_ai_oauth_refresh: p_lease_token must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.user_ai_oauth_connections AS c
     SET refresh_lock_until = CASE
           WHEN c.refresh_lease_token = p_lease_token THEN c.refresh_lock_until
           ELSE now() + make_interval(secs => p_lease_seconds)
         END,
         refresh_lease_token = p_lease_token,
         updated_at = now()
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
     AND (c.refresh_lease_token = p_lease_token
          OR c.refresh_lock_until IS NULL
          OR c.refresh_lock_until < now());

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D5. complete_user_ai_oauth_refresh: store rotated credentials.
-- ----------------------------------------------------------------------------
-- Updates the row only while the presented lease token is still the row's
-- token, and only while the row is still 'connected'. A lease that expired
-- but was not re-claimed still completes (the provider already rotated the
-- refresh token, so discarding it would strand the connection).
--
-- It CANNOT bring a reauth_required row back to connected: the only path
-- back is a fresh login (Rule 5, monotonic status).
CREATE OR REPLACE FUNCTION public.complete_user_ai_oauth_refresh(
  p_user_id uuid,
  p_oauth_provider text,
  p_lease_token uuid,
  p_credentials jsonb,
  p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_secret uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'complete_user_ai_oauth_refresh: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lease_token IS NULL OR p_credentials IS NULL THEN
    RAISE EXCEPTION 'complete_user_ai_oauth_refresh: invalid parameters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT c.credentials_secret_id INTO v_secret
    FROM public.user_ai_oauth_connections AS c
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
     AND c.refresh_lease_token = p_lease_token
     AND c.status = 'connected'
   FOR UPDATE;

  IF NOT FOUND OR v_secret IS NULL THEN
    RETURN false;
  END IF;

  PERFORM vault.update_secret(v_secret, p_credentials::text);

  UPDATE public.user_ai_oauth_connections AS c
     SET expires_at = p_expires_at,
         revision = GREATEST(c.revision + 1, nextval('public.user_ai_oauth_connections_revision_seq')),
         refresh_lock_until = NULL,
         refresh_lease_token = NULL,
         last_refresh_error = NULL,
         updated_at = now()
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider;

  RETURN true;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D6. fail_user_ai_oauth_refresh: record a failed refresh.
-- ----------------------------------------------------------------------------
-- The error text is truncated to 500 characters. The Edge side passes only
-- redacted text; the truncation is the second line of defence.
CREATE OR REPLACE FUNCTION public.fail_user_ai_oauth_refresh(
  p_user_id uuid,
  p_oauth_provider text,
  p_lease_token uuid,
  p_error text,
  p_reauth boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'fail_user_ai_oauth_refresh: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'fail_user_ai_oauth_refresh: p_lease_token must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.user_ai_oauth_connections AS c
     SET refresh_lock_until = NULL,
         refresh_lease_token = NULL,
         last_refresh_error = left(coalesce(p_error, ''), 500),
         status = CASE WHEN p_reauth THEN 'reauth_required' ELSE c.status END,
         updated_at = now()
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
     AND c.refresh_lease_token = p_lease_token;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D7. release_user_ai_oauth_refresh: give the lease back without an error.
-- ----------------------------------------------------------------------------
-- Used when the caller abandons a refresh it never performed (the provider
-- refused to issue a new token, for example). It releases only the lease it
-- holds; it never changes status and never writes an error.
CREATE OR REPLACE FUNCTION public.release_user_ai_oauth_refresh(
  p_user_id uuid,
  p_oauth_provider text,
  p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'release_user_ai_oauth_refresh: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lease_token IS NULL THEN
    RAISE EXCEPTION 'release_user_ai_oauth_refresh: p_lease_token must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.user_ai_oauth_connections AS c
     SET refresh_lock_until = NULL,
         refresh_lease_token = NULL,
         updated_at = now()
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
     AND c.refresh_lease_token = p_lease_token;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D8. mark_user_ai_oauth_reauth: mark exactly one revision as needing
--     re-authorisation.
-- ----------------------------------------------------------------------------
-- A no-op unless the row is 'connected' AND its revision still equals
-- p_expected_revision. A credential that was refreshed in the meantime has a
-- higher revision, so a stale rejection marks nothing (exact-revision
-- invalidation). The refresh lease is cleared.
CREATE OR REPLACE FUNCTION public.mark_user_ai_oauth_reauth(
  p_user_id uuid,
  p_oauth_provider text,
  p_expected_revision bigint,
  p_error text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'mark_user_ai_oauth_reauth: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_expected_revision IS NULL THEN
    RAISE EXCEPTION 'mark_user_ai_oauth_reauth: p_expected_revision must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.user_ai_oauth_connections AS c
     SET status = 'reauth_required',
         last_refresh_error = left(coalesce(p_error, ''), 500),
         refresh_lock_until = NULL,
         refresh_lease_token = NULL,
         updated_at = now()
   WHERE c.user_id = p_user_id
     AND c.oauth_provider = p_oauth_provider
     AND c.status = 'connected'
     AND c.revision = p_expected_revision;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D9. delete_user_ai_oauth_connection: atomic disconnect.
-- ----------------------------------------------------------------------------
-- Under the pair lock: deletes this user's pending states for this OAuth
-- provider, then the row (the AFTER DELETE trigger reclaims the Vault
-- secret). Returns whether a row existed.
--
-- It deletes nothing belonging to another user, nothing in the platform
-- scope, and no higgsfield user-scope state (different provider_code).
CREATE OR REPLACE FUNCTION public.delete_user_ai_oauth_connection(
  p_user_id uuid,
  p_oauth_provider text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'delete_user_ai_oauth_connection: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('user_ai_oauth_conn'),
    hashtext(p_user_id::text || ':' || coalesce(p_oauth_provider, '')));

  DELETE FROM public.oauth_states
   WHERE scope_kind = 'user'
     AND user_id = p_user_id
     AND provider_code = p_oauth_provider;

  DELETE FROM public.user_ai_oauth_connections
   WHERE user_id = p_user_id
     AND oauth_provider = p_oauth_provider;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D10. get_user_ai_oauth_statuses: the status list for one user.
-- ----------------------------------------------------------------------------
-- No secret id, no credential.
CREATE OR REPLACE FUNCTION public.get_user_ai_oauth_statuses(
  p_user_id uuid
)
RETURNS TABLE(
  oauth_provider text,
  provider_code text,
  status text,
  account_label text,
  expires_at timestamptz,
  revision bigint,
  connected_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'get_user_ai_oauth_statuses: p_user_id must not be null'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
    SELECT c.oauth_provider, c.provider_code, c.status, c.account_label,
           c.expires_at, c.revision, c.connected_at, c.updated_at
      FROM public.user_ai_oauth_connections AS c
     WHERE c.user_id = p_user_id
     ORDER BY c.oauth_provider;
END;
$function$;

-- ----------------------------------------------------------------------------
-- D11. purge_expired_oauth_states: the global expired-state sweep.
-- ----------------------------------------------------------------------------
-- This used to be a direct PostgREST DELETE from the Edge Function. A
-- PostgREST delete needs a table grant for the deleting role, and the
-- cleanup touched BOTH scopes' rows from one statement, which is exactly the
-- shape a scope mistake takes. The sweep moves into a SECURITY DEFINER
-- function so the caller needs no table grant and the statement has one
-- owner.
--
-- It deletes SOLELY rows whose expires_at has passed. It never reads a
-- credential and never touches a live state.
--
-- p_now exists so a test can ask "what would be purged at time T" without
-- waiting. The cutoff is greatest(coalesce(p_now, clock_timestamp()),
-- clock_timestamp()), so a caller cannot purge a row that has not expired yet
-- by passing a time in the past.
CREATE OR REPLACE FUNCTION public.purge_expired_oauth_states(
  p_now timestamptz DEFAULT clock_timestamp(),
  p_exclude_state text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.oauth_states
   WHERE expires_at <= greatest(coalesce(p_now, clock_timestamp()), clock_timestamp())
     AND (p_exclude_state IS NULL OR state <> p_exclude_state);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$function$;

-- ============================================================================
-- E. Grants.
-- ============================================================================
-- Named explicitly (not left to PUBLIC): this stack grants EXECUTE on new
-- functions to anon and authenticated by default privilege, and a bare
-- "REVOKE ... FROM PUBLIC" would leave them holding it (see 20260831150000).
DO $grants$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'begin_user_ai_oauth_state(uuid,text,text,text,text,text,timestamptz)',
    'consume_state_and_save_user_ai_oauth_credentials(text,text,text,uuid,text,text,jsonb,text,timestamptz,timestamptz)',
    'get_user_ai_oauth_credentials(uuid,text)',
    'claim_user_ai_oauth_refresh(uuid,text,int,uuid)',
    'complete_user_ai_oauth_refresh(uuid,text,uuid,jsonb,timestamptz)',
    'fail_user_ai_oauth_refresh(uuid,text,uuid,text,boolean)',
    'release_user_ai_oauth_refresh(uuid,text,uuid)',
    'mark_user_ai_oauth_reauth(uuid,text,bigint,text)',
    'delete_user_ai_oauth_connection(uuid,text)',
    'get_user_ai_oauth_statuses(uuid)',
    'purge_expired_oauth_states(timestamptz,text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $grants$;

-- ============================================================================
-- F. Feature flags.
-- ============================================================================
-- feature_user_ai_oauth is the global kill switch for user sign-in. It is
-- stored in app_settings (not system_settings) so the browser's existing
-- "feature\_%" read policy admits it.
--
-- user_ai_oauth_providers is the per-provider allow-list. It is read
-- server-side by the Edge Function only, so it needs no browser grant.
INSERT INTO public.app_settings (key, value, description)
VALUES ('feature_user_ai_oauth', 'false'::jsonb,
        'Enable user-owned AI provider OAuth sign-in')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.app_settings (key, value, description)
VALUES ('user_ai_oauth_providers',
        '["anthropic","openai-codex","openrouter","kimi-coding","minimax-code","zai-coding"]'::jsonb,
        'OAuth provider ids that user sign-in is allowed to start')
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';

COMMIT;
