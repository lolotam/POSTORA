# Tasks — post-quota concurrency and stale-claim hardening (PR 1.1, #731)

Ordered task list for the Heavy workflow. Spec: [specification](../../specs/2026-12-19-post-quota-races-731.md). Plan: [implementation plan](2026-12-19-post-quota-races-731.md). Branch `fix/post-quota-races-731`.

Status legend: [x] done in the branch, [~] pending orchestrator/reviewer/implementer action.

## Phase 1 — prepare

- [x] **T001 Rebase and migration slot.** Rebase `fix/post-quota-races-731` on `origin/main` (`4e721869` after #754), keep unrelated graphify artifacts uncommitted; confirm `20261219185000_post_quota_reservation_races_731.sql` remains newer than the newest migration on main and open PRs (UTC minute 50).
  - Verify: `git rebase origin/main`, `git diff --check origin/main...HEAD`.
- [x] **T002 Orchestrator spec/plan/tasks.** Author this spec, plan and task list (Spec Kit flow; `.specify/` scaffolding absent and recorded as a gap).

## Phase 2 — implementation

- [x] **T003 Counters fresh snapshot.** `post_quota_usage` and `post_tiktok_daily_usage` become `VOLATILE` and read timezone with `SELECT ... INTO`; `post_quota_next_local_midnight` stays `STABLE`; arithmetic unchanged.
- [x] **T004 Reservation admission.** Timezone-independent lock prefilter (reads no setting), 3-attempt lock loop, `POST_QUOTA_LOCK_UNAVAILABLE` (40001) on failure, post-lock rule and plan reads, bucket computed once, write quota row only on enforced growth.
- [x] **T005 Retry admission.** Superset lock only in reservation mode with non-empty candidates; post-lock additions; enforced block needs reservation + cap enabled + non-empty additions.
- [x] **T006 Claim hardening.** Settings read after `not_found` exit; any passed expectation enforced atomically in SQL; request stamp precedence matching `snapshotMatchesExpectation`; no-expectation legacy fallback only.
- [x] **T007 Race suite strictness.** Cases B1–B5, D1–D5, E, E5 and F assert strictly. The waiter proves its blocker via `pg_blocking_pids`. E and E5 cover disabling and enabling the cap while a retry waits. F covers a timezone change before the lock. G covers a change after admission. L checks bounded waits and M covers rollback during a wait.
- [x] **T008 Unit suite block R.** `supabase/tests/post_quota_reservation.sql`: catalog assertions, neutral edits (caption edit, pure release, original retry, backfill row) neither lock nor write quota row, non-strict claim behaviour, reassignment to an owner whose day is full (R38–R42) and lock failure for admission, retry and multi-owner writes (R43–R56). R57–R61 cover a failed post reopened under another owner.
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

- [x] **T016 Push branch and open PR.** [PR #757](https://github.com/lolotam/POSTORA/pull/757) opened on `dce1a403` against `4e721869` for #731, Heavy with no exceptions.
- [~] **T017 CI and Codex bot rounds.** Max 3 Codex bot rounds (tracked separately from Neon rounds; no reset on push/rebase/rerun); triage CodeRabbit/MergePilot the same way.
- [~] **T018 Merge gate.** Waleed explicitly authorized merge on green for this run. Verify CI on the exact final SHA, migration order and no unresolved P0/P1. Application still requires separate approval and a documented `pg_dump -Fc` snapshot. PR 3a/3b stay on HOLD.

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

### Neon High round 2 of 3 (base `14dbd766`, head `847b7a8a`)

Neon verified the round 1 fixes and blocked delivery on GR2-001. The reviewer ran read-only PostgreSQL probes and inspected the harness and caller logs. It did not run the suites or access production.

| ID | Original severity and confidence | Decision | Trigger and verification |
| --- | --- | --- | --- |
| GR2-001 | P1 blocker, security MEDIUM, confirmed | Accepted P1 | Migration lines 399–410 and 1039–1050 check `FOUND` after the loop. A completed integer loop sets it to true even when all three lock attempts miss. In an isolated transaction, a fixture trigger suppressed the quota insert for one user in reservation mode. Both the post and the retry were accepted with zero quota rows. Both must raise `40001 POST_QUOTA_LOCK_UNAVAILABLE`. This simulates exhausted lock attempts. It does not demonstrate a production incident. |
| GR2-002 | P2, confirmed | Accepted P2 | Race suite lines 120–169 and 1138–1142 leave refusal logs behind. The orchestrator found 12 rows matching E5g between runs. An old row could satisfy the assertion without a new refusal. Verify zero matching logs before and after each run and exactly one during E5. |
| GR2-003.1–3 | Note, confirmed | Accepted P2 | The plan link at line 3 missed a directory level. The race header at line 25 listed four rule transitions but stated three. FR-10 and the original plan amendment at lines 988–989 omitted E5 and R38–R42. Correct the link, case count and test inventory. |
| GR2-003.4 | Note, confirmed | No functional change | The guard at lines 983–990 computes one interval using two wall-clock reads. If midnight falls between them, the day has already changed and the bounded sleep still ends. The guard has no loop and the bucket is computed afterward. |

### Round 2 verification on `cbbc8bca` (base `4e721869`)

- After #754 landed, `git range-diff` showed six unchanged patches. Earlier review entries refer to the commits as reviewed before rebasing.
- GR2-001 — GLM captured the result of each lock attempt inside both loops. The orchestrator repeated the missing-row simulation. Both paths refused after three misses with `POST_QUOTA_LOCK_UNAVAILABLE`. R43–R56 verify SQLSTATE `40001`, the exact message prefix, no partial writes and rollback across two owners. With the old functions, GLM observed the unit suite fail at R43.
- GR2-002 — The isolated race suite checks for zero fixture refusal logs before E5, exactly one during the case and zero after cleanup. The orchestrator reran the unit suite and two consecutive race runs. No fixture log or suppressor trigger remained. Privileges matched the baseline and both rollout settings remained disabled in the harness.
- GR2-003 — The specification link resolves, the test inventory includes E5 and the ownership checks, and the header lists four transitions.
- GLM ran all three Heavy guards and reported no blocker. The database harness passed 240 newer migrations, 142 baseline suites and one isolated suite. Five consecutive race runs and three more after rebase passed. The orchestrator independently verified 88 Deno tests and 58 Vitest tests.

### Neon High round 3 of 3 (base `4e721869`, head `8871d4c1`)

Neon verified the earlier fixes and found no blocker or required code change across the seven files. The orchestrator checked and corrected both documentation notes. Neither changes runtime behaviour.

| ID | Original severity and confidence | Decision and evidence |
| --- | --- | --- |
| GR3-001 | Note, confirmed | Accepted documentation correction. The original plan amendment at line 980 still described `EXIT WHEN FOUND`. Both loops capture `FOUND` inside the loop and exit on `v_locked` (migration lines 415–419 and 1064–1068). |
| GR3-002 | Note, confirmed | Accepted documentation correction. The amendment at line 989 and T008 stopped at R42. Both now include the R43–R56 lock failure tests in `post_quota_reservation.sql`. |

### PR #757 — Codex bot round 1 of 3 and CodeRabbit triage on `dce1a403`

All 17 checks passed on the opening head. Codex code and security reviews completed without posted findings. CodeRabbit posted six findings. Priorities below reflect independent verification in the isolated harness or direct code inspection. Line numbers refer to the reviewed head.

| Finding | Original severity | Priority and evidence |
| --- | --- | --- |
| [Rollback](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159818) | Major | **P1, confirmed.** The plan at line 56 suggested the PR 1 down script. Line 54 of that script removes `claim_post_processing`, still called by the publisher. Documented how to retain the schema and restore only the five functions. |
| [Timezone](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159828) | Minor | **P1, confirmed count mismatch.** Lines 94 and 155 reread the zone. A two-session probe held the quota lock and selected UTC. A second session saved Asia/Kuwait. For two reservations at 22:30 UTC on January 31, the selected day and month each counted zero instead of two. This probe isolated the count boundary. |
| [Lock waits](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159839) | Major | **P2, confirmed.** Lines 411–422 and 1060–1071 limited attempts but inherited an unlimited wait in the harness. A live holder and a 100 ms caller limit produced `55P03` instead of the promised `40001` on exhaustion. |
| [Mode change](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159850) | Minor | **P1, confirmed.** Line 448 exited after the legacy trigger had skipped the insert. Switching to creation-date mode during a verified lock wait admitted both writers with a limit of one. Serialize the operator switch and prevent an unchecked insert. |
| [Owner exemptions](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159855) | Minor | **P1, confirmed.** Reopened the earlier decision on `o2` at lines 519, 560 and 612. Moving a failed row to a new owner and making it pending in one privileged update produced two active posts with a limit of one. The old owner's retry exemption cannot cancel a destination addition. |
| [Midnight fixture](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990159866) | Minor | **P2, timing risk confirmed by inspection.** The 30-second guard at lines 1012–1018 covered two cases sharing a fixed noon. A single fixture wait allows 1,200 sleeps of 50 ms. A slow run can therefore cross midnight. No live midnight failure was observed. |

### CodeRabbit fixes on `25e9e77c` (base `900a5f0d`)

- Both admission paths lock the existing profile after the quota row. Case G verifies that a timezone save waits until the writer commits. Case F still checks that a change committed before the lock is visible.
- Case M verifies that switching off reservation mode while waiting aborts the admission with `40001 POST_QUOTA_MODE_CHANGED`. A fresh submission uses the creation-date rule. The operator procedure now serializes the switch with in-flight writers.
- Case L checks active contention for insert and retry with a 150 ms caller lock timeout and an 800 ms statement timeout. Both must return `40001 POST_QUOTA_LOCK_UNAVAILABLE`, leave no partial writes and preserve the caller's settings.
- R57–R61 verify that a failed row reopened under a different owner cannot claim the original owner's exemption. The daily, monthly and TikTok exemptions all check the owner.
- E and E5 supersede the round 1 midnight guard. The fixture picks the zone farther from midnight out of UTC and Pacific/Auckland, verifies the margin and uses local noon in that zone.
- The implementer ran all three Heavy guards and reported no confirmed blocker. The original PR 1 removal script remains unchanged. The plan now separates full removal from the five-function rollback.
- The orchestrator repeated the full isolated PostgreSQL harness (240 newer migrations, 142 baseline suites and one isolated suite), five consecutive race runs, 88 Deno tests and 58 Vitest tests. All passed. The original owner retained the failed post after a refused transfer and the destination stayed at one post. Both missing-lock probes refused after three attempts.
- In a separate rolled-back harness transaction the orchestrator acquired the posts lock and restored the five prior definitions from the PR 1 schema migration. The claim RPC still returned `not_found` for an absent fixture post. The privileges and rollout settings matched the baseline. This smoke test did not use a production snapshot or exercise the deployed publisher.

### PR #757 — Codex bot round 2 of 3 and CodeRabbit triage on `d19b58fe`

Codex reported no findings. All 17 checks passed after the isolated owner browser job was rerun. CodeRabbit rated both findings Minor without a numerical confidence score. The orchestrator confirmed both as P2 and filed separate work before reservation rollout. PR 1.1 covers the five SQL functions only.

| Finding | Reproduction and decision |
| --- | --- |
| [Advisory snapshot](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990420963), migration lines 110 and 172 | A second connection saved Asia/Kuwait after the advisory statement acquired its UTC snapshot. For two January 31 reservations at 22:30 UTC, `post_quota_check_service` reported zero daily and monthly usage during the save. Both consistent snapshots reported two. The locked write path serializes the profile change. Track advisory read consistency in [#759](https://github.com/lolotam/POSTORA/issues/759). |
| [Retry contention](https://github.com/lolotam/POSTORA/pull/757#discussion_r4990420969), migration line 1236 | Case L verifies rollback on `40001 POST_QUOTA_LOCK_UNAVAILABLE`. Injecting that refusal yielded HTTP 500 in the enqueue handler and a generic claim failure in the action path. Neither dispatched a post. Preserve the lock and give callers a retryable result in the separate Edge Function follow-up [#760](https://github.com/lolotam/POSTORA/issues/760). |
