#!/usr/bin/env bash
# Release manifest catalog comparison (#784).
#
# Usage: bash scripts/ci/check-release-catalog.sh <manifest-file> <applied|absent>
#        (catalog rows on stdin, nine pipe-separated columns)
#        bash scripts/ci/check-release-catalog.sh <manifest-file> validate
#        (parse-only: validates the manifest and exits without reading stdin)
#
# Compares the FUNCTION lines of a release manifest with a catalog capture of
# the disposable database at the boundary of the manifest's migration. The
# manifest is parsed as data under the rules of parse_manifest_file in
# scripts/deploy/forward-migration-release.sh: it is never sourced, never
# evaluated and never expanded into a command, and no release helper operation
# is run. The catalog row format is the row of CATALOG_SQL and of the catalog
# step of .github/workflows/post-quota-transport-proof.yml:
#
#   identity|oid|prosecdef|owner|search_path|acl|volatility|md5(def)|count
#
# State applied: every FUNCTION line is compared with the catalog; a change
# line against its hash after and a keep line against its unchanged hash. A
# row absent from the catalog is a mismatch.
# State absent: the manifest's migration is not applied. Every change line is
# reported as NOT COMPARED (its hash cannot be observed before the migration);
# every keep line is compared when the function is in the catalog and reported
# as NOT COMPARED when it is not.
#
# Exit 0 when every compared line matches, 1 on any mismatch (each mismatch
# names the identity and both values), 2 on a malformed manifest or usage.
set -euo pipefail
export LC_ALL=C
set +x

if (( $# != 2 )); then
    echo "check-release-catalog: usage: $0 <manifest-file> <applied|absent>" >&2
    exit 2
fi
MANIFEST="$1"
STATE="$2"
case "$STATE" in
    applied|absent|validate) ;;
    *)
        echo "check-release-catalog: REFUSED: state '$STATE' is neither applied, absent nor validate" >&2
        exit 2
        ;;
esac

refuse() {
    echo "check-release-catalog: REFUSED: $1" >&2
    exit 2
}

# ------------------------------- manifest parser -----------------------------
# The same key table, value character set, FUNCTION field count, identity shape,
# hash shape, action/volatility domains and scalar requirements as
# parse_manifest_file. Every broken rule is a refusal, exit 2.
MIGRATION_REL=""
MIGRATION_SHA256=""
MF_OWNER=""
MF_SEARCH_PATH=""
SECURITY_DEFINER_VALUE=""
STATEMENTS_VALUE=""
N_FUNCTIONS=0
MF_IDENTITY=()
MF_ACTION=()
MF_BEFORE=()
MF_AFTER=()
MF_ACL=()
MF_VOL=()
declare -A seen_scalar=()
declare -A seen_identity=()

if [[ ! -f "$MANIFEST" || ! -r "$MANIFEST" ]]; then
    refuse "the manifest is missing or unreadable: $MANIFEST"
fi
while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ -z "${line//[[:space:]]/}" ]]; then
        continue
    fi
    if [[ "$line" == '#'* ]]; then
        continue
    fi
    if [[ "$line" != *=* ]]; then
        refuse "the line is not KEY=VALUE: $line"
    fi
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
        MIGRATION|MIGRATION_SHA256|OWNER|SEARCH_PATH|SECURITY_DEFINER|STATEMENTS)
            if [[ -n "${seen_scalar[$key]:-}" ]]; then
                refuse "the key $key appears twice"
            fi
            seen_scalar["$key"]=1
            ;;
        FUNCTION) ;;
        *)
            refuse "the key '$key' is not in the manifest table"
            ;;
    esac
    if [[ -z "$value" ]]; then
        refuse "the value of $key is empty"
    fi
    if [[ ! "$value" =~ ^[]A-Za-z0-9_\ ./(),:=|[-]+$ ]]; then
        refuse "the value of $key holds a character outside the allowed set"
    fi
    case "$key" in
        MIGRATION) MIGRATION_REL="$value" ;;
        MIGRATION_SHA256) MIGRATION_SHA256="$value" ;;
        OWNER) MF_OWNER="$value" ;;
        SEARCH_PATH) MF_SEARCH_PATH="$value" ;;
        SECURITY_DEFINER) SECURITY_DEFINER_VALUE="$value" ;;
        STATEMENTS) STATEMENTS_VALUE="$value" ;;
        FUNCTION)
            if [[ "$value" == *'|' ]]; then
                refuse "the FUNCTION line ends with a trailing '|': $value"
            fi
            local_fields=()
            IFS='|' read -r -a local_fields <<< "$value"
            if (( ${#local_fields[@]} != 6 )); then
                refuse "the FUNCTION line does not hold six fields: $value"
            fi
            identity="${local_fields[0]}"
            action="${local_fields[1]}"
            before="${local_fields[2]}"
            after="${local_fields[3]}"
            acl="${local_fields[4]}"
            vol="${local_fields[5]}"
            if [[ ! "$identity" =~ ^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\(.*\)$ ]]; then
                refuse "the identity '$identity' is not of the form schema.name(argument types)"
            fi
            fname="${identity#*.}"
            fname="${fname%%(*}"
            case "$action" in
                change|keep) ;;
                *) refuse "the action of $fname is neither change nor keep: '$action'" ;;
            esac
            if [[ ! "$before" =~ ^[0-9a-f]{32}$ ]]; then
                refuse "the hash before the apply of $fname is not 32 hexadecimal digits"
            fi
            if [[ ! "$after" =~ ^[0-9a-f]{32}$ ]]; then
                refuse "the hash after the apply of $fname is not 32 hexadecimal digits"
            fi
            if [[ "$action" == "change" && "$before" == "$after" ]]; then
                refuse "the change line for $fname holds two equal hashes"
            fi
            if [[ "$action" == "keep" && "$before" != "$after" ]]; then
                refuse "the keep line for $fname holds two different hashes"
            fi
            case "$vol" in
                v|s) ;;
                *) refuse "the volatility of $fname is neither v nor s: '$vol'" ;;
            esac
            if [[ -n "${seen_identity[$identity]:-}" ]]; then
                refuse "the identity $identity appears twice"
            fi
            seen_identity["$identity"]=1
            MF_IDENTITY+=("$identity")
            MF_ACTION+=("$action")
            MF_BEFORE+=("$before")
            MF_AFTER+=("$after")
            MF_ACL+=("$acl")
            MF_VOL+=("$vol")
            N_FUNCTIONS=$((N_FUNCTIONS + 1))
            ;;
    esac
done < "$MANIFEST"

for key in MIGRATION MIGRATION_SHA256 OWNER SEARCH_PATH SECURITY_DEFINER STATEMENTS; do
    if [[ -z "${seen_scalar[$key]:-}" ]]; then
        refuse "the manifest holds no $key line"
    fi
done
if [[ "$MIGRATION_REL" == *".."* || ! "$MIGRATION_REL" =~ ^supabase/migrations/[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$ ]]; then
    refuse "MIGRATION must be the canonical path supabase/migrations/<filename>.sql: '$MIGRATION_REL'"
fi
if [[ "$SECURITY_DEFINER_VALUE" != "1" ]]; then
    refuse "SECURITY_DEFINER must be 1"
fi
if [[ "$STATEMENTS_VALUE" != "CREATE OR REPLACE FUNCTION" ]]; then
    refuse "STATEMENTS must be CREATE OR REPLACE FUNCTION"
fi
if (( N_FUNCTIONS == 0 )); then
    refuse "the manifest holds no FUNCTION line"
fi
has_change=0
for ((i = 0; i < N_FUNCTIONS; i++)); do
    if [[ "${MF_ACTION[i]}" == "change" ]]; then
        has_change=1
    fi
done
if (( has_change == 0 )); then
    refuse "the manifest holds no line with change"
fi
if [[ "$STATE" == "validate" ]]; then
    echo "check-release-catalog: OK $MANIFEST (validate): $N_FUNCTIONS functions, migration $MIGRATION_REL"
    exit 0
fi

# ------------------------------- catalog on stdin ----------------------------
declare -A CATALOG_ROW=()
declare -A CATALOG_SEEN=()
while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ -z "${line//[[:space:]]/}" ]]; then
        continue
    fi
    row_identity="${line%%|*}"
    if [[ -n "${CATALOG_SEEN[$row_identity]:-}" ]]; then
        echo "MISMATCH $row_identity: catalog holds the identity twice" >&2
        exit 1
    fi
    CATALOG_SEEN["$row_identity"]=1
    CATALOG_ROW["$row_identity"]="$line"
done

# ------------------------------- compare -------------------------------------
FAILED=0
COMPARED=0
SKIPPED=0

field_of() {
    local row="$1" index="$2"
    local -a fields=()
    IFS='|' read -r -a fields <<< "$row"
    printf '%s' "${fields[$index]:-}"
}

mismatch() {
    echo "MISMATCH $1: $2 expected=$3 actual=$4" >&2
    FAILED=1
}

for ((i = 0; i < N_FUNCTIONS; i++)); do
    identity="${MF_IDENTITY[i]}"
    action="${MF_ACTION[i]}"
    if [[ "$STATE" == "absent" && "$action" == "change" ]]; then
        echo "NOT COMPARED $identity: change line, migration $MIGRATION_REL is not applied"
        SKIPPED=$((SKIPPED + 1))
        continue
    fi
    if [[ "$STATE" == "applied" ]]; then
        want_hash="${MF_AFTER[i]}"
    else
        want_hash="${MF_BEFORE[i]}"
    fi
    if [[ -z "${CATALOG_SEEN[$identity]:-}" ]]; then
        if [[ "$STATE" == "absent" ]]; then
            echo "NOT COMPARED $identity: keep line, function absent from catalog"
            SKIPPED=$((SKIPPED + 1))
        else
            mismatch "$identity" "row" "t|$MF_OWNER|$MF_SEARCH_PATH|${MF_ACL[i]}|${MF_VOL[i]}|$want_hash|1" "ABSENT"
        fi
        continue
    fi
    row="${CATALOG_ROW[$identity]}"
    COMPARED=$((COMPARED + 1))
    local_prosecdef="$(field_of "$row" 2)"
    local_owner="$(field_of "$row" 3)"
    local_search_path="$(field_of "$row" 4)"
    local_acl="$(field_of "$row" 5)"
    local_vol="$(field_of "$row" 6)"
    local_digest="$(field_of "$row" 7)"
    local_count="$(field_of "$row" 8)"
    if [[ "$local_prosecdef" != "t" ]]; then
        mismatch "$identity" "prosecdef" "t" "$local_prosecdef"
    fi
    if [[ "$local_owner" != "$MF_OWNER" ]]; then
        mismatch "$identity" "owner" "$MF_OWNER" "$local_owner"
    fi
    if [[ "$local_search_path" != "$MF_SEARCH_PATH" ]]; then
        mismatch "$identity" "search_path" "$MF_SEARCH_PATH" "$local_search_path"
    fi
    if [[ "$local_acl" != "${MF_ACL[i]}" ]]; then
        mismatch "$identity" "acl" "${MF_ACL[i]}" "$local_acl"
    fi
    if [[ "$local_vol" != "${MF_VOL[i]}" ]]; then
        mismatch "$identity" "volatility" "${MF_VOL[i]}" "$local_vol"
    fi
    if [[ "$local_digest" != "$want_hash" ]]; then
        mismatch "$identity" "digest" "$want_hash" "$local_digest"
    fi
    if [[ "$local_count" != "1" ]]; then
        mismatch "$identity" "definition_count" "1" "$local_count"
    fi
done

if (( FAILED != 0 )); then
    echo "check-release-catalog: FAILED $MANIFEST ($STATE): $COMPARED compared, $SKIPPED not compared, mismatches above" >&2
    exit 1
fi
echo "check-release-catalog: OK $MANIFEST ($STATE): $COMPARED compared, $SKIPPED not compared"
