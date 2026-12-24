# Consistent post-quota advisory hints during timezone saves (#759)

24 December 2026 · Heavy · US2 of the [publish stabilization track](2026-12-23-publish-stabilization-track.md) · Issue [#759](https://github.com/lolotam/POSTORA/issues/759) · [Implementation plan](../superpowers/plans/2026-12-24-post-quota-advisory-consistency-759.md) · [Task list](../superpowers/plans/2026-12-24-post-quota-advisory-consistency-759-tasks.md)

**Status:** Design approved (**Option B — body-only inlining**) after independent Heavy plan challenge (`Neon High`, substituting for unavailable `Fable 5.2 Medium`).

**Reference base:** `origin/main` at `9fdb0c7ac6f083706b8ddd8d9084887bac421b96`. The database implementation of #760 (`20261223235000_post_quota_lock_refusal_760.sql`) was inspected from local branch `fix/post-quota-lock-refusal-db-760` (`9309bcfe`), not assumed merged or applied.

**Reserved migration:** `supabase/migrations/20261224135000_post_quota_advisory_consistency_759.sql` (rechecked before implementation and before merge; no `20261224*` prefix exists on `origin/main` or active remote heads).

**Pre-production environment disclosure:** No separate Dokploy staging environment exists for Postora (`production` only). Pre-production validation relies on the CI `Postgres baseline plus delta` harness (`supabase/postgres:17.6.1.158`) plus an isolated `--network none` restore rehearsal before any owner-approved production application.

## 1. Purpose

A quota hint must describe one coherent MVCC snapshot of the database. A timezone save (or row insert) committed during an advisory quota read must not cause the response to combine a bucket calculated in one timezone with reservations counted in another.

This applies to the owner, service, and administrator read paths, including TikTok daily usage. It does not change the authoritative admission decision made when a post is written.

The unit is **Heavy** because it modifies database functions that report subscription-limit usage, includes privileged `SECURITY DEFINER` operations across tenant boundaries, and must preserve the concurrency and ACL guarantees of #731 and #760.

## 2. Actors and contracts

| Actor | Entry point | Existing contract |
| --- | --- | --- |
| Owner | `public.post_quota_status(timestamptz, uuid)` | Browser-facing hint about the authenticated owner. Both arguments default to `NULL`. Delegates to `post_quota_check_self`. |
| Owner | `public.post_quota_check_self(timestamptz, uuid)` | Resolves `auth.uid()`, checks ownership of `p_exclude_post_id`, and delegates to `post_quota_check_service`. |
| Service | `public.post_quota_check_service(uuid, timestamptz, uuid)` | Privileged hint about the specified user (`service_role` only). |
| Administrator | `public.admin_post_quota_usage(uuid[])` | Returns current reservation usage of each listed user after `has_role(auth.uid(), 'admin'::public.app_role)`. |
| Compatibility | `public.can_create_post(uuid)` | `VOLATILE` `SECURITY INVOKER` wrapper (`20261209100000_post_quota_reservation_schema.sql:2995-3020`). Gains internal per-call consistency automatically via `post_quota_check_service`/`post_quota_check_self`; remains `VOLATILE`, unchanged (`F5`). |
| Admission (protected) | `public.posts_admit_reservations()`, `public.post_admit_retry_targets(uuid, uuid, uuid[])`, `public.post_quota_usage(uuid, date, text, uuid)`, `public.post_tiktok_daily_usage(uuid, uuid, date, uuid)` | Authoritative admission under locks. **Not modified by #759.** |

Browser consumers live in `src/features/post-quota/infrastructure/postQuotaGateway.ts:46,74`. No caller migration and no TypeScript changes are required.

## 3. Verified root cause

In `20261209100000_post_quota_reservation_schema.sql:935-1228`, all four advisory RPCs are `STABLE`. In `20261219185000_post_quota_reservation_races_731.sql:95-214`, `post_quota_usage` and `post_tiktok_daily_usage` were correctly made `VOLATILE` so admission triggers re-read fresh committed state after waiting for the quota row lock.

Because `VOLATILE` functions push a fresh SPI transaction snapshot (`readonly_func = false`) on every statement inside them:

- `post_quota_check_service` computes `v_tz`, `v_day`, `v_month`, `resets_at`, and `timezone_source` under the caller's advisory snapshot `S0`, then calls `VOLATILE` `post_quota_usage` and `post_tiktok_daily_usage`, which read `preferred_timezone` and count `posts` / `post_tiktok_retry_additions` under a newer snapshot `S1`.
- `admin_post_quota_usage` computes `local_day` and `local_month` from `post_quota_timezone(u.uid)` under `S0`, then calls `VOLATILE` `post_quota_usage`, which re-reads `preferred_timezone` and counts rows under `S1`.
- All other callees (`post_quota_mode`, `post_tiktok_daily_cap_setting`, `post_quota_timezone`, `post_quota_usage_creation_date`, `post_quota_next_local_midnight`, `effective_user_quotas`, `has_role`) are already `STABLE`.

When a timezone save (e.g. `UTC` → `Asia/Kuwait` at `2027-01-31 22:30+00`) or a new post/retry commits mid-statement, the advisory RPC mixes buckets from `S0` with counts from `S1`.

## 4. Invariants

- **I1 (One advisory snapshot):** Every field in a single advisory response (`timezone`, `timezone_source`, `day`, `month`, `resets_at`, `daily.used`, `monthly.used`, `allowed`, `scope`, `tiktok[].used`) is evaluated from the single active snapshot `S0`.
- **I2 (Fresh admission remains authoritative):** `post_quota_usage` (`ab80865a3772262edd5692773cb07679`) and `post_tiktok_daily_usage` (`826ae6cbcef301ea6e733b57645eb4ee`) stay `VOLATILE` and definition-identical to post-`#731`. Admission triggers and claim RPCs are untouched.
- **I3 (Calendar semantics):** Preserve coarse `±15 hours` UTC bounds plus exact local-day comparison and naive local-month comparison (`date_trunc('month', ts AT TIME ZONE v_tz) = date_trunc('month', p_day::timestamp)`).
- **I4 (Creation-date semantics):** Plan counts in `creation_date` mode keep `post_quota_usage_creation_date`; TikTok hints still evaluate against the response's snapshot timezone `v_tz`.
- **I5 (Administrator semantics):** Preserve `has_role(auth.uid(), 'admin'::public.app_role)` check, reservation-only counting even in `creation_date` mode, ordering (`ORDER BY b.uid`), duplicates, `NULL` elements, empty arrays, and JSON shape.
- **I6 (Tenant isolation):** Structural `user_id` scoping on every inlined `posts` and `post_tiktok_retry_additions` count; no `EXECUTE` widening; no failed read disguised as zero.
- **I7 (Privilege preservation):** Zero new functions (`0` new `SECURITY DEFINER` attack surface), zero ACL/owner DDL, unchanged `owner = supabase_admin`, `prosecdef = true`, `SET search_path = public, pg_temp`, and exact pre-migration ACLs.
- **I8 (Rollout preservation):** `post_quota_rollout = {"mode": "creation_date", "public_guard": false}` and `tiktok_daily_post_cap = {"limit": 10, "enabled": false}` remain untouched.
- **I9 (Compatibility & release class):** Pure function-body-only migration (`SET lock_timeout = '3s';`, two `CREATE OR REPLACE FUNCTION`, `NOTIFY pgrst, 'reload schema';`), 100% compatible with `scripts/deploy/forward-migration-release.sh` via a 9-function manifest. Zero changes to `src/integrations/supabase/types.ts`, `supabase/manual-sql/20261209123000_post_quota_down.sql`, `supabase/tests/post_quota_down.sql`, or `supabase/manual-sql/20261209125000_post_quota_object_inventory.sql`.

## 5. Non-goals

- No rollout activation (`US4` / PR 3a and `US6` / PR 3b stay on HOLD).
- No override cleanup (`US5`) and no Edge lock-refusal work (draft `PR #777`).
- No new helper functions, no `GRANT`/`REVOKE`/`ALTER FUNCTION`, no schema or index changes.
- No changes to #731 or #760 migrations, manifests, or admission test expectations.
- No production apply without verified #760 apply, fresh backup, isolated rehearsal, and separate owner approval card.

## 6. Acceptance criteria

| ID | Acceptance |
| --- | --- |
| **S1** | In the fixed `2027-01-31 22:30+00` reproduction (`UTC` → `Asia/Kuwait`), `post_quota_check_service` retains UTC day/month/resets and counts of `2` during the barrier, then reports Kuwait day/month/resets and counts of `2` in the next statement. |
| **S2** | `post_quota_check_self` and `post_quota_status` independently pass the same barrier interleaving as `authenticated`, preserving argument defaults, ownership checks (`42501`), and response contracts. |
| **S3** | `admin_post_quota_usage` independently passes a clock-anchored (`T_ref`) barrier interleaving for current-day and current-month fixtures (handling `D = E`) plus an unaffected control user, preserving admin `42501`, `NULL`/empty/duplicate/`NULL`-element arrays, ordering, and `creation_date`-mode behavior. |
| **S4** | TikTok hints count original reservations (`tiktok_reserved_account_ids`) and retry additions (`post_tiktok_retry_additions.reserved_at`) from `S0`, preserving exclusion, inactive-account, foreign-account, and failed-post rules. |
| **S5** | Creation-date mode preserves `creation_date` plan counts while TikTok hints remain consistent with the snapshot timezone under a concurrent timezone save. |
| **S6** | All 4 existing advisory RPCs remain `STABLE`, `SECURITY DEFINER`, owned by `supabase_admin`, with unchanged identities, `search_path`, and ACLs; `can_create_post(uuid)` remains `VOLATILE`, `SECURITY INVOKER`; zero new helper functions are created (`post_quota_usage_snapshot` and `post_tiktok_daily_usage_snapshot` absent). |
| **S7** | `post_quota_usage` and `post_tiktok_daily_usage` remain `VOLATILE` and definition-identical to post-`#731` hashes. Admission functions, lock protection, #760 `PT409` behavior, and strict last-slot races remain intact. |
| **S8** | `post_quota_reservation.sql`, `post_quota_advisory_consistency.sql` (with pre-fix RED proof), `post_quota_down.sql`, five consecutive `post_quota_reservation_races.sql` runs, full `scripts/db-harness.sh`, and applicable CI checks pass on the final revision. |
| **S9** | One forward migration (`20261224135000_post_quota_advisory_consistency_759.sql`) passes `forward-migration-release.sh` class check with its 9-function manifest finalized after rebasing onto merged PR `#780`. |
| **S10** | Rollout flags remain unchanged. Merge does not authorize production application; production apply follows verified #760 apply, fresh backup, isolated `template0` rehearsal, and a separate owner approval card. PR 3a and PR 3b stay on HOLD. |

## 7. Definition of completion

Code delivery requires S1–S9 and S10 safeguards with recorded CI and shared review evidence (max 3 rounds). Production completion requires the separately approved apply, catalog/settings verification, watch evidence, and issue closure.
