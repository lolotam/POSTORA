#!/usr/bin/env bash
# ============================================================================
# db-harness.sh — Postgres integration-test harness (deliverable 0.3).
#
# DESIGN: baseline + delta. The migration history is NOT replayable from
# scratch: 12 of the 253 migrations can only ever succeed against the one
# production database (see supabase/tests/README.md — worst is
# 20260323202049, which inserts ai_models rows with a provider_id hardcoded
# to a UUID that no migration ever creates). A replay can never be green,
# and a harness that tolerates failures proves nothing.
#
# What this proves instead: that migrations NEWER than a committed baseline
# apply cleanly to today's production shape, and that the SQL suites pass on
# the result — on every push and PR.
#
# Steps (each must succeed, or the run stops and names the step):
#   0. safety: refuse production-looking database names; require superuser
#   1. validate the baseline contract locally (file + marker, see below)
#   2. drop + create HARNESS_DB_NAME on the server DB_URL points at
#   3. prep: extensions schema + extensions the baseline needs but a
#      schema-only dump never carries, then drop any existing copies of the
#      four schemas the dump recreates (pg_dump emits unconditional
#      CREATE SCHEMA for each; `public` exists in every fresh database and
#      this image also templates auth/storage/realtime into new databases
#      some time after boot), then ensure the supabase_realtime publication
#      exists (publications are database-level objects and are NOT included
#      in a schema-filtered dump, but migrations ALTER this one)
#   4. restore supabase/tests/baseline_schema.sql
#   5. apply ONLY migrations strictly newer than the baseline marker
#   5a. seed one auth.users row (partner_api_test.sql takes
#      `(select id from auth.users limit 1)` as an owner). It runs before 5b:
#      the disposable legacy rows the backfill has to classify are owned by it.
#   5b. the deployment steps of the post-quota rollout, over three disposable
#      legacy rows of public.posts, and the check that the backfill
#      classified them
#   6. run the SQL suites:
#        partner_api_test.sql             rolls itself back
#        partner_api_tenancy_negative.sql self-cleaning; MUST run as
#                                          superuser — it SET ROLEs away from
#                                          it, or its grant checks would be
#                                          vacuous (superuser bypasses them)
#        whatsapp_workspace_crm.sql       pgTAP; rolls itself back
#        import_whatsapp_contacts_to_workspace.sql  pgTAP; rolls itself back
#      supabase/tests/partner_api_race_fixture.sql is deliberately NOT run:
#      it is a fixture for the manual two-session concurrency rehearsal, not
#      a suite; applying it on its own proves nothing.
#
# BASELINE CONTRACT — supabase/tests/baseline_schema.sql
#   * FIRST line, exactly:  -- BASELINE_MIGRATION: <filename>.sql
#     naming the newest supabase/migrations/*.sql file the dump contains.
#     A missing/corrupt marker, or one naming a migration that does not
#     exist, is a LOUD failure — never a silent skip or re-application.
#   * Body: a schema-only dump of the PRODUCTION schemas that `public`
#     objects depend on:
#       pg_dump --schema-only --no-owner \
#         --schema=public --schema=auth --schema=storage --schema=realtime \
#         <production connection>
#     - auth/storage/realtime are included because public tables FK to
#       auth.users and public policies call auth.uid()/storage.foldername();
#       a public-only dump cannot restore without them.
#     - `extensions` is deliberately NOT dumped: a schema-filtered pg_dump
#       emits unconditional `CREATE SCHEMA` for every schema it carries, so
#       anything prep creates here would collide at restore time. Prep
#       creates the extensions schema and the extensions instead.
#     - --no-owner so the dump restores regardless of which superuser runs
#       it; do NOT add --no-privileges — the tenancy suite asserts the
#       production GRANT surface, which the ACLs in the dump carry.
#   * Target server: the supabase/postgres image (CI pins
#     supabase/postgres:17.6.1.158). The Supabase roles (anon,
#     authenticated, service_role, ...) are created cluster-wide by that
#     image, so the dump's GRANTs resolve. A vanilla postgres server will
#     fail at the first GRANT — that is intentional, not a bug.
#   * Regeneration procedure: supabase/tests/README.md.
#
# pg_cron note: pg_cron refuses CREATE EXTENSION in any database except the
# one named by cron.database_name (a postmaster-level setting). Start the
# server with:
#   -c cron.database_name=$HARNESS_DB_NAME \
#     -c shared_preload_libraries=pg_cron,pg_net,pgsodium,supabase_vault
# CI does exactly this. pg_cron and pg_net have to be preloaded or the
# migrations that schedule jobs fail. supabase_vault has to be preloaded too:
# its root key is loaded only from vault.getkey_script during preload, and
# CREATE EXTENSION alone leaves create_secret unable to derive a key.
# pgsodium is preloaded beside it, matching the image. Without cron the
# harness still runs — prep prints a NOTICE and a migration that needs cron
# fails loudly with the hint below.
#
# Usage:
#   DB_URL='postgres://supabase_admin:pass@localhost:5432/postgres' \
#     HARNESS_DB_NAME=partner_api_harness bash scripts/db-harness.sh
#   or:  bash scripts/db-harness.sh 'postgres://user:pass@host:5432/postgres'
#
# THIS SCRIPT DROPS AND CREATES DATABASES. The name guard below is a
# seatbelt, not a guarantee: point it only at servers you are willing to
# lose.
# ============================================================================
set -euo pipefail
set +x            # never trace: DB_URL carries a password and xtrace prints it
export LC_ALL=C   # deterministic filename ordering everywhere in this script

DB_URL="${1:-${DB_URL:-}}"
HARNESS_DB_NAME="${HARNESS_DB_NAME:-partner_api_harness}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATIONS_DIR="$REPO_ROOT/supabase/migrations"
TESTS_DIR="$REPO_ROOT/supabase/tests"
BASELINE="$TESTS_DIR/baseline_schema.sql"
# Ordered on purpose: the partner suite rolls back; the tenancy suite
# self-cleans and commits (its cascade-survival check needs committed
# state, which is also why it cannot join the rolling-back suite); the two
# pgTAP suites roll back and seed their own auth.users.
SUITES=(
  partner_api_test.sql
  partner_api_tenancy_negative.sql
  partner_api_credential_lifecycle.sql
  partner_api_dispatch_intents.sql
  partner_media_tenancy.sql
  partner_webhook_outbox.sql
  partner_webhook_phase6_events.sql
  publishing_seam.sql
  hybrid_connectors.sql
  comment_workflow.sql
  youtube_composio_provider.sql
  youtube_comments.sql
  youtube_upload_sessions.sql
  youtube_token_refresh.sql
  partner_posts.sql
  partner_media_scan_state.sql
  partner_usage_counters.sql
  partner_key_environment.sql
  partner_hub_admin.sql
  whatsapp_workspace_crm.sql
  import_whatsapp_contacts_to_workspace.sql
  social_contacts.sql
  byok_provider_keys.sql
  log_system_event.sql
  ai_chat_list_policy.sql
  ai_text_category_ladders.sql
  ai_triage_list_policy.sql
  ai_agent_auth_tools.sql
  ai_text_override_auth.sql
  ai_agent_dashboard.sql
  agent_procedures.sql
  ai_thread_message_owner.sql
  agent_test_limits.sql
  agent_procedures_b.sql
  whatsapp_scheduled_sender.sql
  media_file_providers_server_managed.sql
  media_retention.sql
  media_upload_quota.sql
  media_video_evidence_600.sql
  media_upload_limits.sql
  deferred_publishes.sql
  instagram_story_recording.sql
  publish_requests.sql
  ai_image_jobs_worker.sql
  ai_image_admission.sql
  ai_image_admission_concurrency.sql
  ai_image_source_settings.sql
  ai_image_byo_request_dedup.sql
  ai_image_byo_sync_reservation.sql
  cron_run_lease.sql
  tiktok_review_lifecycle.sql
  whatsapp_account_continuity.sql
  whatsapp_account_delete_cascades_connectors.sql
  store_webhook_silence.sql
  whatsapp_number_mismatch.sql
  whatsapp_account_setup_move.sql
  whatsapp_disconnect_alerts.sql
  whatsapp_delete_requires_connector_admin.sql
  whatsapp_account_operation_claims.sql
  instagram_capabilities.sql
  analytics_legacy_bootstrap.sql
  analytics_legacy_bootstrap_races.sql
  instagram_capability_backfill_inventory.sql
  instagram_capability_bootstrap_revert.sql
  analytics_direct_identity_recovery.sql
  analytics_direct_identity_races.sql
  facebook_user_credential_bindings.sql
  social_account_disconnect_credentials.sql
  instagram_tracking_schema.sql
  instagram_durable_collection_jobs.sql
  meta_pending_selection_secret_boundary.sql
  meta_oauth_attempt_lifecycle.sql
  youtube_oauth_attempts.sql
  youtube_oauth_attempts_v2.sql
  youtube_refresh_lease.sql
  meta_account_refresh_lifecycle.sql
  meta_oauth_identity_alias.sql
  meta_page_token_reconciliation.sql
  meta_protected_refresh_cadence.sql
  competitor_collection_results.sql
  competitor_capture_coverage.sql
  competitor_tracking_report.sql
  competitor_weekly_inventory_projection.sql
  competitor_retention.sql
  competitor_retention_cron.sql
  instagram_direct_collection_credential.sql
  instagram_collection_rollout_controls.sql
  instagram_collection_daily_dispatch.sql
  instagram_collection_cron.sql
  instagram_collection_http_fences.sql
  facebook_analytics_all.sql
  facebook_analytics_all_races.sql
  analytics_policy_operator_controls.sql
  analytics_policy_operator_races.sql
  meta_owned_analytics_history.sql
  meta_owned_analytics_claim_fairness.sql
  meta_owned_analytics_worker_admission.sql
  meta_owned_analytics_worker_progress.sql
  meta_owned_analytics_inventory.sql
  meta_owned_analytics_retention.sql
  meta_owned_analytics_cron.sql
  meta_owned_analytics_capture_failures.sql
  meta_owned_analytics_reports.sql
  owner_analytics_readiness.sql
  instagram_report_snapshot.sql
  meta_owned_analytics_truncation.sql
  meta_owned_inventory_checkpoint_coverage.sql
  instagram_owner_period_reach.sql
  mcp_analytics_owner_boundaries.sql
  analytics_agent_receipts.sql
  instagram_owner_enqueue_reconnect_required.sql
  background_jobs.sql
  instagram_story_jobs.sql
  agent_handoff_messages.sql
  agent_handoff_claim_lease.sql
  agent_handoff_claim_atomicity.sql
  agent_handoff_tenant_binding.sql
  agent_handoff_legacy_claim_lease.sql
  agent_conversation_mode_expiry_marker.sql
  agent_handoff_ack_terminal_claim.sql
  agent_handoff_legacy_claim_ownership.sql
  agent_handoff_conversation_binding.sql
  agent_handoff_tenant_less_revoke.sql
  agent_handoff_retirement.sql
  ai_provider_oauth.sql
  ai_provider_health.sql
  ai_model_catalog_contract.sql
  ai_oauth_openrouter.sql
  ai_model_catalog_refresh.sql
  youtube_comment_operations.sql
  youtube_stage4_key_integrity.sql
  youtube_analytics_stage5_rollout.sql
  youtube_weighted_rate_limit.sql
  stripe_webhook_562.sql
  write_ai_health_catalog_fence.sql
  ai_oauth_atomic_state_consume.sql
  user_ai_oauth_connections.sql
  user_ai_oauth_connections_race.sql
  post_quota_reservation.sql
  post_quota_reservation_races.sql
  post_quota_lock_refusal.sql
  post_quota_advisory_consistency.sql
  post_quota_down.sql
  tiktok_publish_attempts.sql
  tiktok_receipt_revalidation.sql
  tiktok_publish_attempts_races.sql
  tiktok_draft_request_245.sql
  byo_generation_admission_697.sql
  media_upload_keys_621.sql
)
# These fixtures build their own focused schema and apply the migration under
# test. They must never run against the restored production-shaped database.
ISOLATED_SUITES=(website_setup_jobs.sql)
ISOLATED_DB_NAME=website_setup_test
# Release manifest catalog proof (#784). Off by default; the transport-proof
# job sets RELEASE_CATALOG_PROOF=1. See the release catalog section above the
# migration loop.
RELEASE_CATALOG_PROOF="${RELEASE_CATALOG_PROOF:-0}"
RELEASE_CATALOG_TMP=""
RELEASE_CATALOG_FIXTURE_TMP=""
RELEASE_CATALOG_FIXTURE_PRE=""
RELEASE_CATALOG_FIXTURE_POST=""
SEED_USER_ID="0e5eeee1-0000-4000-8000-000000000001"
SEED_USER_EMAIL="harness-seed@example.invalid"

STEP="setup"
trap 'echo "" >&2; echo "db-harness: FAILED at step: $STEP" >&2' ERR

fail() {  # fail <exit-code> <message-lines...>
  local code="$1"; shift
  echo "db-harness: $*" >&2
  exit "$code"
}

# --- 0. safety: never touch anything that smells like production -----------

# Defined here, above the first failure path, because two early exits used to
# interpolate the raw DB_URL and leaked its password. A redactor that only
# exists further down protects only the exits below it.
redact() {  # redact <url> -> mask credentials wherever a URI can carry them
  # TWO places, not one. An authority-only redactor leaves
  # `?password=...` in plain sight, and libpq accepts credentials there.
  printf '%s' "$1" \
    | sed -E 's#(://)[^/@]*@#\1***@#' \
    | sed -E 's#([?&](password|passfile|sslpassword|sslkey)=)[^&]*#\1***#g'
}
prod_like() {
  # Lowercased first: '/Production' and '/LIVE' are the same danger as
  # '/production', and a case-sensitive guard waves them through.
  local n
  n="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  # '*production*' needs no case of its own: '*prod*' already covers it.
  case "$n" in
    *prod*|*live*|*primary*) return 0 ;;
    *) return 1 ;;
  esac
}
if [ -z "$DB_URL" ]; then
  fail 2 "DB_URL is not set. Usage:
  DB_URL='postgres://user:pass@host:5432/postgres' bash scripts/db-harness.sh
  or:  bash scripts/db-harness.sh 'postgres://user:pass@host:5432/postgres'"
fi
# HARNESS_DB_NAME is interpolated into DROP DATABASE / CREATE DATABASE. It is
# an environment variable, so it is untrusted input to a destructive statement:
# without this it accepts quotes and semicolons and becomes SQL injection with
# DROP privileges. A plain lowercase identifier is all a throwaway database
# ever needs.
case "$HARNESS_DB_NAME" in
  *[!a-z0-9_]*|"" )
    fail 2 "REFUSING: HARNESS_DB_NAME='$HARNESS_DB_NAME' is not a plain identifier.
  Allowed: lowercase letters, digits and underscore. This value is
  interpolated into DROP DATABASE." ;;
esac
# THE DISPOSABLE NAMING CONTRACT, repository-wide.
#
# The harness database is dropped and recreated by this script, and the SQL
# suites that disconnect a canonical provider refuse to run against anything
# that is not a disposable harness database. Both sides enforce the SAME
# contract, so the rule lives here too: a throwaway harness database must
# start with a lowercase letter, use only [a-z0-9_], and end in '_harness'.
#
# The glob runs under LC_ALL=C (exported above), so the character classes are
# byte-wise and never locale-dependent.
case "$HARNESS_DB_NAME" in
  [a-z]*_harness) : ;;
  * )
    fail 2 "REFUSING: HARNESS_DB_NAME='$HARNESS_DB_NAME' does not follow the disposable naming contract.
  A throwaway harness database must start with a lowercase letter, use only
  [a-z0-9_], and end in '_harness' (for example 'partner_api_harness').
  This script drops and creates that database, and the SQL suites that refuse
  to touch a shared database check the same contract." ;;
esac
if prod_like "$HARNESS_DB_NAME"; then
  fail 2 "REFUSING: harness database name '$HARNESS_DB_NAME' looks production-like.
  This script drops and creates databases. Point it at a throwaway server."
fi
MAINT_DB="$(printf '%s' "$DB_URL" | sed -nE 's#.*/([^/?]+)(\?.*)?$#\1#p')"
if [ -z "$MAINT_DB" ]; then
  fail 2 "REFUSING: the connection string names no database (got '$(redact "$DB_URL")').
  Name a maintenance database explicitly, e.g. .../postgres — the harness
  creates '$HARNESS_DB_NAME' itself."
fi
case "$MAINT_DB" in
  *[@:]*)
    fail 2 "REFUSING: could not parse a database name out of '$(redact "$DB_URL")'
  (got '$MAINT_DB', which still looks like host/user fragments). Name a
  maintenance database explicitly, e.g. .../postgres." ;;
esac
# Checked BEFORE libpq decodes it, so '/pr%6fduction' would slip past the
# prod_like test below and connect to `production`. Rather than reimplement
# libpq PERCENT-DECODES query keywords before matching them against connection
# options, so `%64bname=production` is `dbname=production` and `%70assword=` is
# `password=`. Both walked straight past an earlier version of this guard and
# past the redactor. Rather than reimplement libpq's decoding in bash, refuse a
# query string containing any percent-encoding at all: the harness has no
# legitimate use for one, and "cannot tell what this decodes to" is not a state
# a guard on a destructive script should proceed from.
case "$DB_URL" in
  *\?*%*)
    fail 2 "REFUSING: the connection string's query contains percent-encoding.
  libpq decodes query keywords before matching them, so an encoded key such as
  %64bname= is dbname= by the time it reaches the server, while these checks
  would still be reading it as literal text. Pass unencoded parameters." ;;
esac
# libpq accepts connection parameters in the URI query string, and dbname=
# there OVERRIDES the path. A guard that only inspects the path can be walked
# straight past with `.../scratch?dbname=production`. Rather than reimplement
# libpq's precedence rules in bash, refuse a URL that carries any query
# parameter capable of redirecting the connection.
case "$DB_URL" in
  *[?\&]dbname=*|*[?\&]host=*|*[?\&]hostaddr=*|*[?\&]service=*|*[?\&]port=*)
    fail 2 "REFUSING: the connection string carries a query parameter that can
  redirect the connection (dbname=, host=, hostaddr=, service= or port=).
  libpq lets those override the URL's own path, so the safety checks below
  would be inspecting one target while psql connects to another. Put the
  database in the path instead." ;;
esac
case "$MAINT_DB" in
  *%*)
    fail 2 "REFUSING: the database name in the connection string is
  percent-encoded ('$MAINT_DB'). This script cannot safely tell what it
  decodes to before connecting. Pass a plain database name." ;;
esac
if prod_like "$MAINT_DB"; then
  fail 2 "REFUSING: the connection string targets database '$MAINT_DB', which looks production-like."
fi
if [ "$MAINT_DB" = "$HARNESS_DB_NAME" ]; then
  fail 2 "REFUSING: the connection string already targets the harness database '$HARNESS_DB_NAME'.
  Connect to a maintenance database (e.g. 'postgres'); the harness creates '$HARNESS_DB_NAME' itself."
fi
if [ "$MAINT_DB" = "$ISOLATED_DB_NAME" ] || [ "$HARNESS_DB_NAME" = "$ISOLATED_DB_NAME" ]; then
  fail 2 "REFUSING: '$ISOLATED_DB_NAME' is reserved for the isolated SQL suite.
  Neither the maintenance nor the baseline harness database may use that name."
fi
command -v psql >/dev/null 2>&1 || fail 2 "psql is required but not on PATH"

# URL for the harness database: swap the path component of DB_URL.
# The scheme must be matched up to '://' — an earlier version of this regex
# omitted the colon and silently matched nothing, leaving every subsequent
# step pointed at the MAINTENANCE database (dropping its schemas!). The
# current_database() check below now makes any rewrite failure loud.
#
# The QUERY STRING is kept: the connection parameters (sslmode, options, ...)
# are part of the connection the caller asked for, and dropping them would
# change how the harness talks to the server. They were validated before they
# got here (percent-encoding and redirecting keywords are refused), and group 2
# is empty when DB_URL carries no query string.
harness_url() {
  local target_db="${1:-$HARNESS_DB_NAME}"
  printf '%s' "$DB_URL" | sed -E "s#^([a-zA-Z][a-zA-Z0-9+.-]*://[^/]*/)[^/?]*(\?.*)?\$#\1$target_db\2#"
}

PSQL_COMMON=(-X --set=ON_ERROR_STOP=1)

echo "db-harness: maintenance database : $MAINT_DB"
echo "db-harness: harness database     : $HARNESS_DB_NAME (dropped + recreated)"

# THE PER-RUN MARKER TAG.
#
# Every database this run creates is stamped with the run id, so a later
# teardown can prove the database is STILL this run's before it drops it: a
# concurrent run that replaced the database in the meantime is never dropped
# by us. The tag is a plain identifier - it travels inside the database
# comment and inside the ownership regex.
HARNESS_RUN_ID="run_$$_$(date +%s)_${RANDOM}"
case "$HARNESS_RUN_ID" in
  ''|*[!a-z0-9_-]* )
    fail 2 "the generated run id '$HARNESS_RUN_ID' is not a plain identifier" ;;
esac

# THE OWNERSHIP STATUS OF A DATABASE.
#
# The status is computed IN SQL and is exactly one of three values:
#   absent  - no database with that name
#   owned   - the database carries a harness marker
#   foreign - the database exists and is NOT ours
#
# WITHOUT an expected run id, a marker is ours when it is exactly
# 'postora_disposable_harness', optionally followed by ':<run tag>'.
# The comparison is ANCHORED with \A...\Z on purpose: in PostgreSQL's POSIX
# regex '$' also matches BEFORE a trailing newline, so a comment of
# 'postora_disposable_harness' || E'\n' would pass a '$' anchored pattern.
# \A...\Z rejects it. The regex is a DOLLAR-QUOTED literal, so the backslashes
# stay literal whether standard_conforming_strings is on or off.
#
# WITH an expected run id, the marker must be EXACTLY that run's marker:
# 'postora_disposable_harness:<run id>'. A database another run created (or
# another run replaced) is 'foreign', and is never dropped.
#
# NOTHING is interpolated into the SQL: the database name and the expected
# marker travel as psql variables and are referenced as :'name' / :'marker'.
# The run id is validated as a plain identifier BEFORE any psql call, so it
# cannot carry a quote into a superuser statement.
db_ownership_status() {
  local target_db="$1"
  local expected_run_id="${2:-}"
  local expected_marker
  case "$target_db" in
    ''|*[!a-z0-9_]* )
      echo "db-harness: REFUSING: '$target_db' is not a plain database name" >&2
      return 2
      ;;
  esac
  if [ -n "$expected_run_id" ]; then
    case "$expected_run_id" in
      *[!A-Za-z0-9_-]* )
        echo "db-harness: REFUSING: the expected run id '$expected_run_id' is not a plain identifier" >&2
        return 2
        ;;
    esac
    expected_marker="postora_disposable_harness:$expected_run_id"
    # The query goes through STDIN, not -c: psql only interpolates :'variables'
    # in a query it reads, and never in a -c command.
    psql "${PSQL_COMMON[@]}" "$DB_URL" -Atq \
      -v "target_db=$target_db" -v "expected_marker=$expected_marker" 2>/dev/null <<'SQL'
SELECT CASE
         WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = :'target_db')
           THEN 'absent'
         WHEN (SELECT pg_catalog.shobj_description(oid, 'pg_database')
                 FROM pg_catalog.pg_database WHERE datname = :'target_db')
              IS NOT DISTINCT FROM :'expected_marker'
           THEN 'owned'
         ELSE 'foreign'
       END
SQL
  else
    psql "${PSQL_COMMON[@]}" "$DB_URL" -Atq \
      -v "target_db=$target_db" 2>/dev/null <<'SQL'
SELECT CASE
         WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = :'target_db')
           THEN 'absent'
         WHEN (SELECT pg_catalog.shobj_description(oid, 'pg_database')
                 FROM pg_catalog.pg_database WHERE datname = :'target_db')
              ~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$
           THEN 'owned'
         ELSE 'foreign'
       END
SQL
  fi
}

# DROP A DISPOSABLE DATABASE, BUT ONLY IF IT IS OURS.
#
#   owned   -> drop it
#   absent  -> nothing to do (never drop)
#   foreign -> refuse: the harness must never drop a database somebody else
#              owns, not even one that merely looks disposable
#
# With a second argument, only THAT run's database is droppable.
#
# It RETURNS 2 on a refusal instead of exiting: a caller that treats the drop
# as best-effort must be able to carry on, and a caller that needs the drop
# to have happened writes `|| exit $?`.
drop_owned_disposable_db() {
  local target_db="$1"
  local expected_run_id="${2:-}"
  local status
  status="$(db_ownership_status "$target_db" "$expected_run_id")" || return 2
  case "$status" in
    owned)
      psql "${PSQL_COMMON[@]}" "$DB_URL" -q -c "drop database \"$target_db\" with (force)"
      ;;
    absent)
      : # nothing to drop
      ;;
    foreign)
      if [ -n "$expected_run_id" ]; then
        echo "db-harness: REFUSING: database '$target_db' is not owned by run '$expected_run_id' (no matching 'postora_disposable_harness' marker). Drop or rename it manually, or choose a fresh disposable name." >&2
      else
        echo "db-harness: REFUSING: database '$target_db' is not owned by this harness (no 'postora_disposable_harness' marker). Drop or rename it manually, or choose a fresh disposable name." >&2
      fi
      return 2
      ;;
    * )
      echo "db-harness: REFUSING: the ownership status of database '$target_db' is not one of absent/owned/foreign (got '$status')" >&2
      return 2
      ;;
  esac
}

# THE MAINTENANCE-DB SESSION LOCK.
#
# The harness owns the databases it creates for the WHOLE run, so a second
# db-harness run against the same server must not start in parallel: it would
# drop and recreate the database under the first run's feet.
#
# A SESSION-level advisory lock on the MAINTENANCE database does that: it
# outlives the statement that took it (a transaction-level lock would not),
# and it is released when the holding session ends.
#
# The lock is held by a BACKGROUND psql whose session stays open, and the
# script talks to it through two FIFOs: one for the queries, one for the
# answers. The background psql flushes every answer immediately (verified on
# supabase/postgres:17.6.1.158), so the script never hangs; the answers are
# read with a timeout anyway.
#
# Both database names are locked, in a deterministic order, so two concurrent
# runs can never deadlock on each other, and so the shared isolated database
# is protected for the whole run too.
#
# THE LOCK LIVES IN THE CANONICAL 'postgres' DATABASE, whatever DB_URL named.
# Two runs on the same cluster that name DIFFERENT maintenance databases
# (postgres vs template1 vs anything else) would otherwise take their locks
# in different databases and never see each other. LOCK_URL always points at
# 'postgres', so both runs serialize inside the exact same database.
LOCK_URL=""
LOCK_BACKEND_PID=""
LOCK_BACKEND_START=""
HARNESS_LOCK_DIR=""
HARNESS_LOCK_PID=""
HARNESS_WATCHDOG_PID=""

# THE ARMED CONNECTION-RESTORE STATE.
#
# Before the swap closes a database to new connections, the database's OID and
# its original admission flag are recorded. If the run dies in between, the
# cleanup restores the admission - but ONLY for that exact OID, so a database
# that was replaced in the meantime is never touched.
ARMED_RESTORE_DB=""
ARMED_RESTORE_OID=""
ARMED_RESTORE_ALLOW=""
# The outcome of the last restore attempt: 'restored', 'mismatch', 'absent',
# or empty when the answer was indeterminate.
RESTORE_OUTCOME=""
# A SEQUENTIAL COUNTER for the guarded commands: it makes every application
# name unique inside a run, which is how the harness finds its own backend
# (and the backends derived from it) on the server side.
GUARDED_SEQ=0
# The database a critical (drain-on-fail) command works on: it is only used
# in the diagnostic that refuses an unresolved swap.
HARNESS_SWAP_TARGET_DB=""
# The application name of a backend whose termination could NOT be confirmed.
HARNESS_UNCONFIRMED_APP=""

# RESTORE AN ARMED DATABASE'S CONNECTION ADMISSION.
#
# Only the database that was armed, and only while it still carries the very
# same OID: a database that was replaced in the meantime keeps its own state.
#
# PATH A: the lock session ITSELF restores the database, while it still holds
# BOTH advisory locks - so no competing run can slip between the OID check and
# the ALTER DATABASE.
#
# PATH B: the lock session is gone, so a fresh session FIRST takes the
# advisory lock for this database, THEN checks the OID and restores - all
# inside ONE psql invocation.
restore_armed_db_connections() {
  if [ -z "${ARMED_RESTORE_DB:-}" ]; then
    return 0
  fi
  # Everything is validated before it goes anywhere near the server.
  case "$ARMED_RESTORE_DB" in
    ''|*[!a-z0-9_]* )
      echo "db-harness: ERROR: could not restore allow_connections on '$ARMED_RESTORE_DB' (oid=$ARMED_RESTORE_OID) — the database name is not a plain identifier, manual recovery may be needed" >&2
      return 2
      ;;
  esac
  case "$ARMED_RESTORE_OID" in
    ''|*[!0-9]* )
      echo "db-harness: ERROR: could not restore allow_connections on '$ARMED_RESTORE_DB' (oid=$ARMED_RESTORE_OID) — the oid is not a plain number, manual recovery may be needed" >&2
      return 2
      ;;
  esac
  case "$ARMED_RESTORE_ALLOW" in
    true|false) : ;;
    *)
      echo "db-harness: ERROR: could not restore allow_connections on '$ARMED_RESTORE_DB' (oid=$ARMED_RESTORE_OID) — the original flag '$ARMED_RESTORE_ALLOW' is not true/false, manual recovery may be needed" >&2
      return 2
      ;;
  esac

  # PATH A runs IN THE PARENT SHELL: a command substitution would run it in a
  # subshell, where the lock session could not be stopped and reaped.
  RESTORE_OUTCOME=""
  if [ -n "${HARNESS_LOCK_PID:-}" ] && kill -0 "$HARNESS_LOCK_PID" 2>/dev/null; then
    restore_via_lock_session
  fi
  if [ -z "$RESTORE_OUTCOME" ]; then
    # The lock session did not answer, or it answered something unexpected.
    # It is stopped AND REAPED HERE, so the server releases the advisory
    # locks before the fallback session tries to take them.
    echo "db-harness: warning: the lock session did not answer the restore request" >&2
    # The redirections are wrapped in a brace group: a BARE `exec ... 2>/dev/null`
    # would apply the stderr redirection to the SHELL itself and silence every
    # later diagnostic for the rest of the run.
    { exec 4>&-; } 2>/dev/null || true
    { exec 3<&-; } 2>/dev/null || true
    # The watchdog goes first, so it does not fire a spurious TERM during the
    # cleanup.
    if [ -n "${HARNESS_WATCHDOG_PID:-}" ]; then
      kill "$HARNESS_WATCHDOG_PID" 2>/dev/null || true
      wait "$HARNESS_WATCHDOG_PID" 2>/dev/null || true
      HARNESS_WATCHDOG_PID=""
    fi
    kill_lock_session
    # The server side is released explicitly too, so the advisory locks are
    # gone before the fallback session tries to take them.
    #
    # BOTH the pid AND the start time have to match: a pid alone is reused by
    # PostgreSQL, so terminating by pid could kill an unrelated backend that
    # happens to have the same number.
    if [ -n "${LOCK_BACKEND_PID:-}" ] && [ -n "${LOCK_BACKEND_START:-}" ]; then
      PGCONNECT_TIMEOUT=3 PGOPTIONS='-c statement_timeout=3000' \
        run_bounded_psql 4 -X -q -A -t --no-psqlrc -v ON_ERROR_STOP=1 "$LOCK_URL" \
        -v "lock_pid=$LOCK_BACKEND_PID" -v "lock_start=$LOCK_BACKEND_START" \
        >/dev/null 2>&1 <<'SQL' || true
SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
 WHERE pid = :'lock_pid'::int
   AND to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = :'lock_start';
SQL
    fi
    restore_via_fresh_session
  fi

  case "$RESTORE_OUTCOME" in
    restored|mismatch|absent)
      ARMED_RESTORE_DB=""
      ARMED_RESTORE_OID=""
      ARMED_RESTORE_ALLOW=""
      ;;
    *)
      # The diagnostic is NOT swallowed and the state is NOT cleared: the
      # operator needs the database, the oid and the original flag to recover
      # by hand.
      echo "db-harness: ERROR: could not restore allow_connections=$ARMED_RESTORE_ALLOW on '$ARMED_RESTORE_DB' (oid=$ARMED_RESTORE_OID) after failure — manual recovery may be needed" >&2
      ;;
  esac
  :
}

# RESTORE THROUGH THE LIVE LOCK SESSION.
#
# The lock session holds BOTH advisory locks, so it can check the OID and run
# the ALTER DATABASE with no competing run in between. The result is stored in
# RESTORE_OUTCOME (not printed): the caller runs this IN THE PARENT SHELL, so
# the lock session can be stopped and reaped here when it does not answer.
restore_via_lock_session() {
  local tag="res_${RANDOM}_$$" outcome=""
  RESTORE_OUTCOME=""
  # Every write to the lock FIFO goes through a SUB-SHELL: if the lock session
  # is already gone the write raises SIGPIPE, and a bare `} >&4` would take the
  # PARENT HARNESS SHELL down with it. In a sub-shell only the sub-shell dies,
  # and the fallback recovery takes over.
  (
    printf "\\set armed_db '%s'\n" "$ARMED_RESTORE_DB"
    printf "\\set armed_oid '%s'\n" "$ARMED_RESTORE_OID"
  ) >&4 || { RESTORE_OUTCOME=""; return 0; }
  outcome="$(lock_session_rpc "$tag" <<'SQL'
CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = :'armed_db') THEN 'absent'
  WHEN (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = :'armed_db') <> :'armed_oid' THEN 'mismatch'
  ELSE 'restore'
END
SQL
  )" || outcome=""
  case "$outcome" in
    absent|mismatch)
      RESTORE_OUTCOME="$outcome"
      return 0
      ;;
    restore) : ;;
    *)
      # The lock session did not answer (or answered something unexpected).
      RESTORE_OUTCOME=""
      return 0
      ;;
  esac
  # The ALTER and its tagged sentinel, in the SAME session (it holds both
  # locks). :armed_allow is allowlisted as true|false, so it expands to the SQL
  # boolean keyword and never to a quoted identifier.
  (
    printf "\\set armed_allow '%s'\n" "$ARMED_RESTORE_ALLOW"
    printf "ALTER DATABASE :\"armed_db\" WITH ALLOW_CONNECTIONS :armed_allow;\n"
    printf "SELECT '%s|restored';\n" "$tag"
  ) >&4 || { RESTORE_OUTCOME=""; return 0; }
  outcome="$(lock_session_await "$tag")" || outcome=""
  RESTORE_OUTCOME="$outcome"
  return 0
}

# RESTORE THROUGH A FRESH SESSION THAT TAKES THE LOCK FIRST.
#
# One psql invocation: the advisory lock is taken, the OID is checked and the
# ALTER DATABASE runs in the SAME session, so no competing run can interleave.
# The attempt is bounded (a connect and a statement timeout) and it is only
# repeated while the lock could not be taken.
restore_via_fresh_session() {
  local attempt outcome=""
  for attempt in 1 2 3; do
    outcome="$(PGCONNECT_TIMEOUT=5 PGOPTIONS='-c lock_timeout=5000 -c statement_timeout=5000' \
      run_bounded_psql 8 -X -q -A -t --no-psqlrc -v ON_ERROR_STOP=1 "$LOCK_URL" \
      -v "armed_db=$ARMED_RESTORE_DB" -v "armed_oid=$ARMED_RESTORE_OID" \
      -v "armed_allow=$ARMED_RESTORE_ALLOW" 2>/dev/null <<'SQL'
SELECT pg_try_advisory_lock(hashtext('postora_db_harness'), hashtext(:'armed_db')) AS lock_ok \gset
\if :lock_ok
  SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = :'armed_db') THEN 'absent'
           WHEN (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = :'armed_db') <> :'armed_oid' THEN 'mismatch'
           ELSE 'restore'
         END AS outcome,
         (SELECT count(*) FROM pg_catalog.pg_database
           WHERE datname = :'armed_db' AND oid::text = :'armed_oid') = 1 AS oid_matches \gset
  \if :oid_matches
    ALTER DATABASE :"armed_db" WITH ALLOW_CONNECTIONS :armed_allow;
    SELECT 'restored';
  \else
    SELECT :'outcome';
  \endif
\else
  SELECT 'locked';
\endif
SQL
    )" || outcome=""
    case "$outcome" in
      restored|mismatch|absent) break ;;
      *) sleep 1 ;;
    esac
  done
  RESTORE_OUTCOME="$outcome"
  return 0
}

# PUBLISH THE ACTIVE COMMAND, ATOMICALLY.
#
# One file holds the client pid and the application name of the command that
# is running right now. It is written to a temporary file and renamed, so a
# reader never sees a half-written record.
#
# THE RECORD ENDS WITH A NEWLINE: `read` returns 0 on a complete line and
# non-zero at the end of the file, so a record without a newline would make
# every reader treat a perfectly good read as a failure.
#
# AN EMPTY PID IS MEANINGFUL: it records that the client is gone while the
# SERVER side may still be running the query. The application name then stays
# available until the server confirms that no backend is left, so the cleanup
# can finish the bounded server-side termination.
#
# A FAILURE HERE IS FATAL for the command: if the running command cannot be
# recorded, nobody can stop it when the lock is lost, so the caller must not
# start it in the first place. The failure is therefore NOT swallowed.
publish_active_command() {
  local pid="$1" app="$2"
  [ -n "${HARNESS_LOCK_DIR:-}" ] || return 0
  local tmp="$HARNESS_LOCK_DIR/active.$$.$RANDOM"
  printf '%s|%s\n' "$pid" "$app" > "$tmp" || return 2
  mv -f "$tmp" "$HARNESS_LOCK_DIR/active" || return 2
  return 0
}

# SERIALIZE THE ACCESS TO THE ACTIVE RECORD.
#
# The record is READ by the watchdog, by the cleanup and by the command
# itself, and it is UPDATED by all of them. A directory is the mutex: it is
# created atomically and removed atomically. The wait is bounded, so a stale
# lock can never hang the run - the caller decides what to do about it.
acquire_active_lock() {
  local i
  [ -n "${HARNESS_LOCK_DIR:-}" ] || return 1
  for ((i = 0; i < 50; i++)); do
    if mkdir "$HARNESS_LOCK_DIR/active.lock" 2>/dev/null; then
      return 0
    fi
    sleep 0.02
  done
  return 1
}

release_active_lock() {
  [ -n "${HARNESS_LOCK_DIR:-}" ] || return 0
  rmdir "$HARNESS_LOCK_DIR/active.lock" 2>/dev/null || true
  return 0
}

# IS THE PROCESS WITH THIS PID STILL A CHILD OF THIS SHELL?
#
# A pid is reused by the operating system: a record that outlived its command
# could name a process that belongs to somebody else, and signalling it would
# kill an unrelated process. The parent pid has to match. A missing `ps`
# falls back to the weaker `kill -0` check.
child_is_ours() {
  local pid="$1" ppid=""
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]')" || ppid=""
  if [ -z "$ppid" ]; then
    # No `ps`, or no answer: the weaker check has to do.
    return 0
  fi
  # $$ is the shell that started the command; BASHPID is the shell that is
  # running right now (they differ inside a sub-shell).
  if [ "$ppid" != "$$" ] && [ "$ppid" != "${BASHPID:-$$}" ]; then
    return 1
  fi
  return 0
}

# RUN A DATABASE COMMAND WITH A WALL-CLOCK DEADLINE.
#
# The deadline is enforced by the shell, not by the connection: a URI's
# connect_timeout or options=-c statement_timeout can be missing, wrong or
# ignored, and a recovery or termination call that hangs must never hang the
# run. The child is stopped with TERM and then KILLed.
run_bounded_psql() {
  local secs="$1"
  shift
  local rc=0
  psql "$@" <&0 &
  local pid=$!
  # The deadline sleeper is FULLY redirected: it must not hold the caller's
  # stdout open, or a command substitution would wait for the whole sleep
  # before it returns.
  (
    sleep "$secs"
    kill -TERM "$pid" 2>/dev/null || true
    sleep 1
    kill -KILL "$pid" 2>/dev/null || true
  ) </dev/null >/dev/null 2>&1 &
  local killer=$!
  wait "$pid" || rc=$?
  kill "$killer" 2>/dev/null || true
  wait "$killer" 2>/dev/null || true
  # A child the deadline had to stop is a TIMEOUT, not its own exit code.
  if [ "$rc" -eq 143 ] || [ "$rc" -eq 137 ]; then
    rc=124
  fi
  return "$rc"
}

# STOP THE ACTIVE FOREGROUND DATABASE COMMAND.
#
# The long database commands run through run_guarded_psql, which records their
# pid and their application name. When the lock is lost - or the run is
# interrupted - the recorded command is terminated.
#
# BOTH SIDES MATTER. Killing the psql CLIENT is not enough: a PostgreSQL
# backend that is inside a long query does not notice the closed socket until
# it talks to the client again, so the server side is terminated by its
# application name too.
#
# THE CLAIM. The watchdog AND the EXIT cleanup can both reach this function
# for the same command, and a pid is reused by the operating system: a second
# signal could hit an unrelated process. The claim directory is the atomic
# one-shot - only the first caller signals the client.
#
# THE APPLICATION NAME OUTLIVES THE CLIENT. A killed client leaves a backend
# behind, so the record keeps the name until the server confirms that no
# backend is left. The cleanup then finishes the job instead of releasing the
# locks while a query is still running.
kill_active_psql() {
  if [ -z "${HARNESS_LOCK_DIR:-}" ] || [ ! -f "$HARNESS_LOCK_DIR/active" ]; then
    return 0
  fi
  local pid="" app="" cur_pid="" cur_app="" remaining="" count=""
  # 1. The CLIENT, under the record lock.
  #
  # The claim is keyed by the APPLICATION NAME, not by the pid: the name is
  # unique per command, so a claim can never collide with another command and
  # can never be inherited by a RECYCLED pid. The claim is the atomic
  # one-shot, so the watchdog and the cleanup never signal the same client.
  if acquire_active_lock; then
    IFS='|' read -r pid app < "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
    if [ -n "$pid" ] && [ -n "$app" ]; then
      if mkdir "$HARNESS_LOCK_DIR/kill_${app}.lock" 2>/dev/null; then
        if child_is_ours "$pid"; then
          kill -TERM "$pid" 2>/dev/null || true
        fi
      fi
    fi
    release_active_lock
  else
    echo "db-harness: warning: could not take the active-record lock; the client is not signalled" >&2
  fi
  # 2. The SERVER side, with a bounded attempt: a server that does not
  #    answer must never hang the run. The lock is NOT held here: a database
  #    call must never hold the record lock.
  #
  #    The DERIVED names count too: a suite that opens its own sessions
  #    (dblink) names them after this command, so they are terminated and
  #    counted with the same prefix.
  if [ -n "$app" ]; then
    remaining="$(PGCONNECT_TIMEOUT=3 PGOPTIONS='-c statement_timeout=3000' \
      run_bounded_psql 4 -X -q -A -t --no-psqlrc -v ON_ERROR_STOP=1 "$LOCK_URL" \
      -v "active_app=$app" 2>/dev/null <<'SQL'
SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
 WHERE (application_name = :'active_app'
        OR starts_with(application_name, :'active_app' || '_'))
   AND pid <> pg_backend_pid();
SELECT count(*)
  FROM pg_stat_activity
 WHERE (application_name = :'active_app'
        OR starts_with(application_name, :'active_app' || '_'))
   AND pid <> pg_backend_pid();
SQL
    )" || remaining=""
    # The LAST line is the number of backends that are STILL there.
    count="${remaining##*$'\n'}"
    # 3. Update the record under the lock - but ONLY if it is still OUR
    #    record: a NEWER command must never be overwritten by an older one.
    if acquire_active_lock; then
      cur_pid=""
      cur_app=""
      IFS='|' read -r cur_pid cur_app < "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
      if [ "$cur_app" = "$app" ]; then
        if [ "$count" = "0" ]; then
          # Nothing is left: the record is not needed any more.
          rm -f "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
        else
          # The termination did not finish (or the server did not answer): the
          # application name is kept - with an empty pid - so the cleanup
          # retries the bounded termination before it releases the locks.
          publish_active_command "" "$app" || true
        fi
      fi
      release_active_lock
    fi
  fi
  :
}

# RUN A DATABASE COMMAND UNDER THE RUN'S GUARD.
#
# The command's pid and its application name are recorded, so the watchdog (or
# an interrupted run) can terminate it immediately - on the client AND on the
# server. Its exit code is returned unchanged, and `wait` inside the function
# is not aborted by set -e (the status is captured first).
#
# THE STDIN PROBLEM. A background command does NOT inherit the shell's stdin
# in a non-interactive shell: psql would read from /dev/null and every
# statement of a heredoc or a redirected file would be LOST. The stdin is
# therefore handed over explicitly (<&0), and the GATE makes sure psql only
# starts once the active command is published - otherwise a killer could find
# a running command that is not recorded yet.
run_guarded_psql() {
  local rc=0
  local drain_on_fail=0
  # OPTIONS FIRST: the psql arguments follow them.
  while [ $# -gt 0 ]; do
    case "$1" in
      --drain-on-fail) drain_on_fail=1; shift ;;
      *) break ;;
    esac
  done
  # A SHORT, SEQUENTIAL, UNIQUE application name.
  #
  # It has to be short: PostgreSQL truncates an application name at 63 bytes
  # (NAMEDATALEN - 1), and a suite that derives its own session names from
  # this one needs room for the suffix. It has to be unique: the name is how
  # the harness finds its own backend - and the backends derived from it - on
  # the server side.
  GUARDED_SEQ=$((GUARDED_SEQ + 1))
  local app="dbh_$$_${GUARDED_SEQ}_${RANDOM}"
  local args=() arg
  for arg in "$@"; do
    case "$arg" in
      postgres://*|postgresql://*)
        # Give the command its own application name. A URL that already carries
        # one is overridden: libpq keeps the LAST value of a repeated
        # parameter, and the guard name has to win.
        case "$arg" in
          *\?*) args+=("${arg}&application_name=${app}") ;;
          *) args+=("${arg}?application_name=${app}") ;;
        esac
        ;;
      *) args+=("$arg") ;;
    esac
  done
  if [ -z "${HARNESS_LOCK_DIR:-}" ]; then
    # No lock directory: no guard, but the stdin still has to reach psql.
    psql "${args[@]}" <&0 &
    local pid=$!
    wait "$pid" || rc=$?
    return "$rc"
  fi
  local gate="$HARNESS_LOCK_DIR/gate.$$.$RANDOM"
  mkfifo "$gate" || return 2
  # FD 7 holds BOTH ends of the gate, so writing 'go' later can never block -
  # not even when the child died in the meantime.
  if ! exec 7<>"$gate"; then
    rm -f "$gate" 2>/dev/null || true
    return 2
  fi
  # The child reads the gate (FD 7) and then execs psql with the ORIGINAL stdin
  # (<&0): a background command does not inherit the shell's stdin, so it has
  # to be handed over explicitly. FD 7 is closed in the child, so psql never
  # holds the gate open.
  ( IFS= read -r _ <&7 && exec psql "${args[@]}" 7<&- ) <&0 &
  local pid=$!
  if ! publish_active_command "$pid" "$app"; then
    # The command cannot be recorded, so it must not run: close the gate,
    # stop the child and report the failure.
    { exec 7>&-; } 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    rm -f "$gate" 2>/dev/null || true
    return 2
  fi
  printf 'go\n' >&7 || true
  { exec 7>&-; } 2>/dev/null || true
  wait "$pid" || rc=$?
  rm -f "$gate" 2>/dev/null || true
  # THE RECORD IS UPDATED UNDER THE LOCK.
  #
  # The pid is retired FIRST: after this, nobody can find the client any
  # more, so the kill claim can go. Only then is the claim released - the
  # other way round, a killer could read the record while the claim was
  # already gone and signal a pid that the operating system may have reused.
  if acquire_active_lock; then
    if [ "$rc" -eq 0 ]; then
      # The command ended cleanly: there is nothing left to terminate.
      rm -f "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
    else
      # The command FAILED or was KILLED. The client is gone, but the SERVER
      # side may still be inside the query, so the application name is kept in
      # the record - with an EMPTY pid - and the cleanup finishes the bounded
      # server-side termination before it releases the advisory locks.
      publish_active_command "" "$app" 2>/dev/null || true
    fi
    rmdir "$HARNESS_LOCK_DIR/kill_${app}.lock" 2>/dev/null || true
    release_active_lock
  else
    echo "db-harness: warning: could not take the active-record lock after the command finished" >&2
    if [ "$rc" -eq 0 ]; then
      rm -f "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
    else
      publish_active_command "" "$app" 2>/dev/null || true
    fi
  fi
  # THE DRAIN.
  #
  # A critical command (a database swap) that failed may leave its backend
  # running the statement. The caller may NOT assume a rollback before the
  # backend is confirmed gone, so the termination is retried here and an
  # unconfirmed backend is refused LOUDLY instead of being ignored.
  if [ "$rc" -ne 0 ] && [ "$drain_on_fail" -eq 1 ]; then
    local drain_attempt drained_app=""
    for drain_attempt in 1 2 3; do
      kill_active_psql
      drained_app=""
      if [ -n "${HARNESS_LOCK_DIR:-}" ] && [ -f "$HARNESS_LOCK_DIR/active" ]; then
        IFS='|' read -r _ drained_app < "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
      fi
      [ "$drained_app" = "$app" ] || break
      sleep 1
    done
    if [ "$drained_app" = "$app" ]; then
      fail 2 "REFUSING: database swap command failed and backend '$app' could not be confirmed terminated; target '${HARNESS_SWAP_TARGET_DB:-unknown}' state is unresolved"
    fi
  fi
  return "$rc"
}

# A TAGGED REPLY OVER THE LOCK SESSION.
#
# The FIFO is a STREAM: a reply that an earlier query left in it can still be
# sitting in the pipe. Every reply therefore carries a tag, and a reply with
# another tag is skipped, so a stale line can never be mistaken for the
# answer. Returns the payload after the tag, or non-zero on timeout/EOF.
lock_session_await() {
  local tag="$1" line=""
  while IFS= read -r -t 15 line <&3; do
    case "$line" in
      "$tag|"*)
        printf '%s' "${line#"$tag"|}"
        return 0
        ;;
    esac
  done
  return 1
}

# A TAGGED RPC OVER THE LOCK SESSION.
#
# The SQL arrives on stdin as an EXPRESSION; it is sent as
# "SELECT '<tag>|' || (<expression>);" and the tagged reply is read back.
lock_session_rpc() {
  local tag="$1"
  local sql="" line=""
  while IFS= read -r line; do
    sql="$sql$line
"
  done
  # A SUB-SHELL, not a brace group: a group would run in the current shell and
  # a SIGPIPE from the dead lock session would take the harness down with it.
  (
    printf "SELECT '%s|' || (\n%s\n);\n" "$tag" "$sql"
  ) >&4 || return 1
  lock_session_await "$tag"
}

# CLOSE THE LOCK SESSION CLEANLY.
#
# The session holds both advisory locks, so it has to go before another
# session can take them.
kill_lock_session() {
  if [ -n "${HARNESS_LOCK_PID:-}" ]; then
    kill "$HARNESS_LOCK_PID" 2>/dev/null || true
    wait "$HARNESS_LOCK_PID" 2>/dev/null || true
    HARNESS_LOCK_PID=""
  fi
}

# ASSERT THE LOCK IS STILL HELD.
#
# A heartbeat over the lock session itself: the same backend, and BOTH
# advisory locks still granted. It is called before every step that touches
# the databases, so a run that lost its lock stops instead of carrying on.
assert_harness_locks_alive() {
  if [ -z "$HARNESS_LOCK_PID" ] || ! kill -0 "$HARNESS_LOCK_PID" 2>/dev/null; then
    echo "db-harness: FATAL: the maintenance lock session died unexpectedly; aborting active run" >&2
    exit 143
  fi
  local tag="hb_${RANDOM}_$$" answer=""
  answer="$(lock_session_rpc "$tag" <<'SQL'
CASE
  WHEN (SELECT count(*)
          FROM pg_stat_activity
         WHERE pid = :'lock_pid'::int
           AND to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = :'lock_start') = 1
   AND (SELECT count(DISTINCT objid)
          FROM pg_locks
         WHERE pid = pg_backend_pid()
           AND locktype = 'advisory'
           AND granted
           AND classid = hashtext('postora_db_harness')) = 2
  THEN 'ok'
  ELSE 'lost'
END
SQL
  )" || answer=""
  if [ "$answer" != "ok" ]; then
    echo "db-harness: FATAL: the maintenance lock is no longer held; aborting active run" >&2
    exit 143
  fi
}

# THE LOCK WATCHDOG.
#
# The lock is held by a session that can die (the server restarted, somebody
# terminated the backend, the session was killed). A run that carries on
# without the lock it believes it holds is worse than a run that stops: the
# watchdog checks the lock session's identity every few seconds and aborts the
# run when it is gone.
harness_lock_watchdog() {
  local lock_pid="$1" lock_start="$2" answer
  while kill -0 "$$" 2>/dev/null; do
    sleep 3
    answer="$(psql -X -q -A -t --no-psqlrc -v ON_ERROR_STOP=1 "$LOCK_URL" \
      -v "lock_pid=$lock_pid" -v "lock_start=$lock_start" 2>/dev/null <<'SQL'
SELECT count(*)
  FROM pg_stat_activity
 WHERE pid = :'lock_pid'::int
   AND to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = :'lock_start'
SQL
    )" || answer=""
    if [ "$answer" != "1" ]; then
      echo "db-harness: FATAL: maintenance lock session died unexpectedly; aborting active run" >&2
      # kill_active_psql reads BOTH the pid and the application name from the
      # ONE active record and stops the CLIENT first, then the server side.
      # There is no separate pid-only kill here: two kills of the same command
      # would race each other and the second one could hit a recycled pid.
      kill_active_psql
      # Then the harness itself, ALWAYS - even when the server termination
      # failed or timed out. A trapped SIGTERM interrupts `wait`, so the run
      # stops immediately instead of finishing the current command.
      kill -TERM "$$" 2>/dev/null || true
      return 0
    fi
  done
}

harness_lock_cleanup() {
  # 0. The active database command goes FIRST: on an interrupt or a lost
  #    lock it must not keep running against a database this run no longer
  #    owns. (The shell itself is already on its way out, so it is NOT
  #    signalled here - that would change the exit code.)
  #
  #    The SERVER-side termination is retried while the application name is
  #    still known: the record keeps the name until the server confirms that
  #    no backend is left. A watchdog that was preempted between the client
  #    kill and the server termination therefore cannot leave a backend
  #    behind - this cleanup finishes the job BEFORE the advisory locks are
  #    released.
  local attempt app=""
  # The verdict is decided AFTER the retries: a failed attempt that a later
  # attempt fixes must not leave the name set behind.
  HARNESS_UNCONFIRMED_APP=""
  for attempt in 1 2 3; do
    kill_active_psql
    if [ -z "${HARNESS_LOCK_DIR:-}" ] || [ ! -f "$HARNESS_LOCK_DIR/active" ]; then
      break
    fi
    app=""
    IFS='|' read -r _ app < "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
    [ -n "$app" ] || break
    sleep 1
  done
  # The LAST word on the backend: if the record still names one, its
  # termination was never confirmed.
  if [ -n "${HARNESS_LOCK_DIR:-}" ] && [ -f "$HARNESS_LOCK_DIR/active" ]; then
    app=""
    IFS='|' read -r _ app < "$HARNESS_LOCK_DIR/active" 2>/dev/null || true
    [ -n "$app" ] && HARNESS_UNCONFIRMED_APP="$app"
  fi
  if [ -n "$HARNESS_UNCONFIRMED_APP" ]; then
    # An un-drained backend can still change the database, so the admission
    # flag is NOT restored: a restore would claim a state that a live
    # backend may contradict. The failure is reported instead.
    #
    # The URL is REDACTED: the diagnostic goes to the logs, and the logs must
    # never carry the password of the database.
    echo "db-harness: ERROR: active query backend '$HARNESS_UNCONFIRMED_APP' did not confirm termination after 3 bounded attempts; manual verification on '$(redact "$DB_URL")' may be required — skipping admission restore / recording failure" >&2
    ARMED_RESTORE_DB=""
    ARMED_RESTORE_OID=""
    ARMED_RESTORE_ALLOW=""
  else
    # 1. Restore an armed database's connection admission: it happens while the
    #    lock session is still alive, so the restore runs under the canonical
    #    advisory locks.
    restore_armed_db_connections || true
  fi
  # 2. Kill the watchdog BEFORE the lock session goes away, so an ordinary
  #    shutdown never looks like a dead lock session.
  if [ -n "$HARNESS_WATCHDOG_PID" ]; then
    kill "$HARNESS_WATCHDOG_PID" 2>/dev/null || true
    wait "$HARNESS_WATCHDOG_PID" 2>/dev/null || true
    HARNESS_WATCHDOG_PID=""
  fi
  # 3. Close the FIFOs, stop the lock session, remove the temporary files.
  #    The redirections are wrapped: a BARE `exec ... 2>/dev/null` would silence
  #    the shell's stderr for the rest of the run.
  { exec 4>&-; } 2>/dev/null || true
  { exec 3<&-; } 2>/dev/null || true
  if [ -n "$HARNESS_LOCK_PID" ]; then
    kill "$HARNESS_LOCK_PID" 2>/dev/null || true
    wait "$HARNESS_LOCK_PID" 2>/dev/null || true
  fi
  if [ -n "$HARNESS_LOCK_DIR" ]; then
    rm -rf "$HARNESS_LOCK_DIR" 2>/dev/null || true
  fi
  :
}

# CLEANUP ON EXIT.
#
# The background lock helper (and its FIFOs) and the temporary suite output
# files are torn down here. The trap must NOT change the script's exit code,
# so every step is guarded and the trap ends with a no-op.
harness_cleanup() {
  # The exit status the run is leaving with: the trap must NOT change it,
  # unless a backend could not be confirmed terminated (then the run may not
  # look successful).
  local exit_status=$?
  harness_lock_cleanup
  if [ -n "${ERR:-}" ]; then
    rm -f "$ERR" "$OUT" "$BOTH" 2>/dev/null || true
  fi
  if [ -n "${BASELINE_TMP:-}" ]; then
    rm -f "$BASELINE_TMP" 2>/dev/null || true
  fi
  if [ -n "${RELEASE_CATALOG_TMP:-}" ]; then
    rm -f "$RELEASE_CATALOG_TMP" 2>/dev/null || true
  fi
  local fixture_tmp
  for fixture_tmp in "${RELEASE_CATALOG_FIXTURE_TMP:-}" "${RELEASE_CATALOG_FIXTURE_PRE:-}" "${RELEASE_CATALOG_FIXTURE_POST:-}"; do
    if [ -n "$fixture_tmp" ]; then
      rm -f "$fixture_tmp" 2>/dev/null || true
    fi
  done
  if [ -n "${HARNESS_UNCONFIRMED_APP:-}" ] && [ "$exit_status" -eq 0 ]; then
    # The parent was going to exit 0, but an active backend was never
    # confirmed terminated: the run did NOT finish cleanly.
    exit 2
  fi
  :
}
trap harness_cleanup EXIT
# An interrupted run must still run the cleanup (and restore an armed
# database), and it must exit with the conventional status.
trap 'exit 130' INT
trap 'exit 143' TERM

acquire_harness_locks() {
  local first second lock_name answer identity
  LOCK_URL="$(harness_url postgres)"
  HARNESS_LOCK_DIR="$(mktemp -d)"
  mkfifo "$HARNESS_LOCK_DIR/in" "$HARNESS_LOCK_DIR/out"
  psql -X -q -A -t --no-psqlrc -v ON_ERROR_STOP=1 "$LOCK_URL" \
    < "$HARNESS_LOCK_DIR/in" > "$HARNESS_LOCK_DIR/out" 2> "$HARNESS_LOCK_DIR/err" &
  HARNESS_LOCK_PID=$!
  # The write end FIRST: the child's stdin open blocks until a writer appears,
  # and only then does it open its stdout for writing.
  exec 4>"$HARNESS_LOCK_DIR/in"
  exec 3<"$HARNESS_LOCK_DIR/out"

  # The lock session must really be in the canonical 'postgres' database.
  # Every write to the FIFO goes through a SUB-SHELL: if the helper is already
  # gone the write raises SIGPIPE, and only the sub-shell may die.
  ( printf "SELECT current_database();\n" ) >&4 \
    || fail 2 "the maintenance lock helper is gone (see $HARNESS_LOCK_DIR/err)"
  if ! IFS= read -r -t 30 answer <&3; then
    fail 2 "the maintenance lock helper did not answer (see $HARNESS_LOCK_DIR/err)"
  fi
  if [ "$answer" != "postgres" ]; then
    fail 2 "REFUSING: the maintenance lock session is attached to '$answer', not to the canonical 'postgres' database"
  fi

  # Deterministic order, so two runs take the same keys in the same sequence.
  if [[ "$HARNESS_DB_NAME" < "$ISOLATED_DB_NAME" ]]; then
    first="$HARNESS_DB_NAME"; second="$ISOLATED_DB_NAME"
  else
    first="$ISOLATED_DB_NAME"; second="$HARNESS_DB_NAME"
  fi
  for lock_name in "$first" "$second"; do
    (
      printf "\\set lock_db '%s'\n" "$lock_name"
      printf "SELECT pg_try_advisory_lock(hashtext('postora_db_harness'), hashtext(:'lock_db'));\n"
    ) >&4 || fail 2 "the maintenance lock helper is gone (see $HARNESS_LOCK_DIR/err)"
    if ! IFS= read -r -t 30 answer <&3; then
      fail 2 "the maintenance lock helper did not answer for '$lock_name' (see $HARNESS_LOCK_DIR/err)"
    fi
    if [ "$answer" != "t" ]; then
      fail 2 "REFUSING: another db-harness run holds the maintenance lock for '$lock_name'. Wait for it to finish, or choose another HARNESS_DB_NAME."
    fi
  done

  # The identity of the lock session, for the heartbeat and the watchdog.
  (
    cat <<'SQL'
SELECT pg_backend_pid()::text || '|' || to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM pg_stat_activity
 WHERE pid = pg_backend_pid();
SQL
  ) >&4 || fail 2 "the maintenance lock helper is gone (see $HARNESS_LOCK_DIR/err)"
  if ! IFS= read -r -t 30 identity <&3; then
    fail 2 "the maintenance lock helper did not report its identity (see $HARNESS_LOCK_DIR/err)"
  fi
  LOCK_BACKEND_PID="${identity%%|*}"
  LOCK_BACKEND_START="${identity#*|}"
  # The heartbeat compares the session's CURRENT identity with this one, so a
  # session that was restarted under the same name is detected.
  (
    printf "\\set lock_pid '%s'\n" "$LOCK_BACKEND_PID"
    printf "\\set lock_start '%s'\n" "$LOCK_BACKEND_START"
  ) >&4 || fail 2 "the maintenance lock helper is gone (see $HARNESS_LOCK_DIR/err)"

  # Both locks must really be granted by THIS session.
  (
    cat <<'SQL'
SELECT count(DISTINCT objid)
  FROM pg_locks
 WHERE pid = pg_backend_pid()
   AND locktype = 'advisory'
   AND granted
   AND classid = hashtext('postora_db_harness');
SQL
  ) >&4 || fail 2 "the maintenance lock helper is gone (see $HARNESS_LOCK_DIR/err)"
  if ! IFS= read -r -t 30 answer <&3; then
    fail 2 "the maintenance lock helper did not report its locks (see $HARNESS_LOCK_DIR/err)"
  fi
  if [ "$answer" != "2" ]; then
    fail 2 "REFUSING: the maintenance lock session does not hold BOTH advisory locks (got '$answer')"
  fi

  # The watchdog watches the lock session from now on.
  (
    harness_lock_watchdog "$LOCK_BACKEND_PID" "$LOCK_BACKEND_START"
  ) </dev/null &
  HARNESS_WATCHDOG_PID=$!
}

# RECREATE A DISPOSABLE DATABASE, SAFELY.
#
# The harness drops and creates databases, so it must never drop a database
# that somebody else owns. The ownership marker (a database comment) is the
# proof:
#   * 'absent'  -> create a fresh one and install it
#   * 'owned'   -> the old one is ours: replace it
#   * 'foreign' -> refuse, and touch nothing
#
# The fresh database is created and stamped FIRST under a staging name of its
# own, and only then installed under the target name.
#
# THE SWAP. PostgreSQL 17 ALLOWS 'ALTER DATABASE ... RENAME TO' inside a
# transaction block, and the rename is transactional: a ROLLBACK undoes it
# (verified on supabase/postgres:17.6.1.158). 'DROP DATABASE' is NOT
# allowed in a transaction block ("ERROR: DROP DATABASE cannot run inside a
# transaction block"), so the backup copy is dropped AFTER the commit. Both
# renames therefore happen in ONE transaction: the target name is never
# missing, not even for a moment, and a failure leaves the old database
# exactly where it was.
#
# Before the swap the old database is closed to new connections and its
# remaining sessions are terminated, so the rename cannot fail (or race) on
# an open client.
recreate_disposable_db() {
  local target_db="$1"
  local status stg_db old_db old_marker old_tag
  status="$(db_ownership_status "$target_db")" \
    || fail 2 "could not read the ownership status of database '$target_db' from DB_URL"
  case "$status" in
    absent|owned) : ;;
    foreign)
      fail 2 "REFUSING: database '$target_db' already exists without the 'postora_disposable_harness' ownership marker. Drop or rename it manually, or choose a fresh disposable name."
      ;;
    * )
      fail 2 "REFUSING: the ownership status of database '$target_db' is not one of absent/owned/foreign (got '$status')"
      ;;
  esac

  stg_db="postora_stg_$$_$(date +%s)_harness"
  if [ "${#stg_db}" -gt "$MAX_IDENT_LEN" ]; then
    fail 2 "REFUSING: the staging database name '$stg_db' is ${#stg_db} bytes, exceeding PostgreSQL max_identifier_length ($MAX_IDENT_LEN)"
  fi
  if [ "$stg_db" = "$MAINT_DB" ] || [ "$stg_db" = "$target_db" ]; then
    fail 2 "REFUSING: the staging database name '$stg_db' collides with the maintenance or the target database"
  fi

  # Every DDL below runs under the run's guard: the lock is checked first and
  # the command itself is tracked, so a lost lock stops it immediately.
  assert_harness_locks_alive
  run_guarded_psql "${PSQL_COMMON[@]}" "$DB_URL" -q -c "create database \"$stg_db\"" \
    || fail 2 "could not create the staging database '$stg_db'"
  assert_harness_locks_alive
  if ! run_guarded_psql "${PSQL_COMMON[@]}" "$DB_URL" -q \
    -c "comment on database \"$stg_db\" is 'postora_disposable_harness:${HARNESS_RUN_ID}'"; then
    # The staging database carries NO marker yet, so it is 'foreign' and
    # drop_owned_disposable_db would refuse it - and its exit would mask the
    # real failure. Warn about the untracked database instead, and keep the
    # stamping failure as the error that stops the run.
    echo "db-harness: warning: unstamped staging database '$stg_db' may remain after failed stamping" >&2
    fail 2 "could not stamp the staging database '$stg_db'"
  fi

  if [ "$status" = "owned" ]; then
    # The old disposable database is ours: rename it ASIDE first, so the
    # target name is free for the staged database and the old copy still
    # exists if anything goes wrong.
    old_db="postora_old_$$_$(date +%s)_harness"
    if [ "${#old_db}" -gt "$MAX_IDENT_LEN" ]; then
      drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
        || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
      fail 2 "REFUSING: the backup database name '$old_db' is ${#old_db} bytes, exceeding PostgreSQL max_identifier_length ($MAX_IDENT_LEN)"
    fi
    if [ "$old_db" = "$MAINT_DB" ] || [ "$old_db" = "$target_db" ] || [ "$old_db" = "$stg_db" ]; then
      drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
        || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
      fail 2 "REFUSING: the backup database name '$old_db' collides with the maintenance, target or staging database"
    fi
    # Remember the exact marker the old database carries: it belongs to the
    # run that created it, NOT to this one, and the drop below is scoped to
    # that exact marker so nobody else's database is ever removed. The suffix
    # is validated as a plain identifier before it is used anywhere.
    old_marker="$(psql "${PSQL_COMMON[@]}" "$DB_URL" -Atq \
      -v "target_db=$target_db" 2>/dev/null <<'SQL'
SELECT coalesce(pg_catalog.shobj_description(oid, 'pg_database'), '')
  FROM pg_catalog.pg_database
 WHERE datname = :'target_db'
SQL
    )" || old_marker=""
    old_tag=""
    case "$old_marker" in
      postora_disposable_harness:*)
        old_tag="${old_marker#postora_disposable_harness:}"
        case "$old_tag" in
          ''|*[!A-Za-z0-9_-]* )
            # The suffix is not a plain identifier: it is never handed to SQL.
            echo "db-harness: warning: the replaced database '$old_db' carries an unexpected marker suffix; it is left in place" >&2
            old_tag=""
            ;;
        esac
        ;;
    esac

    # Re-verify ownership right before the swap.
    if [ "$(db_ownership_status "$target_db")" != "owned" ]; then
      drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
        || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
      fail 2 "REFUSING: database '$target_db' is no longer owned by this harness; leaving it alone"
    fi

    # Close the old database to new connections and terminate the sessions
    # that are still attached to it (pg_cron, pg_net, a leftover client), so
    # the rename cannot fail on an open connection.
    #
    # ARM the restore FIRST: the database's OID and its original admission
    # flag, so that a run that dies between here and the swap puts the
    # database back exactly as it was - and only for that exact OID.
    #
    # The capture MUST succeed: without a valid armed state there is nothing
    # to restore, so the swap is refused BEFORE any connection is closed.
    local old_identity
    if ! old_identity="$(psql "${PSQL_COMMON[@]}" "$DB_URL" -Atq \
      -v "target_db=$target_db" 2>/dev/null <<'SQL'
SELECT oid::text || '|' || CASE WHEN datallowconn THEN 'true' ELSE 'false' END
  FROM pg_catalog.pg_database
 WHERE datname = :'target_db'
SQL
    )"; then
      old_identity=""
    fi
    case "$old_identity" in
      [0-9]*\|true|[0-9]*\|false) : ;;
      * )
        drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
          || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
        fail 2 "could not capture identity/admission state of '$target_db' before closing connections"
        ;;
    esac
    ARMED_RESTORE_DB="$target_db"
    ARMED_RESTORE_OID="${old_identity%%|*}"
    ARMED_RESTORE_ALLOW="${old_identity#*|}"
    # The critical commands below are DRAINED on failure: a backend that is
    # still running the statement may change the target afterwards, so the
    # rollback may not be assumed before the backend is confirmed gone.
    HARNESS_SWAP_TARGET_DB="$target_db"
    assert_harness_locks_alive
    if ! run_guarded_psql --drain-on-fail "${PSQL_COMMON[@]}" "$DB_URL" -q \
      -c "alter database \"$target_db\" with allow_connections false"; then
      restore_armed_db_connections || true
      drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
        || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
      fail 2 "could not close database '$target_db' to new connections"
    fi
    assert_harness_locks_alive
    run_guarded_psql --drain-on-fail "${PSQL_COMMON[@]}" "$DB_URL" -Atq \
      -v "target_db=$target_db" >/dev/null 2>&1 <<'SQL' || true
SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
 WHERE datname = :'target_db'
   AND pid <> pg_backend_pid()
SQL

    # THE SWAP: both renames in ONE transaction, sent as ONE statement stream
    # so the server runs them in a single transaction (a failure rolls the
    # first rename back and the target is never left missing).
    assert_harness_locks_alive
    if ! run_guarded_psql --drain-on-fail "${PSQL_COMMON[@]}" "$DB_URL" -v ON_ERROR_STOP=1 -q <<SQL
BEGIN;
ALTER DATABASE "$target_db" RENAME TO "$old_db";
ALTER DATABASE "$stg_db" RENAME TO "$target_db";
COMMIT;
SQL
    then
      # The transaction rolled back: the old database is still the target.
      restore_armed_db_connections || true
      drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
        || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
      fail 2 "could not install the disposable database '$target_db'"
    fi

    # The swap replaced the target with a DIFFERENT database (a different OID),
    # so the armed restore must not touch it: disarm before anything else.
    ARMED_RESTORE_DB=""
    ARMED_RESTORE_OID=""
    ARMED_RESTORE_ALLOW=""

    # The swap succeeded: the fresh database is the target again (it allows
    # connections by default), and only now may the backup copy go.
    if [ -n "$old_tag" ]; then
      drop_owned_disposable_db "$old_db" "$old_tag" \
        || echo "db-harness: warning: the replaced database '$old_db' was left in place" >&2
    else
      drop_owned_disposable_db "$old_db" \
        || echo "db-harness: warning: the replaced database '$old_db' was left in place" >&2
    fi
    return 0
  fi

  # 'absent' -> no drop at all: the rename simply fails if another process
  # created an unmarked database in the meantime, and nothing is destroyed.
  HARNESS_SWAP_TARGET_DB="$target_db"
  assert_harness_locks_alive
  if ! run_guarded_psql --drain-on-fail "${PSQL_COMMON[@]}" "$DB_URL" -v ON_ERROR_STOP=1 -q <<SQL
BEGIN;
ALTER DATABASE "$stg_db" RENAME TO "$target_db";
COMMIT;
SQL
  then
    drop_owned_disposable_db "$stg_db" "$HARNESS_RUN_ID" \
      || echo "db-harness: warning: the staging database '$stg_db' was left in place" >&2
    fail 2 "could not install the disposable database '$target_db'"
  fi
}

# --- 1. baseline contract, validated BEFORE touching the server ------------
STEP="baseline contract"
if [ ! -f "$BASELINE" ]; then
  fail 2 "baseline not found: $BASELINE
  It is generated from production and committed — see supabase/tests/README.md,
  'Regenerating the baseline'. Nothing runs without it."
fi
# The marker line carries two fields; the count is parsed separately below.
#   -- BASELINE_MIGRATION: <file>.sql  BASELINE_COUNT: <n>
MARKER="$(sed -n '1s/^-- BASELINE_MIGRATION: \([^ ]*\.sql\).*$/\1/p' "$BASELINE")"
if [ -z "$MARKER" ]; then
  fail 2 "baseline $BASELINE is missing its marker: the FIRST line must be
  -- BASELINE_MIGRATION: <newest migration filename included in the dump>.sql
  A baseline without a marker cannot be trusted; regenerate it (README) rather
  than hand-editing this one — the marker decides which migrations get applied."
fi
if [ ! -f "$MIGRATIONS_DIR/$MARKER" ]; then
  fail 2 "baseline marker names migration '$MARKER', which does not exist in
  $MIGRATIONS_DIR. Either the baseline was generated against a different
  history, or a migration was renamed/removed. Regenerate the baseline (README)."
fi

# --- connectivity + superuser -----------------------------------------------
STEP="connectivity preflight"
SUPER="$(psql "${PSQL_COMMON[@]}" "$DB_URL" -Atc \
  "select rolsuper from pg_roles where rolname = current_user" 2>/dev/null)" \
  || fail 2 "cannot connect with the given DB_URL"
[ "$SUPER" = "t" ] || fail 2 "REFUSING: the connecting role is not a superuser.
  DROP DATABASE needs it, and partner_api_tenancy_negative.sql requires it
  (its grant checks SET ROLE away from superuser, which is the point).
  On the supabase/postgres image connect as supabase_admin, NOT 'postgres' —
  in that image 'postgres' is deliberately not superuser and cannot touch
  the auth schema."

# --- 2a. identifier length ---------------------------------------------------
# PostgreSQL TRUNCATES identifiers longer than max_identifier_length (63 by
# default) instead of failing: `drop database "<too long name>"` would drop a
# DIFFERENT database than the one that was named, and `create database` would
# create a truncated one - and the harness would then restore a baseline into
# a database it never verified. The name is interpolated into those
# statements, so its length has to be checked BEFORE any DDL runs.
#
# ${#NAME} counts characters; both names are validated as pure ASCII
# [a-z0-9_] above, so the character count IS the byte count.
STEP="identifier length"
MAX_IDENT_LEN="$(psql "${PSQL_COMMON[@]}" "$DB_URL" -Atqc \
  "select current_setting('max_identifier_length')::int" 2>/dev/null)" \
  || fail 2 "could not read max_identifier_length from DB_URL"
case "$MAX_IDENT_LEN" in
  ''|*[!0-9]* )
    fail 2 "could not read max_identifier_length from DB_URL (got '$MAX_IDENT_LEN')" ;;
esac
[ "$MAX_IDENT_LEN" -gt 0 ] \
  || fail 2 "max_identifier_length is not a positive integer (got '$MAX_IDENT_LEN')"
if [ "${#HARNESS_DB_NAME}" -gt "$MAX_IDENT_LEN" ]; then
  fail 2 "REFUSING: HARNESS_DB_NAME='$HARNESS_DB_NAME' is ${#HARNESS_DB_NAME} bytes, exceeding PostgreSQL max_identifier_length ($MAX_IDENT_LEN) — PostgreSQL would truncate the identifier before DROP/CREATE DATABASE."
fi
if [ "${#ISOLATED_DB_NAME}" -gt "$MAX_IDENT_LEN" ]; then
  fail 2 "REFUSING: ISOLATED_DB_NAME='$ISOLATED_DB_NAME' is ${#ISOLATED_DB_NAME} bytes, exceeding PostgreSQL max_identifier_length ($MAX_IDENT_LEN) — PostgreSQL would truncate the identifier before DROP/CREATE DATABASE."
fi

# --- 2. fresh database -------------------------------------------------------
STEP="create harness database"
# The maintenance lock is taken BEFORE anything is created: from here to the
# end of the run this harness owns both database names.
acquire_harness_locks
assert_harness_locks_alive
recreate_disposable_db "$HARNESS_DB_NAME"
HARNESS_URL="$(harness_url)"
# HARNESS_URL carries whatever credentials DB_URL carried. It must never be
# echoed: CI logs are retained and frequently public, and the documented local
# interface takes an arbitrary connection string. Everything user-facing uses
# this redacted form instead.
redacted_url() {
  # The shared redactor: it masks the authority credentials AND the
  # query-string secrets (?password=, ?sslpassword=, ...). Anything echoed to a
  # log goes through it.
  redact "$HARNESS_URL"
}
GOT_DB="$(psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -Atqc "select current_database()" 2>/dev/null)" \
  || fail 2 "could not connect to the harness database via '$(redacted_url)'
  (check the URL rewrite if your connection string is unusual)"
[ "$GOT_DB" = "$HARNESS_DB_NAME" ] || fail 2 "REFUSING: after rewriting the URL for the harness database, psql reports current_database() = '$GOT_DB', expected '$HARNESS_DB_NAME'. The connection string shape is not understood — refusing rather than running further steps against the wrong database."

# --- 3. prep -----------------------------------------------------------------
# See BASELINE CONTRACT in the header for why each piece lives here and not
# in the dump: schema-filtered pg_dump emits unconditional CREATE SCHEMA for
# every schema it carries and NO CREATE EXTENSION statements at all.
STEP="prep (extensions, public schema, realtime publication)"
assert_harness_locks_alive
run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q <<'PREP'
CREATE SCHEMA IF NOT EXISTS extensions;

-- The dump carries GRANTs to every role production has, and a GRANT to a role
-- that does not exist is a hard error, not a warning. The supabase/postgres
-- image creates all of them cluster-wide EXCEPT supabase_realtime_admin, which
-- the Realtime service creates at runtime -- so the image alone cannot restore
-- a dump that includes the realtime schema.
--
-- Created NOLOGIN with no privileges: it exists so the dump's GRANTs resolve,
-- nothing more. Nothing in the harness authenticates as it, and no test asserts
-- anything through it. Verified 2026-08-30: this is the ONLY role the baseline
-- references that the image lacks -- the other eight (anon, authenticated,
-- dashboard_user, postgres, service_role, supabase_admin, supabase_auth_admin,
-- supabase_storage_admin) all ship with it.
DO $realtime_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
    CREATE ROLE supabase_realtime_admin NOLOGIN NOINHERIT;
    RAISE NOTICE 'prep: created stub role supabase_realtime_admin (Realtime creates it in production)';
  END IF;
END
$realtime_role$;

-- Deterministic extensions: binaries only, no server configuration needed.
-- Hard-fail if these are missing: the baseline restore would otherwise die
-- later with a confusing "type <schema>.vector does not exist".
--
-- THE SCHEMA OF EACH ONE MATCHES PRODUCTION, and that is not cosmetic. An
-- extension's schema is part of the type names the dump emits: production has
-- vector in PUBLIC, so the baseline is full of `public.vector` and creating it
-- in `extensions` here fails the restore outright. It did, the first time this
-- was run. Verified against production on 2026-08-30:
--
--   vector     public       <- not extensions, despite the others
--   pgcrypto   extensions
--   uuid-ossp  extensions
--   pg_net     extensions
--   pg_cron    pg_catalog
--
-- If a future baseline moves one of these, this block moves with it, or the
-- restore breaks in a way that reads like a missing binary rather than a
-- misplaced one.
-- NOTE: `vector` is deliberately NOT created here. It lives in `public`, which
-- the DROP SCHEMA below destroys, so it is created in step 4 instead, after
-- that drop and immediately before the restore that needs it.
-- USAGE on `extensions`, matching production. Without it the schema has NO
-- acl at all, and the moment a suite SET ROLEs away from superuser -- which
-- the pgTAP suites and the tenancy suite both do, deliberately -- every
-- function in there becomes invisible. It surfaces as
-- "function lives_ok(unknown, unknown) does not exist", which reads like a
-- missing extension rather than a missing grant. Production's ACL, verified
-- 2026-08-30: anon=U, authenticated=U, service_role=U, dashboard_user=UC.
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
GRANT USAGE, CREATE ON SCHEMA extensions TO dashboard_user;

CREATE EXTENSION IF NOT EXISTS pgcrypto    WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- pg_cron / pg_net are configuration-dependent (shared_preload_libraries,
-- and pg_cron only loads in the database named by cron.database_name), so
-- they are best-effort here WITH the remediation spelled out. A migration
-- that needs cron will then fail loudly naming it.
DO $cron$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA extensions;
  RAISE NOTICE 'prep: pg_cron ready';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'prep: pg_cron unavailable (%) — start the server with -c cron.database_name=% and -c shared_preload_libraries=pg_cron,pg_net if a migration needs it', SQLERRM, current_database();
END
$cron$;
DO $net$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
  RAISE NOTICE 'prep: pg_net ready';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'prep: pg_net unavailable (%) — start the server with -c shared_preload_libraries=pg_cron,pg_net if a migration needs it', SQLERRM;
END
$net$;

-- pg_dump recreates every schema it carries with an UNCONDITIONAL
-- CREATE SCHEMA (including `public`), so remove whatever copies already
-- exist or the restore aborts with "schema ... already exists". This
-- matters twice over: `public` exists in every fresh database, and this
-- image also scaffolds auth/storage/realtime into new databases from its
-- template some time after boot — so the same run can meet either shape.
-- The dump is the single source of truth for all four schemas.
DROP SCHEMA IF EXISTS auth CASCADE;
DROP SCHEMA IF EXISTS storage CASCADE;
DROP SCHEMA IF EXISTS realtime CASCADE;
DROP SCHEMA IF EXISTS public CASCADE;

-- Migrations ALTER this publication; publications are database-level and a
-- schema-filtered dump does not carry them.
DO $pub$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END
$pub$;
PREP

# --- 4. restore the baseline --------------------------------------------------
#
# The baseline needs `public.vector` to exist before it declares its first
# vector column, but the extension cannot be created before the prep step's
# DROP SCHEMA public CASCADE (which takes the extension with it -- "drop
# cascades to extension vector", observed the first time this ran), and cannot
# be created after the restore either, because the restore is what needs it.
#
# So: create `public` and the extension here, between the drop and the restore,
# and strip the dump's own `CREATE SCHEMA public;` -- the one statement that
# would then collide. Every other CREATE SCHEMA in the dump is left alone.
#
# The count is asserted rather than assumed. If a regenerated dump ever stops
# containing exactly one such line -- a different pg_dump version, a different
# schema list -- this fails loudly here instead of silently restoring a
# half-built schema.
STEP="restore baseline_schema.sql"

SCHEMA_LINES=$(grep -c '^CREATE SCHEMA public;$' "$BASELINE" || true)
if [ "$SCHEMA_LINES" != "1" ]; then
  echo "db-harness: expected exactly 1 'CREATE SCHEMA public;' in the baseline, found ${SCHEMA_LINES}." >&2
  echo "  The baseline's shape has changed; re-check the pg_dump invocation in supabase/tests/README.md." >&2
  exit 1
fi

psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q <<'VECTOR_PREP'
CREATE SCHEMA public;
-- public, matching production: the dump is full of `public.vector`.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
VECTOR_PREP

assert_harness_locks_alive
# The filtered baseline goes to a FILE, and the file is what psql reads. A
# pipeline would hand psql the pipe as its stdin - and a background command
# does not inherit the shell's stdin, so the whole restore would be lost.
BASELINE_TMP="$(mktemp)"
if ! grep -v '^CREATE SCHEMA public;$' "$BASELINE" > "$BASELINE_TMP"; then
  fail 2 "could not filter baseline schema $BASELINE"
fi
run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q < "$BASELINE_TMP"

# --- 4b. supabase_vault --------------------------------------------------------
# Production reclaim triggers delete from vault.secrets. The baseline dump is
# schema-filtered and contains no CREATE EXTENSION, and prep's DROP SCHEMA
# public CASCADE would take a vault extension with it if one had been created
# earlier and depended on public. Create the real extension after the restore,
# before migrations and suites. Do not stub the relation or skip the assertions.
# Browser roles get no vault privileges. service_role receives the grants from
# the image init 20221207154255_create_pgsodium_and_vault.sql. That init
# connects to cron.database_name before this database exists, so it never
# reaches the harness database. SECURITY DEFINER reclaim functions run as
# their owner.
STEP="create supabase_vault"
psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -v ON_ERROR_STOP=1 -q <<'VAULT'
CREATE EXTENSION IF NOT EXISTS supabase_vault;

-- vault.create_secret derives its key inside supabase_vault.so. That library
-- reads vault.getkey_script only while it is preloaded. CREATE EXTENSION
-- does not load the key.
DO $vault_ready$
BEGIN
  IF coalesce(btrim(current_setting('vault.getkey_script', true)), '') = '' THEN
    RAISE EXCEPTION 'supabase_vault is not preloaded, so vault.create_secret cannot derive a key. Start the server with shared_preload_libraries including supabase_vault, pgsodium, pg_cron, and pg_net.';
  END IF;
END
$vault_ready$;

REVOKE ALL ON SCHEMA vault FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA vault FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL ROUTINES IN SCHEMA vault FROM PUBLIC, anon, authenticated;

-- Same service_role surface as the image init for supabase_vault 0.3.x.
-- postgres is not the harness superuser; supabase_admin owns the extension.
GRANT USAGE ON SCHEMA vault TO service_role;
GRANT SELECT, DELETE ON vault.secrets, vault.decrypted_secrets TO service_role;
GRANT EXECUTE ON FUNCTION vault.create_secret, vault.update_secret, vault._crypto_aead_det_decrypt TO service_role;

DO $vault_probe$
DECLARE
  v_id uuid;
BEGIN
  v_id := vault.create_secret('harness-vault-probe', 'harness-vault-probe');
  DELETE FROM vault.secrets WHERE id = v_id;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_id) THEN
    RAISE EXCEPTION 'vault probe secret was not removed';
  END IF;
END
$vault_probe$;
VAULT

# --- release manifest catalog proof (#784) ----------------------------------
# Off unless RELEASE_CATALOG_PROOF=1 (the transport-proof workflow sets it).
# Every manifest under scripts/deploy/manifests/ is compared with a read-only
# catalog capture of this disposable database at the boundary of its migration:
# immediately after the migration is applied (state applied), or before the
# next newer migration when the manifest names a migration that is not in the
# applied chain (state absent: change lines NOT COMPARED, keep lines compared
# when the function is present). A mismatch fails the run naming the identity
# and both values. The manifest is parsed as data by the comparator; it is
# never sourced or evaluated, and no release helper operation is run.
RELEASE_MANIFESTS_DIR="$REPO_ROOT/scripts/deploy/manifests"
RELEASE_CATALOG_SCRIPT="$REPO_ROOT/scripts/ci/check-release-catalog.sh"
RELEASE_CATALOG_PRONAMES=""
RELEASE_MANIFEST_FILES=()
RELEASE_MANIFEST_MIGRATIONS=()
RELEASE_MANIFEST_DONE=()
# The Story manifest pins the production creation context: applied as
# `postgres`, owning the replaced function with a postgres-grantor ACL. The
# default harness chain applies every migration as `supabase_admin`, which is
# a different owner and ACL. The manifest is compared against a rolled-back
# isolated fixture that recreates the postgres creation context, and the
# default chain is checked separately against the known CI values and the
# fixture's definition. Nothing is normalized and no persistent permission or
# ownership is changed.
RELEASE_CATALOG_STORY_MIGRATION="20261228005000_preserve_story_job_links.sql"
RELEASE_CATALOG_STORY_FUNCTION="sweep_background_jobs"
RELEASE_CATALOG_DEFAULT_STORY_OWNER="supabase_admin"
RELEASE_CATALOG_DEFAULT_STORY_ACL="supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin"
# One definition of the nine catalog columns, shared by every snapshot below.
read -r -d '' RELEASE_CATALOG_SQL <<'SQL' || true
select regexp_replace(p.oid::regprocedure::text, '^(public\.)?', 'public.'), p.oid, p.prosecdef, pg_get_userbyid(p.proowner), (select string_agg(replace(v, 'search_path=', ''), ', ') from unnest(p.proconfig) v where v like 'search_path=%'), array_to_string(p.proacl, ','), p.provolatile, md5(pg_get_functiondef(p.oid)), (select count(*) from pg_proc q where q.proname = p.proname and q.pronamespace = p.pronamespace) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (__PRONAMES__) order by p.proname, p.oid;
SQL

release_catalog_sql_for() {
  printf '%s\n' "${RELEASE_CATALOG_SQL/__PRONAMES__/$1}"
}

release_catalog_manifest_migration() {
  # The MIGRATION value of a manifest, read as data (the first MIGRATION= line).
  sed -n 's/^MIGRATION=//p' "$1" | head -n 1
}

release_catalog_on_chain() {
  local mig="$1" f
  for f in "${NEW_MIGRATIONS[@]}"; do
    if [ "supabase/migrations/$f" = "$mig" ]; then
      return 0
    fi
  done
  return 1
}

release_catalog_prepare() {
  local manifest line identity fname name validation_status
  local -A seen=()
  local -a names=()
  shopt -s nullglob
  for manifest in "$RELEASE_MANIFESTS_DIR"/*.manifest; do
    # Parse every manifest as data before any classification or boundary use;
    # the comparator's validate-only path is the single parser, and its
    # failure stops the run with the comparator's own status.
    validation_status=0
    bash "$RELEASE_CATALOG_SCRIPT" "$manifest" validate >/dev/null || validation_status=$?
    if (( validation_status != 0 )); then
      shopt -u nullglob
      fail "$validation_status" "release catalog proof: manifest validation failed for $manifest"
    fi
    RELEASE_MANIFEST_FILES+=("$manifest")
    RELEASE_MANIFEST_MIGRATIONS+=("$(release_catalog_manifest_migration "$manifest")")
    RELEASE_MANIFEST_DONE+=("")
    while IFS= read -r line; do
      identity="${line%%|*}"
      fname="${identity#*.}"
      name="${fname%%(*}"
      if [[ "$name" =~ ^[A-Za-z0-9_]+$ ]] && [ -z "${seen[$name]:-}" ]; then
        seen["$name"]=1
        names+=("'$name'")
      fi
    done < <(sed -n 's/^FUNCTION=//p' "$manifest")
  done
  shopt -u nullglob
  if [ "${#RELEASE_MANIFEST_FILES[@]}" -eq 0 ]; then
    fail 1 "release catalog proof is enabled but no manifests exist in $RELEASE_MANIFESTS_DIR"
  fi
  if [ "${#names[@]}" -eq 0 ]; then
    fail 1 "release catalog proof is enabled but the manifests name no function"
  fi
  local IFS=,
  RELEASE_CATALOG_PRONAMES="${names[*]}"
  RELEASE_CATALOG_TMP="$(mktemp)"
}

release_catalog_snapshot() {
  STEP="release catalog capture"
  echo "db-harness: release catalog: capturing the public catalog (read-only)"
  assert_harness_locks_alive
  if ! PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60000' \
    run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -At -F '|' \
    >"$RELEASE_CATALOG_TMP" <<SQL
$(release_catalog_sql_for "$RELEASE_CATALOG_PRONAMES")
SQL
  then
    fail 1 "release catalog capture failed"
  fi
}

release_catalog_compare() {
  local manifest="$1" state="$2" catalog="${3:-$RELEASE_CATALOG_TMP}" label
  label="$(basename "$manifest")"
  echo "db-harness: release catalog: comparing $label (state: $state)"
  if ! bash "$RELEASE_CATALOG_SCRIPT" "$manifest" "$state" < "$catalog"; then
    STEP="release catalog proof for $label"
    fail 1 "release catalog mismatch for $label ($state)"
  fi
}

# Run the Story manifest against an isolated fixture that recreates its
# production creation context inside ONE rolled-back transaction on the
# disposable transport-proof database ONLY: the original function is renamed
# aside, a temporary in-transaction CREATE grant lets `postgres` create the
# original 20261108 signature (with its original REVOKE and
# GRANT), the checked-in Story migration is then replayed as `postgres` via
# -f in the same transaction, and the real pg_proc nine-column snapshot is
# taken before ROLLBACK. The manifest is parsed as data by the comparator,
# never sourced or evaluated; nothing persists after ROLLBACK.
release_catalog_story_fixture() {
  local migration="$1" manifest found=0
  STEP="release catalog isolated Story creation-context fixture"
  if [ "$RELEASE_CATALOG_PROOF" != "1" ]; then
    fail 2 "the isolated Story creation-context fixture runs only under RELEASE_CATALOG_PROOF=1"
  fi
  if [ "$HARNESS_DB_NAME" != "post_quota_proof_harness" ]; then
    fail 2 "REFUSING: the isolated Story creation-context fixture requires database post_quota_proof_harness (got '$HARNESS_DB_NAME')"
  fi
  if [ -n "$RELEASE_CATALOG_FIXTURE_PRE" ] || [ -n "$RELEASE_CATALOG_FIXTURE_POST" ] || [ -n "$RELEASE_CATALOG_FIXTURE_TMP" ]; then
    fail 2 "REFUSING: the isolated Story creation-context fixture already ran in this harness run"
  fi
  # Replay only the reviewed, transaction-compatible Story file. A later
  # revision could contain transaction control and must be reviewed separately.
  local story_digest
  story_digest="$(sha256sum "$MIGRATIONS_DIR/$migration" | cut -d' ' -f1)"
  if [[ "$story_digest" != d40100516afe1a5721497234dbaab6dc263584a3a1e5a714be2d2721921bfab5 ]]; then
    fail 2 "REFUSING: unreviewed Story fixture migration"
  fi
  RELEASE_CATALOG_FIXTURE_PRE="$(mktemp)"
  RELEASE_CATALOG_FIXTURE_POST="$(mktemp)"
  RELEASE_CATALOG_FIXTURE_TMP="$(mktemp)"
  cat >"$RELEASE_CATALOG_FIXTURE_PRE" <<'SQL'
BEGIN;
SET LOCAL postora.release_catalog_expected_marker = :'expected_marker';
DO $release_catalog_fixture_guard$
BEGIN
  IF current_database() <> 'post_quota_proof_harness' THEN
    RAISE EXCEPTION 'release catalog isolated fixture refuses database %', current_database();
  END IF;
  IF (SELECT pg_catalog.shobj_description(oid, 'pg_database')
        FROM pg_catalog.pg_database
       WHERE datname = current_database())
       IS DISTINCT FROM current_setting('postora.release_catalog_expected_marker', true) THEN
    RAISE EXCEPTION 'release catalog isolated fixture refuses a database without the exact disposable harness ownership marker';
  END IF;
END
$release_catalog_fixture_guard$;
ALTER FUNCTION public.sweep_background_jobs() RENAME TO sweep_background_jobs_release_catalog_fixture_original;
GRANT CREATE ON SCHEMA public TO postgres;
SET LOCAL ROLE postgres;
-- Only the signature and original grants survive CREATE OR REPLACE.
CREATE FUNCTION public.sweep_background_jobs() RETURNS int LANGUAGE plpgsql
AS $fn$ BEGIN RAISE EXCEPTION 'fixture must never run'; END $fn$;
REVOKE ALL ON FUNCTION public.sweep_background_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_background_jobs() TO service_role;
SQL
  {
    printf 'RESET ROLE;\n'
    release_catalog_sql_for "'$RELEASE_CATALOG_STORY_FUNCTION'"
    printf 'ROLLBACK;\n'
  } >"$RELEASE_CATALOG_FIXTURE_POST"
  assert_harness_locks_alive
  if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -At -F '|' \
      -v "expected_marker=postora_disposable_harness:${HARNESS_RUN_ID}" \
      -f "$RELEASE_CATALOG_FIXTURE_PRE" \
      -f "$MIGRATIONS_DIR/$migration" \
      -f "$RELEASE_CATALOG_FIXTURE_POST" >"$RELEASE_CATALOG_FIXTURE_TMP" 2>"$ERR"; then
    sed 's/^/  /' "$ERR" >&2
    fail 1 "release catalog isolated Story creation-context fixture failed; the rolled-back transaction did not complete"
  fi
  for manifest in "${RELEASE_MANIFEST_FILES[@]}"; do
    if [ "$(release_catalog_manifest_migration "$manifest")" = "supabase/migrations/$migration" ]; then
      found=1
      release_catalog_compare "$manifest" applied "$RELEASE_CATALOG_FIXTURE_TMP"
      echo "db-harness: release catalog: $(basename "$manifest") matched the isolated postgres creation-context fixture literally (state applied, rolled back)"
    fi
  done
  if [ "$found" -ne 1 ]; then
    fail 1 "release catalog proof: no manifest names migration supabase/migrations/$migration for the isolated Story fixture"
  fi
}

# The default chain applied Story as supabase_admin, so its owner and ACL are
# necessarily different from the manifest's postgres owner/ACL. Check the
# default owner and ACL literally against the exact known CI values, check
# every other catalog field and the definition digest against the independent
# rolled-back fixture, and report the owner/ACL difference explicitly. Any
# deviation fails the run; nothing is normalized, dropped or ignored.
release_catalog_story_default_check() {
  local manifest="$1" identity fixture_row default_row
  local -a ff=() df=()
  STEP="release catalog default-chain Story checks"
  if [ ! -s "$RELEASE_CATALOG_FIXTURE_TMP" ]; then
    fail 1 "release catalog proof: the isolated Story creation-context fixture snapshot is missing"
  fi
  identity="public.${RELEASE_CATALOG_STORY_FUNCTION}()"
  fixture_row="$(awk -F'|' -v id="$identity" '$1 == id { print }' "$RELEASE_CATALOG_FIXTURE_TMP")"
  default_row="$(awk -F'|' -v id="$identity" '$1 == id { print }' "$RELEASE_CATALOG_TMP")"
  if [ -z "$fixture_row" ] || [[ "$fixture_row" == *$'\n'* ]]; then
    fail 1 "release catalog proof: the isolated Story fixture must produce exactly one $identity row"
  fi
  if [ -z "$default_row" ] || [[ "$default_row" == *$'\n'* ]]; then
    fail 1 "release catalog proof: the default chain must produce exactly one $identity row"
  fi
  IFS='|' read -r -a ff <<< "$fixture_row"
  IFS='|' read -r -a df <<< "$default_row"
  if (( ${#ff[@]} != 9 )) || (( ${#df[@]} != 9 )); then
    fail 1 "release catalog proof: expected nine catalog columns for $identity"
  fi
  if [ "${df[3]}" != "$RELEASE_CATALOG_DEFAULT_STORY_OWNER" ]; then
    fail 1 "release catalog default chain Story owner deviation: expected=$RELEASE_CATALOG_DEFAULT_STORY_OWNER actual=${df[3]}"
  fi
  if [ "${df[5]}" != "$RELEASE_CATALOG_DEFAULT_STORY_ACL" ]; then
    fail 1 "release catalog default chain Story ACL deviation: expected=$RELEASE_CATALOG_DEFAULT_STORY_ACL actual=${df[5]}"
  fi
  if [ "${df[0]}" != "${ff[0]}" ]; then
    fail 1 "release catalog default chain Story signature deviation: fixture=${ff[0]} actual=${df[0]}"
  fi
  if [ "${df[2]}" != "${ff[2]}" ]; then
    fail 1 "release catalog default chain Story prosecdef deviation: fixture=${ff[2]} actual=${df[2]}"
  fi
  if [ "${df[4]}" != "${ff[4]}" ]; then
    fail 1 "release catalog default chain Story search_path deviation: fixture=${ff[4]} actual=${df[4]}"
  fi
  if [ "${df[6]}" != "${ff[6]}" ]; then
    fail 1 "release catalog default chain Story volatility deviation: fixture=${ff[6]} actual=${df[6]}"
  fi
  if [ "${df[7]}" != "${ff[7]}" ]; then
    fail 1 "release catalog default chain Story definition digest deviation: fixture=${ff[7]} actual=${df[7]}"
  fi
  if [ "${df[8]}" != "${ff[8]}" ]; then
    fail 1 "release catalog default chain Story definition count deviation: fixture=${ff[8]} actual=${df[8]}"
  fi
  echo "db-harness: release catalog: explicit default-chain difference for $(basename "$manifest"): manifest/fixture owner=${ff[3]} ACL=${ff[5]}; default chain applied as supabase_admin has owner=${df[3]} ACL=${df[5]}; the difference is reported, not normalized; fixture and default definition agree (${df[7]})"
}

# Manifests whose migration is not in the applied chain are compared before
# the first applied migration whose filename sorts after the manifest's. A
# manifest whose migration sits inside the baseline dump has no boundary in
# this run and is reported NOT COMPARED. Called with an empty argument after
# the loop, it settles the remaining manifests (migration at or below the
# marker, or a migration that does not exist in supabase/migrations).
release_catalog_absent_boundary() {
  local before_f="$1" i mig mig_name pending=0
  [ -n "$RELEASE_CATALOG_TMP" ] || return 0
  for ((i = 0; i < ${#RELEASE_MANIFEST_FILES[@]}; i++)); do
    [ -z "${RELEASE_MANIFEST_DONE[i]}" ] || continue
    mig="${RELEASE_MANIFEST_MIGRATIONS[i]}"
    release_catalog_on_chain "$mig" && continue
    mig_name="${mig##*/}"
    if [ -n "$before_f" ]; then
      if [[ "$mig_name" > "$before_f" ]]; then
        continue
      fi
      if [[ ! "$mig_name" > "$MARKER" ]]; then
        continue
      fi
    fi
    pending=1
  done
  [ "$pending" -eq 1 ] || return 0
  release_catalog_snapshot
  for ((i = 0; i < ${#RELEASE_MANIFEST_FILES[@]}; i++)); do
    [ -z "${RELEASE_MANIFEST_DONE[i]}" ] || continue
    mig="${RELEASE_MANIFEST_MIGRATIONS[i]}"
    release_catalog_on_chain "$mig" && continue
    mig_name="${mig##*/}"
    if [ -n "$before_f" ]; then
      if [[ "$mig_name" > "$before_f" ]]; then
        continue
      fi
      if [[ ! "$mig_name" > "$MARKER" ]]; then
        continue
      fi
    fi
    RELEASE_MANIFEST_DONE[i]=1
    if [[ -n "$mig_name" && ! "$mig_name" > "$MARKER" ]]; then
      echo "db-harness: release catalog: NOT COMPARED $(basename "${RELEASE_MANIFEST_FILES[i]}"): migration ${mig:-<none>} is inside the baseline dump ($MARKER), no boundary exists in this run"
      continue
    fi
    echo "db-harness: release catalog: $(basename "${RELEASE_MANIFEST_FILES[i]}") names ${mig:-<none>}, which is not in the applied chain — compared with state absent"
    release_catalog_compare "${RELEASE_MANIFEST_FILES[i]}" absent
  done
}

# Manifests naming the migration just applied are compared immediately, before
# any later migration (such as #759 after #760) changes a keep row's hash.
release_catalog_applied_boundary() {
  local f="$1" i mig pending=0 story_pending=0
  [ -n "$RELEASE_CATALOG_TMP" ] || return 0
  for ((i = 0; i < ${#RELEASE_MANIFEST_FILES[@]}; i++)); do
    [ -z "${RELEASE_MANIFEST_DONE[i]}" ] || continue
    mig="${RELEASE_MANIFEST_MIGRATIONS[i]}"
    if [ "$mig" = "supabase/migrations/$f" ]; then
      pending=1
      if [ "$f" = "$RELEASE_CATALOG_STORY_MIGRATION" ]; then
        story_pending=1
      fi
    fi
  done
  [ "$pending" -eq 1 ] || return 0
  release_catalog_snapshot
  if [ "$story_pending" -eq 1 ]; then
    release_catalog_story_fixture "$f"
  fi
  for ((i = 0; i < ${#RELEASE_MANIFEST_FILES[@]}; i++)); do
    [ -z "${RELEASE_MANIFEST_DONE[i]}" ] || continue
    mig="${RELEASE_MANIFEST_MIGRATIONS[i]}"
    if [ "$mig" = "supabase/migrations/$f" ]; then
      RELEASE_MANIFEST_DONE[i]=1
      if [ "$f" = "$RELEASE_CATALOG_STORY_MIGRATION" ]; then
        release_catalog_story_default_check "${RELEASE_MANIFEST_FILES[i]}"
      else
        release_catalog_compare "${RELEASE_MANIFEST_FILES[i]}" applied
      fi
    fi
  done
}

# --- 5. apply only migrations strictly newer than the marker -----------------
# Pure-bash glob (not `ls *.sql` under nullglob, and not `find -printf`,
# which does not exist on BusyBox userlands like the postgres image's):
# with nullglob an empty directory yields an empty list, which the TOTAL
# guard below turns into a loud failure instead of a silent no-op.
ALL_MIGRATIONS=()
shopt -s nullglob
for f in "$MIGRATIONS_DIR"/*.sql; do
  ALL_MIGRATIONS+=("${f##*/}")
done
shopt -u nullglob
TOTAL="${#ALL_MIGRATIONS[@]}"
[ "$TOTAL" -gt 0 ] || fail 2 "no migrations found in $MIGRATIONS_DIR"

NEW_MIGRATIONS=()
for f in "${ALL_MIGRATIONS[@]}"; do
  if [[ "$f" > "$MARKER" ]]; then
    NEW_MIGRATIONS+=("$f")
  fi
done
# THE SILENT-SKIP GUARD.
#
# "Strictly newer than the marker" is only safe if the set of migrations at or
# below the marker is exactly the set the dump was taken from. Two ways that
# stops being true, both of which skip a migration WITHOUT failing:
#
#   * someone adds a migration with a timestamp at or below the marker -- a
#     backdated file, a rebased branch, a hand-edited name. It sorts into the
#     "already in the dump" bucket and is never applied here, and never proven
#     anywhere.
#   * someone regenerates the baseline and forgets to move the marker (or
#     moves the marker and forgets to regenerate), so the counts drift apart.
#
# The marker line therefore also carries the COUNT of migrations the dump
# contains, and that count is asserted against what is on disk. A mismatch is
# a loud failure naming both numbers. This is the difference between a harness
# that skips work and one that says so.
# Anchored, whole-field: `BASELINE_COUNT: 253junk` must not read as 253.
BASELINE_COUNT="$(sed -n '1s/.*BASELINE_COUNT: \([0-9][0-9]*\)\([[:space:]].*\)\{0,1\}$/\1/p' "$BASELINE")"
BASELINE_SUM="$(sed -n '1s/.*BASELINE_SUM: \([0-9a-f]\{64\}\).*/\1/p' "$BASELINE")"
IN_BASELINE=$((TOTAL - ${#NEW_MIGRATIONS[@]}))
if [ -z "$BASELINE_COUNT" ]; then
  fail 2 "the baseline's first line carries no BASELINE_COUNT.
  Expected:  -- BASELINE_MIGRATION: <file>.sql  BASELINE_COUNT: <n>
  Without the count, a migration added at or below the marker would be
  silently skipped. Regenerate per supabase/tests/README.md."
fi
# The count binds the marker to a NUMBER of files, which a swap defeats:
# delete one historical migration, add another below the marker, and the count
# is unchanged. The checksum binds it to the exact SET of filenames the dump was
# taken from, so a rename, a swap or a deletion all fail here.
#
# What neither catches: regenerating the dump against a newer database while
# keeping the old marker -- nothing inside a schema dump names the last
# migration applied to it. That is why regeneration is a script
# (scripts/regenerate-baseline.sh) that writes dump, marker, count and checksum
# in one step: drift then needs a deliberate hand-edit, not a forgotten step.
# REQUIRED, not optional. An optional checksum is no checksum: deleting the
# field from the header would silently downgrade this back to the count-only
# guard that a swap defeats.
if [ -z "$BASELINE_SUM" ]; then
  fail 2 "the baseline's header carries no BASELINE_SUM.
  Expected:  -- BASELINE_MIGRATION: <file>.sql  BASELINE_COUNT: <n>  BASELINE_SUM: <sha256>
  Without it a renamed or swapped migration below the marker is undetectable.
  Regenerate with scripts/regenerate-baseline.sh."
fi
if true; then
  ACTUAL_SUM="$(printf '%s\n' "${ALL_MIGRATIONS[@]}" \
    | awk -v m="$MARKER" '$0 <= m' | sha256sum | cut -d' ' -f1)"
  if [ "$ACTUAL_SUM" != "$BASELINE_SUM" ]; then
    fail 2 "BASELINE DRIFT: the migrations at or below the marker are not the
  set the dump was taken from.
    expected $BASELINE_SUM
    actual   $ACTUAL_SUM
  Something was renamed, replaced or removed at or below '$MARKER'. A swap
  leaves the count identical, which is why this checksum exists. Regenerate
  with scripts/regenerate-baseline.sh (see supabase/tests/README.md)."
  fi
fi
if [ "$IN_BASELINE" != "$BASELINE_COUNT" ]; then
  fail 2 "BASELINE DRIFT: the dump says it contains $BASELINE_COUNT migrations,
  but $IN_BASELINE files on disk sort at or below the marker '$MARKER'.
  Something was added at or below the marker, or the baseline and its marker
  were regenerated out of step. Refusing to run, because the difference would
  otherwise be migrations nobody tests. See supabase/tests/README.md."
fi

echo "db-harness: baseline marker        : $MARKER"
echo "db-harness: migrations in baseline : $IN_BASELINE (skipped — already in the dump, count verified)"
echo "db-harness: migrations to apply    : ${#NEW_MIGRATIONS[@]}"

ERR="$(mktemp)"
OUT="$(mktemp)"   # suite stdout: the TAP stream is parsed, not just discarded
BOTH="$(mktemp)"  # stdout+stderr: NOTICE-based suites report on stderr
trap harness_cleanup EXIT
if [ "$RELEASE_CATALOG_PROOF" = "1" ]; then
  release_catalog_prepare
fi
n=0
for f in "${NEW_MIGRATIONS[@]}"; do
  n=$((n + 1))
  STEP="migration $f"
  printf 'db-harness: [%3d/%d] %s\n' "$n" "${#NEW_MIGRATIONS[@]}" "$f"
  if [ "$RELEASE_CATALOG_PROOF" = "1" ]; then
    release_catalog_absent_boundary "$f"
  fi
  assert_harness_locks_alive
  migration_options=()
  if [ "$f" = "20261113180100_ai_model_catalog_drop_legacy_unique.sql" ]; then
    # First prove an ordinary migration runner cannot contract a live old writer.
    if run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -f "$MIGRATIONS_DIR/$f" >"$OUT" 2>"$ERR"; then
      echo 'db-harness: CONTRACT accepted without deployment attestation' >&2
      exit 1
    fi
    if ! grep -q 'CONTRACT requires deployment attestation' "$ERR"; then
      cat "$ERR" >&2
      exit 1
    fi
    # The helper must exist at CONTRACT, even when all four jobs were scheduled.
    if run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -c 'BEGIN' \
      -c 'SET postora.ai_catalog_writer_ready = true' \
      -c 'ALTER FUNCTION public.get_cron_functions_base_url() RENAME TO harness_missing_cron_url' \
      -f "$MIGRATIONS_DIR/$f" >"$OUT" 2>"$ERR"; then
      echo 'db-harness: CONTRACT accepted without cron URL helper' >&2
      exit 1
    fi
    if ! grep -q 'CONTRACT requires pg_cron, pg_net and cron configuration helpers' "$ERR"; then
      cat "$ERR" >&2
      exit 1
    fi
    # Missing schedules must fail before dropping legacy uniqueness or enabling cron.
    if run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -c 'BEGIN' \
      -c 'SET postora.ai_catalog_writer_ready = true' \
      -c "DELETE FROM cron.job WHERE jobname = 'ai-provider-health-4'" \
      -f "$MIGRATIONS_DIR/$f" >"$OUT" 2>"$ERR"; then
      echo 'db-harness: CONTRACT accepted with a missing health schedule' >&2
      exit 1
    fi
    if ! grep -q 'CONTRACT requires all four paused health cron jobs' "$ERR"; then
      cat "$ERR" >&2
      exit 1
    fi
    migration_options=(-c 'SET postora.ai_catalog_writer_ready = true')
  fi
  if [ "$f" = "20261208130000_user_ai_providers_open_to_all.sql" ]; then
    # The OPEN migration is the activation point of the user AI provider
    # rollout: it widens preferred_provider_code and flips the two feature
    # flags. Before the new Edge code is deployed, a routing preference could
    # name a provider the deployed resolver does not know, so the migration
    # refuses to run unless the operator attests the deployment.
    #
    # Prove the refusal first: an ordinary migration runner must NOT be able
    # to open the feature.
    if run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -f "$MIGRATIONS_DIR/$f" >"$OUT" 2>"$ERR"; then
      echo 'db-harness: OPEN accepted without deployment attestation' >&2
      exit 1
    fi
    if ! grep -q 'OPEN requires postora.user_ai_oauth_code_deployed = true' "$ERR"; then
      cat "$ERR" >&2
      exit 1
    fi
    # The refusal must have left nothing behind: the guard runs BEFORE the
    # CHECK widening and the flag flip, so the flags are still off.
    if run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -Atc \
      "SELECT value::text FROM public.app_settings WHERE key = 'feature_user_ai_oauth'" \
      >"$OUT" 2>"$ERR"; then
      if [ "$(tr -d '[:space:]' <"$OUT")" != "false" ]; then
        echo 'db-harness: the refused OPEN left feature_user_ai_oauth enabled' >&2
        exit 1
      fi
    else
      cat "$ERR" >&2
      exit 1
    fi
    migration_options=(-c 'SET postora.user_ai_oauth_code_deployed = true')
  fi
  if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q "${migration_options[@]}" -f "$MIGRATIONS_DIR/$f" 2>"$ERR"; then
    echo "" >&2
    echo "db-harness: MIGRATION FAILED: $f" >&2
    echo "db-harness: error:" >&2
    sed 's/^/  /' "$ERR" >&2
    echo "" >&2
    echo "db-harness: this migration is NEWER than the baseline, so it has not" >&2
    echo "db-harness: shipped yet — fix the migration. Never edit a migration" >&2
    echo "db-harness: at or below the marker: those are already applied in" >&2
    echo "db-harness: production (see README)." >&2
    exit 1
  fi
  if [ "$RELEASE_CATALOG_PROOF" = "1" ]; then
    release_catalog_applied_boundary "$f"
  fi
  if [ "$f" = "20261113180000_ai_provider_health.sql" ]; then
    STEP="expand-only catalogue compatibility proof"
    echo "db-harness: proving the deployed two-column writer against EXPAND alone"
    if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -f "$TESTS_DIR/ai_model_catalog_expand.sql" >"$OUT" 2>"$ERR"; then
      sed 's/^/  /' "$ERR" >&2
      exit 1
    fi
    if ! grep -q '^=== ai_model_catalog_expand: ALL CHECKS PASSED ===$' "$OUT"; then
      echo "db-harness: expand-only catalogue proof did not reach its completion marker" >&2
      exit 1
    fi
  fi
done
if [ "${#NEW_MIGRATIONS[@]}" -eq 0 ]; then
  echo "db-harness: nothing newer than the baseline — running suites against the baseline as-is"
fi
if [ "$RELEASE_CATALOG_PROOF" = "1" ]; then
  release_catalog_absent_boundary ""
fi

# --- 5a. seed the one auth user the partner suite needs ----------------------
#
# It runs BEFORE the deployment steps of 5b on purpose: the disposable legacy
# rows the backfill has to classify are owned by this user, and a row cannot be
# written before its owner exists.
STEP="seed auth user"
assert_harness_locks_alive
run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -c \
  "insert into auth.users (id, email) values ('$SEED_USER_ID', '$SEED_USER_EMAIL') on conflict do nothing"

# --- 5b. the deployment steps of the post-quota rollout ------------------------
#
# PR 1 of the post-quota plan (docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md)
# has five production steps, and three of them are operator scripts rather
# than migrations: the backfill, the concurrent index build and the
# constraint validation. A migration cannot observe them, because a migration
# is applied in the same batch as the schema step, so the verification of
# section 4.7 could never see the index.
#
# The harness runs them here, in the production order, so the whole pipeline
# is exercised on every run. This is the resolution of Appendix A
# r4805463468: the verification does NOT depend on a manual concurrent index
# build that never ran inside the harness -- it runs, right here.
#
# The down script is NOT run by the harness: it would undo the migration, and
# the rehearsal of test 57 lives in the post_quota_down suite, which runs
# against a database of its own.
DEPLOYMENT_STEPS=(
  20261209120000_post_quota_backfill.sql
  20261209121000_post_quota_index.sql
  20261209122000_post_quota_validate_constraint.sql
  20261209124000_post_quota_verify.sql
)
MANUAL_SQL_DIR="$REPO_ROOT/supabase/manual-sql"

# The three disposable legacy rows the backfill has to classify.
#
# The backfill of PR 1 walks every row of public.posts whose rule version is
# still NULL. Without a row of that shape the run proves nothing: the
# procedure would have nothing to classify, the keyset would never advance
# and the validation of the creation date would have nothing to validate.
#
# They are written with the triggers OFF (session_replication_role = replica),
# so they are exactly the rows the migration left behind: a rule version of
# NULL, no reservation and no targets. The first one has no creation date at
# all: that is the row the backfill has to date.
#
# The creation-date check of PR 1 is installed NOT VALID, and a NOT VALID
# check is enforced on every new row, so the check is taken off for the seed
# and put back, with the definition of the migration, in the same
# transaction. The catalog the validation step of 5b finds is therefore the
# one the migration created.
STEP="seed the legacy rows of the backfill rehearsal"
assert_harness_locks_alive
if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -A -t -v ON_ERROR_STOP=1 \
     -v "seed_user_id=$SEED_USER_ID" <<'LEGACY_SEED' >"$OUT" 2>"$ERR"
BEGIN;

-- The definition of the check is CHECKED first: if the migration ever
-- changes it, the harness fails loudly instead of restoring an older
-- definition behind its back.
DO $check_def$
BEGIN
  IF NOT EXISTS (
       SELECT 1
         FROM pg_constraint
        WHERE conrelid = 'public.posts'::regclass
          AND conname = 'posts_created_at_not_null'
          AND contype = 'c'
          AND NOT convalidated
          AND pg_get_expr(conbin, conrelid) = '(created_at IS NOT NULL)') THEN
    RAISE EXCEPTION 'db-harness: the creation-date check of PR 1 is not the one this harness knows';
  END IF;
END
$check_def$;

ALTER TABLE public.posts DROP CONSTRAINT posts_created_at_not_null;

SET LOCAL session_replication_role = replica;

INSERT INTO public.posts (id, user_id, platforms, status, created_at, posted_at)
VALUES ('00000000-0000-4000-8000-00000000b001', :'seed_user_id', ARRAY['facebook'],
        'completed', NULL, '2026-11-01 12:00:00+00'),
       ('00000000-0000-4000-8000-00000000b002', :'seed_user_id', ARRAY['facebook'],
        'scheduled', '2026-11-02 12:00:00+00', NULL),
       ('00000000-0000-4000-8000-00000000b003', :'seed_user_id', ARRAY['facebook'],
        'failed', '2026-11-03 12:00:00+00', NULL);

-- The scheduled row has a schedule in the future: a row that has one keeps
-- the day of its schedule.
UPDATE public.posts SET scheduled_at = now() + interval '2 days'
 WHERE id = '00000000-0000-4000-8000-00000000b002';

SET LOCAL session_replication_role = origin;

ALTER TABLE public.posts
  ADD CONSTRAINT posts_created_at_not_null CHECK (created_at IS NOT NULL) NOT VALID;

COMMIT;

SELECT count(*) FROM public.posts
 WHERE id IN ('00000000-0000-4000-8000-00000000b001',
              '00000000-0000-4000-8000-00000000b002',
              '00000000-0000-4000-8000-00000000b003');
LEGACY_SEED
then
  echo "db-harness: FAIL: the disposable legacy rows were not seeded." >&2
  cat "$OUT" >&2
  cat "$ERR" >&2
  exit 1
fi
LEGACY_SEEDED="$(tr -d '[:space:]' < "$OUT")"
if [ "$LEGACY_SEEDED" != "3" ]; then
  echo "db-harness: FAIL: expected 3 seeded legacy rows, found '$LEGACY_SEEDED'." >&2
  cat "$ERR" >&2
  exit 1
fi
echo "db-harness: seeded $LEGACY_SEEDED disposable legacy rows for the backfill rehearsal"

for s in "${DEPLOYMENT_STEPS[@]}"; do
  STEP="deployment step $s"
  assert_harness_locks_alive
  f="$MANUAL_SQL_DIR/$s"
  if [ ! -f "$f" ]; then
    echo "db-harness: FAIL: the deployment step $s is missing from $MANUAL_SQL_DIR." >&2
    exit 1
  fi
  if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -f "$f" >"$OUT" 2>"$ERR"; then
    echo "db-harness: DEPLOYMENT STEP FAILED (sql error): $s" >&2
    cat "$OUT" >&2
    cat "$ERR" >&2
    exit 1
  fi
  echo "db-harness: deployment step passed: $s"
done

# The check of the backfill: the three disposable rows are classified and
# dated. A row that is still unclassified means the backfill did not run, or
# did not run to the end, and the run must not go on with a green light.
#
# The count is printed as well, so the report of the run carries the number of
# rows the backfill actually classified.
STEP="check the backfill of the seeded legacy rows"
assert_harness_locks_alive
if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -A -t -v ON_ERROR_STOP=1 \
     >"$OUT" 2>"$ERR" <<'BACKFILL_CHECK'
DO $check$
DECLARE
  v_total integer;
  v_classified integer;
BEGIN
  SELECT count(*) INTO v_total
    FROM public.posts
   WHERE id IN ('00000000-0000-4000-8000-00000000b001',
                '00000000-0000-4000-8000-00000000b002',
                '00000000-0000-4000-8000-00000000b003');

  IF v_total <> 3 THEN
    RAISE EXCEPTION 'db-harness: % of the 3 seeded legacy rows are missing', 3 - v_total;
  END IF;

  SELECT count(*) INTO v_classified
    FROM public.posts
   WHERE id IN ('00000000-0000-4000-8000-00000000b001',
                '00000000-0000-4000-8000-00000000b002',
                '00000000-0000-4000-8000-00000000b003')
     AND reservation_rule_version = 2
     AND created_at IS NOT NULL;

  IF v_classified <> 3 THEN
    RAISE EXCEPTION 'db-harness: only % of the 3 seeded legacy rows were classified by the backfill', v_classified;
  END IF;
END
$check$;
SELECT count(*)
  FROM public.posts
 WHERE id IN ('00000000-0000-4000-8000-00000000b001',
              '00000000-0000-4000-8000-00000000b002',
              '00000000-0000-4000-8000-00000000b003')
   AND reservation_rule_version = 2
   AND created_at IS NOT NULL;
BACKFILL_CHECK
then
  echo "db-harness: DEPLOYMENT STEP FAILED (sql error): the backfill did not classify the seeded legacy rows" >&2
  cat "$OUT" >&2
  cat "$ERR" >&2
  exit 1
fi
BACKFILL_CLASSIFIED="$(tr -d '[:space:]' < "$OUT")"
if [ "$BACKFILL_CLASSIFIED" != "3" ]; then
  echo "db-harness: FAIL: the backfill classified $BACKFILL_CLASSIFIED of the 3 seeded legacy rows." >&2
  cat "$ERR" >&2
  exit 1
fi
echo "db-harness: the backfill classified $BACKFILL_CLASSIFIED seeded legacy rows"

# The disposable rows go away, so the suites of step 6 start from the exact
# clean public.posts they expect.
STEP="remove the disposable legacy rows"
assert_harness_locks_alive
run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -q -c \
  "delete from public.posts where id in ('00000000-0000-4000-8000-00000000b001', '00000000-0000-4000-8000-00000000b002', '00000000-0000-4000-8000-00000000b003')"
echo "db-harness: removed the disposable legacy rows"

# --- 6. suites ----------------------------------------------------------------
#
# TWO SEPARATE FAILURE SIGNALS, and psql only reports one of them.
#
#   * A SQL error aborts psql and exits non-zero. That is what `if ! psql`
#     catches, and it is all it catches.
#   * A pgTAP assertion failure is not an error. `select is(1, 2, '...')`
#     succeeds as a query and prints `not ok 3 - ...`. psql exits 0.
#
# So the exit status alone gates the SQL-error signal and is blind to the
# assertion signal. Verified by mutation on 2026-08-30: injecting a failing
# assertion into whatsapp_workspace_crm.sql produced HARNESS_EXIT=0 and the
# message "4 suites passed". Both pgTAP suites were gating nothing.
#
# The TAP stream is therefore parsed as well. Three things fail a suite:
#   `not ok`                    an assertion failed
#   `# Looks like you failed`   pgTAP's own summary
#   `# Looks like you planned`  the count ran short - a suite that dies
#                               half-way through still exits 0 otherwise
#
# stdout is captured rather than streamed so it can be inspected. It is
# echoed back on failure, so a red run still shows its output.
# A suite that exists on disk but is not in SUITES is a suite nobody runs --
# and CI reports green. partner_posts.sql sat in that state through a full PR
# review round (2026-09-02) before anyone noticed the suite count had not
# moved. So: every *.sql in the tests dir must be listed, or named here as
# deliberately excluded, or the harness fails before running anything.
STEP="suite inventory"
# ai_model_catalog_expand.sql runs between the expand and contract migrations,
# before the legacy constraint is dropped; it is not a post-migration suite.
EXCLUDED_FROM_SUITES=(baseline_schema.sql ai_model_catalog_expand.sql partner_api_race_fixture.sql instagram_tracking_schema_race_fixture.sql facebook_user_credential_bindings_race_fixture.sql instagram_durable_collection_jobs_race_fixture.sql meta_oauth_attempt_lifecycle_race_fixture.sql meta_account_refresh_lifecycle_race_fixture.sql meta_oauth_identity_alias_race_fixture.sql meta_page_token_reconciliation_race_fixture.sql competitor_retention_race_fixture.sql instagram_collection_rollout_race_fixture.sql instagram_collection_daily_dispatch_race_fixture.sql)
for f in "$TESTS_DIR"/*.sql; do
  name="$(basename "$f")"
  listed=0
  for s in "${SUITES[@]}" "${ISOLATED_SUITES[@]}" "${EXCLUDED_FROM_SUITES[@]}"; do
    [ "$s" = "$name" ] && listed=1 && break
  done
  if [ "$listed" -eq 0 ]; then
    echo "db-harness: FAIL: $name exists in $TESTS_DIR but is not in SUITES, ISOLATED_SUITES or EXCLUDED_FROM_SUITES." >&2
    echo "  A suite that is not listed never runs, and this harness would still report OK." >&2
    exit 1
  fi
done

for s in "${SUITES[@]}" "${ISOLATED_SUITES[@]}"; do
  STEP="suite $s"
  SUITE_URL="$HARNESS_URL"
  ISOLATED=0
  # The harness must STILL own the database it is about to run fixtures in:
  # if something replaced it in the meantime, the suite would run against a
  # database this run does not own.
  assert_harness_locks_alive
  if [ "$(db_ownership_status "$HARNESS_DB_NAME" "$HARNESS_RUN_ID")" != "owned" ]; then
    fail 2 "REFUSING: the harness database '$HARNESS_DB_NAME' is no longer owned by this run; refusing to run the suite '$s'"
  fi
  for isolated_suite in "${ISOLATED_SUITES[@]}"; do
    if [ "$s" = "$isolated_suite" ]; then
      ISOLATED=1
      recreate_disposable_db "$ISOLATED_DB_NAME"
      SUITE_URL="$(harness_url "$ISOLATED_DB_NAME")"
      GOT_DB="$(psql "${PSQL_COMMON[@]}" "$SUITE_URL" -Atqc "select current_database()")"
      [ "$GOT_DB" = "$ISOLATED_DB_NAME" ] || fail 2 "REFUSING: isolated suite URL resolved to the wrong database."
      break
    fi
  done
  echo "db-harness: running suite $s"
  assert_harness_locks_alive
  if ! run_guarded_psql "${PSQL_COMMON[@]}" "$SUITE_URL" -f "$TESTS_DIR/$s" >"$OUT" 2>"$ERR"; then
    echo "" >&2
    echo "db-harness: SUITE FAILED (sql error): $s" >&2
    sed 's/^/  /' "$ERR" >&2
    exit 1
  fi

  # THREE WAYS TO READ THIS OUTPUT WRONG, all of them tried:
  #
  #   false green - an empty or comments-only suite emits nothing, matches no
  #     failure pattern, and gets counted among "4 suites passed". So a suite
  #     must produce POSITIVE evidence it ran: at least one `ok` line (TAP) or
  #     the non-TAP suites' own PASS/ALL CHECKS sentinel.
  #   false red - `not ok ... # TODO` is valid TAP for an expected failure and
  #     a real TAP consumer treats it as passing. Excluded.
  #   false red - the "Looks like you ..." diagnostics were matched
  #     unanchored, so a test whose NAME contains that phrase failed the run.
  #     Anchored to the start of the line, where TAP puts diagnostics.
  #
  # A `not ok` whose test NAME merely contains "not ok" is fine either way:
  # the anchor means only a real result line at column 0 counts.
  cat "$OUT" "$ERR" > "$BOTH"
  # ONE PASS, NO PIPELINE, AND THE WHOLE TAP CONTRACT -- not just "did an
  # assertion fail".
  #
  # The pipeline this replaced produced a FALSE GREEN: `grep -q` exits on its
  # first match, the upstream grep takes SIGPIPE, `pipefail` calls that a
  # failed pipeline, and the leading `!` read it as "no unexpected failures".
  # One pass followed by thousands of `not ok` exited 0.
  #
  # Counting failures alone is still not enough, because it only answers "did
  # any assertion I SAW fail?". Two ways a suite fails without a single
  # `not ok`:
  #
  #   incomplete plan  `1..52` then the connection dies after 6 tests. pgTAP
  #                    reports the discrepancy from finish(), so a suite that
  #                    dies BEFORE finish() emits no diagnostic at all.
  #   Bail out!        TAP's "stop immediately". Everything before it may have
  #                    passed; the run still did not complete.
  #
  # So the plan is parsed and compared against the test points actually seen.
  # `1..0` is a legitimate empty plan (TAP's skip-everything form) and passes.
  # Suites with no plan line at all -- the NOTICE-based ones -- are unaffected;
  # their completeness is covered by the positive-evidence check below.
  #
  # TODO and SKIP directives mark expected failures: valid TAP, and a real
  # consumer counts them as passing. Matched case-insensitively.
  VERDICT="$(awk '
    { line = $0; sub(/\r$/, "", line); low = tolower(line) }

    low ~ /^[[:space:]]*bail out!/ { bailed = 1 }

    # END-ANCHORED, so `1..2garbage` in ordinary query output is not mistaken
    # for a plan. A TAP plan may carry a trailing directive (`1..0 # SKIP ...`)
    # and nothing else.
    low ~ /^[[:space:]]*1\.\.[0-9]+[[:space:]]*(#.*)?$/ {
      planseen++
      if (planseen == 1) {
        s = line; sub(/^[[:space:]]*1\.\./, "", s); sub(/[^0-9].*$/, "", s)
        planned = s + 0
      }
    }

    # A NUMBER is required. psql renders each result in a bordered table, and
    # `select ok(...)` produces a column header that is literally the word
    # `ok` -- which a lenient pattern counts as a 53rd test point against a
    # plan of 52. TAP test points are numbered; headers are not.
    low ~ /^[[:space:]]*(not )?ok[[:space:]]+[0-9]+/ { points++ }

    low ~ /^[[:space:]]*not ok/ {
      failed++
      if (low ~ /#[[:space:]]*(todo|skip)/) excused++
    }

    END {
      if (bailed)                        { print "bailed";     exit }
      if (failed > excused)              { print "failed";     exit }
      # More than one plan is malformed TAP; pgTAP itself refuses a second
      # plan() call, so this means the output is not what it claims to be.
      if (planseen > 1)                  { print "multiplan " planseen; exit }
      if (planseen && points != planned) { print "incomplete " points " " planned; exit }
      # A plan that was seen and matched IS the completion proof; say so, so
      # the caller does not then demand a sentinel as well.
      if (planseen)                      { print "planned-complete"; exit }
      print "no-plan"
    }
  ' "$BOTH")"

  case "$VERDICT" in
    bailed)
      echo "" >&2
      echo "db-harness: SUITE BAILED OUT: $s" >&2
      echo "  TAP 'Bail out!' means the run stopped; earlier passes do not count." >&2
      { grep -inE '^[[:space:]]*bail out!' "$BOTH" || true; } | sed 's/^/  /' >&2 || true
      exit 1 ;;
    failed)
      echo "" >&2
      echo "db-harness: SUITE FAILED (assertion): $s" >&2
      echo "  psql exited 0 - a pgTAP assertion failure is not a SQL error." >&2
      # `|| true` at every stage: under pipefail a `head` that closes early
      # SIGPIPEs its upstream, and with `set -e` that killed the script before
      # its own `exit 1`, turning a clean failure into exit 141. A reporting
      # path must never be able to change the verdict it reports.
      { grep -nE '^[[:space:]]*not ok' "$BOTH" || true; } \
        | { grep -viE '#[[:space:]]*(TODO|SKIP)' || true; } \
        | { head -20 || true; } | sed 's/^/  /' >&2 || true
      exit 1 ;;
    multiplan*)
      echo "" >&2
      echo "db-harness: SUITE EMITTED ${VERDICT#multiplan } TAP PLANS: $s" >&2
      echo "  More than one 1..N line means the output is not the single TAP" >&2
      echo "  stream it claims to be -- pgTAP itself refuses a second plan()." >&2
      exit 1 ;;
    incomplete*)
      echo "" >&2
      echo "db-harness: SUITE INCOMPLETE: $s" >&2
      echo "  ran ${VERDICT#incomplete } (points planned) - the suite stopped" >&2
      echo "  before finishing its plan. pgTAP only reports this from finish()," >&2
      echo "  so a suite that dies earlier says nothing at all." >&2
      exit 1 ;;
  esac

  # pgTAP's own diagnostics, when it did reach finish().
  if grep -qE '^[[:space:]]*# Looks like you (failed|planned)' "$BOTH"; then
    echo "" >&2
    echo "db-harness: SUITE FAILED (plan): $s" >&2
    { grep -nE '^[[:space:]]*# Looks like you (failed|planned)' "$BOTH" || true; } \
      | sed 's/^/  /' >&2 || true
    exit 1
  fi

  # COMPLETION, not merely "something passed", and the sentinel must be the
  # LAST LINE -- not merely present somewhere.
  #
  # A plan that was seen and matched already proves the suite ran to the end,
  # so `planned-complete` needs nothing further. A suite with NO plan must
  # prove completion with a terminal sentinel, because an intermediate `ok`
  # only proves it reached its first assertion.
  #
  # Searching for the phrase ANYWHERE was itself a false green: this repo's
  # assert_eq helper prints its label as a NOTICE, so a test described as
  # "... ALL CHECKS PASSED ..." satisfies a substring search, and the suite can
  # then be truncated and still pass. Requiring it to be the last non-blank
  # line means only a line that actually ran last can satisfy it.
  #
  # STDOUT only, deliberately. $BOTH is stdout and stderr CONCATENATED, not
  # interleaved in time, so "last line of $BOTH" is whatever stderr happened to
  # print last and says nothing about ordering. The sentinels are \echo, which
  # psql writes to stdout.
  if [ "$VERDICT" = "no-plan" ]; then
    LAST_OUT="$(awk 'NF { last = $0 } END { print last }' "$OUT")"
    case "$LAST_OUT" in
      *"ALL CHECKS PASSED"*) : ;;
      *)
        echo "" >&2
        echo "db-harness: SUITE INCOMPLETE (no plan, no terminal sentinel): $s" >&2
        echo "  It exited 0 and emitted no TAP plan, so the only proof it ran" >&2
        echo "  to the end is a sentinel as its LAST line of stdout." >&2
        echo "  last stdout line was: ${LAST_OUT:-<no output>}" >&2
        echo "  A suite truncated after its first passing assertion looks" >&2
        echo "  exactly like this. End no-plan suites with an \echo line" >&2
        echo "  containing ALL CHECKS PASSED; see supabase/tests/README.md." >&2
        exit 1 ;;
    esac
  fi
  if [ "$ISOLATED" -eq 1 ]; then
    # Only THIS run's isolated database may be dropped: a concurrent run that
    # replaced it is 'foreign' under the run-scoped check, and is left alone.
    # This teardown is MANDATORY, so a refusal must stop the run.
    assert_harness_locks_alive
    drop_owned_disposable_db "$ISOLATED_DB_NAME" "$HARNESS_RUN_ID" || exit $?
  fi
done

echo "db-harness: race fixture partner_api_race_fixture.sql intentionally NOT applied (manual concurrency rehearsal; see supabase/tests/README.md)"

# The end-to-end chain test (supabase/functions/partner-api/e2e/) runs the
# real /v1 code against THIS database through PostgREST, and needs one
# SECURITY DEFINER fixture function that mints its tenants and keys. It is
# installed here, after every suite has passed, and never anywhere else: it
# is not a migration, and a throwaway database is the only place it may exist.
# A failure to install is a failure of the run -- an E2E job that silently
# found no fixture would report its tests as ignored, which reads as green.
STEP="e2e fixture"
E2E_FIXTURE="$TESTS_DIR/e2e/partner_e2e_fixture.sql"
if [ ! -f "$E2E_FIXTURE" ]; then
  echo "db-harness: FAIL: E2E fixture $E2E_FIXTURE is missing." >&2
  exit 1
fi
assert_harness_locks_alive
if ! run_guarded_psql "${PSQL_COMMON[@]}" "$HARNESS_URL" -f "$E2E_FIXTURE" >"$OUT" 2>"$ERR"; then
  echo "db-harness: FAIL: installing the E2E fixture failed:" >&2
  sed 's/^/  /' "$ERR" >&2
  exit 1
fi
echo "db-harness: E2E fixture installed (partner_e2e_fixture)"

echo "db-harness: OK — baseline ($MARKER) + ${#NEW_MIGRATIONS[@]} newer migrations + ${#SUITES[@]} baseline suites + ${#ISOLATED_SUITES[@]} isolated suites passed"
echo "db-harness: harness database left in place for inspection: $(redacted_url)"
