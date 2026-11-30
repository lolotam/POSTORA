# The WhatsApp account operation claim migration

Migration `supabase/migrations/20261130120000_whatsapp_account_operation_claim.sql`, rollback `docs/runbooks/sql/20261130120000_whatsapp_account_operation_claim_rollback.sql`. Plan: `docs/superpowers/plans/2026-11-30-whatsapp-account-operation-claim.md` (section 5 is the migration, section 6.1 the SQL suite, section 7 the release order).

This runbook is for whoever applies the migration to production. It does not authorise the apply: a PR that carries a migration merges only after the owner's card approval.

## What the migration does

| Id | Change |
|---|---|
| C1 | Table `whatsapp_account_operation_claims`: one exclusive, expiring claim per WhatsApp `social_accounts` row. RLS on, no policy, no privilege for `anon`, `authenticated` or `service_role`. |
| C2 | `acquire_whatsapp_account_operation_claim`: takes the claim, scoped to the caller's user id and/or workspace id, taking over an expired claim. |
| C3 | `release_whatsapp_account_operation_claim`: releases it, and only with the matching token. |
| C4 | `save_whatsapp_pairing_with_claim`: the fenced QR save; writes the pairing row and releases the claim in one transaction. |
| C5 | `delete_whatsapp_account_with_claim`: the fenced permanent delete; repeats the whole delete rule of `20261129120000` in SQL and removes the row. |
| C6 | Trigger `social_accounts_whatsapp_delete_respects_operation_claim` (BEFORE DELETE): refuses a browser-JWT delete of a WhatsApp row while a claim on it is live, with SQLSTATE `55P03`. |

Nothing else changes. The two live triggers of `20261129120000` are **not** edited, no existing function, policy or row is touched, and no data is written.

**The migration is inert on its own.** No code calls the new functions until PR-B lands, so no claim row ever exists and the new trigger refuses nothing. Old edge code and every open tab behave exactly as today.

**The new trigger can only refuse more, never allow more.** Postgres fires the BEFORE triggers of one event in name order, and `social_accounts_whatsapp_delete_requires_connector_admin` sorts before `social_accounts_whatsapp_delete_respects_operation_claim`, so the permission rule is still judged first and its refusal is unchanged.

**Apply as `supabase_admin`** with `ON_ERROR_STOP` on. `postgres` is not a superuser on this stack. A `REVOKE` issued by a role that does not own the object is a WARNING that changes nothing, so the role this runs as is load-bearing.

**Known unfenced paths.** The new trigger judges browser-JWT deletes only. Service-role code that deletes a WhatsApp row with a raw `DELETE` is not stopped by a live claim: the pending-QR reaper (`pendingQrCleanupPorts.ts`, `deleteIfPending`) and the bridge's `removeProvisionedAccount`. PR-B must either route each of them through `delete_whatsapp_account_with_claim` or take a claim first; this PR does not change them.

**Apply the migration BEFORE PR-B merges.** Edge code without the migration answers 500 on every reconnect and delete, because a failed acquire is thrown and never read as "free".

## Order of the release

The database goes first. A merge to `main` syncs the edge functions within about two minutes (`docs/runbooks/deploy-edge-function.md`), so the migration has to be applied and verified before PR-B merges.

1. Every gate green on the final head. Record the migration file's SHA-256; a later change to the file voids the approval.
2. Pre-flight below (checks 1 to 8). Any other answer than the expected one stops the release.
3. Database snapshot on the Contabo host; record path, byte size and SHA-256.
4. Owner approval by card, naming the file, its SHA-256, the snapshot receipt and the pre-flight answers.
5. Apply from the PR head: `git show <sha>:supabase/migrations/20261130120000_whatsapp_account_operation_claim.sql`.
6. Post-apply verification below (catalog only, no writes).
7. Merge PR-A. PR-B opens only after the post-apply verification passed.

## Pre-flight (read-only, production)

All eight checks are read-only. Checks 1 to 6 are gating: any answer other than the expected one stops the release. Checks 7 and 8 are baselines: record the answer, it does not gate the apply (check 8 may be non-zero).

```sql
-- 1. Nothing this migration creates exists yet: expected NULL, 0 rows, 0 rows.
select to_regclass('public.whatsapp_account_operation_claims');
select proname from pg_proc
 where pronamespace = 'public'::regnamespace
   and proname in ('acquire_whatsapp_account_operation_claim',
                   'release_whatsapp_account_operation_claim',
                   'save_whatsapp_pairing_with_claim',
                   'delete_whatsapp_account_with_claim',
                   'social_accounts_whatsapp_delete_respects_operation_claim');
select tgname from pg_trigger
 where tgname = 'social_accounts_whatsapp_delete_respects_operation_claim';

-- 2. The two live triggers of 20261129120000: expected 2 rows, tgenabled = 'O'.
--    Record both md5 values; the post-apply check must return the same two.
select t.tgname, t.tgenabled, md5(p.prosrc) as body_md5
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
 where t.tgrelid = 'public.social_accounts'::regclass
   and t.tgname in ('social_accounts_whatsapp_delete_requires_connector_admin',
                    'social_accounts_whatsapp_scope_client_guard');

-- 3. Every BEFORE DELETE row trigger on social_accounts, in firing order.
--    Expected four rows, in this order:
--      social_accounts_whatsapp_delete_requires_connector_admin
--      social_accounts_whatsapp_delete_respects_operation_claim
--      whatsapp_scheduled_drop_resting_on_account_delete
--      youtube_upload_terminalize_account_sessions
--    Record the list; the new trigger must land AFTER the connector-admin one.
select tgname from pg_trigger
 where tgrelid = 'public.social_accounts'::regclass
   and not tgisinternal and (tgtype & 2) = 2 and (tgtype & 8) = 8
 order by tgname;

-- 4. The helpers the functions call: expected one row each. workspace_role must
--    take (workspace uuid, user uuid) in that order and return text.
select p.oid::regprocedure, pg_get_function_result(p.oid)
  from pg_proc p
 where p.oid in (to_regprocedure('public.workspace_role(uuid, uuid)'),
                 to_regprocedure('auth.role()'));

-- 5. The apply role is a superuser: expected true.
select rolsuper from pg_roles where rolname = 'supabase_admin';

-- 6. The pairing table exists with the columns the save writes: expected 3 rows.
select column_name from information_schema.columns
 where table_schema = 'public' and table_name = 'whatsapp_evolution_instances'
   and column_name in ('social_account_id', 'last_qr', 'last_connection_state');

-- 7. Baseline counts, recorded for the post-apply comparison.
select connection_mode, is_active, count(*) from public.social_accounts
 where platform = 'whatsapp' group by 1, 2 order by 1, 2;

-- 8. Pairing rows on an account that is not a Direct QR account (the G6
--    leftovers). Expected 0. A non-zero answer does NOT block the apply;
--    record the ids, because the new delete path confirms a logout for them.
select count(*) from public.whatsapp_evolution_instances i
  join public.social_accounts a on a.id = i.social_account_id
 where a.connection_mode is distinct from 'evolution_qr';
```

Two more checks that are not blocking but worth reading:

```sql
-- 9. No long transaction holds social_accounts. The apply takes a table lock
--    on it and waits at most 5 s: expected 0 rows.
select a.pid, a.state, a.xact_start
  from pg_locks l join pg_stat_activity a on a.pid = l.pid
 where l.relation = 'public.social_accounts'::regclass
   and a.xact_start < now() - interval '30 seconds';

-- 10. Postgres major equals the CI image (17).
show server_version;
```

## The apply

From the approved head, on the Contabo host, as `supabase_admin`. The file is read from a git ref, never from a working tree: `/root/postora-runtime` is usually dirty and behind, and a file copied out of it is not the file that was approved.

```bash
# the PR head that the owner approved (the merge to main happens AFTER this apply)
git -C /root/postora-runtime fetch origin <approved-sha>
git -C /root/postora-runtime show <approved-sha>:supabase/migrations/20261130120000_whatsapp_account_operation_claim.sql \
  > /tmp/20261130120000_whatsapp_account_operation_claim.sql

# if the file is already merged, origin/main:<path> is the same file; the
# SHA-256 below must be the one in the approval receipt either way
sha256sum /tmp/20261130120000_whatsapp_account_operation_claim.sql

psql "$PRODUCTION_URL" -v ON_ERROR_STOP=1 \
  -f /tmp/20261130120000_whatsapp_account_operation_claim.sql
```

`ON_ERROR_STOP=1` matters: without it psql reports the error and keeps going, so a failed migration can end with a `COMMIT` after a failed statement. The migration is one transaction, so a failed apply leaves nothing behind.

The apply aborts by itself, with a message of its own, if the trigger's owner could not read the claims table without RLS, and if the two live triggers of `20261129120000` are missing. An aborted apply is recoverable; a trigger that lets every delete through is not.

## Post-apply verification (read-only, catalog only)

No writes, no fixtures, no test rows. The claim table must be empty: nothing calls the new functions yet.

```sql
-- 1. The objects exist: one table, five functions, one trigger.
select to_regclass('public.whatsapp_account_operation_claims');
select proname, prosecdef, proconfig from pg_proc
 where pronamespace = 'public'::regnamespace
   and proname in ('acquire_whatsapp_account_operation_claim',
                   'release_whatsapp_account_operation_claim',
                   'save_whatsapp_pairing_with_claim',
                   'delete_whatsapp_account_with_claim',
                   'social_accounts_whatsapp_delete_respects_operation_claim');
select tgname, tgenabled, pg_get_triggerdef(oid) from pg_trigger
 where tgrelid = 'public.social_accounts'::regclass
   and tgname = 'social_accounts_whatsapp_delete_respects_operation_claim';

-- 2. The two live triggers are byte-identical to the pre-flight md5 values.
select t.tgname, t.tgenabled, md5(p.prosrc) as body_md5
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
 where t.tgrelid = 'public.social_accounts'::regclass
   and t.tgname in ('social_accounts_whatsapp_delete_requires_connector_admin',
                    'social_accounts_whatsapp_scope_client_guard');

-- 3. The new trigger lands AFTER the connector-admin one in the firing order.
select tgname from pg_trigger
 where tgrelid = 'public.social_accounts'::regclass
   and not tgisinternal and (tgtype & 2) = 2 and (tgtype & 8) = 8
 order by tgname;

-- 4. The claim table is empty: expected 0.
select count(*) from public.whatsapp_account_operation_claims;

-- 5. The grant surface, sampled: no role may read the table, and only
--    service_role may execute the acquire RPC. The apply itself asserts the
--    rest (all five functions, the trigger function); this query is a drift
--    sample, not a full proof.
select has_table_privilege('anon', 'public.whatsapp_account_operation_claims', 'SELECT') as anon_read,
       has_table_privilege('authenticated', 'public.whatsapp_account_operation_claims', 'SELECT') as auth_read,
       has_table_privilege('service_role', 'public.whatsapp_account_operation_claims', 'SELECT') as svc_read,
       has_function_privilege('service_role', 'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)', 'EXECUTE') as svc_acquire,
       has_function_privilege('authenticated', 'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)', 'EXECUTE') as auth_acquire;

-- 6. The WhatsApp row counts are unchanged (compare with pre-flight check 7).
select connection_mode, is_active, count(*) from public.social_accounts
 where platform = 'whatsapp' group by 1, 2 order by 1, 2;
```

## Rollback

**Revert PR-B first and wait for the edge sync, then run the SQL rollback.** Never the SQL first: the edge code of PR-B calls RPCs that the rollback removes, and every reconnect and delete would fail with 500.

```bash
psql "$PRODUCTION_URL" -v ON_ERROR_STOP=1 \
  -f docs/runbooks/sql/20261130120000_whatsapp_account_operation_claim_rollback.sql
```

The rollback is one transaction: it drops the new trigger, the five functions and the claim table. It changes no row of any other table and leaves the two live triggers of `20261129120000` exactly as they were. The claim table holds only claims of at most 300 s, so no data is lost.

Re-apply after a rollback is the same apply, with the same pre-flight. The forward file is **not** re-runnable on its own: it creates the claim table, and a second apply would stop with "relation already exists". The rollback removes the table, so the pair (rollback, then apply) is what makes a second apply possible. Check 1 then answers "the objects are absent" again, which is the expected answer for a fresh apply.

## Behaviour worth knowing

- **An acquire waits for the account row lock.** The RPCs carry no `lock_timeout` of their own: they wait as long as the caller's statement timeout allows, because skipping the lock is exactly what the claim exists to prevent. Two operations on the same number therefore serialise instead of interleaving.
- **A browser cascade can fail with `55P03`.** Deleting a workspace or a `social_profiles` row that holds a WhatsApp number with a live claim is refused by the new trigger, because a browser-initiated cascade carries the `authenticated` role. The refusal lasts at most the TTL of the claim (at most 180 s) and the retry succeeds. The exemption of the older trigger for a deleted workspace is deliberately not copied: an in-flight operation on the row is exactly what the claim protects.
- **The claim expires on its own.** A request that dies without releasing its claim blocks the account for at most the TTL the caller asked for (180 s for the long operations, 60 s for the short ones). No sweeper runs and none is needed: the next acquire takes the expired claim over, and a stale claim row goes with its account.
- **`service_role` cannot read the claim table.** A live `claim_token` is readable by nobody but the holder that was given it. The four RPCs are the only interface.
- **The permanent delete now checks the permission rule in SQL.** `delete_whatsapp_account_with_claim` repeats the rule of `20261129120000` (the connector, holding owner or admin in the row's workspace) instead of trusting the edge code to have checked it. It is stricter than the code it replaces, not looser, and a foreign-key violation (`23503`) is raised to the caller rather than swallowed.
- **PR-C ships in the same release window as PR-B.** The answer `qr_refresh_skipped` makes an old scanner restart its countdown over a dead code, so the UI strings must land with the edge code, not later.
