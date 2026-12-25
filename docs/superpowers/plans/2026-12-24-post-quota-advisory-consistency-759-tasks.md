# Tasks — consistent post-quota advisory hints (#759)

24 December 2026 · Heavy · US2 · **Option B (body-only inlining)** · [Specification](../../specs/2026-12-24-post-quota-advisory-consistency-759.md) · [Implementation plan](2026-12-24-post-quota-advisory-consistency-759.md)

`[x]` complete with evidence · `[ ]` pending · `[!]` blocked by prerequisite or owner approval.

## T230 — Specification, plan, and independent Heavy challenge
- [x] Classify Heavy, confirm base `origin/main` `9fdb0c7a`, reserve `20261224135000_post_quota_advisory_consistency_759.sql` (no `20261224*` collision on `origin/main` or remote heads).
- [x] Draft full Heavy spec/plan/tasks with `Astra 6.3 High` (initial Option A proposal).
- [x] Run independent Heavy plan challenge with `Neon High` (substituting for unavailable `Fable 5.2 Medium`; gap recorded per `docs/delivery-pipeline.md`).
- [x] Verdict: **`APPROVE_OPTION_B`**. Resolve all findings `F1`–`F7` in committed docs:
  - `F1` (P1): Switch from Option A (2 new `SECURITY DEFINER` helpers) to Option B (body-only inlining, `0` new functions, `0` `types.ts`/`post_quota_down.sql`/`object_inventory.sql` edits, compatible with `forward-migration-release.sh`).
  - `F2` (P1): Cases D & F open Session A `BEGIN;` and read `T_ref := now()` before deriving `D`/`M`/`E` and seeding via `publish_requested_at` (Rule 2).
  - `F3` (P1): Distinct advisory lock key (`101`–`108`) and explicit `COMMIT`/`ROLLBACK` per barrier case to eliminate `pg_advisory_xact_lock` re-entrancy.
  - `F4` (P2): Alias `post_tiktok_retry_additions ra` (not `a`) in `post_quota_check_service`; `local_month_next` + `CASE WHEN b.uid IS NULL THEN 0 ELSE (...) END` in `admin_post_quota_usage`.
  - `F5` (P2): Document and assert `can_create_post(uuid)` remains `VOLATILE` (`prosecdef = false`).
  - `F6` (P2): Rebase `#759` onto merged PR `#780` (`R4-1` fix), populate 9-function manifest from CI catalog hashes + real `admin_post_quota_usage` ACL, and verify against `forward-migration-release.sh` before merge.
  - `F7` (P3): Explicit `SET TIME ZONE 'UTC'` on controller, Session A, and Session B.
- [x] Disclose absence of a separate Dokploy staging environment (`production` only).

## T231 — Independent RED regression tests
**Owner:** `Gemini Helium Medium` (separate test-author session; Constitution Principle III).
- [x] Create `supabase/tests/post_quota_advisory_consistency.sql` covering Cases A–I with `F2`/`F3`/`F5`/`F7` and aggregated RED diagnostics (plus `#790` hardening in `236c3f3a` and Case I 9-function digest loop in `536295e5`).
- [x] Register suite in `scripts/db-harness.sh` (after `post_quota_reservation_races.sql`, before `post_quota_down.sql`).
- [x] Document suite in `supabase/tests/README.md`.
- [x] Run `bash -n scripts/db-harness.sh` and `git diff --check origin/main...HEAD`; commit test files only (note: no local Postgres/Docker; CI `Postgres baseline plus delta` provides authoritative RED/GREEN execution).

## T232 — Production implementation (Option B)
**Owner:** `GLM 5.3 Flash High` (production migration only; test defects routed back to T231 author).
- [x] Recheck `20261224135000` uniqueness before writing migration.
- [x] Author `supabase/migrations/20261224135000_post_quota_advisory_consistency_759.sql`: `SET lock_timeout = '3s';`, body-only `CREATE OR REPLACE FUNCTION` for `public.post_quota_check_service(uuid, timestamptz, uuid)` and `public.admin_post_quota_usage(uuid[])` (`F4` guards), `NOTIFY pgrst, 'reload schema';`, no block comments outside bodies, no trailing comments on attribute lines (SHA-256 `3ae7d57abeb57e4fb66e8280a896e45a2103f1be56e606f2f0bcadeaaff7b09c`).
- [x] Preserve `post_quota_check_self`, `post_quota_status`, `post_quota_usage` (`ab80865a3772262edd5692773cb07679`), `post_tiktok_daily_usage` (`826ae6cbcef301ea6e733b57645eb4ee`), admission/claim functions, `can_create_post`, `types.ts`, `post_quota_down.sql`, and `object_inventory.sql` untouched.
- [x] Open PR (`#789`) and collect CI `Postgres baseline plus delta` GREEN evidence (`159763737780` on `536295e5`, including 5th consecutive green `post_quota_reservation_races.sql`).

## T233 — Post-`#780` manifest, shared review, and merge readiness (`F6`)
- [x] Depends on PR `#780` (`R4-1` fix) merging to `main` (merged at `38a28ff2812fc4e4d6d1f99377475aea57a9e688`).
- [x] Rebase `#759` onto updated `origin/main` (including merged `#780`).
- [x] Populate `scripts/deploy/manifests/20261224135000_post_quota_advisory_consistency_759.manifest` (`7 keep` + `2 change`, including `#760`'s final `after` hashes and `admin_post_quota_usage`'s real ACL).
- [x] Verify migration + manifest pass `forward-migration-release.sh` class check, manifest parser, and Suite-T-equivalent validation (`521/521 pass`, `0 fail`; manifest SHA-256 `9648cf9d57e9f12fc38efe9601bc9e8cf4f18447c5bc6ae630699f10dc0f25f4`; Suite T tests `87581a7e`; helper fix `284f748a` SHA-256 `6c91f6439ab189ba8a6105fd21c7eb019b563eafc4ff0e4a4a96b6749f571245` allowing combined `pg_get_functiondef()` flag lines such as `STABLE SECURITY DEFINER`).
- [ ] Complete shared `Neon High` + `Astra 6.3 High` (A2 Codex-limit exception) review round(s) (max 3), resolve P0/P1, file linked issues for deferred P2/P3.
- [ ] Present ready-to-merge report; **do NOT merge without owner's explicit approval** under active `/goal`.

## T234 — Approved production apply and closure
- [!] Blocked on verified `#760` production apply and separate owner approval cards.
- [ ] Run `preflight`, `backup`, and isolated `template0` `--network none` `rehearsal` + `rollback-rehearsal` after owner preparation card.
- [ ] Run `apply`, `verify`, and `watch 30` after separate owner apply card; verify unchanged rollout flags; close `#759`.
