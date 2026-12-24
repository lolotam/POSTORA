#!/bin/bash
# =============================================================================
# POSTORA - Post-quota PR 1.1 release helper
# -----------------------------------------------------------------------------
# Applies supabase/migrations/20261219185000_post_quota_reservation_races_731.sql
# to production, or rehearses it on an isolated restore of the production dump.
#
# Specification: docs/runbooks/post-quota-pr1-1-migration.md
#
# Usage: scripts/deploy/post-quota-pr1-1-release.sh <step> [minutes]
#   preflight          read-only production survey
#   backup             write a new backup set and its receipt
#   apply              the only step that writes to the database
#   verify             read-only reconciliation plus one rolled-back claim call
#   watch [minutes]    read-only log windows after the apply
#   rollback-rehearsal replay the rollback artifact
#
# Every check prints exactly one line: PASS <name>, FAIL <name>: <detail> or
# SKIP <name>: <reason>. Exit 0: every check passed. Exit 1: a check failed.
# Exit 2: refused, and nothing was executed.
# =============================================================================
set -Eeuo pipefail
umask 077

# Every database call below carries its own PGOPTIONS. A PGOPTIONS inherited
# from the operator's shell would silently change the apply and the claim call,
# so it is removed before anything runs.
unset PGOPTIONS

# ------------------------------- constants ----------------------------------
MIGRATION_REL="supabase/migrations/20261219185000_post_quota_reservation_races_731.sql"
MIGRATION_SHA256="5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145"
PROD_CONTAINER="postorasupabase-supabase-j8axyh-supabase-db"
REHEARSAL_NETWORK_MODE="none"
REHEARSAL_IMAGE="supabase/postgres:17.6.1.138"
MIN_DISK_BYTES=10000000000
READ_ONLY_PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=60000"
REPLAY_PGOPTIONS="-c lock_timeout=3s -c statement_timeout=60000"
DEFAULT_WINDOW_MINUTES=30
SCHEMA_CACHE_ATTEMPTS=10

REPLACED_FUNCTIONS=(
    claim_post_processing
    post_admit_retry_targets
    posts_admit_reservations
    post_quota_usage
    post_tiktok_daily_usage
)
ADVISORY_FUNCTIONS=(
    post_quota_check_service
    post_quota_check_self
    post_quota_status
)
RECEIPTED_FILES=(
    migration.sql
    db.dump
    db.dump.toc
    functions-before.sql
    catalog-before.txt
)
LOG_PATTERNS=(
    claim_
    POST_QUOTA_
    PGRST20
    40001
    55P03
    not_claimable
)

BASE_ACL="supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin"
SELF_ACL="${BASE_ACL},authenticated=X/supabase_admin"

EXPECTED_ROLLOUT='{"mode": "creation_date", "public_guard": false}'
EXPECTED_DAILY_CAP='{"limit": 10, "enabled": false}'

# The baseline the runbook recorded read-only on 23 December 2026.
BASELINE_ROWS="claim_post_processing|1040196|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|39fffb10eed233f964fcfb1311622b38|1
post_admit_retry_targets|1040175|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|3a4a4d7d96fa7f65babc95c6d5476c4c|1
post_quota_check_self|1040163|t|supabase_admin|public, pg_temp|${SELF_ACL}|s|02f08c3de365cb0d42bacd9ace30d23c|1
post_quota_check_service|1040159|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|fd5c0fccbd685cbde1e7021837be9f9f|1
post_quota_status|1040164|t|supabase_admin|public, pg_temp|${SELF_ACL}|s|4a4f7147ff2d5f0157a39c57565e6461|1
post_quota_usage|1040155|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|f237c6771b3278c192b109ef4abec4f9|1
post_tiktok_daily_usage|1040157|t|supabase_admin|public, pg_temp|${BASE_ACL}|s|0b2ec1f2b0d63989596697b7bda44035|1
posts_admit_reservations|1040172|t|supabase_admin|public, pg_temp|${BASE_ACL}|v|68dd8e25f91d265ef8ec4ada69a1d39b|1"

# ------------------------------- statements ----------------------------------
CATALOG_SQL="select p.proname, p.oid, p.prosecdef, pg_get_userbyid(p.proowner), (select string_agg(replace(v, 'search_path=', ''), ', ') from unnest(p.proconfig) v where v like 'search_path=%'), array_to_string(p.proacl, ','), p.provolatile, md5(pg_get_functiondef(p.oid)), (select count(*) from pg_proc q where q.proname = p.proname and q.pronamespace = p.pronamespace) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('claim_post_processing','post_admit_retry_targets','posts_admit_reservations','post_quota_usage','post_tiktok_daily_usage','post_quota_check_service','post_quota_check_self','post_quota_status') order by p.proname"

DEFINITIONS_SQL="select pg_get_functiondef(p.oid) || ';' from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('claim_post_processing','post_admit_retry_targets','posts_admit_reservations','post_quota_usage','post_tiktok_daily_usage') order by p.proname"

SETTINGS_SQL="select key, value::text from public.app_settings where key in ('post_quota_rollout','tiktok_daily_post_cap') order by key"

VOLATILITY_SQL="select p.proname, p.provolatile from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','post_quota_next_local_midnight') order by p.proname"

CLAIM_SQL="begin; select public.claim_post_processing(gen_random_uuid(), null, false, null); rollback"

RPC_STATUS_BODY='{}'
RPC_CLAIM_BODY='{"p_post_id":null,"p_expected_scheduled_at":null,"p_expect_unscheduled":null,"p_expected_publish_requested_at":null}'

# ------------------------------- settings ------------------------------------
DB_CONTAINER="${DB_CONTAINER:-$PROD_CONTAINER}"
REPO="${REPO:-/root/postora-runtime}"
BACKUP_DIR="${BACKUP_DIR:-/root/postora-backups}"
SET_DIR="${SET_DIR:-}"
COMMIT="${COMMIT:-add2b18b7ebbbdd83da355ffeb356724beac8f82}"
API="${API:-https://api.postora.cloud}"
STACK="${STACK:-/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code}"
REHEARSAL="${REHEARSAL:-}"
APPROVED_ROLLBACK="${APPROVED_ROLLBACK:-}"

MODE="production"
FAILED=0
OUTCOME_CLASS=""
TMPWORK=""
ANON_KEY=""

# ------------------------------- reporting -----------------------------------
pass() {
    printf 'PASS %s\n' "$1"
}

fail() {
    printf 'FAIL %s: %s\n' "$1" "$2"
    FAILED=1
}

skip() {
    printf 'SKIP %s: %s\n' "$1" "$2"
}

refuse() {
    printf 'REFUSED %s\n' "$1"
    exit 2
}

# A failed precondition is a refusal and not a failed check.
refuse_preconditions() {
    printf 'REFUSED preconditions: %s\n' "$1"
    return 0
}

cleanup() {
    if [[ -n "$TMPWORK" && -d "$TMPWORK" ]]; then
        rm -rf "$TMPWORK"
    fi
    return 0
}
trap cleanup EXIT

# ------------------------------- small helpers -------------------------------
sha256_of() {
    local out
    out="$(sha256sum "$1")" || return 1
    printf '%s' "${out%% *}"
}

file_size() {
    local out
    out="$(wc -c < "$1")" || return 1
    printf '%s' "${out//[[:space:]]/}"
}

first_line() {
    local text="$1"
    printf '%s' "${text%%$'\n'*}"
}

count_lines_matching() {
    local text="$1" pattern="$2" count=0 line
    while IFS= read -r line; do
        case "$line" in
            *"$pattern"*) count=$((count + 1)) ;;
        esac
    done <<< "$text"
    printf '%s' "$count"
}

# The runbook asks for the matching lines to be printed with their counts. The
# counts are a survey and not a verdict, so they are printed on their own line
# and the check itself keeps the one line form.
print_function_log_counts() {
    local after_text="$1" before_text="$2" pattern
    printf 'function logs: '
    for pattern in "${LOG_PATTERNS[@]}"; do
        printf '%s=%s ' "$pattern" "$(survey_count "$after_text" "$pattern")"
    done
    printf 'in the window; '
    for pattern in "${LOG_PATTERNS[@]}"; do
        printf '%s=%s ' "$pattern" "$(survey_count "$before_text" "$pattern")"
    done
    printf 'in the window before\n'
}

# The survey counts the two codes with the rule of the two verdicts. It counts
# the other four patterns as plain substrings, because PGRST20 is the start of
# three codes.
survey_count() {
    local text="$1" pattern="$2"
    case "$pattern" in
        40001|55P03) count_whole_token "$text" "$pattern" ;;
        *) count_lines_matching "$text" "$pattern" ;;
    esac
}

plural() {
    local count="$1"
    if (( count == 1 )); then
        printf 'time'
    else
        printf 'times'
    fi
}

# The definition hash of a catalog row. The short row and the full row hold
# it at a different place, so the row is shortened first.
row_hash() {
    local row="$1" short
    local IFS='|'
    local -a fields=()
    short="$(short_row "$row")"
    IFS='|' read -r -a fields <<< "$short"
    printf '%s' "${fields[6]:-}"
}

# The columns of a row. A row of nine columns is the full row, a row of
# eight is the short row.
row_columns() {
    local row="$1" bars
    bars="${row//[^|]/}"
    printf '%s' "$(( ${#bars} + 1 ))"
}

# The names of the rows in the order they stand.
row_names() {
    local rows="$1" line out="" name
    while IFS= read -r line; do
        if [[ -n "$line" ]]; then
            name="${line%%|*}"
            out+="$name"$'\n'
        fi
    done <<< "$rows"
    printf '%s' "${out%$'\n'}"
}

# The catalog the step read is saved. A file that cannot be written and a
# SET_DIR that is not a directory give the same answer, and no error of the
# shell reaches the output.
write_catalog_after() {
    local rows="$1" path="$SET_DIR/catalog-after.txt"
    if [[ ! -d "$SET_DIR" ]]; then
        return 1
    fi
    if [[ -e "$path" && ! -w "$path" ]]; then
        return 1
    fi
    { printf '%s\n' "$rows" > "$path"; } 2>/dev/null || return 1
    return 0
}

# A catalog read and a catalog file hold exactly eight non-empty rows. Two
# empty answers are never a match.
holds_eight_rows() {
    local text="$1" count=0 line
    while IFS= read -r line; do
        if [[ -n "${line//[[:space:]]/}" ]]; then
            count=$((count + 1))
        fi
    done <<< "$text"
    (( count == 8 ))
}

# Counts a code only when the characters on both sides of it are not letters
# or digits, so a code inside a longer number or a word is not counted.
count_whole_token() {
    local text="$1" token="$2" count=0 line rest head tail before_char after_char prev_char
    while IFS= read -r line; do
        rest="$line"
        prev_char=""
        while [[ "$rest" == *"$token"* ]]; do
            head="${rest%%"$token"*}"
            tail="${rest#*"$token"}"
            # The character in front of an occurrence is the last character of
            # the occurrence before it, when the text in front is empty.
            if [[ -n "$head" ]]; then
                before_char="${head: -1}"
            else
                before_char="$prev_char"
            fi
            after_char="${tail:0:1}"
            if [[ ! "$before_char" =~ [A-Za-z0-9] && ! "$after_char" =~ [A-Za-z0-9] ]]; then
                count=$((count + 1))
            fi
            prev_char="${token: -1}"
            rest="$tail"
        done
    done <<< "$text"
    printf '%s' "$count"
}

count_nonempty_lines() {
    local text="$1" count=0 line
    while IFS= read -r line; do
        if [[ -n "${line//[[:space:]]/}" ]]; then
            count=$((count + 1))
        fi
    done <<< "$text"
    printf '%s' "$count"
}

row_for() {
    local rows="$1" want="$2" line
    while IFS= read -r line; do
        if [[ "$line" == "$want|"* ]]; then
            printf '%s' "$line"
            return 0
        fi
    done <<< "$rows"
    return 1
}

row_field() {
    local row="$1" index="$2"
    local IFS='|'
    local -a fields=()
    IFS='|' read -r -a fields <<< "$row"
    printf '%s' "${fields[$index]:-}"
}

# A catalog row without its OID. A restore renumbers the OIDs, so the short row
# is the only form that can be compared across a restore.
short_row() {
    local row="$1" bars first rest
    bars="${row//[^|]/}"
    if (( ${#bars} + 1 > 8 )); then
        first="${row%%|*}"
        rest="${row#*|}"
        printf '%s|%s' "$first" "${rest#*|}"
    else
        printf '%s' "$row"
    fi
}

short_rows() {
    local rows="$1" line out=""
    while IFS= read -r line; do
        if [[ -n "$line" ]]; then
            out+="$(short_row "$line")"$'\n'
        fi
    done <<< "$rows"
    printf '%s' "${out%$'\n'}"
}

volatility_value() {
    local rows="$1" want="$2" line
    while IFS= read -r line; do
        if [[ "$line" == "$want|"* ]]; then
            printf '%s' "${line#*|}"
            return 0
        fi
    done <<< "$rows"
    return 1
}

# True when the two settings rows hold exactly the values the runbook records.
settings_are_expected() {
    local rows="$1" line key value rollout="" cap=""
    while IFS= read -r line; do
        if [[ -z "$line" ]]; then
            continue
        fi
        key="${line%%|*}"
        value="${line#*|}"
        case "$key" in
            post_quota_rollout) rollout="${value// /}" ;;
            tiktok_daily_post_cap) cap="${value// /}" ;;
        esac
    done <<< "$rows"
    [[ "$rollout" == "${EXPECTED_ROLLOUT// /}" && "$cap" == "${EXPECTED_DAILY_CAP// /}" ]]
}

# True when the file holds exactly five terminated CREATE OR REPLACE FUNCTION
# public. statements, the shape the rollback artifact must have.
functions_before_is_valid() {
    local file="$1" count=0 line trimmed="" block_last=""
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == 'CREATE OR REPLACE FUNCTION public.'* ]]; then
            if (( count > 0 )) && [[ "$block_last" != *';' ]]; then
                return 1
            fi
            count=$((count + 1))
            block_last=""
        fi
        trimmed="${line//[[:space:]]/}"
        if [[ -n "$trimmed" ]]; then
            block_last="$trimmed"
        fi
    done < "$file"
    if (( count != 5 )); then
        return 1
    fi
    [[ "$block_last" == *';' ]]
}

# Every replaced function holds a definition hash of 32 hexadecimal digits.
catalog_hashes_are_valid() {
    local rows="$1" name row hash
    for name in "${REPLACED_FUNCTIONS[@]}"; do
        row="$(row_for "$rows" "$name")" || return 1
        hash="$(row_hash "$row")"
        if [[ ! "$hash" =~ ^[0-9a-f]{32}$ ]]; then
            return 1
        fi
    done
    return 0
}

# The catalog shows an applied state: eight non-empty rows sorted by name, the
# five replaced functions with the security definer, the owner, the search path
# and the ACL of the baseline, the definition count 1 and the volatility v, a
# definition hash of 32 hexadecimal digits that differs from the baseline, and
# the three advisory functions equal to the baseline. A catalog that shows the
# baseline was never applied to.
shows_applied_state() {
    local text="$1" name row_current row_baseline short_current short_baseline
    local hash_current hash_baseline line columns
    if ! holds_eight_rows "$text"; then
        return 1
    fi
    if [[ "$(row_names "$text")" != "$(row_names "$BASELINE_ROWS")" ]]; then
        return 1
    fi
    # Every row holds nine columns, or eight once the OID is dropped.
    while IFS= read -r line; do
        if [[ -z "$line" ]]; then
            continue
        fi
        if [[ "$line" == *'|' ]]; then
            return 1
        fi
        columns="$(row_columns "$line")"
        if (( columns != 9 && columns != 8 )); then
            return 1
        fi
    done <<< "$text"
    for name in "${REPLACED_FUNCTIONS[@]}"; do
        row_current="$(row_for "$text" "$name")" || return 1
        row_baseline="$(row_for "$BASELINE_ROWS" "$name")" || return 1
        short_current="$(short_row "$row_current")"
        short_baseline="$(short_row "$row_baseline")"
        hash_current="$(row_hash "$row_current")"
        hash_baseline="$(row_hash "$row_baseline")"
        if [[ ! "$hash_current" =~ ^[0-9a-f]{32}$ ]]; then
            return 1
        fi
        if [[ "$hash_current" == "$hash_baseline" ]]; then
            return 1
        fi
        if [[ "$(row_field "$short_current" 1)" != "$(row_field "$short_baseline" 1)" ||
              "$(row_field "$short_current" 2)" != "$(row_field "$short_baseline" 2)" ||
              "$(row_field "$short_current" 3)" != "$(row_field "$short_baseline" 3)" ||
              "$(row_field "$short_current" 4)" != "$(row_field "$short_baseline" 4)" ]]; then
            return 1
        fi
        if [[ "$(row_field "$short_current" 5)" != "v" ]]; then
            return 1
        fi
        if [[ "$(row_field "$short_current" 7)" != "1" ]]; then
            return 1
        fi
    done
    for name in "${ADVISORY_FUNCTIONS[@]}"; do
        row_current="$(row_for "$text" "$name")" || return 1
        row_baseline="$(row_for "$BASELINE_ROWS" "$name")" || return 1
        if [[ "$(short_row "$row_current")" != "$(short_row "$row_baseline")" ]]; then
            return 1
        fi
    done
    return 0
}

# The catalog equals the expected catalog. The expected catalog is trusted
# only when it shows the applied state, so a rolled-back apply can never read
# as applied.
catalog_equals_expected() {
    local rows="$1" expected
    if [[ "$MODE" == "production" ]]; then
        if [[ ! -r "$SET_DIR/catalog-after.expected" ]]; then
            return 1
        fi
        expected="$(< "$SET_DIR/catalog-after.expected")"
        if ! shows_applied_state "$expected"; then
            return 1
        fi
        [[ "$(short_rows "$rows")" == "$(short_rows "$expected")" ]]
        return
    fi
    shows_applied_state "$rows"
}

# The catalog equals the state before the apply. In production mode that is the
# full rows of catalog-before.txt, in rehearsal mode the equal short rows.
catalog_equals_before() {
    local rows="$1"
    if [[ ! -r "$SET_DIR/catalog-before.txt" ]]; then
        return 1
    fi
    if [[ "$MODE" == "production" ]]; then
        [[ "$rows" == "$(< "$SET_DIR/catalog-before.txt")" ]]
        return
    fi
    [[ "$(short_rows "$rows")" == "$(short_rows "$(< "$SET_DIR/catalog-before.txt")")" ]]
}

# apply.log names a lock timeout with its message, "canceling statement due to
# lock timeout", or with its SQLSTATE, 55P03.
lock_timeout_named() {
    local log
    if [[ ! -r "$SET_DIR/apply.log" ]]; then
        return 1
    fi
    log="$(< "$SET_DIR/apply.log")"
    [[ "$log" == *"lock timeout"* || "$log" == *"55P03"* ]]
}

# ------------------------------- database calls ------------------------------
db_read() {
    local sql="$1" out
    if ! out="$(docker exec -i -e PGOPTIONS="$READ_ONLY_PGOPTIONS" "$DB_CONTAINER" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -At -F '|' -c "$sql")"; then
        return 1
    fi
    printf '%s' "$out"
}

db_read_to_file() {
    local sql="$1" dest="$2"
    docker exec -i -e PGOPTIONS="$READ_ONLY_PGOPTIONS" "$DB_CONTAINER" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -At -F '|' -c "$sql" > "$dest"
}

db_claim() {
    local out
    if ! out="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -At -c "$CLAIM_SQL")"; then
        return 1
    fi
    printf '%s' "$out"
}

# ------------------------------- gateway probes ------------------------------
probe_status() {
    local url="$1"
    shift
    local status
    if ! status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$@" "$url")"; then
        return 1
    fi
    printf '%s' "$status"
}

# Prints "<http status> <body code>" for one RPC probe.
probe_rpc() {
    local fn="$1" body="$2" out status code
    if ! out="$(curl -sS -w '\n%{http_code}' --max-time 20 -X POST -H "apikey: $ANON_KEY" -H 'Content-Type: application/json' -d "$body" "$API/rest/v1/rpc/$fn")"; then
        return 1
    fi
    status="${out##*$'\n'}"
    code="$(printf '%s' "${out%$'\n'*}" | jq -r '.code // ""' 2>/dev/null)" || code=""
    printf '%s %s' "$status" "$code"
}

# The publishable key is read into a variable and sent as a header only. It is
# never printed and never written to a file.
read_anon_key() {
    local line value
    if [[ ! -r "$STACK/.env" ]]; then
        return 1
    fi
    while IFS= read -r line || [[ -n "$line" ]]; do
        case "$line" in
            ANON_KEY=*)
                value="${line#ANON_KEY=}"
                value="${value%$'\r'}"
                value="${value%\"}"
                value="${value#\"}"
                value="${value%\'}"
                value="${value#\'}"
                ANON_KEY="$value"
                break
                ;;
        esac
    done < "$STACK/.env"
    [[ -n "$ANON_KEY" ]]
}

# ------------------------------- receipt -------------------------------------
declare -A RECEIPT_SIZE=()
declare -A RECEIPT_HASH=()

load_receipt() {
    local file="$SET_DIR/receipt.txt" line path size hash extra name
    if [[ ! -r "$file" ]]; then
        return 1
    fi
    RECEIPT_SIZE=()
    RECEIPT_HASH=()
    while IFS= read -r line || [[ -n "$line" ]]; do
        case "$line" in
            ''|'#'*) continue ;;
        esac
        read -r path size hash extra <<< "$line"
        if [[ -z "$path" || -z "$size" || -z "$hash" || -n "${extra:-}" ]]; then
            return 1
        fi
        name="${path##*/}"
        if [[ -z "$name" ]]; then
            return 1
        fi
        RECEIPT_SIZE["$name"]="$size"
        RECEIPT_HASH["$name"]="$hash"
    done < "$file"
    return 0
}

receipted_file_matches() {
    local name="$1" path="$SET_DIR/$1" size hash
    if [[ ! -r "$path" ]]; then
        return 1
    fi
    if [[ -z "${RECEIPT_SIZE[$name]:-}" || -z "${RECEIPT_HASH[$name]:-}" ]]; then
        return 1
    fi
    size="$(file_size "$path")" || return 1
    if [[ "$size" != "${RECEIPT_SIZE[$name]}" ]]; then
        return 1
    fi
    hash="$(sha256_of "$path")" || return 1
    [[ "$hash" == "${RECEIPT_HASH[$name]}" ]]
}

write_receipt() {
    local set="$1" name path size hash
    {
        printf '# postora-pr1-1 backup receipt\n'
        printf '# set %s\n' "$set"
        for name in "${RECEIPTED_FILES[@]}"; do
            path="$set/$name"
            size="$(file_size "$path")" || return 1
            hash="$(sha256_of "$path")" || return 1
            printf '%s %s %s\n' "$path" "$size" "$hash"
        done
    } > "$set/receipt.txt"
}

# ------------------------------- clock ---------------------------------------
utc_stamp() {
    date -u +%Y-%m-%dT%H:%M:%SZ
}

# An absolute UTC stamp for one epoch second. Every log window is derived from
# a single clock reading, so the two windows can never overlap or swap.
utc_stamp_at() {
    local epoch="$1"
    date -u -d "@$epoch" +%Y-%m-%dT%H:%M:%SZ
}

# SET_DIR and BACKUP_DIR hold no whitespace. The receipt separates its columns
# with spaces, and a path with whitespace would break every command that quotes
# it.
refuse_paths_with_whitespace() {
    if [[ -n "$SET_DIR" && "$SET_DIR" =~ [[:space:]] ]]; then
        refuse "SET_DIR holds whitespace: $SET_DIR"
    fi
    if [[ "$BACKUP_DIR" =~ [[:space:]] ]]; then
        refuse "BACKUP_DIR holds whitespace: $BACKUP_DIR"
    fi
}

# One daemon and one compose project. A DOCKER_* or COMPOSE_* variable in the
# environment can send every docker call to another daemon, or every docker
# compose call to the logs of another project. The operator's shell on
# production holds none of them, so the helper refuses before it runs anything.
refuse_redirected_environment() {
    local name
    while IFS= read -r name; do
        case "$name" in
            DOCKER_*|COMPOSE_*)
                refuse "$name is set and would redirect docker or docker compose to another daemon or project"
                ;;
        esac
    done < <(compgen -e)
}

# ------------------------------- mode ----------------------------------------
identify_rehearsal_container() {
    local out
    if ! out="$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.Config.Image}}' "$DB_CONTAINER" 2>&1)"; then
        refuse "docker inspect failed for $DB_CONTAINER: $(first_line "$out")"
    fi
    out="${out##*$'\n'}"
    if [[ "$out" != "$REHEARSAL_NETWORK_MODE $REHEARSAL_IMAGE" ]]; then
        refuse "$DB_CONTAINER is not the isolated restore: docker inspect answered '$out'"
    fi
}

resolve_mode() {
    local step="$1"
    if [[ -n "$REHEARSAL" ]]; then
        if [[ "$REHEARSAL" != "1" ]]; then
            refuse "REHEARSAL must be unset or 1, not '$REHEARSAL'"
        fi
        if [[ "$DB_CONTAINER" == "$PROD_CONTAINER" ]]; then
            refuse "rehearsal mode refuses the production container $PROD_CONTAINER"
        fi
        case "$step" in
            preflight|backup|watch) refuse "$step refuses rehearsal mode" ;;
        esac
        MODE="rehearsal"
        identify_rehearsal_container
        return
    fi
    # Production mode accepts the production container only. A container id
    # prefix or any other name is a rehearsal reference and is refused here,
    # because a wrong container in production is unrecoverable.
    if [[ "$DB_CONTAINER" != "$PROD_CONTAINER" ]]; then
        refuse "production mode needs DB_CONTAINER=$PROD_CONTAINER; '$DB_CONTAINER' is accepted in rehearsal mode only"
    fi
}

# ------------------------------- checks --------------------------------------
check_file() {
    local tmp hash
    tmp="$TMPWORK/migration.sql"
    if ! git -C "$REPO" fetch origin main >/dev/null 2>&1; then
        fail file "git fetch origin main failed in $REPO"
        return
    fi
    if ! git -C "$REPO" show "$COMMIT:$MIGRATION_REL" > "$tmp" 2>/dev/null; then
        fail file "git show $COMMIT:$MIGRATION_REL failed"
        return
    fi
    hash="$(sha256_of "$tmp")" || { fail file "cannot hash the migration"; return; }
    if [[ "$hash" != "$MIGRATION_SHA256" ]]; then
        fail file "migration SHA-256 is $hash, expected $MIGRATION_SHA256"
        return
    fi
    pass file
}

check_disk() {
    local out avail
    if ! out="$(df --output=avail -B1 / 2>/dev/null)"; then
        fail disk "df could not report the free space on /"
        return
    fi
    avail="${out##*$'\n'}"
    avail="${avail//[[:space:]]/}"
    if [[ ! "$avail" =~ ^[0-9]+$ ]]; then
        fail disk "df answered an unexpected free space value"
        return
    fi
    if (( avail < MIN_DISK_BYTES )); then
        fail disk "only $avail bytes free on /, $MIN_DISK_BYTES are needed"
        return
    fi
    pass disk
}

check_volatility() {
    local usage="$1" tiktok="$2" rows value
    if ! rows="$(db_read "$VOLATILITY_SQL")"; then
        fail volatility "the volatility read failed"
        return
    fi
    value="$(volatility_value "$rows" post_quota_usage)" || { fail volatility "post_quota_usage is missing from the volatility rows"; return; }
    if [[ "$value" != "$usage" ]]; then
        fail volatility "post_quota_usage is $value, expected $usage"
        return
    fi
    value="$(volatility_value "$rows" post_tiktok_daily_usage)" || { fail volatility "post_tiktok_daily_usage is missing from the volatility rows"; return; }
    if [[ "$value" != "$tiktok" ]]; then
        fail volatility "post_tiktok_daily_usage is $value, expected $tiktok"
        return
    fi
    value="$(volatility_value "$rows" post_quota_next_local_midnight)" || { fail volatility "post_quota_next_local_midnight is missing from the volatility rows"; return; }
    if [[ "$value" != "s" ]]; then
        fail volatility "post_quota_next_local_midnight is $value, expected s"
        return
    fi
    pass volatility
}

check_settings() {
    local rows
    if ! rows="$(db_read "$SETTINGS_SQL")"; then
        fail settings "the settings read failed"
        return
    fi
    if ! settings_are_expected "$rows"; then
        fail settings "the rollout or the daily cap differs from the values the runbook records"
        return
    fi
    pass settings
}

check_catalog_baseline() {
    local rows
    if ! rows="$(db_read "$CATALOG_SQL")"; then
        fail catalog "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$rows"; then
        fail catalog "the catalog read does not hold eight non-empty rows"
        return
    fi
    # The catalog is compared on the short rows, so a change of an OID alone
    # is the work of the oids check.
    if [[ "$(short_rows "$rows")" != "$(short_rows "$BASELINE_ROWS")" ]]; then
        fail catalog "the catalog differs from the baseline the runbook records"
        return
    fi
    pass catalog
}

check_oids_baseline() {
    local rows row name want got
    if ! rows="$(db_read "$CATALOG_SQL")"; then
        fail oids "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$rows"; then
        fail oids "the catalog read does not hold eight non-empty rows"
        return
    fi
    while IFS= read -r row; do
        if [[ -z "$row" ]]; then
            continue
        fi
        name="$(row_field "$row" 0)"
        want="$(row_field "$(row_for "$BASELINE_ROWS" "$name")" 1)"
        got="$(row_field "$(row_for "$rows" "$name")" 1)"
        if [[ "$got" != "$want" ]]; then
            fail oids "$name has OID $got, expected $want"
            return
        fi
    done <<< "$BASELINE_ROWS"
    pass oids
}

check_functions_gateway() {
    local status
    if [[ "$MODE" == "rehearsal" ]]; then
        skip "functions gateway" "rehearsal"
        return
    fi
    if ! status="$(probe_status "$API/functions/v1/get-public-config")"; then
        fail "functions gateway" "the probe against $API/functions/v1/get-public-config failed"
        return
    fi
    if [[ "$status" != "200" ]]; then
        fail "functions gateway" "the gateway answered HTTP $status, expected 200"
        return
    fi
    pass "functions gateway"
}

check_rest_gateway() {
    local status
    if [[ "$MODE" == "rehearsal" ]]; then
        skip "rest gateway" "rehearsal"
        return
    fi
    if [[ -z "$ANON_KEY" ]]; then
        fail "rest gateway" "the ANON_KEY could not be read from $STACK/.env"
        return
    fi
    if ! status="$(probe_status "$API/rest/v1/" -H "apikey: $ANON_KEY")"; then
        fail "rest gateway" "the probe against $API/rest/v1/ failed"
        return
    fi
    if [[ "$status" != "200" ]]; then
        fail "rest gateway" "the gateway answered HTTP $status, expected 200"
        return
    fi
    pass "rest gateway"
}

# Both RPC probes must answer 401 with the body code 42501, the refusal of a
# function that is not granted to the publishable role.
check_rpc_routing() {
    local result status code
    if [[ "$MODE" == "rehearsal" ]]; then
        skip "rpc routing" "rehearsal"
        return
    fi
    if [[ -z "$ANON_KEY" ]]; then
        fail "rpc routing" "the ANON_KEY could not be read from $STACK/.env"
        return
    fi
    result="$(probe_rpc post_quota_status "$RPC_STATUS_BODY")" || { fail "rpc routing" "the post_quota_status probe failed"; return; }
    status="${result%% *}"
    code="${result#* }"
    if [[ "$status" != "401" || "$code" != "42501" ]]; then
        fail "rpc routing" "post_quota_status answered HTTP $status with code $code, expected 401 with 42501"
        return
    fi
    result="$(probe_rpc claim_post_processing "$RPC_CLAIM_BODY")" || { fail "rpc routing" "the claim_post_processing probe failed"; return; }
    status="${result%% *}"
    code="${result#* }"
    if [[ "$status" != "401" || "$code" != "42501" ]]; then
        fail "rpc routing" "claim_post_processing answered HTTP $status with code $code, expected 401 with 42501"
        return
    fi
    pass "rpc routing"
}

check_rest_log() {
    local out
    if ! out="$(cd "$STACK" && docker compose logs --since 168h --no-log-prefix rest 2>&1)"; then
        fail "rest log" "docker compose logs rest failed: $(first_line "$out")"
        return
    fi
    if [[ "$out" != *"Schema cache loaded"* ]]; then
        fail "rest log" "the last 168h of the rest log hold no 'Schema cache loaded' line"
        return
    fi
    pass "rest log"
}

# The five replaced functions keep their identity across the apply.
check_identity() {
    local before current name row_before row_current
    if [[ ! -r "$SET_DIR/catalog-before.txt" ]]; then
        fail identity "catalog-before.txt is missing or unreadable in $SET_DIR"
        return
    fi
    before="$(< "$SET_DIR/catalog-before.txt")"
    if ! holds_eight_rows "$before"; then
        fail identity "catalog-before.txt does not hold eight non-empty rows"
        return
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail identity "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$current"; then
        fail identity "the catalog read does not hold eight non-empty rows"
        return
    fi
    for name in "${REPLACED_FUNCTIONS[@]}"; do
        row_before="$(row_for "$before" "$name")" || { fail identity "catalog-before.txt has no row for $name"; return; }
        row_current="$(row_for "$current" "$name")" || { fail identity "the catalog has no row for $name"; return; }
        if [[ "$(row_field "$row_current" 2)" != "$(row_field "$row_before" 2)" ||
              "$(row_field "$row_current" 3)" != "$(row_field "$row_before" 3)" ||
              "$(row_field "$row_current" 4)" != "$(row_field "$row_before" 4)" ||
              "$(row_field "$row_current" 5)" != "$(row_field "$row_before" 5)" ||
              "$(row_field "$row_current" 8)" != "$(row_field "$row_before" 8)" ]]; then
            fail identity "$name changed its security attribute, owner, search path, ACL or definition count"
            return
        fi
        if [[ "$MODE" == "production" ]]; then
            if [[ "$(row_field "$row_current" 1)" != "$(row_field "$row_before" 1)" ]]; then
                fail identity "$name changed its OID"
                return
            fi
        fi
    done
    pass identity
}

check_definitions() {
    local current expected
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail definitions "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$current"; then
        fail definitions "the catalog read does not hold eight non-empty rows"
        return
    fi
    # The catalog the step read is saved, on a mismatch too. A file that cannot
    # be written fails the check with a line of the helper.
    if ! write_catalog_after "$current"; then
        fail definitions "catalog-after.txt could not be written in $SET_DIR"
        return
    fi
    if [[ "$MODE" == "production" ]]; then
        if [[ ! -r "$SET_DIR/catalog-after.expected" ]]; then
            fail definitions "catalog-after.expected is missing or unreadable in $SET_DIR"
            return
        fi
        expected="$(< "$SET_DIR/catalog-after.expected")"
        if ! shows_applied_state "$expected"; then
            fail definitions "catalog-after.expected does not show an applied state"
            return
        fi
        if [[ "$(short_rows "$current")" != "$(short_rows "$expected")" ]]; then
            fail definitions "the catalog does not equal catalog-after.expected"
            return
        fi
        pass definitions
        return
    fi
    # Rehearsal mode has no expected file. The rows themselves must show the
    # applied state.
    if ! shows_applied_state "$current"; then
        fail definitions "the catalog does not show an applied state"
        return
    fi
    pass definitions
}

check_schema_cache() {
    local since out attempt
    if [[ "$MODE" == "rehearsal" ]]; then
        skip "schema cache" "rehearsal"
        return
    fi
    if [[ ! -r "$SET_DIR/apply.start" ]]; then
        fail "schema cache" "apply.start is missing or unreadable in $SET_DIR, the start of the write call is unknown"
        return
    fi
    since="$(< "$SET_DIR/apply.start")"
    if [[ ! "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
        fail "schema cache" "apply.start does not hold a UTC stamp: '$since'"
        return
    fi
    for attempt in $(seq 1 "$SCHEMA_CACHE_ATTEMPTS"); do
        if ! out="$(cd "$STACK" && docker compose logs --since "$since" --no-log-prefix rest 2>&1)"; then
            fail "schema cache" "docker compose logs rest failed: $(first_line "$out")"
            return
        fi
        if [[ "$out" == *"Schema cache loaded"* ]]; then
            pass "schema cache"
            return
        fi
        if (( attempt < SCHEMA_CACHE_ATTEMPTS )); then
            sleep 3
        fi
    done
    fail "schema cache" "no 'Schema cache loaded' line after $since in $SCHEMA_CACHE_ATTEMPTS reads"
}

check_claim_call() {
    local out status reason
    if ! out="$(db_claim)"; then
        fail "claim call" "the claim call failed"
        return
    fi
    status="$(printf '%s' "$out" | jq -r '.status // ""' 2>/dev/null)" || status=""
    reason="$(printf '%s' "$out" | jq -r '.reason // ""' 2>/dev/null)" || reason=""
    if [[ "$status" != "refused" || "$reason" != "not_found" ]]; then
        fail "claim call" "the claim answered status=$status reason=$reason, expected status=refused reason=not_found"
        return
    fi
    pass "claim call"
}

# The refusal log holds one row per reason: the count in the window and the
# count in the window before it. A reason that appears after and not before is
# a new refusal.
check_refusal_log() {
    local minutes="$1" sql rows row reason after before without_before bars
    sql="select coalesce(metadata->>'reason','') as reason, count(*) filter (where created_at >= now() - interval '$minutes minutes') as after, count(*) filter (where created_at < now() - interval '$minutes minutes') as before from public.system_logs where (source = 'claim_post_processing' or (source = 'process-post' and metadata->>'event' = 'claim_declined')) and created_at >= now() - interval '$((minutes * 2)) minutes' group by 1 order by 1"
    if ! rows="$(db_read "$sql")"; then
        fail "refusal log" "the refusal log read failed"
        return
    fi
    while IFS= read -r row; do
        if [[ -z "$row" ]]; then
            continue
        fi
        # The counts are the last two columns of the row: the count in the
        # window, then the count before it. The reason is everything before
        # them, a vertical bar in it included.
        before="${row##*|}"
        without_before="${row%|*}"
        if [[ "$without_before" == "$row" ]]; then
            fail "refusal log" "the row '$row' holds no count"
            return
        fi
        after="${without_before##*|}"
        reason="${without_before%|*}"
        bars="${row//[^|]/}"
        if (( ${#bars} < 2 )); then
            fail "refusal log" "the row '$row' holds no reason column"
            return
        fi
        if [[ ! "$after" =~ ^(0|[1-9][0-9]*)$ || ! "$before" =~ ^(0|[1-9][0-9]*)$ ]]; then
            fail "refusal log" "the row '$row' does not hold two whole counts"
            return
        fi
        if (( after > 0 && before == 0 )); then
            fail "refusal log" "the reason '$reason' appears $after times in the window and $before times before it"
            return
        fi
    done <<< "$rows"
    pass "refusal log"
}

# The outcome of an apply attempt, read from the catalog once more. The
# operator reads this line and never the exit code alone.
apply_outcome() {
    local rc="$1" rows="$2" class="" detail=""

    if [[ -z "$rows" ]]; then
        printf 'OUTCOME unexpected: the catalog could not be read after the attempt\n'
        OUTCOME_CLASS="unexpected"
        return 0
    fi
    if ! holds_eight_rows "$rows" || ! catalog_hashes_are_valid "$rows"; then
        printf 'OUTCOME unexpected: the catalog read after the attempt is not a catalog of eight rows with valid hashes\n'
        OUTCOME_CLASS="unexpected"
        return 0
    fi
    if (( rc == 0 )); then
        if catalog_equals_expected "$rows"; then
            class="applied"
            detail="the write call exited 0 and the catalog equals the expected catalog"
        else
            class="unexpected"
            detail="the write call exited 0 and the catalog does not equal the expected catalog"
        fi
    elif catalog_equals_expected "$rows"; then
        class="applied_acknowledgement_lost"
        detail="the write call exited $rc and the catalog equals the expected catalog"
    elif catalog_equals_before "$rows"; then
        class="rolled_back"
        if lock_timeout_named; then
            detail="the write call exited $rc, the catalog equals the catalog before the apply and apply.log names a lock timeout"
        else
            detail="the write call exited $rc, the catalog equals the catalog before the apply and apply.log names another error"
        fi
    else
        class="unexpected"
        detail="the write call exited $rc and the catalog equals neither the expected catalog nor the catalog before the apply"
    fi
    printf 'OUTCOME %s: %s\n' "$class" "$detail"
    OUTCOME_CLASS="$class"
    return 0
}

# ------------------------------- steps ---------------------------------------
run_verify_checks() {
    check_volatility v v
    check_identity
    check_definitions
    check_settings
    check_functions_gateway
    check_rest_gateway
    check_rpc_routing
    check_schema_cache
    check_claim_call
    check_refusal_log "$DEFAULT_WINDOW_MINUTES"
}

step_preflight() {
    check_file
    check_disk
    check_volatility s s
    check_settings
    check_catalog_baseline
    check_oids_baseline
    check_functions_gateway
    check_rest_gateway
    check_rpc_routing
    check_rest_log
}

step_backup() {
    local set rc

    # The disk is checked before anything is written.
    check_disk
    if (( FAILED != 0 )); then
        return
    fi

    set="$BACKUP_DIR/pr1-1-$(utc_stamp)"
    if [[ -e "$set" ]]; then
        fail "backup set" "$set already exists, a backup set is never reused"
        return
    fi
    if ! mkdir -m 0700 "$set"; then
        fail "backup set" "cannot create $set"
        return
    fi

    # migration copy
    if ! git -C "$REPO" fetch origin main >/dev/null 2>&1; then
        fail "migration copy" "git fetch origin main failed in $REPO"
        return
    fi
    if ! git -C "$REPO" show "$COMMIT:$MIGRATION_REL" > "$set/migration.sql" 2>/dev/null; then
        rm -f "$set/migration.sql"
        fail "migration copy" "git show $COMMIT:$MIGRATION_REL failed"
        return
    fi
    if [[ "$(sha256_of "$set/migration.sql")" != "$MIGRATION_SHA256" ]]; then
        rm -f "$set/migration.sql"
        fail "migration copy" "the copy of the migration does not hash to $MIGRATION_SHA256"
        return
    fi
    pass "migration copy"

    # dump
    if docker exec "$DB_CONTAINER" pg_dump -U postgres -Fc -d postgres > "$set/db.dump" 2> "$TMPWORK/dump.err"; then
        rc=0
    else
        rc=$?
    fi
    if (( rc != 0 )); then
        rm -f "$set/db.dump"
        fail dump "pg_dump exited $rc: $(first_line "$(< "$TMPWORK/dump.err")")"
        return
    fi
    pass dump

    # listing
    if docker exec -i "$DB_CONTAINER" pg_restore -l < "$set/db.dump" > "$set/db.dump.toc" 2> "$TMPWORK/restore.err"; then
        rc=0
    else
        rc=$?
    fi
    if (( rc != 0 )); then
        rm -f "$set/db.dump.toc"
        fail listing "pg_restore -l exited $rc: $(first_line "$(< "$TMPWORK/restore.err")")"
        return
    fi
    if (( $(count_nonempty_lines "$(< "$set/db.dump.toc")") < 1 )); then
        rm -f "$set/db.dump.toc"
        fail listing "pg_restore -l listed no entry"
        return
    fi
    pass listing

    # definitions
    if ! db_read_to_file "$DEFINITIONS_SQL" "$set/functions-before.sql"; then
        fail definitions "the definition read failed"
        return
    fi
    if ! functions_before_is_valid "$set/functions-before.sql"; then
        rm -f "$set/functions-before.sql"
        fail definitions "the definitions do not hold exactly 5 terminated CREATE OR REPLACE FUNCTION public. statements"
        return
    fi
    pass definitions

    # catalog
    if ! db_read_to_file "$CATALOG_SQL" "$set/catalog-before.txt"; then
        fail catalog "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$(< "$set/catalog-before.txt")"; then
        fail catalog "the catalog read does not hold eight non-empty rows"
        return
    fi
    if [[ "$(< "$set/catalog-before.txt")" != "$BASELINE_ROWS" ]]; then
        fail catalog "the catalog differs from the baseline the runbook records"
        return
    fi
    pass catalog

    # receipt, written last, only when every check passed.
    if ! write_receipt "$set"; then
        fail receipt "the receipt could not be written"
        return
    fi
    pass receipt
}

check_apply_preconditions() {
    local name current

    if ! load_receipt; then
        refuse_preconditions "no readable receipt in $SET_DIR"
        return 1
    fi
    for name in migration.sql functions-before.sql catalog-before.txt; do
        if ! receipted_file_matches "$name"; then
            refuse_preconditions "$name does not match the byte size and the SHA-256 the receipt records"
            return 1
        fi
    done
    if [[ "$(sha256_of "$SET_DIR/migration.sql")" != "$MIGRATION_SHA256" ]]; then
        refuse_preconditions "migration.sql does not hash to $MIGRATION_SHA256"
        return 1
    fi
    if ! functions_before_is_valid "$SET_DIR/functions-before.sql"; then
        refuse_preconditions "functions-before.sql does not hold exactly 5 terminated CREATE OR REPLACE FUNCTION public. statements"
        return 1
    fi
    if [[ ! -r "$SET_DIR/catalog-before.txt" ]]; then
        refuse_preconditions "catalog-before.txt is missing or unreadable in $SET_DIR"
        return 1
    fi
    if ! holds_eight_rows "$(< "$SET_DIR/catalog-before.txt")"; then
        refuse_preconditions "catalog-before.txt does not hold eight non-empty rows"
        return 1
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        refuse_preconditions "the catalog read failed"
        return 1
    fi
    if ! holds_eight_rows "$current"; then
        refuse_preconditions "the catalog read does not hold eight non-empty rows"
        return 1
    fi
    if [[ "$MODE" == "production" ]]; then
        if [[ "$current" != "$(< "$SET_DIR/catalog-before.txt")" ]]; then
            refuse_preconditions "the current catalog differs from catalog-before.txt"
            return 1
        fi
        if [[ ! -r "$SET_DIR/catalog-after.expected" ]]; then
            refuse_preconditions "catalog-after.expected is missing or unreadable in $SET_DIR"
            return 1
        fi
        if ! shows_applied_state "$(< "$SET_DIR/catalog-after.expected")"; then
            refuse_preconditions "catalog-after.expected does not show an applied state"
            return 1
        fi
    else
        if [[ "$(short_rows "$current")" != "$(short_rows "$(< "$SET_DIR/catalog-before.txt")")" ]]; then
            refuse_preconditions "the current catalog differs from catalog-before.txt"
            return 1
        fi
    fi
    pass preconditions
    return 0
}

step_apply() {
    local rc current

    if ! check_apply_preconditions; then
        exit 2
    fi

    utc_stamp > "$SET_DIR/apply.start"

    if docker exec -i "$DB_CONTAINER" psql -U supabase_admin -d postgres -X --single-transaction -v ON_ERROR_STOP=1 -f - < "$SET_DIR/migration.sql" > "$SET_DIR/apply.log" 2>&1; then
        rc=0
    else
        rc=$?
    fi
    # A write of the exit file that fails is reported by the helper, and the
    # step still runs verify and prints its one OUTCOME line.
    if ! { printf '%s\n' "$rc" > "$SET_DIR/apply.exit"; } 2>/dev/null; then
        fail "apply.exit" "the exit code of the write call could not be written to $SET_DIR/apply.exit"
    fi
    if (( rc == 0 )); then
        pass apply
    else
        fail apply "the write call exited $rc, apply.log holds the transaction output"
    fi

    # The catalog is reconciled whatever the exit code of the write was.
    run_verify_checks

    # The outcome of the attempt, read from the catalog once more. It is the
    # last line of the step.
    current="$(db_read "$CATALOG_SQL")" || current=""
    apply_outcome "$rc" "$current"

    # Only an applied attempt with every check passed leaves the step at 0.
    if [[ "$OUTCOME_CLASS" != "applied" ]]; then
        FAILED=1
    fi
}

step_verify() {
    run_verify_checks
}

step_watch() {
    local minutes="$1" epoch since_after until_after since_before until_before after_text before_text
    local pattern count detail

    epoch="$(date -u +%s)" || { fail "function logs" "cannot read the clock"; return; }
    since_after="$(utc_stamp_at "$((epoch - minutes * 60))")"
    until_after="$(utc_stamp_at "$epoch")"
    since_before="$(utc_stamp_at "$((epoch - minutes * 2 * 60))")"
    until_before="$(utc_stamp_at "$((epoch - minutes * 60))")"

    if ! after_text="$(cd "$STACK" && docker compose logs --since "$since_after" --until "$until_after" --no-log-prefix functions 2>&1)"; then
        fail "function logs" "the function logs of the window failed"
        return
    fi
    if ! before_text="$(cd "$STACK" && docker compose logs --since "$since_before" --until "$until_before" --no-log-prefix functions 2>&1)"; then
        fail "function logs" "the function logs of the window before failed"
        return
    fi

    print_function_log_counts "$after_text" "$before_text"
    pass "function logs"

    after_ticks="$(count_lines_matching "$after_text" "background-jobs-worker] tick")"
    before_ticks="$(count_lines_matching "$before_text" "background-jobs-worker] tick")"
    if (( after_ticks < 1 || before_ticks < 1 )); then
        fail heartbeat "the window holds $after_ticks worker ticks and the window before holds $before_ticks"
    else
        pass heartbeat
    fi

    check_refusal_log "$minutes"

    # The verdicts follow the window of the contract. The counts of the window
    # before are printed with the survey line and are no verdict.
    detail=""
    for pattern in 55P03 40001; do
        count="$(count_whole_token "$after_text" "$pattern")"
        if (( count > 0 )); then
            if [[ -n "$detail" ]]; then
                detail="$detail; "
            fi
            detail="$detail$pattern appears $count $(plural "$count") in the window"
        fi
    done
    if [[ -n "$detail" ]]; then
        fail "lock errors" "$detail"
    else
        pass "lock errors"
    fi

    detail=""
    for pattern in PGRST202 PGRST204 PGRST205; do
        count="$(count_whole_token "$after_text" "$pattern")"
        if (( count > 0 )); then
            if [[ -n "$detail" ]]; then
                detail="$detail; "
            fi
            detail="$detail$pattern appears $count $(plural "$count") in the window"
        fi
    done
    if [[ -n "$detail" ]]; then
        fail "schema cache errors" "$detail"
    else
        pass "schema cache errors"
    fi
}

check_rollback_preconditions() {
    local name current expected_file

    if ! load_receipt; then
        refuse_preconditions "no readable receipt in $SET_DIR"
        return 1
    fi
    for name in "${RECEIPTED_FILES[@]}"; do
        if ! receipted_file_matches "$name"; then
            refuse_preconditions "$name does not match the byte size and the SHA-256 the receipt records"
            return 1
        fi
    done
    if [[ "$MODE" == "production" ]]; then
        expected_file="$SET_DIR/catalog-after.expected"
    else
        expected_file="$SET_DIR/catalog-after.txt"
    fi
    if [[ ! -r "$expected_file" ]]; then
        refuse_preconditions "${expected_file##*/} is missing or unreadable in $SET_DIR"
        return 1
    fi
    if ! shows_applied_state "$(< "$expected_file")"; then
        refuse_preconditions "${expected_file##*/} does not show an applied state"
        return 1
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        refuse_preconditions "the catalog read failed"
        return 1
    fi
    if ! holds_eight_rows "$current"; then
        refuse_preconditions "the catalog read does not hold eight non-empty rows"
        return 1
    fi
    if [[ "$(short_rows "$current")" != "$(short_rows "$(< "$expected_file")")" ]]; then
        refuse_preconditions "the catalog does not show the applied state this artifact restores"
        return 1
    fi
    pass preconditions
    return 0
}

check_restored() {
    local current rows value settings
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail restored "the catalog read failed"
        return
    fi
    if ! holds_eight_rows "$current"; then
        fail restored "the catalog read does not hold eight non-empty rows"
        return
    fi
    if [[ "$(short_rows "$current")" != "$(short_rows "$BASELINE_ROWS")" ]]; then
        fail restored "the catalog does not equal the baseline"
        return
    fi
    if ! rows="$(db_read "$VOLATILITY_SQL")"; then
        fail restored "the volatility read failed"
        return
    fi
    value="$(volatility_value "$rows" post_quota_usage)" || { fail restored "post_quota_usage is missing from the volatility rows"; return; }
    if [[ "$value" != "s" ]]; then
        fail restored "post_quota_usage is $value, expected s"
        return
    fi
    value="$(volatility_value "$rows" post_tiktok_daily_usage)" || { fail restored "post_tiktok_daily_usage is missing from the volatility rows"; return; }
    if [[ "$value" != "s" ]]; then
        fail restored "post_tiktok_daily_usage is $value, expected s"
        return
    fi
    if ! settings="$(db_read "$SETTINGS_SQL")"; then
        fail restored "the settings read failed"
        return
    fi
    if ! settings_are_expected "$settings"; then
        fail restored "the settings changed"
        return
    fi
    pass restored
}

step_rollback_rehearsal() {
    local rc

    if [[ "$MODE" == "production" && "$APPROVED_ROLLBACK" != "1" ]]; then
        refuse "rollback-rehearsal in production mode needs APPROVED_ROLLBACK=1"
    fi
    if ! check_rollback_preconditions; then
        exit 2
    fi

    if docker exec -i -e PGOPTIONS="$REPLAY_PGOPTIONS" "$DB_CONTAINER" psql -U supabase_admin -d postgres -X --single-transaction -v ON_ERROR_STOP=1 -f - < "$SET_DIR/functions-before.sql" > "$SET_DIR/replay.log" 2>&1; then
        rc=0
    else
        rc=$?
    fi
    # A write of the exit file that fails is reported by the helper, and the
    # restored comparison still runs.
    if ! { printf '%s\n' "$rc" > "$SET_DIR/replay.exit"; } 2>/dev/null; then
        fail "replay.exit" "the exit code of the replay could not be written to $SET_DIR/replay.exit"
    fi
    if (( rc == 0 )); then
        pass replay
    else
        fail replay "the replay exited $rc: $(first_line "$(< "$SET_DIR/replay.log")")"
    fi

    # The catalog is compared whatever the exit code of the replay was.
    check_restored
}

# ------------------------------- main ----------------------------------------
main() {
    local step="${1:-}" minutes="${2:-$DEFAULT_WINDOW_MINUTES}"

    refuse_redirected_environment
    refuse_paths_with_whitespace

    case "$step" in
        preflight|backup|apply|verify|watch|rollback-rehearsal) ;;
        *) refuse "unknown step '$step'; the steps are preflight, backup, apply, verify, watch and rollback-rehearsal" ;;
    esac
    if (( $# > 2 )); then
        refuse "unexpected argument '${3}'"
    fi
    if [[ "$step" != "watch" ]]; then
        if (( $# > 1 )); then
            refuse "only watch takes a minutes argument"
        fi
    fi
    if [[ "$step" == "watch" ]]; then
        # A leading zero would be read as an octal number, so a window like 08
        # is refused and not repaired.
        if [[ ! "$minutes" =~ ^[1-9][0-9]*$ ]]; then
            refuse "the watch window must be a whole number of minutes without a leading zero"
        fi
    fi

    resolve_mode "$step"

    case "$step" in
        apply|verify|rollback-rehearsal)
            if [[ -z "$SET_DIR" ]]; then
                refuse "$step needs SET_DIR"
            fi
            ;;
    esac

    if [[ -n "$STACK" && -r "$STACK/.env" ]]; then
        read_anon_key || true
    fi

    TMPWORK="$(mktemp -d)" || refuse "cannot create a temporary directory"

    case "$step" in
        preflight) step_preflight ;;
        backup) step_backup ;;
        apply) step_apply ;;
        verify) step_verify ;;
        watch) step_watch "$minutes" ;;
        rollback-rehearsal) step_rollback_rehearsal ;;
    esac

    if (( FAILED != 0 )); then
        exit 1
    fi
    exit 0
}

main "$@"
