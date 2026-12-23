# Tasks — publish stabilization track

Ordered task list for the track. [Specification](../../specs/2026-12-23-publish-stabilization-track.md) · [plan](2026-12-23-publish-stabilization-track.md). Base `origin/main` `341ff20c`. Scenario numbers (US1 to US9) refer to the specification.

Status: `[x]` done · `[~]` in progress · `[ ]` not started · `[!]` waits for the owner. One implementation unit is in flight at a time. A unit that needs no production state may run inside another unit's approval wait.

## Stage 0 — track documents and plan challenge (Light)

- [x] **T001 Recall and read.** History from `mem0`; the constitution, delivery policy and tier record on `origin/main`; quota plan, PR 1.1 specification, plan and task log; the open tickets and pull requests.
- [x] **T002 Verify the current state.** Read-only production queries on 23 December 2026. Answers in section 3 of the specification and the runbook baseline.
- [x] **T003 Write the documents.** Specification, plan, this task list, the [PR 1.1 runbook](../../runbooks/post-quota-pr1-1-migration.md), and the pointer in the [5 December queue](../../plans/2026-12-05-remaining-tasks-queue.md).
  - Verify: link check over the changed files; `git diff --check origin/main...HEAD`.
- [x] **T004 Plan challenge.** Astra 6.3 High challenged the plan once: BLOCK with nine objections. All nine verified against the sources, accepted and resolved in the documents. See the [log](#review-and-challenge-log).
- [x] **T005 Confirm the resolution.** The reviewer of the plan challenge checks the revised documents, in three passes. Thirteen objections were raised in all: nine by the challenge, three by the first pass and one by the second. All thirteen were verified, accepted and resolved. The third pass returned RESOLVED WITH NOTES, and its four notes are fixed. See the [log](#review-and-challenge-log).
- [x] **T006 Deliver the documents and the helper.** Scoped commits, push, pull request, green CI on the final SHA, three shared review rounds, merge by the manager. PR #768 merged at `25f850cc` on 23 December 2026. Completes with T203.

## Stage 2 — post-quota rollout

### 2.1a US1 — the release helper · Heavy unit, production infrastructure tooling

Contract: the "release helper" section of the [runbook](../../runbooks/post-quota-pr1-1-migration.md).

- [x] **T201 Failing tests.** The independent test author (`gemini-helium`, medium) writes `scripts/deploy/post-quota-pr1-1-release.test.mjs` with a fake `docker`, `git`, `curl`, `df`, `date` and `sleep` on the path. A first version of 55 tests is committed at `c3385b3d`. The revised suite of 86 tests is committed at `2d3f962a`, for the contract changes of the first resolution check: the two modes, the rollback preconditions, `rpc routing`, `rest log`, `schema cache` and `schema cache errors`. Twelve more tests at `9de6650c` cover the tightened contract: the redirected environment, the `watch` window, the replay files and the executable bit. Thirty-three more at `6cb3e72a` cover the findings of review round 1, twenty-six more at `2c6a2825` those of round 2, and fifty more at `a666b84e` the findings deferred from round 3. Twenty-four more at `2dd04f42` cover the first review round of PR #774. 231 in all.
  - Verify: every check, refusal and failure path of the contract has a test. No test is skipped. Each version failed first for the reason it was written, and the 8 tests of the last version failed against the script before its fix.
- [x] **T202 Implementation.** GLM 5.3 Flash stopped on a rate limit on both `opencode` and `claudeAgent_zai_glm` before it wrote anything. MiniMax 3.1 Flash High wrote `scripts/deploy/post-quota-pr1-1-release.sh` at `aa111310`, and 86 of 86 tests passed. The manager's own read of the script raised five fixes before the review, and they are committed at `1cd8a26c` and `6188c77e`: the file is executable, the `watch` verdicts follow the window of the contract, the replay output stays in the set, the helper refuses a redirected Docker or compose environment, and catalog fields are never subject to pathname expansion. The findings of review round 1 are fixed at `82153d6b`: the `OUTCOME` line, the eight rows rule, the refusal of a failed precondition, and the six smaller points of the log. The findings of review round 2 are fixed at `3cc9b703`: the expected catalog must show an applied state, the outcome after a read that is not a catalog, a file that cannot be read, and a rehearsal that makes no call to production. The findings deferred from round 3 are fixed at `c8e798ce`, and the first review round of PR #774 at `0701ba8b`. 231 of 231 tests pass.
  - Verify: `node --test scripts/deploy/post-quota-pr1-1-release.test.mjs`; `bash -n scripts/deploy/post-quota-pr1-1-release.sh`; `git diff --check`.
- [x] **T203 Review.** Neon High and Codex Bot on the same revision, in shared rounds. The manager reran the tests and triaged. Three rounds were used, on `52b0edf2`, `fdb7e190` and `b2362ba5`. The last ended without an open P0 or P1. The findings and their triage are in the [log](#review-round-1-of-pr-768). Five P2 and P3 findings of the third round are deferred to issues #769 to #773 and to T203a.
- [x] **T203a The deferred findings of round 3.** Issues #769, #770, #771, #772 and #773, each with its impact and its acceptance criteria. Tests first, then the fixes. PR #774 merged at `e2739f24` on 23 December 2026 after two shared rounds and closed the five issues. Two P3 of the second round are deferred to #775 and #776, which is T203b.
  - Verify: the acceptance criteria of the five issues, and the full suite green.
- [ ] **T203b The two P3 of the second round of PR #774.** Issues #775 and #776. Tests first, then the fixes, in a small pull request before card B. Neither can reach card A: the rehearsal compares with no expected file, and the operator runs as root.
  - Verify: the acceptance criteria of #775 and #776, and the full suite green.

### 2.1b US1 — apply PR 1.1 to production (#731) · Heavy, reserved action

- [x] **T204 Pre-flight.** `preflight` on production, read-only. It passed all ten checks twice on 23 December 2026: at 17:13 UTC with the helper of PR #768 and at 18:33 UTC with the helper of PR #774. Three refusals of the revised contract were also exercised on the host: a `DOCKER_*` variable, `watch 08`, and `apply` without `SET_DIR`.
  - Verify: every check prints `PASS`. Any `FAIL` stops the release and goes to the owner.
- [!] **T205 Owner card A, the preparation.** Names the migration file and its SHA-256, the helper's commit and its SHA-256, the pre-flight answers, the backup and the rehearsal as they run on the host, and the rollback path. The card was presented to the owner on 23 December 2026, and the answer is pending.
- [ ] **T206 Backup.** `backup` on production.
  - Verify: a receipt with path, bytes and SHA-256 of every file. No receipt means no apply.
- [ ] **T207 Rehearsal.** An isolated restore of the snapshot in a temporary container from `supabase/postgres:17.6.1.138`, with no network.
  - Verify: the helper identifies the container before its first write. `apply` passes there. `rollback-rehearsal` reproduces the baseline rows. `catalog-after.txt` becomes `catalog-after.expected` in the set. The container and its data are removed. The receipt, the rehearsal answers and the SHA-256 of `catalog-after.expected` are recorded on #731.
- [!] **T208 Owner card B, the production migration.** Carries the receipt, the rehearsal result, the SHA-256 of the expected catalog and the rollback path. Covers one apply that starts within 24 hours of it. A retry after any outcome needs a new card, which carries `apply.log` and the exit code of the earlier attempt.
- [ ] **T209 Apply.** `apply` on production. The catalog is reconciled whatever the exit code was.
  - Verify: the outcome table of the runbook. An uncertain outcome is read from the catalog.
- [ ] **T210 Verify, watch, record.** `verify`, then `watch 30`. The apply time, exit code and answers on #731; close #731; save to `mem0`; report in Arabic.
  - Verify: every check `PASS`. A stop condition goes to the owner with nothing retried.

### 2.2 US3 — retryable lock refusal (#760) · Heavy since the first review round of PR #777

It was planned as a Medium unit that changes Edge code only. The first review round showed that its premise does not hold through PostgREST 12.2.11, so it now needs a migration, one helper for forward migrations and two owner cards. The Edge half touches no production state before the migration is applied. It starts when a US1 card (T205 or T208) is pending.

- [x] **T220 Unit specification and plan.** Astra 6.3 High wrote the [unit specification and plan](2026-12-23-post-quota-lock-refusal-760.md) on 23 December 2026: twelve scenarios, a test plan for the independent test author and an implementation plan. The design is a typed conflict from both entry points, HTTP 409 with `POST_QUOTA_LOCK_UNAVAILABLE` and `retryable: true`, and no retry inside the function. The manager read it and compared its quoted code with the base. One open question goes to the owner: whether the browser and the public n8n API should show the typed code. The first review round of PR #777 found the premise wrong through PostgREST. See T224.
  - Verify: each failing test reproduces one acceptance line.
- [x] **T224 Re-plan US3 after the first review round of PR #777.** The `40001` refusals of the #731 migration never reach an Edge function through PostgREST 12.2.11, which retries a transaction that fails with that code. A new specification and plan: a forward migration that answers with a code PostgREST does not retry, the SQL tests and a test through PostgREST, the Edge reader, and an owner card for the apply. One independent plan challenge before implementation. Astra 6.3 High wrote the [re-plan](2026-12-23-post-quota-lock-refusal-sqlstate-760.md) at `28eb8a1a` on 23 December 2026. Neon High challenged it, and the manager reconciled the two in section 11 of that document: a dedicated CI pull request for the transport proof, migration version `20261223235000`, one helper for forward migrations driven by a committed manifest, three pull requests with their own review counts, and the cuts of R9
- [x] **T221 Implementation.** GLM 5.3 Flash High, production code only: `supabase/functions/enqueue-post-publish/run.ts` and `_shared/postProcessingClaim.ts`, with `process-post/index.ts` only if the mapping needs it. Done at `712a58b3` on 23 December 2026, in the three files. The independent test author added the two stubs the handler test lacked at `aec26697`, in the test file only. This is the Edge half. It is on hold until the migration of T224 is applied, and it changes with the code that migration answers with.
  - Verify: the new tests pass; no duplicate enqueue, provider call or stale claim.
- [ ] **T225 Transport proof in CI.** A dedicated CI pull request with no product change: `scripts/test-post-quota-lock-refusal.mjs` and a workflow that runs it against `postgrest/postgrest:v12.2.11` on a disposable database. The independent test author writes the probe. On the chain without the migration it must observe the retry. On the chain with it, it must observe one transaction attempt and a `409` with `PT409`.
  - Verify: the workflow is green on its own branch with the old behaviour expected, and green on the database pull request with the new behaviour expected.
- [ ] **T226 Failing tests for the database and the helper.** Block R, Cases L and M and the new SQL suite. The Deno changes, with S4 through the real adapter and the S10 list under `PT409`. The tests of the forward-migration helper. The down suite stays green.
  - Verify: each new test fails against the code of today for the reason it states.
- [ ] **T227 The migration, the manifest and the helper.** `supabase/migrations/20261223235000_post_quota_lock_refusal_760.sql`: the two bodies of #731 with the three codes and the three comments changed, and nothing else. One helper for forward migrations that replace bodies and add nothing, derived from the helper of #731, with its manifest, its tests and its runbook. Its contract is [the forward-migration helper contract](2026-12-23-forward-migration-helper-contract.md). One pull request from current `main`, with no Edge code.
  - Verify: a diff of the two bodies against #731 shows only those lines. The SQL harness, the transport proof and the helper tests pass. Neon High and Codex Bot pass in shared rounds on one head.
- [!] **T227a Owner card C, the preparation of #760.** After T210. Names the commit, the SHA-256 of the migration and of the manifest, the revision of the helper, the transport proof, the pre-flight answers, the backup and the rehearsal on the host, and the rollback path.
- [!] **T227b Owner card D, the production apply of #760.** Carries the receipt, the rehearsal result, the SHA-256 of the expected catalog and the rollback path. One apply. A retry after any outcome needs a new card.
- [ ] **T228 Apply and verify #760.** `preflight`, `backup`, the rehearsal, `apply`, `verify`, `watch 30`, and the record on #760.
  - Verify: the catalog shows the two changed functions and the others unchanged, the schema cache reloaded, and no named token in the window.
- [ ] **T222 Review and merge.** `npm run typecheck`, scoped ESLint, `git diff --check`; pull request; Neon High and Codex Bot in shared rounds; merge. The manager reran both Deno blocks on `aec26697`: 199 and 878 tests pass, none fails. PR #777 opened on 23 December 2026. Its first shared round found one P1, so the pull request stays a draft until the migration of T227 is applied. One round is used and two are left.
- [ ] **T223 Release and close.** After T228: merge PR #777, verify the Edge sync by SHA-256 for each changed file, record both releases on #760 and close it. US4 may start after that.

### 2.3 US2 — consistent advisory hints (#759) · Heavy

- [ ] **T230 Unit specification and plan.** Four functions in scope, `admin_post_quota_usage` included. Reserve the migration version. One plan challenge.
- [ ] **T231 Tests.** Deterministic two-session regression on the owner, service and admin paths from the independent test author. The fresh admission counts stay. The strict races rerun.
- [ ] **T232 Implementation.** One migration for the four functions. `Postgres baseline plus delta` green; five consecutive race runs recorded.
- [ ] **T233 Review and merge.** At most three shared rounds.
- [!] **T234 Apply and close.** Owner card and snapshot after T210; apply at the reviewed commit; verify the catalog and settings; close #759.

### 2.4 US4 — reservation mode (PR 3a) · Heavy

- [ ] **T240 Unit specification, plan and tasks.** The eight inputs of the plan. Appendix A evidence per item. One plan challenge.
- [ ] **T241 Deployment gate and prerequisites.** SHA-256 of the six handlers and their shared modules against the deployed `main` commit. The live bundle calls `post_quota_status`. The PR 0 conversion, the PR 1 operator verification, #759 applied and #760 closed with its migration applied and its Edge change deployed, each evidenced on production.
- [ ] **T242 Compatibility gate and preflight.** Quota plan §5 on a snapshot restore. The read-only over-limit list and the audit preview for the card.
- [ ] **T243 Tests, implementation and rehearsal.** Failing tests; the data-only migration; a rehearsal on a snapshot restore with the write stall measured.
- [ ] **T244 Review.** PR ready with every Appendix A item satisfied or rebutted.
- [!] **T245 Card, apply, merge.** The owner approves with both lists attached.
- [ ] **T246 Live verification.** Quota plan §7 step 5 on the test account the owner names. Record the result.
- [!] **T247 US5, override clean-up.** The override wording is verified first. Read-only dry run; owner approval; the write; the record outside the repository.

### 2.5 US6 — TikTok daily cap (PR 3b) · Heavy

- [ ] **T250 Unit specification and plan.** The gate of US6, repeated with the deployment gate, the compatibility gate and the prerequisite evidence. The `platform_posts` revoke stated. Appendix A evidence. One plan challenge.
- [ ] **T251 Tests, implementation and review.**
- [!] **T252 Card, apply, merge.** The card carries the fallback policy for the unproven-target rows and the blocking subset counted on the day.
- [ ] **T253 Verification.** The eleventh post for one account is refused with its handle; another account passes; a retry of an original target passes; a retry to a new account on a full day is refused.
- [ ] **T254 Stage summary.** «ما تم»، «الباقي»، «التوصية»; this list and the queue pointer updated.

## Stage 3 — open pull requests

- [ ] **T301 #753 rebase.** Confirm head `8ce104cf`, rebase onto current `main`, check `git range-diff` and `git diff --check origin/main...HEAD`, run `node --test scripts/ci/lint-i18n-regression.test.mjs`, push with the lease on `8ce104cfd090a90f4cc73c59e6bbecf6bd865e35`.
- [ ] **T302 #753 gates.** CI green on the exact final SHA. Neon High and Codex Bot on that head as the third shared round. Triage the combined findings.
- [ ] **T303 #753 merge.** Recheck head, base, mergeability and required checks; merge; confirm the lint/i18n job on the next `main` run.
- [ ] **T304 #589 and #389.** No action. Report both as on HOLD.

## Stage 4 — stabilization backlog

Each ticket follows the nine-step lifecycle of the plan: review and green CI come before a production apply, and the merge follows the apply. Rows are filled in as each ticket is re-triaged.

| Task | Ticket | Triage | Specify and plan | Tests | Implement | Review and CI green | Prerequisite applied | Merged | Release verified | Closed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T401 | #538 item 3 — capability rows | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T402 | #538 item 5 — Arabic Story messages | [ ] | [ ] | [ ] | [ ] | [ ] | n/a | [ ] | [ ] | [ ] |
| T403 | #765 — repair a refused recovered submission | [ ] | [ ] | [ ] | [ ] | [ ] | n/a | [ ] | [ ] | [ ] |
| T404 | #538 item 4 — `publish_kick_failed` context | [ ] | [ ] | [ ] | [ ] | [ ] | n/a | [ ] | [ ] | [ ] |
| T405 | #732 — PR 2 polish | [ ] | [ ] | [ ] | [ ] | [ ] | n/a | [ ] | [ ] | [ ] |
| T406 | #538 item 1 — Story retry that cannot help | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T407 | TikTok #740, #741, #742, #744, #745, #746, #749, one unit each | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T408 | #743 — credential revision (Heavy) | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T409 | #647 — row-revision fencing | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T410 | #692 — atomic Canvas RPC | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T411 | #652 — usage ledger | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T412 | #538 item 2 — partial post status | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T413 | #538 item 6 — Threads media timeout | [ ] | [ ] | [ ] | [ ] | [ ] | n/a | [ ] | [ ] | [ ] |

## Owner decision log

| # | Decision needed | Needed at | State |
| --- | --- | --- | --- |
| O1a | Approve the preparation on the host for `20261219185000_post_quota_reservation_races_731.sql`: `backup` and the rehearsal on an isolated restore | T205 | Pending |
| O1b | Approve applying that migration to production, through the helper, after the rehearsal passed. One apply; each further attempt needs its own card | T208 | Not requested |
| O1c | Approve the preparation on the host for `20261223235000_post_quota_lock_refusal_760.sql`, after T210: `backup` and the rehearsal on an isolated restore | T227a | Not requested |
| O1d | Approve applying that migration to production, through the forward-migration helper, after its rehearsal passed. One apply; each further attempt needs its own card | T227b | Not requested |
| O2 | Approve applying the #759 migration to production | T234 | Not requested |
| O3 | Name or approve the test account for live verification | T246 | Not requested |
| O4 | Approve PR 3a: apply and merge, with the over-limit list and the audit preview | T245 | Not requested |
| O5 | Approve removing the temporary quota override | T247 | Not requested |
| O6 | Approve PR 3b: the fallback policy for the unproven-target rows, the `platform_posts` revoke, apply and merge | T252 | Not requested |
| O7 | Capability rows: backfill under its three owner cards, or ask owners to reconnect. 17 of the 22 accounts need a reconnect either way | T401 | Not requested |
| O8 | Partial post status: product decision | T412 | Not requested |
| O9 | Threads: whether to publish the two timed-out posts again | T413 | Not requested |
| O10 | Wire the helper's test into CI, in a dedicated CI pull request | After T203 | Not requested |

## Review and challenge log

### Plan challenge — Astra 6.3 High, 23 December 2026

Scope: the four track documents at `66c2099d`. Verdict **BLOCK**: the migration matched the reviewed commit, and the US1 runbook had incorrect verification and insufficient recovery safeguards. The manager checked each objection against the migration files, the Edge code, the build config and production (read-only) before accepting it. All nine were accurate and all nine were accepted.

| ID | Reviewer severity | Verification | Decision and where it is resolved |
| --- | --- | --- | --- |
| C-1 | blocker | Confirmed. PR 1.1 migration lines 1499–1502 and 1672–1690: a missing post returns `status = 'refused'` with `reason = 'not_found'`, and inserts one `system_logs` row | Accepted. The runbook's claim call asserts both fields inside a rolled-back transaction and no longer says nothing is written. US1.9, T210 |
| C-2 | blocker | Confirmed. On production every `pg_get_functiondef` output ends with `$function$` and no terminator, so the concatenated file cannot be replayed | Accepted. `functions-before.sql` carries one terminated statement per function next to the catalog rows, and is relied on only after `rollback-rehearsal` reproduces the baseline. D5, T207 |
| C-3 | blocker | Confirmed in the runbook's own shell: no fail-fast, a partial dump left in place, `tail` masking the listing, `grep -c` passing on any count, one stream hashed and another executed | Accepted. Typed commands are replaced by the helper with named steps, `set -Eeuo pipefail`, `umask 077`, explicit gates, and one hash-verified copy. The catalog is reconciled after every apply. D6, D12, T201, T202 |
| C-4 | should-fix | Confirmed. `process-post/index.ts` lines 4154–4202 log claim refusals in `system_logs`. The compose directory is `…/code`. `vite.config.ts` lines 27–65 can return a null commit | Accepted. The pre-flight covers all eight functions, `verify` compares with the catalog the rehearsal recorded, both gateways are probed, the database log is compared, stop conditions are written, the path is corrected. US4.3 uses the bundle as the proof |
| C-5 | should-fix | Confirmed. PR 1 schema migration lines 1192–1223: `admin_post_quota_usage` calls the counters directly and is `STABLE` | Accepted. US2 scope is four functions. T230, T231 |
| C-6 | should-fix | Confirmed in quota plan §5 and §7 step 3. The PR 1 operator verification was then run read-only on production and passed | Accepted. US4 lists the deployment gate with shared dependencies, the prerequisite evidence, the compatibility gate and the Appendix A closure. US5 verifies the override wording |
| C-7 | should-fix | Confirmed. PR 1.1 migration lines 323–328 and 544–546 refuse only a switch away from reservation mode. The PR 1 amendment log leaves the `platform_posts` `DELETE` revoke to PR 3b | Accepted. US4.2 states the one direction and requires the enabling procedure to serialize writers. US6 states the revoke and the settle-then-assert order |
| C-8 | should-fix | Confirmed in the delivery policy: both reviewers on the same revision | Accepted. US7.3 and D8: Neon High and Codex Bot together on the rebased head as the third round |
| C-9 | should-fix | Confirmed in the constitution, the backfill runbook (three owner cards) and the backfill plan (the no-Story-gain class). `20261216150000_tiktok_fanout_preflight_and_rotation.sql` exists | Accepted. The stage 4 lifecycle reviews before it applies a prerequisite. #743 is its own Heavy unit. Each TikTok ticket is triaged alone. 4.1 records that 17 of 22 accounts need a reconnect |

Production facts added while verifying, all read-only: the PR 1 operator verification passed with 8 unproven-target rows and 0 in the enabling scope of PR 3b; the REST gateway answers `200` with the publishable key; 5 worker ticks in 5 minutes; no lock or claim pattern in 60 minutes; 5 of the 22 accounts without a capability row carry the publish scope.

### Resolution check — first pass

Astra checked the four documents at `4d63b52a`: **STILL BLOCKED**. C-1, C-3, C-5, C-6, C-7 and C-8 were resolved. C-2, C-4 and C-9 stayed open, and three new problems were raised. The manager verified each against its source, and where the fact was in question against production read-only, and accepted all six.

| ID | Reviewer severity | Why it was open or new | Verification | Resolution |
| --- | --- | --- | --- | --- |
| C-2 | blocker | The rollback replay had no bounded lock wait, and its artifact was not checked against the receipt | PR 1.1 plan, rollback step 3: "transactionally with a bounded lock wait". The replay invocation carried no timeout | The replay runs with `lock_timeout=3s` and `statement_timeout=60000`. `rollback-rehearsal` has a `preconditions` check: every file matches the receipt, and the catalog shows the applied state. T207 |
| C-4 | should-fix | A `200` on the REST root was read as proof of the schema cache reload | Probed read-only: the reload is visible in the PostgREST log as `Schema cache loaded`, six loads in 72 hours. With the publishable key, `post_quota_status` and `claim_post_processing` answer `401` with `42501`. Function logs held no `PGRST` line in 24 hours | Checks `rpc routing`, `rest log` and `schema cache`; check `schema cache errors` in `watch`; stop conditions separated into availability and reload. T209, T210 |
| C-9 | should-fix | 4.1 accepted `permission_read_state = 'ok'` alone | Backfill runbook, closing evidence: a verified Story-ready account needs four facts, and every other outcome is an owner-approved exception | 4.1 closing evidence takes the three states of the runbook. T401 |
| N-1 | blocker | `REHEARSAL=1` with the production container skipped the expected catalog | Read in the runbook: the flag was not tied to the container. Production container: network `postorasupabase-supabase-j8axyh`, image `supabase/postgres:17.6.1.138` | Two modes only. A rehearsal container is identified by network `none` and the production image before any call. US1.1, US1.5, T201 |
| N-2 | blocker | Section 7 wanted the rehearsal result on a card that was asked for before the rehearsal | Read in the runbook order, D4 and T205 to T207 | Two cards: A for the preparation, B for the production migration with the rehearsal result. D4, T205, T207, T208 |
| N-3 | should-fix | Stage 4 applied a migration before its review and CI | Read in the lifecycle, steps 5 and 6 | Nine steps: review and green CI on the exact final SHA, then the card, the apply and the merge. Plan rule 5 of rollout and rollback |

### Resolution check — second pass

Astra (`gpt-6.3-astra`, high reasoning, on `claudeAgent_my_api_gatway` because the `codex` instance was found disabled) checked the four documents at `3b895d7a`: **STILL BLOCKED**. C-2, C-4, C-9, N-1, N-2 and N-3 were resolved. One new problem was raised. The manager verified it and accepted it.

| ID | Reviewer severity | What was new | Verification | Resolution |
| --- | --- | --- | --- | --- |
| N-4 | blocker | Card B covers one apply, and the outcome table still told the operator to retry after a rolled-back `55P03`. A retry would be a second apply on the first card | Read in the runbook: "Order of the release" against the row `55P03` of the outcome table | A retry is a new apply and needs a new Card B, which carries `apply.log` and the exit code of the earlier attempt. Runbook outcome table, US1.7, section 7, T208, O1b |

The reviewer also named four facts it could not re-verify. The runbook now states each with its evidence: the probes were refused on production with `permission denied for function` in the body, and their worst case is one `system_logs` row; an absolute `--since` time is honoured on the PostgREST log, shown with two times eight seconds apart; a `Schema cache loaded` line after `apply.start` proves that a load finished after the apply started and not that the migration caused it; a container ID prefix that points at the production container fails the network identification, which was checked on the host: the prefix resolved to the production container, and a name prefix resolved to nothing.

### Resolution check — third pass

**RESOLVED WITH NOTES** at `14cff9a8`. N-4 is resolved, and no passage allows or implies a retry of the apply on the same card. The plan challenge is closed.

Three nonblocking notes were fixed in the next commit. The stop condition no longer turns a failed `schema cache` check into a fixed deadline or into proof that no load happened. The `--since` evidence is stated as it was taken, with two times eight seconds apart. The count of objections is thirteen, as the specification records. A fourth note, that the acceptance of name prefixes was not evidenced, was checked on the host and corrected: Docker there resolves an ID prefix and not a name prefix.

The remaining wording changes are reviewed together with the release helper in T203.

### Review round 1 of PR 768

Head `52b0edf2`, on 23 December 2026. Codex Bot found one P2. Neon High found two P1, four P2 and one P3. The manager verified each finding against the script, and where a fact was in question against production read-only, before deciding.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P1 | One `psql -c` string of `begin`, the claim and `rollback` would return only the last result, so the claim call would always fail | Checked on production: `psql` 17.6 prints the answer of the middle statement of one `-c` string. The rehearsal container runs the same image | Rejected on evidence. The invocation stays, and the runbook records the fact |
| Neon | P1 | An empty or unreadable `catalog-after.expected` let `apply` write, and an empty catalog read could equal an empty file. An empty `apply.start` passed an empty `--since` | Read in the script: existence was the only test of the three | Accepted. Every catalog read holds eight non-empty rows, the files compared with it too, and `apply.start` must be a UTC stamp |
| Codex, Neon | P2 | After a failed write the same comparison failure covered a rolled-back and an unexpected state, and production `verify` wrote no `catalog-after.txt` | Read in the script and the runbook outcome table. Also found: the table expected `55P03` in `apply.log`, and `psql` prints the message and not the code | Accepted. `verify` saves the catalog it read, and `apply` ends with an `OUTCOME` line of four classes |
| Neon | P2 | `watch` stopped at a failed `heartbeat` or `lock errors` and hid the checks after it | Read in the script | Accepted. Every check of `watch` runs and reports |
| Neon | P2 | `watch 08` failed with a bash octal error, and `watch 010` read windows of the wrong length | Reproduced by the reviewer | Accepted. `<minutes>` is a whole number without a leading zero |
| Neon | P2 | A backup set under a path with a space produced a receipt that `apply` refused | Reproduced by the reviewer | Accepted. `SET_DIR` and `BACKUP_DIR` hold no whitespace, or the helper exits `2` |
| Neon | P3 | A CRLF `.env` left a carriage return in the key. The runbook and the plan drifted in three wordings | Read in the script and the documents | Accepted. The key strips a carriage return, and the wordings are aligned |

Open question of the reviewer, kept for the rehearsal: whether a restore keeps the order of the ACL elements. The runbook now says that a restored catalog which differs from `catalog-before.txt` stops the rehearsal, and nothing is edited to make it pass.

### Review round 2 of PR 768

Head `fdb7e190`, on 23 December 2026. Codex Bot found nothing. Neon High, a new reviewer, found one P1, three P2 and two P3. The manager verified each finding against the script, and where a fact was in question against production read-only, before deciding.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P1 | A failed rehearsal apply left the baseline in `catalog-after.txt`, so a rollback rehearsal passed on a database that had never been applied to. The same file as `catalog-after.expected` let a rolled-back production apply read as `applied_acknowledgement_lost` | Reproduced by the reviewer. Read in the script: the expected catalog was checked for eight rows and never for its content | Accepted. The expected catalog must show an applied state: five hashes that differ from the baseline and three advisory rows that equal it. It is refused before a write |
| Neon | P2 | In rehearsal mode a catalog of nine rows after the write gave `OUTCOME applied` while `definitions` failed | Reproduced by the reviewer | Accepted. A read that does not hold eight rows gives `unexpected`, and a hash is 32 hexadecimal digits |
| Neon | P2 | `backup` fails when `$BACKUP_DIR` is missing | Checked on production: `/root/postora-backups` exists with mode `0700` | Rejected as a code change. The helper writes only inside the set directory. The runbook states the fact and the failure |
| Neon | P2 | The tests of a failed precondition asserted the exit code and the missing write, not the `REFUSED preconditions:` line. An empty `catalog-before.txt` had no test | Read in the tests | Accepted. The test author tightens the suite |
| Neon | P3 | An unreadable `apply.start`, `catalog-before.txt` or `receipt.txt` stopped the step with an error of the shell | Reproduced by the reviewer | Accepted. A file that cannot be read counts as missing |
| Neon | P3 | A rehearsal `verify` sent four probes to the production gateway, against the sentence of the runbook that nothing of the rehearsal reaches production | Reproduced by the reviewer | Accepted. The three gateway checks run in production mode only |

### Review round 3 of PR 768

Head `b2362ba5`, on 23 December 2026. Codex Bot found nothing, as in round 2. Neon High, a third reviewer, found no P0 and no P1, two P2 and three P3. The manager verified each finding against the script. None blocks the merge. Each is filed as a GitHub issue with its impact and its acceptance criteria, and T203a fixes them in a second pull request before the write steps of the helper run.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P2 | `shows_applied_state` looked at the hash of the five replaced functions only, not at their owner, security attribute, search path, ACL, volatility, definition count or the order of the rows | Reproduced by the reviewer. Read in the script | Deferred to #769 |
| Neon | P2 | The write of `catalog-after.txt` was not guarded, so `apply` could stop after the production write without its `OUTCOME` line | Reproduced by the reviewer | Deferred to #770 |
| Neon | P3 | `40001` and the other codes counted as substrings, so an id with the same digits failed `watch` | Reproduced by the reviewer. Production held no such line in the 94127 lines of 24 hours | Deferred to #771 |
| Neon | P3 | A refusal-log row with a vertical bar in its reason shifted the two counts | Reproduced by the reviewer | Deferred to #772 |
| Neon | P3 | Four small drifts between the script, the tests and the runbook | Reproduced by the reviewer | Deferred to #773 |

The reviewer also read the migration, as the brief asked: five `CREATE OR REPLACE FUNCTION` statements, the two counters from `STABLE` to `VOLATILE`, no `GRANT`, `REVOKE`, `ALTER` or other DDL, and no mention of the three advisory functions. The manager had read the same list before the round. The contract relies on it: exactly five definitions change and the three advisory functions do not.

One question of the reviewer was already answered on 23 December 2026: `jq` and `sha256sum` are installed on the host.

### Review round 1 of PR 774

Head `6a4121d4`, on 23 December 2026. Codex Bot found nothing. Neon High found two P2 and three P3. The manager verified each finding against the script. None blocks the merge. All five are fixed in this pull request, so that no second follow-up is needed before the write steps of the helper run.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P2 | A refusal-log row of two columns passed, and a count with a leading zero printed an error of the shell while the check passed | Reproduced by the reviewer | Accepted. Fixed at `0701ba8b` |
| Neon | P2 | The tests of #772 reached the rule for a new refusal and never the two validation branches, and the runbook did not say that the counts are read from the right | Read in the tests | Accepted. Twenty-four tests at `2dd04f42`, and the runbook states the reading |
| Neon | P3 | Two codes that follow each other directly, as in `4000140001`, counted as one whole token | Reproduced by the reviewer | Accepted. Fixed at `0701ba8b` |
| Neon | P3 | Issue #771 asks the survey and the verdict to share one rule, and the survey counted plain substrings | Read in the script and the issue | Accepted. The survey counts the two codes with the rule of the verdicts |
| Neon | P3 | A row with a tenth column passed the applied-state check | Reproduced by the reviewer | Accepted. A row holds nine columns, or eight once the OID is dropped |

### Review round 2 of PR 774

Head `c5a53cee`, on 23 December 2026. Codex Bot found nothing, as in round 1. Neon High, a new reviewer, found no P0, no P1 and no P2, and two P3. The reviewer also confirmed that every acceptance criterion of #769 to #773 is met and proved by a test, and that a correct apply of the migration satisfies the applied-state check.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P3 | A catalog row with a stray vertical bar at its end passed the applied-state check, so a hand-edited expected file could end a healthy apply with `OUTCOME unexpected` | Reproduced by the reviewer | Deferred to #775 and T203b. It cannot reach card A |
| Neon | P3 | The writes of `apply.exit` and `replay.exit` were not guarded, so a step could stop after the database write without its `OUTCOME` line | Reproduced by the reviewer | Deferred to #776 and T203b. The operator runs as root |

PR #774 merged at `e2739f24`. The manager then placed that revision on the host behind the hash gate and ran `preflight` again.

### Review round 1 of PR 777

Head `c8fbe31c`, on 23 December 2026. Codex Bot found nothing. Neon High found one P1 and two P3. The manager verified each finding against the repository and accepted all three. The P1 blocks the merge: the pull request is a draft.

| Source | Severity | Finding | Verification | Decision |
| --- | --- | --- | --- | --- |
| Neon | P1 | The unit assumes that the `40001` refusal reaches an Edge function. PostgREST 12.2.11, the version of production, retries a transaction that fails with `40001` and does not return that error. So the reader never matches, callers keep the `500`, and a retried request can commit after its caller has timed out | Read in the record of 1 November 2026 (`docs/journeys/2026-11-01-instagram-http-fence-candidate.md`), in the comment of `20261101023000_instagram_collection_http_fences.sql` and in the Meta analytics specification. The #731 migration raises `40001` at lines 505, 546 and 1236. Not reproduced on production: the probe would need a refused write and would start a retry loop on the live service | Accepted. US3 is planned again as a Heavy unit with a forward migration: T224 |
| Neon | P3 | The S4 test passes even if the function retries the admission inside the request or falls back to the plain retry, because it counts no call | Reproduced by the reviewer with a scratch mutant | Accepted. Goes to the test author with the tests of the re-plan |
| Neon | P3 | T203b carried the verify line of T203a, and the unit plan left its seven boxes unchecked | Read in the two documents | Accepted. The task list is corrected here. The unit document carries a status note until the re-plan |

What this does not change: the release of #731. In `creation_date` mode the admission functions take no quota lock, so the retry cannot start before reservation mode is switched on.

### Challenge of the re-plan of US3

`docs/superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md` at `28eb8a1a`, challenged by Neon High on 23 December 2026. The manager verified each objection against the repository and accepted all eight. Section 11 of that document holds the decisions.

| ID | Severity | Objection | Evidence | Decision |
| --- | --- | --- | --- | --- |
| C1 | blocker | The plan required runs of a disposable PostgREST 12.2.11 on the workstations of the sessions, which have no Docker | `docker` is not installed on the checkout host | Accepted. The wire proof moves to a dedicated CI pull request: T225, R1 |
| C2 | blocker | The helper was to expect the catalog after T210, which does not exist while card A is open, and the migration version used the minute of the local session | Read in the plan and in the decisions of the track | Accepted. The baseline comes from the backup set, and the version is `20261223235000`: R2 and R4 |
| C3 | blocker | The review count of the database pull request was not stated, and the track documents rode on PR #777 | Read in the branch | Accepted. Three pull requests with their own counts, and the documents in a pull request of their own: R5 and R6 |
| C4 | should-fix | A second copy of the helper, its tests and its runbook repeats an effort of about 5,500 lines for a change of three literals, with nine or more migrations behind it | Counted in the two scripts and their tests | Accepted. One helper for forward migrations, driven by a committed manifest, with #760 as its first user: R3 |
| C5 | should-fix | The plan did not list `sweep_stale_processing_posts`, which catches `OTHERS` around a write on `posts` | `20261216170000_tiktok_receipt_revalidation.sql`, lines 1230 to 1261 | Accepted and documented: R12. It swallowed the `40001` before and swallows the `PT409` after |
| C6 | should-fix | "No quota-related `57014`" has no fixed token, and the down suite was not checked | Read in section 8 of the plan | Accepted. Named tokens: R11. The down suite stays green: T226 |
| C7 | should-trim | The synthetic auxiliary trigger of S16, the multi-row PATCH of S17 and the byte-reversing body parser cost more than they prove | Read in section 6 of the plan | Accepted. Cut: R9 |
| C8 | note | The plan did not say why the one reader that treats every `PT409` alike stays safe | `supabase/functions/instagram-insights-sync/httpRpc.ts`, line 21 | Accepted and documented: R12 |
