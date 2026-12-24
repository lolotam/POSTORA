# Implementation plan — consistent post-quota advisory hints (#759)

24 December 2026 · Heavy · **Option B (body-only inlining)** · [Specification](../../specs/2026-12-24-post-quota-advisory-consistency-759.md) · [Task list](2026-12-24-post-quota-advisory-consistency-759-tasks.md)

## 1. Technical context and release sequence

Advisory reads need **statement snapshot consistency** (`STABLE`). Authoritative admission needs **fresh committed state after lock wait** (`VOLATILE`). These requirements stay cleanly separated without introducing new functions.

Production release order (track decision D3):
1. `#731` (`20261219185000_post_quota_reservation_races_731.sql`) — **applied and closed** (`2026-12-24`).
2. `#760` (`20261223235000_post_quota_lock_refusal_760.sql`, PR `#780`) — pending `R4-1` resolution, merge, Card C, and Card D apply.
3. `#759` (`20261224135000_post_quota_advisory_consistency_759.sql`) — applies strictly after verified `#760` apply using `scripts/deploy/forward-migration-release.sh`.
4. `PR 3a` (`US4`) and `PR 3b` (`US6`) — **on HOLD**; out of scope.

No separate Dokploy staging environment exists. Pre-production validation uses CI `Postgres baseline plus delta` (`supabase/postgres:17.6.1.158`) plus an isolated `--network none` `template0` restore rehearsal.

## 2. Constitution (`v1.1.0`) and `ARCHITECTURE.md` check

| Rule | Consequence |
| --- | --- |
| Constitution I | Structural `user_id` ownership on every inlined query; zero swallowed errors. |
| Constitution II | Admission, retry, and refusal paths stay untouched; full publishing/quota suites verify non-regression. |
| Constitution III | Independent test author (`Gemini Helium Medium`) owns `supabase/tests/post_quota_advisory_consistency.sql`, `scripts/db-harness.sh`, and `supabase/tests/README.md`, proving behavioral RED before implementation. |
| Constitution IV | Owner communication and approval cards in Arabic with `ask_question` and `(Recommended)` first. |
| Constitution V | No production action, merge, or rollout switch change without explicit owner approval at its gate. |
| `ARCHITECTURE.md` §23 | Zero new/changed function signatures ⇒ zero `src/integrations/supabase/types.ts` edits. |

## 3. Design decision — Option B approved over Option A (`F1`)

An independent Heavy plan challenge (`Neon High`, substituting for unavailable `Fable 5.2 Medium`) returned **`APPROVE_OPTION_B`**, rejecting Astra 6.3 High's initial Option A (two new `SECURITY DEFINER` helpers `post_quota_usage_snapshot` and `post_tiktok_daily_usage_snapshot`).

| Criterion | Option A (rejected) | Option B (approved) |
| --- | --- | --- |
| `forward-migration-release.sh` | Incompatible (`CREATE FUNCTION`, `ALTER`, `REVOKE`, `GRANT`) | **100% compatible** (`SET lock_timeout = '3s';` + 2× `CREATE OR REPLACE FUNCTION` + `NOTIFY pgrst, 'reload schema';`) |
| New `SECURITY DEFINER` surface | +2 privileged functions & grants | **0 new functions**, 0 ACL/owner DDL |
| Rollback | Bespoke `DROP FUNCTION ... RESTRICT` + manual body scan | Standard receipt-verified `functions-before.sql` replay |
| `types.ts` / `post_quota_down.sql` / `object_inventory.sql` | Requires editing all 3 (plus `post_quota_down.sql` test) | **0 edits** to any of them |
| Predicate duplication vs `VOLATILE` counters | Already duplicates predicates (since `#731` counters remain untouched) | Same duplication (inlined inside 2 advisory bodies); parity proven by Case H |
| Index use & SPI overhead | Nested PL/pgSQL black box per row | Exact `±15h` coarse bounds using `idx_posts_user_reservation` & `idx_post_tiktok_retry_additions_account_day` with no nested SPI calls |

### 3.1 Exact SQL rules for `20261224135000_post_quota_advisory_consistency_759.sql`

- Must conform to `docs/superpowers/plans/2026-12-23-forward-migration-helper-contract.md`:
  - Exactly one `SET lock_timeout = '3s';`
  - Exactly two `CREATE OR REPLACE FUNCTION` statements:
    1. `public.post_quota_check_service(uuid, timestamptz, uuid)`
    2. `public.admin_post_quota_usage(uuid[])`
  - Exactly one `NOTIFY pgrst, 'reload schema';` at the end
  - No `/* */` block comments outside function bodies, no trailing inline comments on attribute lines, no `ALTER`/`GRANT`/`REVOKE`/`CREATE FUNCTION`
- **`post_quota_check_service(uuid, timestamptz, uuid)`:**
  - Preserve signature, `STABLE`, `SECURITY DEFINER`, `SET search_path = public, pg_temp`, raw timezone read, `timezone_source`, settings reads, limits, overrides, admin bypass, resets, creation-date branch, null-user response, and JSON contract verbatim from `20261209100000_post_quota_reservation_schema.sql:935-1116`.
  - In `v_mode = 'reservation'`, replace `post_quota_usage(p_user_id, v_day, 'daily', p_exclude_post_id)` and `post_quota_usage(p_user_id, v_month, 'monthly', p_exclude_post_id)` with inline `SELECT count(*)::integer` queries using `v_tz` and the exact `#731` predicates (`20261219185000_post_quota_reservation_races_731.sql:126-157`): `p.user_id = p_user_id`, `p.reservation_at IS NOT NULL`, `p.status IS DISTINCT FROM 'failed'`, `(p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)`, coarse `±15h` UTC bounds, and exact local day / naive local month comparison.
  - In the TikTok `jsonb_agg` block (executed in both modes), replace `post_tiktok_daily_usage(p_user_id, a.id, v_day, p_exclude_post_id)` with the sum of two inline `SELECT count(*)::integer` subqueries matching `#731` lines `191-212` using `v_tz`.
  - **Alias trap guard (`F4`):** `social_accounts` is already aliased `a`; alias `public.post_tiktok_retry_additions` as **`ra`** (never `a`).
- **`admin_post_quota_usage(uuid[])`:**
  - Preserve signature, `STABLE`, `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `has_role(auth.uid(), 'admin'::public.app_role)` check (`42501`), reservation-only semantics (no mode or TikTok setting read), ordering (`ORDER BY b.uid`), duplicates, `NULL` elements, empty arrays, and JSON shape verbatim.
  - Use a real evaluation boundary: `WITH zones AS MATERIALIZED (SELECT u.uid, public.post_quota_timezone(u.uid) AS tz FROM unnest(COALESCE(p_user_ids, ARRAY[]::uuid[])) AS u(uid))`, then `buckets` computing `local_day := (now() AT TIME ZONE z.tz)::date`, `local_month := date_trunc('month', now() AT TIME ZONE z.tz)::date`, and **`local_month_next := (date_trunc('month', now() AT TIME ZONE z.tz) + interval '1 month')::date`** (`F4`).
  - **Null-element guard (`F4`):** Wrap each inlined `posts` count in `CASE WHEN b.uid IS NULL THEN 0 ELSE (SELECT count(*)::integer FROM public.posts p WHERE ...) END` using `b.tz` and exact `#731` daily/monthly predicates.
- **Unchanged functions (catalog controls):** `post_quota_check_self`, `post_quota_status`, `post_quota_usage` (`ab80865a3772262edd5692773cb07679`), `post_tiktok_daily_usage` (`826ae6cbcef301ea6e733b57645eb4ee`), `posts_admit_reservations`, `post_admit_retry_targets`, `claim_post_processing`, and `can_create_post` (`provolatile = 'v'`, `prosecdef = false`, `F5`).

## 4. Implementation inventory

| File | Owner | Change |
| --- | --- | --- |
| `docs/specs/2026-12-24-post-quota-advisory-consistency-759.md` | Manager | Option B specification |
| `docs/superpowers/plans/2026-12-24-post-quota-advisory-consistency-759.md` | Manager | Option B plan |
| `docs/superpowers/plans/2026-12-24-post-quota-advisory-consistency-759-tasks.md` | Manager | Ordered tasks & challenge log |
| `supabase/tests/post_quota_advisory_consistency.sql` | Helium Medium (T231) | Deterministic 2-session `dblink` regression suite (Cases A–I) |
| `scripts/db-harness.sh` | Helium Medium (T231) | Register suite after `post_quota_reservation_races.sql`, before `post_quota_down.sql` |
| `supabase/tests/README.md` | Helium Medium (T231) | Document suite & lifecycle |
| `supabase/migrations/20261224135000_post_quota_advisory_consistency_759.sql` | GLM 5.3 Flash High (T232) | Option B body-only migration |
| `scripts/deploy/manifests/20261224135000_post_quota_advisory_consistency_759.manifest` | T233 (post-`#780` rebase) | 9-function manifest (`7 keep` + `2 change`) carrying `#760`'s final `after` hashes & `admin_post_quota_usage` verified ACL |

No edits to `src/integrations/supabase/types.ts`, `supabase/manual-sql/20261209123000_post_quota_down.sql`, `supabase/tests/post_quota_down.sql`, or `supabase/manual-sql/20261209125000_post_quota_object_inventory.sql`.

## 5. Independent test plan & challenge resolutions (`F2`, `F3`, `F5`, `F7`)

### 5.1 Harness safety & deterministic barrier
- `\set ON_ERROR_STOP on`, disposable guard (`^[a-z][a-z0-9_]*_harness$` + `postora_disposable_harness(:[A-Za-z0-9_-]+)?`), session suite lock `pg_try_advisory_lock(hashtext('post_quota_advisory_consistency_suite'), 1)`.
- Explicit **`SET TIME ZONE 'UTC'`** on controller, Session A, and Session B (`F7`).
- Fixture namespace `f1000000-...` / `f2000000-...` / `f3000000-...`, shared `pg_temp.pqa_cleanup_fixtures()` run both before precheck and at end (disconnecting named `dblink` sessions and restoring `app_settings`).
- Barrier shape: `WITH gate AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), <case_int>) AS held, ...) SELECT public.<rpc>(...) FROM gate g;` with `pg_blocking_pids(v_sess_a_pid)` proving Session B blocks Session A.
- **Re-entrancy guard (`F3`):** Every barrier case uses a **distinct** integer lock key (`101`–`109`) and ends with explicit `COMMIT`/`ROLLBACK` on Session A and Session B before fixture reset or the next case.
- **UTC midnight rollover guard (`F2`):** For Cases D and F, open Session A `BEGIN;` (`READ COMMITTED`, `SET LOCAL TIME ZONE 'UTC'`) and read `T_ref := now()` **first**, derive `D`/`M`/`E` from `T_ref`, seed fixtures using transaction-local `SET LOCAL session_replication_role = 'replica'` pinning (needed because `trg_posts_pin_publish_requested_at` overwrites `publish_requested_at := now()`, preventing Rule 2 from pinning past/future `reservation_at` values) and assert exact `reservation_at`, commit fixtures, then run before/during/after inside that same Session A transaction. Use transaction-local `SET LOCAL session_replication_role = 'replica'` pinning for `2027-01-31 22:30+00` fixtures in Cases A–C and E too.
- **Aggregated RED diagnostics:** Record per-case failures in a `pg_temp` table, print diagnostic `RAISE NOTICE` evidence for every case, execute cleanup, and raise one summary exception at the end if any case failed — so one pre-fix CI run proves genuine RED across all behavioral paths.

### 5.2 Case matrix
- **Case A (S1):** `post_quota_check_service` reservation mode (`UTC` → `Asia/Kuwait`, `2027-01-31 22:30+00`, daily=2, monthly=100).
- **Case B (S2):** `post_quota_check_self` as `authenticated` under barrier (with/without owner `p_exclude_post_id`, foreign exclude `42501`, unauthenticated `42501`).
- **Case C (S2):** `post_quota_status` as `authenticated` under barrier (`p_publish_at`/`p_exclude_post_id` named + default-arg call).
- **Case D (S3):** `admin_post_quota_usage` as `authenticated` admin under barrier (`F2` `T_ref`, affected + control user, `D 22:30 UTC` × 2 + `E 22:30 UTC` × 2, `D = E` safe), non-admin `42501`, `NULL`/empty/duplicate/`NULL`-element arrays, ordering, `creation_date` mode.
- **Case E (S4):** TikTok hints (`service` + `self`) for original reservations and `post_tiktok_retry_additions` under barrier, plus excluded/inactive/foreign/failed controls.
- **Case F (S5):** `creation_date` mode under barrier (`F2` `T_ref`): plan counts keep `creation_date` semantics; TikTok hint stays consistent with snapshot timezone.
- **Case G (S1, S4):** Concurrent row-commit snapshot test (no timezone change; Session A sees `S0` count, next statement sees `S1`).
- **Case H (S4, S5, S7):** Quiescent parity vs `post_quota_usage`/`post_tiktok_daily_usage`, failed/excluded/`NULL reservation_at`, timezone fallback (`NULL`/blank/invalid), extreme offsets (`Pacific/Kiritimati`, `Pacific/Niue`), `NULL p_user_id`.
- **Case I (S6, S7, F1, F5):** Catalog/ACL/volatility/hash assertions for all 4 advisory RPCs, both `VOLATILE` counters (`ab80865a...`, `826ae6cb...`), absence of `post_quota_usage_snapshot`/`post_tiktok_daily_usage_snapshot`, `can_create_post(uuid)` (`provolatile = 'v'`, `prosecdef = false`), and unchanged rollout settings.

## 6. Release, manifest & rollback (`F6`)

1. Rebase `#759` onto merged PR `#780` (`fix/post-quota-lock-refusal-db-760`, after its `R4-1` fix lands).
2. Capture CI catalog hashes for all 9 functions (`claim_post_processing`, `post_admit_retry_targets`, `post_quota_check_self`, `post_quota_check_service`, `post_quota_status`, `post_quota_usage`, `post_tiktok_daily_usage`, `posts_admit_reservations`, `admin_post_quota_usage`) — carrying `#760`'s final `after` hashes as `keep`, `#759`'s two `change` hashes (`post_quota_check_service`, `admin_post_quota_usage`), and `admin_post_quota_usage`'s real verified ACL.
3. Verify the real migration + 9-function manifest pass `scripts/deploy/forward-migration-release.sh` (`parse_manifest_file`, `class_check_migration`, `functions_before_is_valid`, and Suite-T-equivalent checks).
4. After merge and verified `#760` production apply, request owner preparation card (`preflight`, `backup`, isolated `template0` `--network none` `rehearsal` + `rollback-rehearsal`), then separate owner apply card (`apply`, `verify`, `watch 30`). Rollback uses standard receipt-verified `functions-before.sql` replay in one `lock_timeout = '3s'` transaction.

## 7. Review gates & challenge log

- **T230 plan author:** `Astra 6.3 High` (Option A initial draft).
- **T230 independent plan challenge:** `Neon High` (substituting for unavailable `Fable 5.2 Medium`; gap recorded) → **`APPROVE_OPTION_B`**, findings `F1`–`F7` all resolved in this revision.
- **T231 tests:** `Gemini Helium Medium` (independent session, RED proof via CI `Postgres baseline plus delta`).
- **T232 implementation:** `GLM 5.3 Flash High` (production migration only).
- **T233 review:** Shared `Neon High` + `Codex Bot` rounds (max 3), all CI green, 5 consecutive `post_quota_reservation_races.sql` runs, `#759` manifest verified against merged `forward-migration-release.sh`.
- **T234 production apply:** Strictly gated on verified `#760` apply + owner cards.
