# Tasks — publish stabilization track

Ordered task list for the track. [Specification](../../specs/2026-12-23-publish-stabilization-track.md) · [plan](2026-12-23-publish-stabilization-track.md). Base `origin/main` `341ff20c`. Scenario numbers (US1 to US9) refer to the specification.

Status: `[x]` done · `[~]` in progress · `[ ]` not started · `[!]` waits for the owner. One implementation unit is in flight at a time. A unit that needs no production state may run inside another unit's approval wait.

## Stage 0 — track documents (Light)

- [x] **T001 Recall and read.** History from `mem0`; the constitution, delivery policy and tier record on `origin/main`; quota plan, PR 1.1 specification, plan and task log; the open tickets and pull requests.
- [x] **T002 Verify the current state.** Read-only production queries on 23 December 2026; answers in section 3 of the specification and the runbook baseline.
- [x] **T003 Write the documents.** Specification, plan, this task list, the [PR 1.1 runbook](../../runbooks/post-quota-pr1-1-migration.md), and the pointer in the [5 December queue](../../plans/2026-12-05-remaining-tasks-queue.md).
  - Verify: link check over the five files; `git diff --check origin/main...HEAD`.
- [~] **T004 Plan challenge.** Astra 6.3 High challenges the plan once. Objections are resolved in the plan before US1 is requested.
  - Verify: an entry in the [challenge log](#review-and-challenge-log).
- [ ] **T005 Deliver the documents.** Scoped local commit, push, Light pull request, green CI on the final SHA, merge by the manager.

## Stage 2 — post-quota rollout

### 2.1 US1 — apply PR 1.1 to production (#731) · Heavy, reserved action

- [ ] **T201 Pre-flight.** Run the read-only statements of the [runbook](../../runbooks/post-quota-pr1-1-migration.md). Stop and report on any answer that differs.
  - Verify: volatility `s`, `s`, `s`; the five baseline rows; settings `creation_date`, guard off, cap disabled; file SHA-256 `5a991a56…9145`; at least 10 GB free.
- [!] **T202 Owner card.** Names the file, its SHA-256, the pre-flight answers and the rollback path.
- [ ] **T203 Snapshot and definitions copy.** `pg_dump -Fc` to `/root/postora-backups/postora-pre-731-pr1.1-<UTC>.dump`; the five current definitions to the matching `-functions-<UTC>.sql` with mode `0600`.
  - Verify: listing shows table of contents entries; the definitions file holds 5 statements; path, bytes and SHA-256 of both recorded.
- [ ] **T204 Apply.** Pre-apply claim smoke, then the hash-gated apply as `supabase_admin` with `--single-transaction` and `ON_ERROR_STOP=1`.
  - Verify: exit code `0`; output recorded.
- [ ] **T205 Post-apply verification.** Volatility `v`, `v`, `s`; same OID, owner, security attribute, search path and ACL; five hashes changed; three advisory hashes unchanged; settings identical; gateways `200`; claim smoke `not_found`.
- [ ] **T206 Log watch.** 30 minutes of `functions` logs against the 30 minutes before the apply.
  - Verify: no new claim error; a due scheduled post publishes, or the report says none was due.
- [ ] **T207 Record and close.** Receipt, apply time, exit code and answers on #731; close #731; save to `mem0`; report in Arabic.

### 2.2 US3 — retryable lock refusal (#760) · Medium

Starts when the T202 card is pending. Touches no production state.

- [ ] **T210 Unit specification and plan.** The issue acceptance as scenarios: both entry points, retry with media, the action claim, and the four Deno coverage classes. Failing tests from the independent test author (`gemini-helium`, medium).
  - Verify: each failing test reproduces one acceptance line.
- [ ] **T211 Implementation.** GLM 5.3 Flash High, production code only: `supabase/functions/enqueue-post-publish/run.ts` and `_shared/postProcessingClaim.ts`, with `process-post/index.ts` only if the mapping needs it.
  - Verify: the new tests pass; no duplicate enqueue, provider call or stale claim.
- [ ] **T212 Review and merge.** `npm run typecheck`, scoped ESLint, `git diff --check`; pull request; Neon High and Codex Bot in one shared round; merge.
- [ ] **T213 Release.** Verify the Edge sync by SHA-256 for each changed file; close #760.

### 2.3 US2 — consistent advisory hints (#759) · Heavy

- [ ] **T220 Unit specification and plan.** Reserve the migration version; one plan challenge.
- [ ] **T221 Tests.** Deterministic two-session regression from the independent test author; the fresh admission counts stay; the strict races rerun.
- [ ] **T222 Implementation.** One migration for the three advisory RPCs. `Postgres baseline plus delta` green; five consecutive race runs recorded.
- [ ] **T223 Review and merge.** At most three shared rounds.
- [!] **T224 Apply and close.** Owner card and snapshot after T205; apply; verify the catalog and settings; close #759.

### 2.4 US4 — reservation mode (PR 3a) · Heavy

- [ ] **T230 Unit specification, plan and tasks.** The six inputs of the plan; Appendix A evidence per item; one plan challenge.
- [ ] **T231 Preflight.** Read-only lists of customers over their limit under the reservation count and of the audit preview. Deployment gate against the deployed revision.
- [ ] **T232 Tests, implementation and rehearsal.** Failing tests; the data-only migration; the compatibility gate record; a rehearsal on a snapshot restore with the write stall measured.
- [ ] **T233 Review.** PR ready with every Appendix A item satisfied or rebutted.
- [!] **T234 Card, apply, merge.** The owner approves with both lists attached.
- [ ] **T235 Live verification.** Quota plan §7 step 5 on the test account the owner names; record the result.
- [!] **T236 US5, override clean-up.** Read-only dry run; owner approval; the write; the record outside the repository.

### 2.5 US6 — TikTok daily cap (PR 3b) · Heavy

- [ ] **T240 Unit specification and plan.** The gate of US6; Appendix A evidence; one plan challenge.
- [ ] **T241 Tests, implementation and review.**
- [!] **T242 Card, apply, merge.** The card carries the fallback policy for the unproven-target rows and the inventory count.
- [ ] **T243 Verification.** The eleventh post for one account is refused with its handle; another account passes; a retry of an original target passes; a retry to a new account on a full day is refused.
- [ ] **T244 Stage summary.** «ما تم»، «الباقي»، «التوصية»; this list and the queue pointer updated.

## Stage 3 — open pull requests

- [ ] **T301 #753 rebase.** Confirm head `8ce104cf`, rebase onto current `main`, check `git range-diff` and `git diff --check origin/main...HEAD`, run `node --test scripts/ci/lint-i18n-regression.test.mjs`, push with the lease on `8ce104cfd090a90f4cc73c59e6bbecf6bd865e35`.
- [ ] **T302 #753 gates.** CI green on the exact final SHA; Neon High review of that head; triage.
- [ ] **T303 #753 merge.** Recheck head, base and mergeability; merge; confirm the lint/i18n job on the next `main` run.
- [ ] **T304 #589 and #389.** No action. Report both as on HOLD.

## Stage 4 — stabilization backlog

Each ticket follows the seven-step lifecycle of the plan. Rows are filled in as each ticket is re-triaged.

| Task | Ticket | Triage | Specify and plan | Tests | Implement | Review and merge | Release verified | Closed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T401 | #538 item 3 — capability rows | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T402 | #538 item 5 — Arabic Story messages | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T403 | #765 — repair a refused recovered submission | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T404 | #538 item 4 — `publish_kick_failed` context | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T405 | #732 — PR 2 polish | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T406 | #538 item 1 — Story retry that cannot help | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T407 | #740 to #746, #749 — TikTok follow-ups | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T408 | #647 — row-revision fencing | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T409 | #692 — atomic Canvas RPC | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T410 | #652 — usage ledger | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T411 | #538 item 2 — partial post status | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| T412 | #538 item 6 — Threads media timeout | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |

## Owner decision log

| # | Decision needed | Needed at | State |
| --- | --- | --- | --- |
| O1 | Approve applying `20261219185000_post_quota_reservation_races_731.sql` to production | T202 | Pending |
| O2 | Approve applying the #759 migration to production | T224 | Not requested |
| O3 | Name or approve the test account for live verification | T235 | Not requested |
| O4 | Approve PR 3a: apply and merge, with the over-limit list and the audit preview | T234 | Not requested |
| O5 | Approve removing the temporary quota override | T236 | Not requested |
| O6 | Approve PR 3b: the fallback policy for the unproven-target rows, apply and merge | T242 | Not requested |
| O7 | Capability rows: backfill under the runbook, or ask owners to reconnect | T401 | Not requested |
| O8 | Partial post status: product decision | T411 | Not requested |
| O9 | Threads: whether to publish the two timed-out posts again | T412 | Not requested |

## Review and challenge log

### Plan challenge — Astra 6.3 High

Requested 23 December 2026 after the documents were committed. Result pending.
