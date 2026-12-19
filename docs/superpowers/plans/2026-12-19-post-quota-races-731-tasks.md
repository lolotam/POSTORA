# Tasks — post-quota concurrency and stale-claim hardening (PR 1.1, #731)

Ordered task list for the Heavy workflow. Spec: [specification](../../specs/2026-12-19-post-quota-races-731.md). Plan: [implementation plan](2026-12-19-post-quota-races-731.md). Branch `fix/post-quota-races-731`.

Status legend: [x] done in the branch, [~] pending orchestrator/reviewer/implementer action.

## Phase 1 — prepare

- [x] **T001 Rebase and migration slot.** Rebase `fix/post-quota-races-731` on current `origin/main` (`14dbd766` after #756), keep unrelated graphify artifacts uncommitted; confirm `20261219185000_post_quota_reservation_races_731.sql` remains newer than the newest migration on main and open PRs (UTC minute 50).
  - Verify: `git rebase origin/main`, `git diff --check origin/main...HEAD`.
- [x] **T002 Orchestrator spec/plan/tasks.** Author this spec, plan and task list (Spec Kit flow; `.specify/` scaffolding absent and recorded as a gap).

## Phase 2 — implementation (rebased commit `3fbe2c82`)

- [x] **T003 Counters fresh snapshot.** `post_quota_usage` and `post_tiktok_daily_usage` become `VOLATILE` and read timezone with `SELECT ... INTO`; `post_quota_next_local_midnight` stays `STABLE`; arithmetic unchanged.
- [x] **T004 Reservation admission.** Timezone-independent lock prefilter (reads no setting), 3-attempt lock loop, `POST_QUOTA_LOCK_UNAVAILABLE` (40001) on failure, post-lock rule and plan reads, bucket computed once, write quota row only on enforced growth.
- [x] **T005 Retry admission.** Superset lock only in reservation mode with non-empty candidates; post-lock additions; enforced block needs reservation + cap enabled + non-empty additions.
- [x] **T006 Claim hardening.** Settings read after `not_found` exit; any passed expectation enforced atomically in SQL; request stamp precedence matching `snapshotMatchesExpectation`; no-expectation legacy fallback only.
- [x] **T007 Race suite strictness.** Cases B1–B5, D1–D5, E and F assert strictly; waiter proves blocker via `pg_blocking_pids`; new E (cap disabled while retry waits) and F (timezone moves while blocked).
- [x] **T008 Unit suite block R.** `supabase/tests/post_quota_reservation.sql`: catalog assertions, neutral edits (caption edit, pure release, original retry, backfill row) neither lock nor write quota row, non-strict claim behaviour.
- [x] **T009 Documentation.** Amendment log appended to `docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md`; migration header documents scope and non-goals.

## Phase 3 — verification

- [x] **T010 db-harness.** `scripts/db-harness.sh` on isolated CI-matching PostgreSQL: baseline + 240 newer migrations + 142 baseline suites + 1 isolated suite passed (exit 0, logged).
- [x] **T011 Repeat race runs.** `post_quota_reservation_races.sql` passed 5 consecutive runs after the fix (before fix: over-admission 3/3 when rule changed, 0/20 fixed-limit sanity).
- [x] **T012 Tier guard skills.** OpenCode GLM 5.3 Flash High ran `clean-code-guard`, `test-guard` and `waleed-security-reviewer` on the round 1 fixes and reported no blocker.

## Phase 4 — independent review and triage

- [x] **T013 Neon High review (round 1 of 3).** Antigravity `gemini-4-neon` (high effort) ran `waleed_general_reviewer` on `7440db9a...5481f92b`: verdict FINDINGS / BLOCK — GR-001 (P1), GR-002 (P2 security/code), GR-003 (P2 docs). Runtime SQL suites were skipped by the reviewer (no psql in its shell); static checks passed.
- [x] **T014 Orchestrator triage (round 1).** All three findings checked against the files; see the review log below.
- [x] **T015 Implementer fixes (round 1).** OpenCode GLM 5.3 Flash High addressed GR-001, GR-002 and GR-003.3 in `2ddec582`. See verification below.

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
| GR-003 | P2 docs | **Accepted P2 (3 of 4 items); item 4 obsolete** | (1) Plan retry contract said "exit early" — corrected to actual control flow (lock skipped, additions still computed and recorded per NF-004). (2) Plan/spec said all five rule inputs re-read in one statement — corrected: mode/cap/zone/admin in one `SELECT`, plan limits in a second. (3) Race test header names B2/D2 instead of B5/D5 — corrected in `2ddec582`. (4) `#current-workflow` anchor was missing on base `7440db9a`; #756 merged it as `14dbd766`, branch rebased and the anchor now resolves — no code change needed. |

### Round 1 verification on `2ddec582` (base `14dbd766`)

- GR-001 — Cases E and E5 now check a full bucket on the retry's current UTC day. Disabling the cap permits one addition. Enabling it with a limit of one produces a logged refusal and zero additions. Isolated negative controls with stale cap reads failed at E1 and E5d.
- GR-002 — Both lock prefilters match the old row by owner and ID. Before the fix the destination admitted two posts with a limit of one. R38–R42 verify the typed refusal and unchanged ownership.
- GR-003 — The plan and spec were corrected in `afd488d9`. The race header now lists B5, D5 and E5.
- The database harness passed 240 newer migrations, 142 baseline suites and one isolated suite. The implementer repeated the race suite five times. The orchestrator independently repeated it once, compared privileges with the baseline (unchanged) and ran 88 Deno and 58 Vitest tests successfully.
- Orchestrator P2 (confirmed) — `supabase/tests/post_quota_reservation_races.sql:979–985` at `2ddec582` uses transaction-stable `now()` inside the midnight wait loop. A run starting in the last 30 seconds UTC should resume after midnight. With the clock offset to 50 ms before midnight, the loop reached the 300 ms statement timeout. A bounded wait and a near-midnight regression check were assigned to GLM.
- GLM fixed the P2 in `306a0535` with one bounded sleep. Under a three-second timeout, the orchestrator simulated 50 ms before midnight and verified completion in 2.055 seconds. The simulated noon case completed in under 1 ms. GLM ran the full race suite three times and the orchestrator ran it twice. All five runs passed and the privilege comparison remained unchanged.
