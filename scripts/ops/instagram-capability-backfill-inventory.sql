-- ============================================================================
-- scripts/ops/instagram-capability-backfill-inventory.sql
--
-- The dry run of the Instagram capability backfill (plan section 2,
-- docs/superpowers/plans/2026-11-30-instagram-capability-backfill.md).
--
-- READ ONLY. It selects no token column: every token appears as a boolean.
-- It lists customer accounts, so the result stays in the operator's private
-- notes. It never goes into chat, an issue, a PR or a log line.
--
-- HOW TO RUN IT
--   In a private psql session, as a role that can read these tables:
--     psql "$DATABASE_URL" -f scripts/ops/instagram-capability-backfill-inventory.sql
--
--   The grouped before/after counts are the same statement with the final
--   SELECT replaced by the grouped one (the WITH clause is unchanged):
--     SELECT capability_state, login_kind, count(*) FROM hinted GROUP BY 1, 2 ORDER BY 1, 2;
--
-- WHAT IT IS FOR
--   It is the stand-in for the worker's dry-run mode, which does not exist:
--   begin_analytics_legacy_bootstrap writes a job row and audit rows, so it
--   cannot be used as a dry run. This query approximates the candidate
--   predicates and writes nothing.
--
--   predicted_outcome is an inventory-specific precedence/triage sort column
--   (NOT an exhaustive classification or exact mirror of
--   begin_analytics_legacy_bootstrap runtime refusals):
--     - predicted_outcome = 'bootstrap' is the candidate list for the allowlist,
--       ONLY AFTER verifying platform_user_id_numeric IS TRUE: a NULL
--       platform_user_id makes (platform_user_id !~ '^[0-9]+$') evaluate to
--       NULL rather than true, so a NULL-ID row can bypass
--       'reconnect_token_unusable' and fall through to 'bootstrap' or
--       'bootstrap_no_story_gain'. Route ANY row where
--       platform_user_id_numeric IS NOT TRUE (false OR NULL) regardless of
--       predicted_outcome bucket to support review first before admitting any
--       account to the allowlist.
--     - Every 'reconnect_*' value belongs in the reconnect report, after
--       checking the per-row columns (platform_user_id_numeric,
--       operational_token_present, needs_reauth, token_expired,
--       attaches_shared_grant, page_id_known, page_row_usable).
--     - The query is a forecast; the worker makes the real decision from live
--       Graph reads.
--
--   A forecast is not a verdict. 'reconnect_bootstrap_already_refused' is
--   NOT final: the dispatcher takes an account again whose inputs moved
--   since its refusal, so an account in that class is re-evaluated by the
--   dispatch preflight (the runbook's section 7.2) before it is reported as
--   a reconnect. An account the preflight refuses only temporarily (a live
--   lease, a future retry_at, an exhausted attempt budget) waits for the
--   next run. The preflight decides; this plan does not edit job rows by
--   hand.
--
--   A persisted job row is not tied to the run under review: the query joins
--   the account's most recent persisted job. An account that became
--   dispatchable again after its inputs moved can therefore show an EARLIER
--   attempt's state and reason_code before the new run records an outcome.
--   Reconcile the job with the run under review and verify BOTH its state and
--   its reason_code before acting on a live refusal; a stale row is never a
--   reason to request a reconnect.
--
--   Eligibility is not dispatchability. Whether the worker picks an account
--   in a given run is answered by the dispatch preflight in
--   docs/runbooks/instagram-capability-backfill.md, immediately before that
--   run, not by this query.
-- ============================================================================

\if :{?inventory_define_only}
CREATE OR REPLACE VIEW pg_temp.instagram_capability_backfill_inventory AS
\else
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
\endif

WITH policy AS (
  SELECT COALESCE((SELECT value -> 'account_ids' FROM public.app_settings
                    WHERE key = 'analytics_legacy_bootstrap_policy'), '[]'::jsonb) AS account_ids
),
ig AS (
  SELECT a.id, a.user_id, a.platform_username, a.platform_user_id, a.ig_auth_type,
         a.connected_at, a.token_expires_at,
         COALESCE(a.needs_reauth, false)                          AS needs_reauth,
         NULLIF(btrim(a.access_token), '') IS NOT NULL            AS operational_token_present,
         a.account_metadata ->> 'token_type'                      AS metadata_token_type,
         a.account_metadata ->> 'flow'                            AS metadata_flow,
         -- Used only to compute a boolean hint below. Never returned.
         a.account_metadata -> 'granted_scopes'                   AS metadata_granted_scopes,
         COALESCE(b.verified_facebook_page_id,
                  a.account_metadata ->> 'facebook_page_id')      AS page_id,
         b.social_account_id IS NOT NULL                          AS has_binding,
         b.evidence_source                                        AS binding_evidence_source,
         COALESCE(g.lifecycle = 'active'
                  AND NULLIF(btrim(g.token), '') IS NOT NULL
                  AND (g.token_expires_at IS NULL OR g.token_expires_at > now()), false)
                                                                  AS protected_user_token_usable
    FROM public.social_accounts a
    LEFT JOIN public.facebook_user_credential_bindings b
           ON b.social_account_id = a.id AND b.user_id = a.user_id
    LEFT JOIN public.facebook_user_credentials g
           ON g.id = b.credential_id AND g.user_id = b.user_id
   WHERE a.platform = 'instagram' AND a.is_active
),
joined AS (
  SELECT ig.*,
         c.social_account_id IS NOT NULL                          AS capability_present,
         c.permission_read_state, c.scopes_read_at, c.credential_generation,
         c.generation_reason, c.last_read_error_code,
         -- Same hint begin_analytics_legacy_bootstrap uses. A hint, not authority.
         COALESCE(c.login_kind,
                  CASE WHEN ig.ig_auth_type = 'business_login' OR ig.page_id IS NULL
                       THEN 'direct' ELSE 'page_linked' END)      AS login_kind,
         c.login_kind IS NOT NULL                                 AS login_kind_trusted,
         p.id IS NOT NULL                                         AS page_row_present,
         COALESCE(p.is_active AND NOT COALESCE(p.needs_reauth, false), false)
                                                                  AS page_row_usable,
         NULLIF(btrim(p.account_metadata ->> 'user_token'), '') IS NOT NULL
                                                                  AS page_user_token_present,
         -- The worker also accepts a protected User grant bound to the linked Page
         -- (begin_analytics_legacy_bootstrap: b.social_account_id IN (a.id, source.id)).
         COALESCE(p.page_protected_user_token_usable, false)      AS page_protected_user_token_usable,
         j.state AS bootstrap_state, j.reason_code AS bootstrap_reason, j.installed AS bootstrap_installed,
         j.attempts AS bootstrap_attempts, j.retry_at AS bootstrap_retry_at, j.updated_at AS bootstrap_updated_at,
         (SELECT account_ids FROM policy) @> jsonb_build_array(ig.id::text) AS in_bootstrap_policy,
         c.granted_scopes
    FROM ig
    LEFT JOIN public.instagram_account_capabilities c
           ON c.social_account_id = ig.id AND c.user_id = ig.user_id
    LEFT JOIN LATERAL (
           SELECT s.id, s.is_active, s.needs_reauth, s.account_metadata,
                  EXISTS (SELECT 1
                            FROM public.facebook_user_credential_bindings pb
                            JOIN public.facebook_user_credentials pg
                              ON pg.id = pb.credential_id AND pg.user_id = pb.user_id
                           WHERE pb.social_account_id = s.id AND pb.user_id = s.user_id
                             AND pg.lifecycle = 'active'
                             AND NULLIF(btrim(pg.token), '') IS NOT NULL
                             AND (pg.token_expires_at IS NULL OR pg.token_expires_at > now()))
                                                                  AS page_protected_user_token_usable
             FROM public.social_accounts s
            WHERE s.user_id = ig.user_id AND s.platform = 'facebook'
              AND s.platform_user_id = ig.page_id
            ORDER BY s.id LIMIT 1) p ON true
    LEFT JOIN public.analytics_legacy_bootstrap_jobs j ON j.social_account_id = ig.id
),
classified AS (
  SELECT joined.*,
         CASE login_kind WHEN 'direct' THEN 'instagram_business_content_publish'
                         ELSE 'instagram_content_publish' END     AS required_scope,
         CASE
           WHEN NOT capability_present                            THEN 'missing'
           WHEN permission_read_state <> 'ok' OR scopes_read_at IS NULL THEN 'not_authoritative'
           WHEN NOT (CASE login_kind WHEN 'direct' THEN 'instagram_business_content_publish'
                                     ELSE 'instagram_content_publish' END = ANY (granted_scopes))
                                                                  THEN 'authoritative_without_publish_scope'
           ELSE 'eligible'
         END                                                      AS capability_state
    FROM joined
),
hinted AS (
  SELECT classified.*,
         -- true: the stored hint lists the publish scope. false: it lists scopes but not that one.
         -- null: no usable hint (absent, JSON null, object, scalar or empty array).
         -- Nested CASE: AND does not guarantee that the type check runs before the length.
         CASE WHEN jsonb_typeof(metadata_granted_scopes) = 'array' THEN
           CASE WHEN jsonb_array_length(metadata_granted_scopes) > 0
                THEN metadata_granted_scopes @> to_jsonb(required_scope) END
         END                                                      AS publish_scope_hint,
         -- An existing protected grant is reused, so the install attaches this account
         -- to a credential that other accounts may already share.
         (protected_user_token_usable OR page_protected_user_token_usable)
                                                                  AS attaches_shared_grant
    FROM classified
)
SELECT id AS social_account_id, user_id, platform_username, connected_at,
       login_kind, login_kind_trusted, required_scope, capability_state,
       permission_read_state, credential_generation, generation_reason, last_read_error_code,
       operational_token_present, needs_reauth,
       (token_expires_at IS NOT NULL AND token_expires_at <= now()) AS token_expired,
       platform_user_id ~ '^[0-9]+$'                              AS platform_user_id_numeric,
       metadata_token_type, metadata_flow, publish_scope_hint,
       has_binding, binding_evidence_source, protected_user_token_usable,
       page_protected_user_token_usable, attaches_shared_grant,
       page_id IS NOT NULL AS page_id_known, page_row_present, page_row_usable, page_user_token_present,
       in_bootstrap_policy, bootstrap_state, bootstrap_reason, bootstrap_installed,
       bootstrap_attempts, bootstrap_retry_at, bootstrap_updated_at,
       -- Inventory-specific triage/precedence sort column (forecast only — NOT
       -- an exhaustive classification or exact mirror of
       -- begin_analytics_legacy_bootstrap runtime refusals):
       --   1. Inventory-only flags vs. runtime refusals: at runtime,
       --      begin_analytics_legacy_bootstrap emits 'token_invalid' for
       --      (NOT a.is_active OR needs_reauth OR token_expires_at <= clock_timestamp())
       --      — it does NOT check operational_token_present here, while the
       --      selected credential candidate is checked separately for
       --      'stored_user_credential_missing' — and emits
       --      'account_identity_invalid' ('blocked') only for blank/null
       --      platform_user_id (not non-blank alphanumeric IDs). Because this
       --      inventory CASE conservatively groups missing operational tokens
       --      and non-numeric/blank platform_user_id under 'reconnect_token_unusable'
       --      — while a NULL platform_user_id evaluates (platform_user_id !~ '^[0-9]+$')
       --      as NULL (not true) and can fall through to 'bootstrap' or
       --      'bootstrap_no_story_gain' — treat these as inventory-only flags
       --      and use the persisted job's reason_code for actual live refusals.
       --      RECONCILE THE JOB WITH THE RUN UNDER REVIEW FIRST: the joined
       --      job row is the account's most recent persisted job, NOT a result
       --      tied to the run under review. An account can become dispatchable
       --      again once its inputs move and the dispatcher re-evaluates it, so
       --      an EARLIER attempt's state and reason_code can still be visible
       --      before the new run records an outcome. Verify BOTH the state and
       --      the reason_code against the run under review before acting on a
       --      live refusal; a job row that does not match the run is stale and
       --      is NEVER a reason to request a reconnect.
       --      Operators MUST check platform_user_id_numeric IS NOT TRUE
       --      (false OR NULL) across ALL inventory rows regardless of
       --      predicted_outcome bucket (including rows classified as
       --      'bootstrap') and route every such row to support review first
       --      before admitting any account to an allowlist, inspect
       --      platform_user_id_numeric alongside operational_token_present,
       --      needs_reauth, and token_expired to separate identity failures from
       --      token failures, and inspect login_kind, page_id_known,
       --      page_row_usable, and attaches_shared_grant: for overlapping
       --      page_linked cases with NOT page_row_usable or NOT page_id_known,
       --      if attaches_shared_grant = true AND page_id_known = true, verify
       --      the validity of the protected grant before requesting a Page
       --      relink alongside the Instagram reconnect.
       --   2. Protected grant vs. legacy Page usability: runtime raises
       --      'linked_page_unavailable' only when candidate_source = 'legacy_page',
       --      whereas this CASE conservatively routes any page_linked row with
       --      NOT page_row_usable to 'reconnect_linked_page_unavailable'. For
       --      accounts with attaches_shared_grant = true AND page_id_known = true,
       --      verify the validity of the protected grant before requesting a Page
       --      relink.
       CASE
         WHEN capability_state = 'authoritative_without_publish_scope' THEN 'reconnect_publish_scope_not_granted'
         WHEN needs_reauth OR NOT operational_token_present
              OR (token_expires_at IS NOT NULL AND token_expires_at <= now())
              OR platform_user_id !~ '^[0-9]+$'                   THEN 'reconnect_token_unusable'
         WHEN login_kind = 'direct'                               THEN 'reconnect_direct_login'
         WHEN login_kind = 'page_linked' AND NOT page_row_usable  THEN 'reconnect_linked_page_unavailable'
         WHEN NOT attaches_shared_grant AND NOT page_user_token_present
                                                                  THEN 'reconnect_page_token_only'
         WHEN bootstrap_state IN ('needs_reconnect', 'blocked')   THEN 'reconnect_bootstrap_already_refused'
         WHEN publish_scope_hint IS FALSE                         THEN 'bootstrap_no_story_gain'
         ELSE 'bootstrap'
       END                                                        AS predicted_outcome
  FROM hinted
 WHERE capability_state <> 'eligible'
 ORDER BY predicted_outcome, user_id, platform_username;

\if :{?inventory_define_only}
\else
ROLLBACK;
\endif
