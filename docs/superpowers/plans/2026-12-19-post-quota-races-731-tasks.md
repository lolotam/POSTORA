# Tasks — post-quota concurrency and stale-claim hardening (PR 1.1, #731)

Ordered task list for the Heavy workflow. Spec: [specification](../../specs/2026-12-19-post-quota-races-731.md). Plan: [implementation plan](2026-12-19-post-quota-races-731.md). Branch `fix/post-quota-races-731`.

Status legend: [x] done in the branch, [~] pending orchestrator/reviewer/implementer action.

## Phase 1 — prepare

- [x] **T001 Rebase and migration slot.** Rebase `fix/post-quota-races-731` on current `origin/main` (`7440db9a`), keep unrelated graphify artifacts uncommitted; confirm `20261219185000_post_quota_reservation_races_731.sql` remains newer than the newest migration on main and open PRs (UTC minute 50).
  - Verify: `git rebase origin/main`, `git diff --check origin/main...HEAD`.
- [x] **T002 Orchestrator spec/plan/tasks.** Author this spec, plan and task list (Spec Kit flow; `.specify/` scaffolding absent and recorded as a gap).

## Phase 2 — implementation (commit `b01923f4`)

- [x] **T003 Counters fresh snapshot.** `post_quota_usage` and `post_tiktok_daily_usage` become `VOLATILE` and read timezone with `SELECT ... INTO`; `post_quota_next_local_midnight` stays `STABLE`; arithmetic unchanged.
- [x] **T004 Reservation admission.** Timezone-independent lock prefilter (reads no setting), 3-attempt lock loop, `POST_QUOTA_LOCK_UNAVAILABLE` (40001) on failure, single post-lock rule read, bucket computed once, write quota row only on enforced growth.
- [x] **T005 Retry admission.** Superset lock only in reservation mode with non-empty candidates; post-lock additions; enforced block needs reservation + cap enabled + non-empty additions.
- [x] **T006 Claim hardening.** Settings read after `not_found` exit; any passed expectation enforced atomically in SQL; request stamp precedence matching `snapshotMatchesExpectation`; no-expectation legacy fallback only.
- [x] **T007 Race suite strictness.** Cases B1–B5, D1–D5, E and F assert strictly; waiter proves blocker via `pg_blocking_pids`; new E (cap disabled while retry waits) and F (timezone moves while blocked).
- [x] **T008 Unit suite block R.** `supabase/tests/post_quota_reservation.sql`: catalog assertions, neutral edits (caption edit, pure release, original retry, backfill row) neither lock nor write quota row, non-strict claim behaviour.
- [x] **T009 Documentation.** Amendment log appended to `docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md`; migration header documents scope and non-goals.

## Phase 3 — verification

- [x] **T010 db-harness.** `scripts/db-harness.sh` on isolated CI-matching PostgreSQL: baseline + 240 newer migrations + 142 baseline suites + 1 isolated suite passed (exit 0, logged).
- [x] **T011 Repeat race runs.** `post_quota_reservation_races.sql` passed 5 consecutive runs after the fix (before fix: over-admission 3/3 when rule changed, 0/20 fixed-limit sanity).
- [~] **T012 Tier guard skills (implementer).** Run `clean-code-guard`, `test-guard` and `waleed-security-reviewer` on the change; no guard report from the previous implementer is recorded. The assigned implementer (OpenCode GLM 5.3 Flash High) is currently unavailable (provider disabled) — blocker reported.

## Phase 4 — independent review and triage

- [x] **T013 Neon High review (round 1 of 3).** Antigravity `gemini-4-neon` (high effort) ran `waleed_general_reviewer` on `7440db9a...5481f92b`: verdict FINDINGS / BLOCK — GR-001 (P1), GR-002 (P2 security/code), GR-003 (P2 docs). Runtime SQL suites were skipped by the reviewer (no psql in its shell); static checks passed. Report: child thread `thread:delegated-task:command%3Amcp%3Ab6f478a9-698b-45ce-b90f-4835ea1a58d3%3Adelegate-task%3A0fec9fb3-b087-493e-8080-627b97ae5a62`.
- [x] **T014 Orchestrator triage (round 1).** All three findings checked against the files; see the review log below.
- [~] **T015 Implementer fixes (round 1).** Queued for OpenCode GLM 5.3 Flash High: GR-001 (race test Case E same-day bucket, prove it fails on stale-cap, add cap-raised/lowered retry race case), GR-002 (prefilter `o.user_id = n.user_id` in both `NOT EXISTS` blocks + block R regression test `UPDATE posts SET user_id` raises `23514 POST_QUOTA_DAILY_EXCEEDED`), GR-003.3 (race header B5/D5). **Blocked: OpenCode is still `Provider instance is disabled` in T3.**

## Phase 5 — delivery

- [~] **T016 Push branch and open PR.** Rebase on `origin/main` first, push `fix/post-quota-races-731`, open a PR linking #731 with tier Heavy, base SHA, review summaries, round counts and test results.
- [~] **T017 CI and Codex bot rounds.** Max 3 Codex bot rounds (tracked separately from Neon rounds; no reset on push/rebase/rerun); triage CodeRabbit/MergePilot the same way.
- [~] **T018 Merge gate.** Heavy merge card from Waleed, green CI on exact final SHA, migration version recheck, unresolved P0/P1 block merge. Applying to production remains a separate approval with `pg_dump -Fc` snapshot; PR 3a/3b stay on HOLD.

## Review log

### Neon High round 1 — 2026-12-19 (base `7440db9a`, head `5481f92b`)

Reviewer verdict: FINDINGS / BLOCK. Neon round 1 of 3 used.

| ID | Reviewer severity | Orchestrator decision | Evidence / action |
| --- | --- | --- | --- |
| GR-001 | P1 Blocker | **Accepted P1** | `post_quota_reservation_races.sql` Case E holder inserts at `:pqr_target` = tomorrow noon UTC while `post_admit_retry_targets` counts `v_day := (now() AT TIME ZONE v_tz)::date` (today). Today's TikTok count is 0, so a stale pre-lock cap (`enabled=true, limit=1`) still returns `accepted`; Case E cannot catch the bug it targets. Fix: fill today's bucket for the retry's account, assert holder usage today = 1 and that removing the post-lock cap re-read fails Case E with `tiktok_daily_cap`; add companion case where cap is enabled/lowered while a retry waits on a full today bucket → refused, 0 additions. |
| GR-002 | P2 (Security MEDIUM) | **Accepted P2** | Both prefilter `NOT EXISTS` blocks in `posts_admit_reservations` match `o.id = n.id` without `o.user_id = n.user_id`, while the delta queries filter `o.user_id = v_user.user_id`. On privileged `UPDATE posts SET user_id = user_b`, the prefilter matches the old owner's row, sets `v_needs_lock=false` and skips user_b's lock and caps (PR 1 locked without this prefilter, so this is a PR 1.1 regression). Fix: add `user_id uuid` to both `jsonb_to_recordset(v_old)` column lists and `AND o.user_id = n.user_id` in both `WHERE` clauses; add block R test asserting `23514 POST_QUOTA_DAILY_EXCEEDED`. The optional `o2.user_id` predicate in the exemption subqueries is **rejected for this PR** (pre-existing PR 1 exemption behavior, net zero delta; tightening it is a separate behavior decision). |
| GR-003 | P2 docs | **Accepted P2 (3 of 4 items); item 4 obsolete** | (1) Plan retry contract said "exit early" — corrected to actual control flow (lock skipped, additions still computed and recorded per NF-004). (2) Plan/spec said all five rule inputs re-read in one statement — corrected: mode/cap/zone/admin in one `SELECT`, plan limits in a second. (3) Race test header names B2/D2 instead of B5/D5 — queued with GLM test fix. (4) `#current-workflow` anchor was missing on base `7440db9a`; #756 merged it as `14dbd766`, branch rebased and the anchor now resolves — no code change needed. |

Items (1), (2) fixed by the orchestrator in the docs commit after this log. Items GR-001, GR-002 and GR-003.3 remain open until the GLM fix round and a re-run of the harness and repeated race runs.
