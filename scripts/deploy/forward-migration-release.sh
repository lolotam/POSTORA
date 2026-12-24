#!/bin/bash
# =============================================================================
# POSTORA - Forward migration release helper
# -----------------------------------------------------------------------------
# Applies a reviewed forward migration - one that replaces the bodies of
# functions that already exist and does nothing else - to production, or
# rehearses it on an isolated restore of the production dump.
#
# What to apply is learned from a manifest committed with the migration and
# read from RELEASE_COMMIT. The manifest is parsed line by line; it is never
# run as shell and a value of it is never evaluated.
#
# Contract: docs/superpowers/plans/2026-12-23-forward-migration-helper-contract.md
# Derived from scripts/deploy/post-quota-pr1-1-release.sh (#731); every rule of
# that helper holds here except where the contract says otherwise.
#
# Usage: scripts/deploy/forward-migration-release.sh <step> [minutes]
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
PROD_CONTAINER="postorasupabase-supabase-j8axyh-supabase-db"
REHEARSAL_NETWORK_MODE="none"
REHEARSAL_IMAGE="supabase/postgres:17.6.1.138"
MIN_DISK_BYTES=10000000000
READ_ONLY_PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=60000"
REPLAY_PGOPTIONS="-c lock_timeout=3s -c statement_timeout=60000"
DEFAULT_WINDOW_MINUTES=30
SCHEMA_CACHE_ATTEMPTS=10

RECEIPTED_FILES=(
    migration.sql
    manifest.txt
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

EXPECTED_ROLLOUT='{"mode": "creation_date", "public_guard": false}'
EXPECTED_DAILY_CAP='{"limit": 10, "enabled": false}'

# ------------------------------- statements ----------------------------------
# The catalog, definitions and volatility queries are built from the manifest
# by rebuild_query_sql, once the manifest has been parsed.

SETTINGS_SQL="select key, value::text from public.app_settings where key in ('post_quota_rollout','tiktok_daily_post_cap') order by key"

CLAIM_SQL="begin; select public.claim_post_processing(gen_random_uuid(), null, false, null); rollback"

RPC_STATUS_BODY='{}'
RPC_CLAIM_BODY='{"p_post_id":null,"p_expected_scheduled_at":null,"p_expect_unscheduled":null,"p_expected_publish_requested_at":null}'

# ------------------------------- settings ------------------------------------
DB_CONTAINER="${DB_CONTAINER:-$PROD_CONTAINER}"
REPO="${REPO:-/root/postora-runtime}"
BACKUP_DIR="${BACKUP_DIR:-/root/postora-backups}"
SET_DIR="${SET_DIR:-}"
RELEASE_COMMIT="${RELEASE_COMMIT:-}"
RELEASE_MANIFEST="${RELEASE_MANIFEST:-}"
MANIFEST_SHA256="${MANIFEST_SHA256:-}"
API="${API:-https://api.postora.cloud}"
STACK="${STACK:-/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code}"
REHEARSAL="${REHEARSAL:-}"
APPROVED_ROLLBACK="${APPROVED_ROLLBACK:-}"

MODE="production"
FAILED=0
OUTCOME_CLASS=""
TMPWORK=""
ANON_KEY=""

# ------------------------------- manifest state ------------------------------
# Filled by parse_manifest_file. The migration path and its hash are manifest
# keys here; the helper of #731 held them as constants.
MANIFEST_OK=0
MANIFEST_ERROR=""
MIGRATION_REL=""
MIGRATION_SHA256=""
MF_OWNER=""
MF_SEARCH_PATH=""
N_FUNCTIONS=0
N_CHANGES=0
MF_NAME=()
MF_IDENTITY=()
MF_ACTION=()
MF_BEFORE=()
MF_AFTER=()
MF_ACL=()
MF_VOL=()
MF_SORTED_NAMES=()
declare -A MF_INDEX=()
declare -A MF_ROW_BEFORE=()

CLASS_CHECK_ERROR=""
FUNCTIONS_BEFORE_ERROR=""
CATALOG_SQL=""
DEFINITIONS_SQL=""
VOLATILITY_SQL=""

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

# A catalog read and a catalog file hold exactly as many non-empty rows as the
# manifest has FUNCTION lines, and never zero. Two empty answers are never a
# match.
holds_rows() {
    local text="$1" want="$2" count=0 line
    while IFS= read -r line; do
        if [[ -n "${line//[[:space:]]/}" ]]; then
            count=$((count + 1))
        fi
    done <<< "$text"
    (( count == want ))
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
    local row="$1"
    local IFS='|'
    local -a fields=()
    IFS='|' read -r -a fields <<< "$row"
    if (( ${#fields[@]} > 8 )); then
        printf '%s' "${fields[0]}|${fields[*]:2}"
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

# ------------------------------- signatures ----------------------------------
# The signature of the text of one function header, on one line or on several:
# it prints schema.name(count). The name is everything before the first
# opening parenthesis with the whitespace removed; the count is the number of
# top-level commas inside the parentheses plus one, and zero when the
# parentheses hold nothing but whitespace. The text of the arguments is never
# compared — the types stay pinned by the hash after the apply — so argument
# names, array brackets and DEFAULT expressions with parentheses change
# nothing. Prints nothing and returns 1 when the header holds no readable
# name and argument list.
header_signature() {
    local text="$1" name open depth=0 i ch commas=0 close=-1 count inner
    open=-1
    for ((i = 0; i < ${#text}; i++)); do
        if [[ "${text:i:1}" == "(" ]]; then
            open="$i"
            break
        fi
    done
    if (( open < 0 )); then
        return 1
    fi
    name="${text:0:open}"
    name="${name//[[:space:]]/}"
    if [[ -z "$name" ]]; then
        return 1
    fi
    for ((i = open + 1; i < ${#text}; i++)); do
        ch="${text:i:1}"
        case "$ch" in
            "(") depth=$((depth + 1)) ;;
            ")")
                if (( depth == 0 )); then
                    close="$i"
                    break
                fi
                depth=$((depth - 1))
                ;;
            ",") if (( depth == 0 )); then commas=$((commas + 1)); fi ;;
        esac
    done
    if (( close < 0 )); then
        return 1
    fi
    if (( commas == 0 )); then
        inner="${text:open + 1: close - open - 1}"
        inner="${inner//[[:space:]]/}"
        if [[ -z "$inner" ]]; then
            count=0
        else
            count=1
        fi
    else
        count=$((commas + 1))
    fi
    printf '%s(%s)\n' "$name" "$count"
}

# The same signature, schema.name(count), for one identity of the manifest:
# the identity is the one-line shape of a header, schema.name(argument
# types), so it reads through the same rule as header_signature.
identity_signature() {
    header_signature "$1"
}

# True when the file holds exactly as many terminated CREATE OR REPLACE
# FUNCTION public. statements as the manifest has change lines, the shape the
# rollback artifact must have. A header is matched to its change line by the
# name of the function and the number of its arguments, printed as
# schema.name(count) by header_signature — never by the text of the
# arguments, because pg_get_functiondef names the arguments and the types
# stay pinned by the hash after the apply. On a signature mismatch
# FUNCTIONS_BEFORE_ERROR names the function and both counts.
functions_before_is_valid() {
    local file="$1" count=0 line trimmed="" block_last="" header i got exp gname ename gcount ecount
    local -a got_sigs=() exp_sigs=()
    FUNCTIONS_BEFORE_ERROR=""
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == 'CREATE OR REPLACE FUNCTION public.'* ]]; then
            if (( count > 0 )) && [[ "$block_last" != *';' ]]; then
                return 1
            fi
            count=$((count + 1))
            block_last=""
            header="${line#"${line%%[![:space:]]*}"}"
            header="${header%"${header##*[![:space:]]}"}"
            header="${header#'CREATE OR REPLACE FUNCTION '}"
            header="${header%"${header##*[![:space:]]}"}"
            if ! got="$(header_signature "$header")"; then
                FUNCTIONS_BEFORE_ERROR="cannot read the name and the argument count of the header: $header"
                return 1
            fi
            got_sigs+=("$got")
        fi
        trimmed="${line//[[:space:]]/}"
        if [[ -n "$trimmed" ]]; then
            block_last="$trimmed"
        fi
    done < "$file"
    if (( count != N_CHANGES )); then
        return 1
    fi
    if (( count == 0 )); then
        return 1
    fi
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        if [[ "${MF_ACTION[i]}" == "change" ]]; then
            if ! exp="$(identity_signature "${MF_IDENTITY[i]}")"; then
                FUNCTIONS_BEFORE_ERROR="cannot read the name and the argument count of the identity ${MF_IDENTITY[i]}"
                return 1
            fi
            exp_sigs+=("$exp")
        fi
    done
    printf '%s\n' "${got_sigs[@]}" | LC_ALL=C sort > "$TMPWORK/fb-got.txt"
    printf '%s\n' "${exp_sigs[@]}" | LC_ALL=C sort > "$TMPWORK/fb-expected.txt"
    for ((i = 0; i < N_CHANGES; i++)); do
        got="$(sed -n "$((i + 1))p" "$TMPWORK/fb-got.txt")"
        exp="$(sed -n "$((i + 1))p" "$TMPWORK/fb-expected.txt")"
        if [[ "$got" == "$exp" ]]; then
            continue
        fi
        gname="${got%%(*}"
        ename="${exp%%(*}"
        gcount="${got##*(}"
        gcount="${gcount//[!0-9]/}"
        ecount="${exp##*(}"
        ecount="${ecount//[!0-9]/}"
        if [[ "$gname" == "$ename" ]]; then
            FUNCTIONS_BEFORE_ERROR="the header of $gname in functions-before.sql holds $gcount arguments, the manifest declares $ecount"
        else
            FUNCTIONS_BEFORE_ERROR="functions-before.sql holds the header of $gname with $gcount arguments where the manifest declares the change line $ename with $ecount arguments"
        fi
        return 1
    done
    [[ "$block_last" == *';' ]]
}

# ------------------------------- manifest ------------------------------------
# The manifest parser. One KEY=VALUE per line, a line that starts with # is a
# comment. The file is read line by line; it is never sourced, never evaluated
# and never expanded into a command. A value holds letters, digits, space and
# _ - . / ( ) , : = | [ ] — the brackets because an argument type of an
# identity can be an array, uuid[]. Every broken rule is a refusal with
# exit 2 at the caller.
parse_manifest_file() {
    local file="$1" line key value fname identity action before after acl vol
    MANIFEST_ERROR=""
    MANIFEST_OK=0
    MIGRATION_REL=""
    MIGRATION_SHA256=""
    SECURITY_DEFINER_VALUE=""
    STATEMENTS_VALUE=""
    MF_OWNER=""
    MF_SEARCH_PATH=""
    N_FUNCTIONS=0
    N_CHANGES=0
    MF_NAME=()
    MF_IDENTITY=()
    MF_ACTION=()
    MF_BEFORE=()
    MF_AFTER=()
    MF_ACL=()
    MF_VOL=()
    MF_SORTED_NAMES=()
    MF_INDEX=()
    MF_ROW_BEFORE=()
    local -A seen_scalar=()
    local -A seen_identity=()
    if [[ ! -r "$file" ]]; then
        MANIFEST_ERROR="the manifest is missing or unreadable"
        return 1
    fi
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ -z "${line//[[:space:]]/}" ]]; then
            continue
        fi
        if [[ "$line" == '#'* ]]; then
            continue
        fi
        if [[ "$line" != *=* ]]; then
            MANIFEST_ERROR="the line is not KEY=VALUE: $line"
            return 1
        fi
        key="${line%%=*}"
        value="${line#*=}"
        case "$key" in
            MIGRATION|MIGRATION_SHA256|OWNER|SEARCH_PATH|SECURITY_DEFINER|STATEMENTS)
                if [[ -n "${seen_scalar[$key]:-}" ]]; then
                    MANIFEST_ERROR="the key $key appears twice"
                    return 1
                fi
                seen_scalar["$key"]=1
                ;;
            FUNCTION) ;;
            *)
                MANIFEST_ERROR="the key '$key' is not in the manifest table"
                return 1
                ;;
        esac
        if [[ -z "$value" ]]; then
            MANIFEST_ERROR="the value of $key is empty"
            return 1
        fi
        if [[ ! "$value" =~ ^[]A-Za-z0-9_\ ./(),:=|[-]+$ ]]; then
            MANIFEST_ERROR="the value of $key holds a character outside the allowed set"
            return 1
        fi
        case "$key" in
            MIGRATION)
                MIGRATION_REL="$value"
                ;;
            MIGRATION_SHA256)
                MIGRATION_SHA256="$value"
                ;;
            OWNER)
                MF_OWNER="$value"
                ;;
            SEARCH_PATH)
                MF_SEARCH_PATH="$value"
                ;;
            SECURITY_DEFINER)
                SECURITY_DEFINER_VALUE="$value"
                ;;
            STATEMENTS)
                STATEMENTS_VALUE="$value"
                ;;
            FUNCTION)
                local IFS='|'
                local -a fields=()
                IFS='|' read -r -a fields <<< "$value"
                if (( ${#fields[@]} != 6 )); then
                    MANIFEST_ERROR="the FUNCTION line does not hold six fields: $value"
                    return 1
                fi
                identity="${fields[0]}"
                action="${fields[1]}"
                before="${fields[2]}"
                after="${fields[3]}"
                acl="${fields[4]}"
                vol="${fields[5]}"
                if [[ ! "$identity" =~ ^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\(.*\)$ ]]; then
                    MANIFEST_ERROR="the identity '$identity' is not of the form schema.name(argument types)"
                    return 1
                fi
                fname="${identity#*.}"
                fname="${fname%%(*}"
                case "$action" in
                    change|keep) ;;
                    *)
                        MANIFEST_ERROR="the action of $fname is neither change nor keep: '$action'"
                        return 1
                        ;;
                esac
                if [[ ! "$before" =~ ^[0-9a-f]{32}$ ]]; then
                    MANIFEST_ERROR="the hash before the apply of $fname is not 32 hexadecimal digits"
                    return 1
                fi
                if [[ ! "$after" =~ ^[0-9a-f]{32}$ ]]; then
                    MANIFEST_ERROR="the hash after the apply of $fname is not 32 hexadecimal digits"
                    return 1
                fi
                if [[ "$action" == "change" && "$before" == "$after" ]]; then
                    MANIFEST_ERROR="the change line for $fname holds two equal hashes"
                    return 1
                fi
                if [[ "$action" == "keep" && "$before" != "$after" ]]; then
                    MANIFEST_ERROR="the keep line for $fname holds two different hashes"
                    return 1
                fi
                case "$vol" in
                    v|s) ;;
                    *)
                        MANIFEST_ERROR="the volatility of $fname is neither v nor s: '$vol'"
                        return 1
                        ;;
                esac
                if [[ -n "${seen_identity[$identity]:-}" ]]; then
                    MANIFEST_ERROR="the identity $identity appears twice"
                    return 1
                fi
                seen_identity["$identity"]=1
                MF_NAME+=("$fname")
                MF_IDENTITY+=("$identity")
                MF_ACTION+=("$action")
                MF_BEFORE+=("$before")
                MF_AFTER+=("$after")
                MF_ACL+=("$acl")
                MF_VOL+=("$vol")
                if [[ "$action" == "change" ]]; then
                    N_CHANGES=$((N_CHANGES + 1))
                fi
                N_FUNCTIONS=$((N_FUNCTIONS + 1))
                ;;
        esac
    done < "$file"
    for key in MIGRATION MIGRATION_SHA256 OWNER SEARCH_PATH SECURITY_DEFINER STATEMENTS; do
        if [[ -z "${seen_scalar[$key]:-}" ]]; then
            MANIFEST_ERROR="the manifest holds no $key line"
            return 1
        fi
    done
    if [[ "$MIGRATION_REL" != *"/"* || "$MIGRATION_REL" == "/"* || "$MIGRATION_REL" == *".."* ]]; then
        MANIFEST_ERROR="MIGRATION must be a path inside the repository: '$MIGRATION_REL'"
        return 1
    fi
    if [[ "$MF_OWNER" == "" ]]; then
        MANIFEST_ERROR="OWNER is empty"
        return 1
    fi
    if [[ "$MF_SEARCH_PATH" == "" ]]; then
        MANIFEST_ERROR="SEARCH_PATH is empty"
        return 1
    fi
    if [[ "$SECURITY_DEFINER_VALUE" != "1" ]]; then
        MANIFEST_ERROR="SECURITY_DEFINER must be 1"
        return 1
    fi
    if [[ "$STATEMENTS_VALUE" != "CREATE OR REPLACE FUNCTION" ]]; then
        MANIFEST_ERROR="STATEMENTS must be CREATE OR REPLACE FUNCTION"
        return 1
    fi
    if (( N_FUNCTIONS == 0 )); then
        MANIFEST_ERROR="the manifest holds no FUNCTION line"
        return 1
    fi
    if (( N_CHANGES == 0 )); then
        MANIFEST_ERROR="the manifest holds no line with change"
        return 1
    fi
    local i name
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        name="${MF_NAME[i]}"
        MF_INDEX["$name"]="$i"
        MF_ROW_BEFORE["$name"]="${name}|t|${MF_OWNER}|${MF_SEARCH_PATH}|${MF_ACL[i]}|${MF_VOL[i]}|${MF_BEFORE[i]}|1"
    done
    mapfile -t MF_SORTED_NAMES < <(printf '%s\n' "${MF_NAME[@]}" | LC_ALL=C sort)
    MANIFEST_OK=1
    rebuild_query_sql
    return 0
}

# The catalog, definitions and volatility queries, built from the FUNCTION
# lines of the parsed manifest. Every name was validated against
# [A-Za-z0-9_]+ by the parser, so it can be quoted safely.
rebuild_query_sql() {
    local i in_list="" change_list=""
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        in_list+="${in_list:+,}'${MF_NAME[i]}'"
        if [[ "${MF_ACTION[i]}" == "change" ]]; then
            change_list+="${change_list:+,}'${MF_NAME[i]}'"
        fi
    done
    CATALOG_SQL="select p.proname, p.oid, p.prosecdef, pg_get_userbyid(p.proowner), (select string_agg(replace(v, 'search_path=', ''), ', ') from unnest(p.proconfig) v where v like 'search_path=%'), array_to_string(p.proacl, ','), p.provolatile, md5(pg_get_functiondef(p.oid)), (select count(*) from pg_proc q where q.proname = p.proname and q.pronamespace = p.pronamespace) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${in_list}) order by p.proname"
    DEFINITIONS_SQL="select pg_get_functiondef(p.oid) || ';' from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${change_list}) order by p.proname"
    VOLATILITY_SQL="select p.proname, p.provolatile from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${in_list},'post_quota_next_local_midnight') order by p.proname"
}

# The short rows of the state before the apply, sorted by name, built from the
# FUNCTION lines of the manifest.
manifest_state_before_text() {
    local name out=""
    for name in "${MF_SORTED_NAMES[@]}"; do
        out+="${MF_ROW_BEFORE[$name]}"$'\n'
    done
    printf '%s' "${out%$'\n'}"
}

# The class check of the migration. The migration text must hold, outside
# comments and outside the bodies of the functions: exactly as many CREATE OR
# REPLACE FUNCTION statements as there are change lines, each creating one
# change identity; no statement of another kind; one SET lock_timeout; and one
# NOTIFY pgrst, 'reload schema' at the end. A header is matched to its change
# line by the name of the function and the number of its arguments, printed
# as schema.name(count) by header_signature — never by the text of the
# arguments. A header that opens a parenthesis and does not close it on the
# same line continues on the next lines until the depth returns to zero;
# those lines are part of the header and are not statements. On a signature
# mismatch CLASS_CHECK_ERROR names the function and both counts.
class_check_migration() {
    local file="$1" line trimmed lower first_word header in_body=0 sig
    local stmt_no=0 lock_count=0 notify_count=0 notify_line=0
    local pending_text="" pending_depth=0 base_len walk_idx consumed remainder
    local -a headers=() expected_sigs=()
    CLASS_CHECK_ERROR=""
    while IFS= read -r line || [[ -n "$line" ]]; do
        trimmed="${line#"${line%%[![:space:]]*}"}"
        trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
        if [[ -z "$trimmed" ]]; then
            continue
        fi
        if [[ "$trimmed" == '--'* ]]; then
            continue
        fi
        if (( in_body != 0 )); then
            if [[ "$trimmed" == *'$function$'* || "$trimmed" == *'$$'* ]]; then
                in_body=0
            fi
            continue
        fi
        if [[ "$trimmed" == 'AS $function$' || "$trimmed" == 'AS $$' ]]; then
            in_body=1
            continue
        fi
        if (( pending_depth > 0 )); then
            # A continuation line of a header: it carries no statement of its
            # own. When its characters bring the depth back to zero the header
            # ends there and whatever follows on that one line is a line of
            # its own again.
            base_len=${#pending_text}
            pending_text+=" $line"
            for ((walk_idx = 0; walk_idx < ${#line}; walk_idx++)); do
                case "${line:walk_idx:1}" in
                    "(") pending_depth=$((pending_depth + 1)) ;;
                    ")")
                        pending_depth=$((pending_depth - 1))
                        if (( pending_depth == 0 )); then
                            break
                        fi
                        ;;
                esac
            done
            if (( pending_depth > 0 )); then
                continue
            fi
            consumed=$((base_len + 1 + walk_idx + 1))
            header="${pending_text:0:consumed}"
            remainder="${pending_text:consumed}"
            pending_text=""
            if ! sig="$(header_signature "$header")"; then
                CLASS_CHECK_ERROR="cannot read the name and the argument count of the header: $header"
                return 1
            fi
            headers+=("$sig")
            trimmed="${remainder#"${remainder%%[![:space:]]*}"}"
            trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
            if [[ -z "$trimmed" ]]; then
                continue
            fi
        fi
        stmt_no=$((stmt_no + 1))
        first_word="${trimmed%%[[:space:]]*}"
        first_word="${first_word^^}"
        case "$first_word" in
            ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|DO)
                CLASS_CHECK_ERROR="a $first_word statement is not allowed in a forward migration: $trimmed"
                return 1
                ;;
            CREATE)
                if [[ "$trimmed" != 'CREATE OR REPLACE FUNCTION '* ]]; then
                    CLASS_CHECK_ERROR="a CREATE statement that is not CREATE OR REPLACE FUNCTION: $trimmed"
                    return 1
                fi
                header="${trimmed#'CREATE OR REPLACE FUNCTION '}"
                header="${header%"${header##*[![:space:]]}"}"
                pending_text="$header"
                pending_depth=0
                for ((walk_idx = 0; walk_idx < ${#header}; walk_idx++)); do
                    case "${header:walk_idx:1}" in
                        "(") pending_depth=$((pending_depth + 1)) ;;
                        ")")
                            pending_depth=$((pending_depth - 1))
                            if (( pending_depth == 0 )); then
                                break
                            fi
                            ;;
                    esac
                done
                if (( pending_depth > 0 )); then
                    # The parenthesis is still open: the header continues on
                    # the next lines.
                    continue
                fi
                pending_text=""
                if ! sig="$(header_signature "$header")"; then
                    CLASS_CHECK_ERROR="cannot read the name and the argument count of the header: $header"
                    return 1
                fi
                headers+=("$sig")
                ;;
        esac
        lower="${trimmed,,}"
        if [[ "$lower" == 'set lock_timeout'* ]]; then
            lock_count=$((lock_count + 1))
        fi
        if [[ "$trimmed" == "NOTIFY pgrst, 'reload schema'"* ]]; then
            notify_count=$((notify_count + 1))
            notify_line=$stmt_no
        fi
    done < "$file"
    if (( lock_count != 1 )); then
        CLASS_CHECK_ERROR="the migration holds $lock_count 'SET lock_timeout' lines, expected exactly 1"
        return 1
    fi
    if (( notify_count != 1 )); then
        CLASS_CHECK_ERROR="the migration holds $notify_count 'NOTIFY pgrst, 'reload schema'' lines, expected exactly 1"
        return 1
    fi
    if (( notify_line != stmt_no )); then
        CLASS_CHECK_ERROR="'NOTIFY pgrst, 'reload schema'' is not the last statement of the migration"
        return 1
    fi
    if (( ${#headers[@]} != N_CHANGES )); then
        CLASS_CHECK_ERROR="the migration holds ${#headers[@]} CREATE OR REPLACE FUNCTION statements, the manifest declares $N_CHANGES change lines"
        return 1
    fi
    local i got exp gname ename gcount ecount
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        if [[ "${MF_ACTION[i]}" == "change" ]]; then
            if ! exp="$(identity_signature "${MF_IDENTITY[i]}")"; then
                CLASS_CHECK_ERROR="cannot read the name and the argument count of the identity ${MF_IDENTITY[i]}"
                return 1
            fi
            expected_sigs+=("$exp")
        fi
    done
    printf '%s\n' "${headers[@]}" | LC_ALL=C sort > "$TMPWORK/class-got.txt"
    printf '%s\n' "${expected_sigs[@]}" | LC_ALL=C sort > "$TMPWORK/class-expected.txt"
    for ((i = 0; i < N_CHANGES; i++)); do
        got="$(sed -n "$((i + 1))p" "$TMPWORK/class-got.txt")"
        exp="$(sed -n "$((i + 1))p" "$TMPWORK/class-expected.txt")"
        if [[ "$got" == "$exp" ]]; then
            continue
        fi
        gname="${got%%(*}"
        ename="${exp%%(*}"
        gcount="${got##*(}"
        gcount="${gcount//[!0-9]/}"
        ecount="${exp##*(}"
        ecount="${ecount//[!0-9]/}"
        if [[ "$gname" == "$ename" ]]; then
            CLASS_CHECK_ERROR="the header of $gname in the migration holds $gcount arguments, the manifest declares $ecount"
        else
            CLASS_CHECK_ERROR="the migration creates $gname with $gcount arguments where the manifest declares the change line $ename with $ecount arguments"
        fi
        return 1
    done
    return 0
}

# Every replaced function holds a definition hash of 32 hexadecimal digits.
catalog_hashes_are_valid() {
    local rows="$1" name row hash i
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        if [[ "${MF_ACTION[i]}" != "change" ]]; then
            continue
        fi
        name="${MF_NAME[i]}"
        row="$(row_for "$rows" "$name")" || return 1
        hash="$(row_hash "$row")"
        if [[ ! "$hash" =~ ^[0-9a-f]{32}$ ]]; then
            return 1
        fi
    done
    return 0
}

# The catalog shows the state after the apply: as many non-empty rows sorted
# by name as the manifest has FUNCTION lines, each with exactly nine columns,
# or eight once the OID is dropped; each function of a change line with the
# security definer, the owner, the search path and the ACL of its FUNCTION
# line, the volatility of the line, a definition count of 1 and a definition
# hash of 32 hexadecimal digits that differs from the hash before; and each
# function of a keep line equal to the row before. A catalog that shows the
# state before was never applied to.
shows_applied_state() {
    local text="$1" name row_current short_current hash line columns i
    if ! holds_rows "$text" "$N_FUNCTIONS"; then
        return 1
    fi
    if [[ "$(row_names "$text")" != "$(row_names "$(manifest_state_before_text)")" ]]; then
        return 1
    fi
    while IFS= read -r line; do
        if [[ -z "$line" ]]; then
            continue
        fi
        # A row that ends with a vertical bar is not a row of the state after
        # (#775): its last field is empty and only reads as one more column.
        if [[ "$line" == *'|' ]]; then
            return 1
        fi
        columns="$(row_columns "$line")"
        if (( columns != 9 && columns != 8 )); then
            return 1
        fi
    done <<< "$text"
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        name="${MF_NAME[i]}"
        row_current="$(row_for "$text" "$name")" || return 1
        short_current="$(short_row "$row_current")"
        if [[ "${MF_ACTION[i]}" == "change" ]]; then
            hash="$(row_hash "$row_current")"
            if [[ ! "$hash" =~ ^[0-9a-f]{32}$ ]]; then
                return 1
            fi
            if [[ "$hash" == "${MF_BEFORE[i]}" ]]; then
                return 1
            fi
            if [[ "$(row_field "$short_current" 1)" != "t" ||
                  "$(row_field "$short_current" 2)" != "$MF_OWNER" ||
                  "$(row_field "$short_current" 3)" != "$MF_SEARCH_PATH" ||
                  "$(row_field "$short_current" 4)" != "${MF_ACL[i]}" ]]; then
                return 1
            fi
            if [[ "$(row_field "$short_current" 5)" != "${MF_VOL[i]}" ]]; then
                return 1
            fi
            if [[ "$(row_field "$short_current" 7)" != "1" ]]; then
                return 1
            fi
        else
            if [[ "$short_current" != "${MF_ROW_BEFORE[$name]}" ]]; then
                return 1
            fi
        fi
    done
    return 0
}

# The catalog equals the expected catalog. The expected catalog is trusted
# only when it shows the state after, so a rolled-back apply can never read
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
        printf '# postora forward-migration backup receipt\n'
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
# with spaces, so any other value exits 2 before any call.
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

# ------------------------------- settings of the release ---------------------
# The three settings of the forward helper are required by every step, and the
# manifest path must lie under scripts/deploy/manifests/ and end in .manifest.
# This is checked before any call, so a refusal here makes none.
validate_release_settings() {
    if [[ -z "$RELEASE_COMMIT" ]]; then
        refuse "RELEASE_COMMIT is required: the commit that holds the migration and the manifest"
    fi
    if [[ -z "$RELEASE_MANIFEST" ]]; then
        refuse "RELEASE_MANIFEST is required: the path of the manifest under scripts/deploy/manifests/"
    fi
    if [[ -z "$MANIFEST_SHA256" ]]; then
        refuse "MANIFEST_SHA256 is required: the SHA-256 of the manifest that the owner card names"
    fi
    case "$RELEASE_MANIFEST" in
        scripts/deploy/manifests/*.manifest) ;;
        *)
            refuse "RELEASE_MANIFEST must lie under scripts/deploy/manifests/ and end in .manifest: '$RELEASE_MANIFEST'"
            ;;
    esac
    if [[ "$RELEASE_MANIFEST" == *..* ]]; then
        refuse "RELEASE_MANIFEST must not contain '..': '$RELEASE_MANIFEST'"
    fi
}

# The manifest stage of preflight and backup: the commit is fetched, proven an
# ancestor of origin/main, the manifest read from it and hashed against
# MANIFEST_SHA256, and its rules applied. Every failure is a refusal before any
# database, curl or df call.
run_manifest_stage() {
    if ! git -C "$REPO" fetch origin main >/dev/null 2>&1; then
        refuse "git fetch origin main failed in $REPO"
    fi
    if ! git -C "$REPO" merge-base --is-ancestor "$RELEASE_COMMIT" origin/main >/dev/null 2>&1; then
        refuse "RELEASE_COMMIT $RELEASE_COMMIT is not an ancestor of origin/main in $REPO"
    fi
    local manifest_copy="$TMPWORK/manifest-from-commit.txt"
    if ! git -C "$REPO" show "$RELEASE_COMMIT:$RELEASE_MANIFEST" > "$manifest_copy" 2>/dev/null; then
        rm -f "$manifest_copy"
        refuse "git show $RELEASE_COMMIT:$RELEASE_MANIFEST failed"
    fi
    local hash
    if ! hash="$(sha256_of "$manifest_copy")"; then
        refuse "cannot hash the manifest read from $RELEASE_COMMIT:$RELEASE_MANIFEST"
    fi
    if [[ "$hash" != "$MANIFEST_SHA256" ]]; then
        refuse "manifest SHA-256 is $hash, expected MANIFEST_SHA256 $MANIFEST_SHA256"
    fi
    if ! parse_manifest_file "$manifest_copy"; then
        refuse "the manifest at $RELEASE_COMMIT:$RELEASE_MANIFEST does not pass the manifest rules: $MANIFEST_ERROR"
    fi
    pass manifest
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
    if [[ -z "$MIGRATION_REL" ]]; then
        fail file "the manifest holds no migration path"
        return
    fi
    if ! git -C "$REPO" show "$RELEASE_COMMIT:$MIGRATION_REL" > "$tmp" 2>/dev/null; then
        fail file "git show $RELEASE_COMMIT:$MIGRATION_REL failed"
        return
    fi
    hash="$(sha256_of "$tmp")" || { fail file "cannot hash the migration"; return; }
    if [[ "$hash" != "$MIGRATION_SHA256" ]]; then
        fail file "migration SHA-256 is $hash, expected $MIGRATION_SHA256"
        return
    fi
    pass file
}

check_statements() {
    local tmp="$TMPWORK/migration.sql"
    if [[ ! -r "$tmp" ]]; then
        fail statements "the migration could not be read from $RELEASE_COMMIT"
        return
    fi
    if ! class_check_migration "$tmp"; then
        fail statements "$CLASS_CHECK_ERROR"
        return
    fi
    pass statements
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

# Each volatility row must hold the volatility of its FUNCTION line, and
# post_quota_next_local_midnight stays STABLE.
check_volatility() {
    local rows value name i
    if (( MANIFEST_OK != 1 )); then
        fail volatility "the manifest could not be read or parsed: ${MANIFEST_ERROR:-unknown reason}"
        return
    fi
    if ! rows="$(db_read "$VOLATILITY_SQL")"; then
        fail volatility "the volatility read failed"
        return
    fi
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        name="${MF_NAME[i]}"
        value="$(volatility_value "$rows" "$name")" || { fail volatility "$name is missing from the volatility rows"; return; }
        if [[ "$value" != "${MF_VOL[i]}" ]]; then
            fail volatility "$name is $value, expected ${MF_VOL[i]}"
            return
        fi
    done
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

# The rows show the state before the apply, compared on the short rows built
# from the FUNCTION lines of the manifest. The OIDs are not compared here.
check_catalog_baseline() {
    local rows
    if ! rows="$(db_read "$CATALOG_SQL")"; then
        fail catalog "the catalog read failed"
        return
    fi
    if ! holds_rows "$rows" "$N_FUNCTIONS"; then
        fail catalog "the catalog read does not hold $N_FUNCTIONS non-empty rows"
        return
    fi
    if [[ "$(short_rows "$rows")" != "$(manifest_state_before_text)" ]]; then
        fail catalog "the catalog differs from the state before the apply that the manifest records"
        return
    fi
    pass catalog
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

# Every function of the manifest keeps its identity across the apply.
check_identity() {
    local before current name row_before row_current i
    if (( MANIFEST_OK != 1 )); then
        fail identity "the manifest could not be read or parsed: ${MANIFEST_ERROR:-unknown reason}"
        return
    fi
    if [[ ! -r "$SET_DIR/catalog-before.txt" ]]; then
        fail identity "catalog-before.txt is missing or unreadable in $SET_DIR"
        return
    fi
    before="$(< "$SET_DIR/catalog-before.txt")"
    if ! holds_rows "$before" "$N_FUNCTIONS"; then
        fail identity "catalog-before.txt does not hold $N_FUNCTIONS non-empty rows"
        return
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail identity "the catalog read failed"
        return
    fi
    if ! holds_rows "$current" "$N_FUNCTIONS"; then
        fail identity "the catalog read does not hold $N_FUNCTIONS non-empty rows"
        return
    fi
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        name="${MF_NAME[i]}"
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
    if (( MANIFEST_OK != 1 )); then
        fail definitions "the manifest could not be read or parsed: ${MANIFEST_ERROR:-unknown reason}"
        return
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail definitions "the catalog read failed"
        return
    fi
    if ! holds_rows "$current" "$N_FUNCTIONS"; then
        fail definitions "the catalog read does not hold $N_FUNCTIONS non-empty rows"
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
            fail definitions "catalog-after.expected does not show the state after the apply"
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
    # state after the apply.
    if ! shows_applied_state "$current"; then
        fail definitions "the catalog does not show the state after the apply"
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
    if ! holds_rows "$rows" "$N_FUNCTIONS" || ! catalog_hashes_are_valid "$rows"; then
        printf 'OUTCOME unexpected: the catalog read after the attempt is not a catalog of %s rows with valid hashes\n' "$N_FUNCTIONS"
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
    check_volatility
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
    run_manifest_stage
    check_file
    check_statements
    check_disk
    check_volatility
    check_settings
    check_catalog_baseline
    check_functions_gateway
    check_rest_gateway
    check_rpc_routing
    check_rest_log
}

step_backup() {
    local set rc failed_before_disk

    run_manifest_stage
    check_file
    check_statements

    # The disk is checked before anything is written. Only a failure of this
    # check stops the step here; a failed file or statements check is reported
    # and the migration copy below still runs its own hash gate.
    failed_before_disk=$FAILED
    check_disk
    if (( FAILED != failed_before_disk )); then
        return
    fi

    set="$BACKUP_DIR/fwd-$(utc_stamp)"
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
    if ! git -C "$REPO" show "$RELEASE_COMMIT:$MIGRATION_REL" > "$set/migration.sql" 2>/dev/null; then
        rm -f "$set/migration.sql"
        fail "migration copy" "git show $RELEASE_COMMIT:$MIGRATION_REL failed"
        return
    fi
    if [[ "$(sha256_of "$set/migration.sql")" != "$MIGRATION_SHA256" ]]; then
        rm -f "$set/migration.sql"
        fail "migration copy" "the copy of the migration does not hash to $MIGRATION_SHA256"
        return
    fi
    # The manifest is copied from the commit too; the copy is the one the
    # later steps parse and the receipt verifies.
    if ! cp "$TMPWORK/manifest-from-commit.txt" "$set/manifest.txt" 2>/dev/null; then
        rm -f "$set/manifest.txt"
        fail "migration copy" "manifest.txt could not be written in $set"
        return
    fi
    if [[ "$(sha256_of "$set/manifest.txt")" != "$MANIFEST_SHA256" ]]; then
        rm -f "$set/manifest.txt"
        fail "migration copy" "the copy of the manifest does not hash to $MANIFEST_SHA256"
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
        fail definitions "the definitions do not hold exactly $N_CHANGES terminated CREATE OR REPLACE FUNCTION statements of the change lines${FUNCTIONS_BEFORE_ERROR:+: $FUNCTIONS_BEFORE_ERROR}"
        return
    fi
    pass definitions

    # catalog
    if ! db_read_to_file "$CATALOG_SQL" "$set/catalog-before.txt"; then
        fail catalog "the catalog read failed"
        return
    fi
    if ! holds_rows "$(< "$set/catalog-before.txt")" "$N_FUNCTIONS"; then
        fail catalog "the catalog read does not hold $N_FUNCTIONS non-empty rows"
        return
    fi
    if [[ "$(short_rows "$(< "$set/catalog-before.txt")")" != "$(manifest_state_before_text)" ]]; then
        fail catalog "the catalog differs from the state before the apply that the manifest records"
        return
    fi
    pass catalog

    # receipt, written last, only when every check passed.
    if (( FAILED != 0 )); then
        return
    fi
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
    for name in "${RECEIPTED_FILES[@]}"; do
        if ! receipted_file_matches "$name"; then
            refuse_preconditions "$name does not match the byte size and the SHA-256 the receipt records"
            return 1
        fi
    done
    if ! parse_manifest_file "$SET_DIR/manifest.txt"; then
        refuse_preconditions "manifest.txt does not pass the manifest rules: $MANIFEST_ERROR"
        return 1
    fi
    if [[ "$(sha256_of "$SET_DIR/migration.sql")" != "$MIGRATION_SHA256" ]]; then
        refuse_preconditions "migration.sql does not hash to $MIGRATION_SHA256, the hash the manifest declares"
        return 1
    fi
    if [[ "$(sha256_of "$SET_DIR/manifest.txt")" != "$MANIFEST_SHA256" ]]; then
        refuse_preconditions "manifest.txt does not hash to MANIFEST_SHA256 ($MANIFEST_SHA256)"
        return 1
    fi
    if ! functions_before_is_valid "$SET_DIR/functions-before.sql"; then
        refuse_preconditions "functions-before.sql does not hold exactly $N_CHANGES terminated CREATE OR REPLACE FUNCTION statements of the change lines${FUNCTIONS_BEFORE_ERROR:+: $FUNCTIONS_BEFORE_ERROR}"
        return 1
    fi
    if [[ ! -r "$SET_DIR/catalog-before.txt" ]]; then
        refuse_preconditions "catalog-before.txt is missing or unreadable in $SET_DIR"
        return 1
    fi
    if ! holds_rows "$(< "$SET_DIR/catalog-before.txt")" "$N_FUNCTIONS"; then
        refuse_preconditions "catalog-before.txt does not hold $N_FUNCTIONS non-empty rows"
        return 1
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        refuse_preconditions "the catalog read failed"
        return 1
    fi
    if ! holds_rows "$current" "$N_FUNCTIONS"; then
        refuse_preconditions "the catalog read does not hold $N_FUNCTIONS non-empty rows"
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
            refuse_preconditions "catalog-after.expected does not show the state after the apply"
            return 1
        fi
    else
        if [[ "$(short_rows "$current")" != "$(short_rows "$(< "$SET_DIR/catalog-before.txt")")" ]]; then
            refuse_preconditions "the current catalog differs from catalog-before.txt"
            return 1
        fi
    fi
    if ! class_check_migration "$SET_DIR/migration.sql"; then
        refuse_preconditions "migration.sql does not pass the class check of the manifest: $CLASS_CHECK_ERROR"
        return 1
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
    if ! printf '%s\n' "$rc" 2>/dev/null > "$SET_DIR/apply.exit"; then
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
    # The manifest comes from the set. A set whose manifest cannot be parsed
    # is reported by the checks that need it; the manifest-independent checks
    # still run.
    parse_manifest_file "$SET_DIR/manifest.txt" || true
    run_verify_checks
}

step_watch() {
    local minutes="$1" epoch since_after until_after since_before until_before after_text before_text
    local pattern count detail pt409_quota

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
    # In the mode of this release no quota conflict can occur, so a line that
    # holds the whole token PT409 and a POST_QUOTA_ token together is a lock
    # error too. A PT409 of another family is not counted.
    pt409_quota="$(count_pt409_post_quota "$after_text")"
    if (( pt409_quota > 0 )); then
        if [[ -n "$detail" ]]; then
            detail="$detail; "
        fi
        detail="$detail PT409 with POST_QUOTA_ appears $pt409_quota $(plural "$pt409_quota") in the window"
    fi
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

# In the mode of this release no quota conflict can occur, so a line that
# holds the whole token PT409 and a POST_QUOTA_ token together is a lock error
# of the post-quota family. A PT409 of another family is not counted.
count_pt409_post_quota() {
    local text="$1" count=0 line
    while IFS= read -r line; do
        if [[ "$line" == *'POST_QUOTA_'* ]] && [[ "$(count_whole_token "$line" PT409)" -gt 0 ]]; then
            count=$((count + 1))
        fi
    done <<< "$text"
    printf '%s' "$count"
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
    if ! parse_manifest_file "$SET_DIR/manifest.txt"; then
        refuse_preconditions "manifest.txt does not pass the manifest rules: $MANIFEST_ERROR"
        return 1
    fi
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
        refuse_preconditions "${expected_file##*/} does not show the state after the apply"
        return 1
    fi
    if ! current="$(db_read "$CATALOG_SQL")"; then
        refuse_preconditions "the catalog read failed"
        return 1
    fi
    if ! holds_rows "$current" "$N_FUNCTIONS"; then
        refuse_preconditions "the catalog read does not hold $N_FUNCTIONS non-empty rows"
        return 1
    fi
    if [[ "$(short_rows "$current")" != "$(short_rows "$(< "$expected_file")")" ]]; then
        refuse_preconditions "the catalog does not show the applied state this artifact restores"
        return 1
    fi
    pass preconditions
    return 0
}

# The state before the apply, read back from the database after the replay.
check_restored() {
    local current rows value name i settings
    if ! current="$(db_read "$CATALOG_SQL")"; then
        fail restored "the catalog read failed"
        return
    fi
    if ! holds_rows "$current" "$N_FUNCTIONS"; then
        fail restored "the catalog read does not hold $N_FUNCTIONS non-empty rows"
        return
    fi
    if [[ "$(short_rows "$current")" != "$(manifest_state_before_text)" ]]; then
        fail restored "the catalog does not equal the state before the apply"
        return
    fi
    if ! rows="$(db_read "$VOLATILITY_SQL")"; then
        fail restored "the volatility read failed"
        return
    fi
    for ((i = 0; i < N_FUNCTIONS; i++)); do
        name="${MF_NAME[i]}"
        value="$(volatility_value "$rows" "$name")" || { fail restored "$name is missing from the volatility rows"; return; }
        if [[ "$value" != "${MF_VOL[i]}" ]]; then
            fail restored "$name is $value, expected ${MF_VOL[i]}"
            return
        fi
    done
    value="$(volatility_value "$rows" post_quota_next_local_midnight)" || { fail restored "post_quota_next_local_midnight is missing from the volatility rows"; return; }
    if [[ "$value" != "s" ]]; then
        fail restored "post_quota_next_local_midnight is $value, expected s"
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
    if ! printf '%s\n' "$rc" 2>/dev/null > "$SET_DIR/replay.exit"; then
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

    validate_release_settings

    resolve_mode "$step"

    case "$step" in
        apply|verify|rollback-rehearsal)
            if [[ -z "$SET_DIR" ]]; then
                refuse "$step needs SET_DIR"
            fi
            ;;
    esac

    # rollback-rehearsal in production mode is guarded before anything is read,
    # so an unapproved rollback makes no call at all.
    if [[ "$step" == "rollback-rehearsal" && "$MODE" == "production" && "$APPROVED_ROLLBACK" != "1" ]]; then
        refuse "rollback-rehearsal in production mode needs APPROVED_ROLLBACK=1"
    fi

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
