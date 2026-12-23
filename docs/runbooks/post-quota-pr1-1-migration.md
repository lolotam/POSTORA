# Post-quota PR 1.1: apply the #731 migration

Migration `supabase/migrations/20261219185000_post_quota_reservation_races_731.sql`, merged in [#757](https://github.com/lolotam/POSTORA/pull/757) as `add2b18b7ebbbdd83da355ffeb356724beac8f82`. [PR 1.1 specification](../specs/2026-12-19-post-quota-races-731.md) · [PR 1.1 plan](../superpowers/plans/2026-12-19-post-quota-races-731.md) · [track specification](../specs/2026-12-23-publish-stabilization-track.md).

This runbook is for whoever applies the migration to production. It does not authorise the apply. A production migration needs the owner's explicit card under the [delivery policy](../delivery-pipeline.md#review-and-merge).

## What the migration does

| Item | Change |
| --- | --- |
| Bodies | Replaces the bodies of five existing functions: `post_quota_usage`, `post_tiktok_daily_usage`, `posts_admit_reservations`, `post_admit_retry_targets`, `claim_post_processing` |
| Volatility | The two usage counters change from `STABLE` to `VOLATILE`. `post_quota_next_local_midnight` is not touched and stays `STABLE` |
| Unchanged | No table, column, trigger, function signature, owner, search path or privilege. `CREATE OR REPLACE` keeps the ownership and the ACL of an existing function |
| Rollout | Enables nothing. `post_quota_rollout` stays `{"mode":"creation_date","public_guard":false}` and `tiktok_daily_post_cap` stays `{"limit":10,"enabled":false}`. PR 3a and PR 3b stay on HOLD |

The file has 1733 lines of catalog-only statements, sets `lock_timeout = '3s'` near the top and ends with `NOTIFY pgrst, 'reload schema'`. It contains no `BEGIN` or `COMMIT`, so the apply supplies the transaction.

## Order of the release

1. Plan challenge resolved. Pre-flight below; any other answer than the expected one stops the release.
2. Owner card: the file, its SHA-256, the pre-flight answers and the rollback path.
3. Snapshot and the copy of the five current function definitions, with path, byte size and SHA-256 recorded.
4. Apply from the commit `add2b18b`, behind the hash gate.
5. Post-apply verification below.
6. Log watch for 30 minutes.
7. Record the receipt on [#731](https://github.com/lolotam/POSTORA/issues/731) and close it.

## Wrapper for read-only statements

Production has no migration ledger, so every statement below is proven against the catalog. Each read-only statement runs in a session that PostgreSQL itself keeps read-only:

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30000' \
  postorasupabase-supabase-j8axyh-supabase-db \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 -At -F ' | ' -c "<one statement on one line>"
```

## Pre-flight (read-only, production)

| Check | Expected on 23 December 2026 |
| --- | --- |
| File identity: `git show add2b18b7ebbbdd83da355ffeb356724beac8f82:supabase/migrations/20261219185000_post_quota_reservation_races_731.sql \| sha256sum` after `git fetch origin main` in `/root/postora-runtime` | `5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145` |
| Host disk (`df -h /`) | At least 10 GB free. The database is 1773 MB and earlier snapshots were about 110 MB each |
| Volatility | `post_quota_usage` = `s`, `post_tiktok_daily_usage` = `s`, `post_quota_next_local_midnight` = `s` |
| Settings | `post_quota_rollout` = `{"mode": "creation_date", "public_guard": false}` and `tiktok_daily_post_cap` = `{"limit": 10, "enabled": false}` |
| Five functions | The baseline table below: one definition each, owner `supabase_admin`, security definer on, `search_path = public, pg_temp`, the listed ACL and definition hash |

```sql
select p.proname, p.provolatile from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','post_quota_next_local_midnight') order by 1;
select key, value from public.app_settings where key in ('post_quota_rollout','tiktok_daily_post_cap') order by key;
select p.proname, p.oid::text, p.prosecdef::text, pg_get_userbyid(p.proowner), array_to_string(p.proconfig, ' '), coalesce(p.proacl::text, '(default)'), md5(pg_get_functiondef(p.oid)), (select count(*) from pg_proc q where q.pronamespace = p.pronamespace and q.proname = p.proname)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','posts_admit_reservations','post_admit_retry_targets','claim_post_processing') order by 1;
```

### Baseline before the apply

All five rows: `secdef = true`, owner `supabase_admin`, `search_path = public, pg_temp`, one definition.

| Function | OID | ACL | Definition MD5 |
| --- | --- | --- | --- |
| `claim_post_processing` | 1040196 | `supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin` | `39fffb10eed233f964fcfb1311622b38` |
| `post_admit_retry_targets` | 1040175 | the same | `3a4a4d7d96fa7f65babc95c6d5476c4c` |
| `posts_admit_reservations` | 1040172 | the same | `68dd8e25f91d265ef8ec4ada69a1d39b` |
| `post_quota_usage` | 1040155 | the same | `f237c6771b3278c192b109ef4abec4f9` |
| `post_tiktok_daily_usage` | 1040157 | the same | `0b2ec1f2b0d63989596697b7bda44035` |

The migration does not touch the three advisory RPCs. Their hashes prove afterwards that exactly five definitions changed:

| Function | OID | Definition MD5 |
| --- | --- | --- |
| `post_quota_check_service` | 1040159 | `fd5c0fccbd685cbde1e7021837be9f9f` |
| `post_quota_check_self` | 1040163 | `02f08c3de365cb0d42bacd9ace30d23c` |
| `post_quota_status` | 1040164 | `4a4f7147ff2d5f0157a39c57565e6461` |

**Stop the release** if a definition hash differs from the baseline. That means production drifted since this baseline was recorded, and the owner decides whether to continue.

## Snapshot and the copy of the current definitions

Take both after the owner card and before the apply. Nothing else on the host is written.

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ)
OUT=/root/postora-backups/postora-pre-731-pr1.1-$TS.dump
docker exec postorasupabase-supabase-j8axyh-supabase-db pg_dump -U postgres -Fc -d postgres > "$OUT" && chmod 600 "$OUT"
ls -l "$OUT" && sha256sum "$OUT"
docker exec -i postorasupabase-supabase-j8axyh-supabase-db pg_restore -l < "$OUT" | tail -5
```

Record the path, the byte size and the SHA-256. The listing must show table of contents entries; an archive that cannot be listed stops the release.

```bash
FNS=/root/postora-backups/postora-pre-731-pr1.1-functions-$TS.sql
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' postorasupabase-supabase-j8axyh-supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -At -c "select string_agg(pg_get_functiondef(p.oid), E'\n\n' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','posts_admit_reservations','post_admit_retry_targets','claim_post_processing')" > "$FNS" && chmod 600 "$FNS"
grep -c '^CREATE OR REPLACE FUNCTION public\.' "$FNS" && sha256sum "$FNS"
```

The count must be `5`. This file is the rollback artifact of this release. The second command was exercised read-only on 23 December 2026 and returned five statements in 1166 lines.

## Apply

`postgres` is not a superuser on this stack and does not own the five functions. Apply as `supabase_admin`, their owner. Read the file from the fetched commit, never from a working tree.

```bash
set -o pipefail
cd /root/postora-runtime && git fetch origin main -q
SHA=$(git show add2b18b7ebbbdd83da355ffeb356724beac8f82:supabase/migrations/20261219185000_post_quota_reservation_races_731.sql | sha256sum | cut -d' ' -f1)
[ "$SHA" = "5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145" ] || { echo "hash mismatch: $SHA"; exit 1; }
git show add2b18b7ebbbdd83da355ffeb356724beac8f82:supabase/migrations/20261219185000_post_quota_reservation_races_731.sql \
  | docker exec -i postorasupabase-supabase-j8axyh-supabase-db \
      psql -U supabase_admin -d postgres --single-transaction -v ON_ERROR_STOP=1
echo "exit=$?"
```

`pipefail` makes a failed `git show` count as a failure of the apply line. `--single-transaction` wraps the whole file in one transaction, so the lock timeout of three seconds is transaction-scoped, as it is under the Supabase CLI, and a failure at any statement leaves every function as it was. Record the start time, the output and the exit code. An exit code other than `0` means nothing was applied: stop and report.

## Post-apply verification (read-only)

| Check | Expected |
| --- | --- |
| Volatility | `post_quota_usage` = `v`, `post_tiktok_daily_usage` = `v`, `post_quota_next_local_midnight` = `s` |
| Five functions | Same OID, owner, security definer, search path, ACL and one definition each as in the baseline. Every definition hash differs from its baseline value |
| Three advisory RPCs | Hashes equal to the table above |
| Settings | Identical to the pre-flight |
| Gateways | `GET https://api.postora.cloud/functions/v1/get-public-config` returns `200` |
| Claim RPC | `not_found` for a random UUID |

```sql
select p.proname, p.provolatile from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','post_quota_next_local_midnight') order by 1;
select p.proname, p.oid::text, p.prosecdef::text, pg_get_userbyid(p.proowner), array_to_string(p.proconfig, ' '), coalesce(p.proacl::text, '(default)'), md5(pg_get_functiondef(p.oid)), (select count(*) from pg_proc q where q.pronamespace = p.pronamespace and q.proname = p.proname)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('post_quota_usage','post_tiktok_daily_usage','posts_admit_reservations','post_admit_retry_targets','claim_post_processing','post_quota_check_service','post_quota_check_self','post_quota_status') order by 1;
select key, value from public.app_settings where key in ('post_quota_rollout','tiktok_daily_post_cap') order by key;
```

`claim_post_processing` takes `FOR UPDATE` before its `not_found` exit, so its smoke check cannot run in a read-only session. Run it in a transaction that is rolled back, with a UUID that matches no post. It locks no row and writes nothing:

```bash
docker exec -i postorasupabase-supabase-j8axyh-supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -At \
  -c "begin; select public.claim_post_processing(gen_random_uuid(), null::timestamptz, false, null::timestamptz) ->> 'status'; rollback"
```

Run it once immediately before the apply to record the pre-apply answer, and once after. Both are expected to answer `not_found`. This command was not exercised on production while the runbook was written, because the session was kept read-only.

## Log watch

For 30 minutes after the apply, read the `functions` service logs of the stack directory `/etc/dokploy/compose/postorasupabase-supabase-j8axyh` and look for `claim_`, `POST_QUOTA_`, `40001`, `55P03` and `not_claimable`. The `background-jobs-worker` tick line is the heartbeat. Compare the counts with the 30 minutes before the apply. A scheduled post that falls due in the window must publish normally; the report says so when none is due.

## Rolling back PR 1.1 alone

A rollback needs its own owner approval and follows the [function-restoration procedure](../superpowers/plans/2026-12-19-post-quota-races-731.md#rollout-and-rollback) of the PR 1.1 plan.

1. Keep PR 1 installed. Its down script removes `claim_post_processing` and other functions the publisher needs, and is reserved for full removal under [§8](../superpowers/plans/2026-12-04-post-quota-by-publish-date.md#8-rollback).
2. The saved definitions file holds the exact prior definitions of production. It is preferred over the PR 1 schema migration, which holds the definitions as the repository had them.
3. Rehearse on an isolated restore before use: apply the saved file as `supabase_admin` in one transaction with a bounded lock wait, then compare the five rows with the baseline table above.
4. Verify the catalog, the settings and the publisher afterwards. PR 3a and PR 3b stay on HOLD.
