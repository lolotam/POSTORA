# Implementation plan — publish stabilization track

23 December 2026 · tiers per scenario: Heavy for US1 (its release helper included), US2, US4, US5 and US6, and for US3 since its re-plan of 23 December 2026; Medium for US7; Light for the track documents · [specification](../../specs/2026-12-23-publish-stabilization-track.md) · [tasks](2026-12-23-publish-stabilization-track-tasks.md) · branch `docs/publish-stabilization-track` from `341ff20c`

The Spec Kit scripts and templates under `.specify/` are absent, so this plan uses the repository's docs layout. Scenario numbers (US1 to US9) refer to the specification.

**Required reading for every implementer, test author and reviewer:** `ARCHITECTURE.md` §0, §23 (Database & Migration Rules) and §24 (Service Role Rules); the [constitution](../../../.specify/memory/constitution.md); the [delivery policy](../../delivery-pipeline.md). For the quota units add the [quota plan](2026-12-04-post-quota-by-publish-date.md) §2, §4.10, §5, §6, §7, §8 and Appendix A, and the [PR 1.1 plan](2026-12-19-post-quota-races-731.md). For US1 add the [apply runbook](../../runbooks/post-quota-pr1-1-migration.md).

## Technical context

- **Change types:** one migration already merged and waiting to be applied (US1), with a release helper and its test; one new function-body migration with SQL tests (US2); a second function-body migration with SQL tests, a transport proof in CI and a helper for forward migrations, then Edge Function code with Deno tests (US3, re-planned on 23 December 2026); two data-only migrations (US4, US6), one of them with a privilege revoke; one production data write (US5); one CI script change that is already written (US7); per-ticket changes (US9).
- **This branch adds no application code.** It holds the track documents, the pointer in the [5 December queue](../../plans/2026-12-05-remaining-tasks-queue.md), `scripts/deploy/post-quota-pr1-1-release.sh` and `scripts/deploy/post-quota-pr1-1-release.test.mjs`. No automation runs the helper. It is an operator tool and runs only in an approved window.
- **Production has no migration ledger.** An applied state is proven per object against the catalog. A newer migration is never applied before an older unapplied one.
- **Environment limits:** this workspace has Node and no PostgreSQL, Docker or Deno. CI is the authority for SQL and Deno suites. The helper is proven against real PostgreSQL only in the rehearsal and in the approved window.
- **Merge deploys.** A merge to `main` syncs Edge Functions within minutes and deploys the frontend. It never applies a migration.

## Architecture and constitution check

| Rule | Status |
| --- | --- |
| Never edit an applied migration; reserve a unique version and recheck it before merging | Pass. US1 applies the merged file unchanged behind a hash gate. New migrations reserve a version under "Migration version coordination" |
| `SECURITY DEFINER` functions keep their owner, search path and privileges | Pass. The helper compares the catalog before and after the apply |
| Account ownership is enforced structurally; a failed read never becomes an empty result (constitution I) | Unchanged by US1. Each later unit checks it at triage |
| Refused work is recorded before returning early (constitution II) | US3 preserves refusal logging. The claim RPC writes one `system_logs` row per refusal, and the helper reads that table |
| A separate test author owns every Medium and Heavy test change (constitution III) | Holds for the US1 helper, US2, US3, US4, US6, US7 and every Medium or Heavy unit of US9. US5 changes no code |
| Approved prerequisites are applied before dependent code | Pass. A unit whose code needs a new database object applies its migration by card before that code merges, and only after its review and CI are green on the exact final SHA |
| Holds stay; production migrations need separate approval; backup, staging and recovery procedures are preserved (constitution V) | Section 7 of the specification lists every reserved action. US1 keeps a snapshot with a receipt, a rehearsal on an isolated restore and a replayed rollback artifact. #589 and #389 stay on HOLD |

## Phase 0 — research and decisions

| # | Question | Decision | Alternative rejected, and why |
| --- | --- | --- | --- |
| D1 | What runs first | US1. It needs no application code and unblocks every later step: PR 3a cannot be applied before PR 1.1 is, and the #759 migration applies after it | Starting with #759 or #760. Neither shortens the critical path, which is the owner's approvals |
| D2 | What runs while a US1 card is pending | The US3 unit, in its design, its tests and its code, which touch no production state. One implementation unit is in flight at a time. Revised on 23 December 2026: US3 was planned as Medium without a migration. Its first review round found that the `40001` refusal never reaches an Edge function through PostgREST 12.2.11, so it is Heavy with a forward migration and two owner cards of its own | An idle wait. Planning US3 as Edge code only, which [its re-plan](2026-12-23-post-quota-lock-refusal-sqlstate-760.md) withdrew |
| D3 | US3 or US2 next | US3, then US2. Since 23 December 2026 the migration of US3 applies after the #731 apply and before the migration of US2. US2 is Heavy and its migration can be applied only after US1 | Building both at once. Both must close before PR 3a whatever the order |
| D4 | Order of helper, pre-flight, cards, backup, rehearsal and apply | Helper delivered, pre-flight, card A for the preparation, backup with a receipt, rehearsal on an isolated restore, the result recorded, card B for the production migration, apply. Nothing is written on the production host before card A. Nothing is applied to production before card B, which carries the rehearsal result | One card asked for before the rehearsal, which cannot carry the rehearsal result it is required to carry. Snapshot before the card, the order of the YouTube Stage 4 runbook, which writes to the host before approval and the card gains nothing from it |
| D5 | Rollback artifact for US1 | `functions-before.sql`: the five current definitions, each terminated with `;`, next to the catalog rows before the apply. It is relied on only after the rehearsal replayed it and reproduced the baseline. A rollback follows the PR 1.1 procedure and its own approval | Definitions concatenated without terminators, which cannot be replayed. The PR 1 schema migration, which holds the definitions as the repository had them |
| D6 | How US1 is applied | Through the helper, never by typed commands. One complete copy of the migration is written from commit `add2b18b`, its file hash is verified, and that file is applied as `supabase_admin` with `psql -X --single-transaction -v ON_ERROR_STOP=1`. The catalog is reconciled afterwards whatever the exit code was | Hashing one stream and executing another. Reading the outcome from the exit code alone, which a truncated input or a lost commit acknowledgement makes unreliable |
| D7 | Where PR #753 goes | Stage 3, as the owner ordered. It touches two CI script files that no other unit touches, so the owner can pull it forward into an approval wait without replanning | Closing it first by default |
| D8 | Review accounting for #753 | Two of three shared rounds are used. Round three is Neon High and Codex Bot together on the rebased head, because the policy wants both reviewers on the same revision | Letting the earlier Codex receipt of `8ce104cf` stand for an identical patch |
| D9 | Order inside stage 4 | Live customer impact first: capability rows, Arabic Story messages, #765, then the rest as listed in the specification | The 19 December order, which listed #732 and #652 before the publishing tickets |
| D10 | Migration versions | This session reserves the UTC minute `50` it used for `20261219185000`. Recheck the 14-digit prefixes on `origin/main`, open pull requests and active branches before every merge | A fixed list of future versions, which goes stale as other sessions merge |
| D11 | Who wrote the track documents | The manager, directly. They are Light and the owner asked this thread for them. Astra 6.3 High challenged the plan once | Delegating authorship to Astra 6.3 High, the first name of the policy for this role. The handoff would lose the verified production state gathered in this session |
| D12 | Typed commands or a helper for US1 | A helper script with named steps, fail-fast shell and printed checks, delivered as production infrastructure tooling: independent tests, review, merge. The plan challenge found the first runbook's typed commands unsafe | Hardened command blocks pasted through a single-line shell. Each paste is an unreviewed edit of a production procedure |
| D13 | Rehearsal before the production apply | Required. On an isolated restore of the snapshot the helper applies the migration and replays the rollback artifact. The catalog it records after the apply is what production must equal | Applying with only the CI harness and a snapshot. CI proves the repository chain, not this database, and gives no expected catalog |
| D14 | Where the helper's tests run | `node --test scripts/deploy/post-quota-pr1-1-release.test.mjs`, run by the test author, the implementer and each reviewer. Wiring it into CI is a CI change and waits for a dedicated CI pull request | Leaving the tests uncommitted, which would make the helper unverifiable later |

## Stage 2 — post-quota rollout

### US1 — apply PR 1.1 to production (#731)

The unit has two parts.

**The release helper.** Its contract is the "release helper" section of the [runbook](../../runbooks/post-quota-pr1-1-migration.md): six steps (`preflight`, `backup`, `apply`, `verify`, `watch`, `rollback-rehearsal`), their checks, their expected answers, the output format, the exit codes and the two modes. The independent test author writes the tests first, with a fake `docker`, `git`, `curl` and `df` on the path, and proves each refusal and failure path. The implementer writes the helper only and makes the tests pass.

**The release.** The manager follows the runbook's order and reports every answer. A pre-flight answer that differs from the runbook stops the release and goes to the owner. There are two cards. Card A authorises the preparation on the host: `backup`, and the rehearsal on an isolated restore. The receipt, the rehearsal answers and the SHA-256 of the expected catalog are recorded on #731. Card B authorises the production migration and carries that result. It covers one apply that starts within 24 hours of it. A retry after any outcome needs a new card. An apply outcome is read from the catalog, never from the exit code alone.

### US3 — retryable lock refusal (#760)

Planned as a Medium unit of Edge code, and re-planned as Heavy on 23 December 2026: the `40001` refusal of the #731 migration never reaches an Edge function, because PostgREST 12.2.11 retries it. [The current plan](2026-12-23-post-quota-lock-refusal-sqlstate-760.md) adds a forward migration that answers with `PT409`, a transport proof in CI and one helper for forward migrations, before the Edge code. The Edge half is unchanged in substance: the independent test author writes the failing Deno tests first, and the implementer changes production code only.

| Entry point | Today | After |
| --- | --- | --- |
| `supabase/functions/enqueue-post-publish/run.ts` | `40001 POST_QUOTA_LOCK_UNAVAILABLE` becomes HTTP 500, one refusal log and zero kicks | A typed transient result, or a bounded retry after an admission proven to have rolled back |
| Action-claim wrapper in `supabase/functions/_shared/postProcessingClaim.ts` | A generic claim error, which `process-post/index.ts` maps to 500 | The same typed result, before any provider dispatch |

The retry must not replay a dispatch, retry an unknown outcome or touch the lock. After the merge, verify the Edge sync by SHA-256 for each changed file per [the deploy runbook](../../runbooks/deploy-edge-function.md).

### US2 — consistent advisory hints (#759)

A Heavy unit with one new migration. Its specification and plan get their own challenge.

- **Scope:** four functions. `post_quota_check_service`, `post_quota_check_self` and `post_quota_status` are the advisory RPCs. `admin_post_quota_usage` calls the same volatile counters directly and gives the admin path the same inconsistency. All four are `STABLE` and defined only in the PR 1 schema migration. The finding is at migration lines 110 and 172 of the reviewed head `d19b58fe`.
- **Constraint:** the locked admission path keeps its profile read under `FOR SHARE`. The fix belongs to the advisory path.
- **Tests:** a deterministic two-session regression on every path, then the quota unit suite and five consecutive race runs.
- **Release:** merge after the review gates. Apply to production by card and snapshot, after US1 is verified. Then close #759.

### US4 — PR 3a, reservation mode

A Heavy unit. Its own specification, plan and task list carry these inputs.

1. The Appendix A items the specification lists, each satisfied or rebutted in the PR, and the closure of every item assigned to PR 1 and PR 2.
2. The switch serialization of PR 1.1 covers the disable direction only. For the whole audit, the enabling procedure has to keep row-first writers out. Quota plan §8 takes `EXCLUSIVE` on the same table for the rollback, and the unit's plan debate confirms the mode the enabling procedure uses and bounds the audit duration.
3. The deployment gate against the deployed revision: the six handlers of quota plan §7 step 3 and the shared modules they import, by SHA-256 against the `main` commit of the moment. The live web bundle calls `post_quota_status` and no longer recounts by `created_at`. `/version.json` can carry a null commit and is never the proof.
4. Prerequisite evidence from production: the PR 0 conversion deployed, the PR 1 operator verification rerun on the day, #759 applied and #760 deployed.
5. The compatibility gate of quota plan §5 on a snapshot restore.
6. The read-only preflight lists, both on the card.
7. A rehearsal on a snapshot restore with the write stall measured.
8. Quota plan §7 steps 4 and 5, and the owner's choice of test account.

### US5 and US6 — override clean-up, PR 3b

US5 follows quota plan §7 step 7. The override wording is verified while the override stands. The removal needs the owner's approval after a read-only dry run.

US6 starts only when the gate of the specification holds, and repeats the deployment gate, the compatibility gate and the prerequisite evidence of US4. Its card carries the fallback policy for the unproven-target rows and the blocking subset counted on the day. The migration rechecks that subset under the cutover lock, settles it, asserts it empty and then enables the cap. It also carries the revoke of the browser's residual `DELETE` right on `platform_posts`, stated with its evidence and its undo. Quota plan §7 step 6 lists the verification.

## Stage 3 — open pull requests

### US7 — PR #753

1. Fetch. Check the branch head is still `8ce104cfd090a90f4cc73c59e6bbecf6bd865e35` and that no one else pushed to it.
2. Rebase onto current `origin/main`. No conflict is expected: `main` has not touched `scripts/ci/lint-i18n-regression.mjs` or its test since `900a5f0d`. A conflict goes to the implementer.
3. `git range-diff` must show both patches identical to `8ce104cf`. Run `git diff --check origin/main...HEAD` and the local test of the branch: `node --test scripts/ci/lint-i18n-regression.test.mjs`.
4. Push with `--force-with-lease=refs/heads/fix/ci-clean-abandoned-lint-workdirs:8ce104cfd090a90f4cc73c59e6bbecf6bd865e35`.
5. CI green on the exact final SHA. Neon High and Codex Bot review that head in one shared round, the third. Triage the combined findings with the delivery policy's table and send accepted defects to the implementer with a regression check each.
6. Verify head, base, mergeability and required results again, then merge. Confirm the lint/i18n job on the next `main` run.

### US8 — #589 and #389

No action. Report them as on HOLD.

## Stage 3 exit, stage 4 — stabilization backlog

Each ticket of the specification's US9 table runs the same lifecycle, one at a time. Each TikTok ticket is its own unit.

1. **Re-triage.** Reproduce or inspect on current `main`. Confirm the ticket is open and that no branch or pull request addresses it. A ticket that later work already closed is closed with that evidence.
2. **Classify and specify.** Fix the tier. Write the specification and plan the tier needs: short for Medium, full with a challenge for Heavy. Resolve Appendix-style requirements by evidence.
3. **Tests.** The independent test author writes the failing tests from the specification, for Medium and Heavy.
4. **Implement.** The implementer owns production code, the guards and a scoped commit.
5. **Review and CI.** One shared Neon High and Codex Bot round, at most three. The findings are resolved and CI is green on the exact final SHA before any production step of the unit.
6. **Prerequisites.** When the code needs a new database object, the owner's card applies the migration at the reviewed commit, and the card names that commit and the file's SHA-256. The apply is verified.
7. **Merge.** The manager merges when the gates pass, after the prerequisite is applied and verified.
8. **Release.** Edge and frontend deploy from the merge and are verified separately.
9. **Close.** Record the closing evidence on the ticket, save the fix history to `mem0` and update the task list.

A migration that does not need to precede its code follows the same rule on the other side of the merge: it is applied only at a reviewed commit with a green CI, as US1 and US2 are.

## Migration version coordination

New migrations in this track: US3 (added on 23 December 2026), US2, US4, US6, and later 4.6, 4.7 where a forward migration is needed, 4.8, 4.9, 4.10 and 4.11. Reserve each as a 14-digit UTC timestamp at minute `50`, newer than every migration on the current base and than any migration it depends on. Before each merge: fetch, compare prefixes on `origin/main`, open pull requests and active branches, and renumber only a file that is unmerged, unapplied and owned by this track.

## Verification quickstart

| Unit | Local | CI | Production |
| --- | --- | --- | --- |
| Track documents | Link check over the changed files, `git diff --check origin/main...HEAD` | Green on the final SHA | None |
| US1 helper | `node --test scripts/deploy/post-quota-pr1-1-release.test.mjs`, `bash -n scripts/deploy/post-quota-pr1-1-release.sh` | Green on the final SHA | `preflight` is read-only and runs first. The rest runs in the rehearsal and the approved window |
| US1 migration | File SHA-256 against `origin/main` | `Postgres baseline plus delta` on `main`, which carries the same file | Runbook pre-flight, rehearsal, apply, verify and watch |
| US3 | `npm run typecheck`, scoped ESLint, `node --test` of the forward-migration helper | `Postgres baseline plus delta`, the transport proof workflow, Deno service and publishing suites | The migration through its helper: pre-flight, rehearsal, apply, verify and watch. Then SHA-256 of each changed Edge file |
| US2, US4, US6 | `git diff --check` | `Postgres baseline plus delta` | Catalog and settings comparison after each apply |
| US7 | `node --test scripts/ci/lint-i18n-regression.test.mjs` | All jobs on the final SHA | Lint/i18n job on the next `main` run |

## Rollout and rollback

The quota plan owns the procedures: [§7 rollout](2026-12-04-post-quota-by-publish-date.md#7-rollout), [§8 rollback](2026-12-04-post-quota-by-publish-date.md#8-rollback) and the [PR 1.1 function restoration](2026-12-19-post-quota-races-731.md#rollout-and-rollback). This track adds six rules.

1. A rule is always disabled before the code that depends on it is reverted.
2. Rolling back PR 3a disables the TikTok cap in the same transaction. PR 3b restarts after a new live verification.
3. Every apply in this track has a fresh snapshot with a recorded receipt and a rehearsal on an isolated restore.
4. A rollback of a function-body migration restores the definitions saved before the apply, after the rehearsal replayed them. It never replays an older migration from the repository.
5. A migration file reaches production only from a commit that passed the review rounds and CI on its exact SHA. The card names that commit and the file's SHA-256. After an apply the file is never edited: a finding that changes it is a new migration.
6. A refusal that a caller must see is raised with a code PostgREST does not retry, and is tested through the deployed version of PostgREST. US3 is the first case.

## Delegation and staffing

Provider access was checked on 23 December 2026 through `orchestrator_capabilities`. The policy order and what is available here:

| Responsibility | Policy order | Selected |
| --- | --- | --- |
| Orchestration | Neon Orchestrator → Astra 6.3 High → GLM 5.4 High → MiniMax M4 High | This manager session, GLM 5.4 High |
| Plan challenge for Heavy | The other model, once | `gpt-6.3-astra`, high reasoning |
| Implementation | GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 (MiniMax) → DeepSeek 4.1 (OpenCode) | `minimax/MiniMax-M3.1-Flash`, high |
| Independent tests | Gemini Helium Medium → GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 | `antigravity` / `gemini-helium`, medium |
| Review | Neon High on the diff, Codex Bot on the pull request | `antigravity` / `gemini-4-neon`, high |

Recorded gaps: Fable 5.2, the second name for specification and plan, is on a disabled provider instance. The `codex` instance, which ran the plan challenge and the first resolution check, was found disabled afterwards; the same model `gpt-6.3-astra` ran the next two checks on `claudeAgent_my_api_gatway`. The helper could not be written by GLM 5.3 Flash: `opencode` and `claudeAgent_zai_glm` both stopped on a rate limit before anything was written, so the second name, MiniMax 3.1 Flash High, implemented it on `acpRegistry_minimax_code_2`. If a selected model is unavailable or out of quota, the affected unit pauses and the owner is told. No model is substituted silently.

Every brief names the tier, the base commit, this plan and the specification, `ARCHITECTURE.md` §0, §23 and §24, the constitution path with its applicable principles, the rebase and migration-version rule, the verification commands of the unit and the scope boundary. Medium and Heavy keep the test author and the implementer in separate sessions. PR 3a and PR 3b stay on HOLD until their own cards.

## Plan challenge

One independent challenge by Astra 6.3 High, as the delivery policy requires for a Heavy plan. It returned BLOCK with nine objections on 23 December 2026. The manager verified each against the sources, accepted all nine, and resolved them in these documents. Objections C-1 to C-4 changed the US1 runbook and produced decisions D5, D6, D12 and D13.

The first resolution check kept C-2, C-4 and C-9 open and raised three problems: the rehearsal flag on the production container, a card asked for before the result it must carry, and migrations applied before review. All six were verified and resolved. The rollback replay has a bounded lock wait and its artifact is checked against the receipt. The schema cache reload has its own evidence, because a `200` on the REST root proves availability only. Unit 4.1 takes the closing evidence of the backfill runbook. The helper has two modes only, and the production container can never pass as the rehearsal restore. US1 has two cards, and the stage 4 lifecycle reviews before it applies.

The second resolution check found all six resolved and raised one problem: the outcome table allowed a retry on a card that covers one apply. A retry now needs a new card B. The third check returned RESOLVED WITH NOTES, and its notes are fixed, so the challenge is closed after thirteen objections. The record is in the [task list](2026-12-23-publish-stabilization-track-tasks.md#review-and-challenge-log).
