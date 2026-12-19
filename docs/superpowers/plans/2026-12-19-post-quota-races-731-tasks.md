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

- [~] **T013 Neon High review.** Antigravity `gemini-4-neon` (high effort) runs `waleed_general_reviewer` on the full diff against `origin/main`, returns evidence, impact, coverage and skipped checks. At most 3 pre-PR rounds.
- [~] **T014 Orchestrator triage.** Verify every finding against the diff, record source/file/line/trigger/expected/observed and assign P0/P1/P2 or reject with counterevidence.
- [~] **T015 Implementer fixes.** Send accepted defects only to GLM 5.3 Flash High with evidence and a regression check per defect; verify resulting diff and targeted tests; rerun harness. **Blocked until OpenCode/GLM is available or Waleed approves a different implementer.**

## Phase 5 — delivery

- [~] **T016 Push branch and open PR.** Rebase on `origin/main` first, push `fix/post-quota-races-731`, open a PR linking #731 with tier Heavy, base SHA, review summaries, round counts and test results.
- [~] **T017 CI and Codex bot rounds.** Max 3 Codex bot rounds (tracked separately from Neon rounds; no reset on push/rebase/rerun); triage CodeRabbit/MergePilot the same way.
- [~] **T018 Merge gate.** Heavy merge card from Waleed, green CI on exact final SHA, migration version recheck, unresolved P0/P1 block merge. Applying to production remains a separate approval with `pg_dump -Fc` snapshot; PR 3a/3b stay on HOLD.
