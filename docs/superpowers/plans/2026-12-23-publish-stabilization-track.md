# Implementation plan — publish stabilization track

23 December 2026 · tiers per scenario: Heavy for US1, US2, US4, US5 and US6; Medium for US3 and US7; Light for the track documents · [specification](../../specs/2026-12-23-publish-stabilization-track.md) · [tasks](2026-12-23-publish-stabilization-track-tasks.md) · branch `docs/publish-stabilization-track` from `341ff20c`

The Spec Kit scripts and templates under `.specify/` are absent, so this plan uses the repository's docs layout. Scenario numbers (US1 to US9) refer to the specification.

**Required reading for every implementer, test author and reviewer:** `ARCHITECTURE.md` §0, §23 (Database & Migration Rules) and §24 (Service Role Rules); the [constitution](../../../.specify/memory/constitution.md); the [delivery policy](../../delivery-pipeline.md). For the quota units add the [quota plan](2026-12-04-post-quota-by-publish-date.md) §2, §4.10, §6, §7, §8 and Appendix A, and the [PR 1.1 plan](2026-12-19-post-quota-races-731.md).

## Technical context

- **Change types:** one migration already merged and waiting to be applied (US1); one new function-body migration with SQL tests (US2); Edge Function code with Deno tests (US3); two data-only migrations (US4, US6); one production data write (US5); one CI script change that is already written (US7); per-ticket changes (US9).
- **This branch changes documentation only:** the specification, this plan, the task list, the [PR 1.1 apply runbook](../../runbooks/post-quota-pr1-1-migration.md) and one pointer line in the [5 December queue](../../plans/2026-12-05-remaining-tasks-queue.md).
- **Production has no migration ledger.** An applied state is proven per object against the catalog. A newer migration is never applied before an older unapplied one.
- **Environment limits:** this workspace has Node and no PostgreSQL, Docker or Deno. CI is the authority for SQL and Deno suites (`Postgres baseline plus delta`, the Deno jobs). Vitest, typecheck and ESLint run locally.
- **Merge deploys.** A merge to `main` syncs Edge Functions within minutes and deploys the frontend. It never applies a migration.

## Architecture and constitution check

| Rule | Status |
| --- | --- |
| Never edit an applied migration; reserve a unique version and recheck it before merging | Pass. US1 applies the merged file unchanged behind a hash gate. New migrations reserve a version under "Migration version coordination" |
| `SECURITY DEFINER` functions keep their owner, search path and privileges | Pass. The runbook compares the catalog before and after the apply |
| Account ownership is enforced structurally; a failed read never becomes an empty result (constitution I) | Unchanged by US1. Each later unit checks it at triage |
| Refused work is recorded before returning early (constitution II) | US3 preserves refusal logging. US2 changes advisory reads only |
| A separate test author owns every Medium and Heavy test change (constitution III) | Holds for US2, US3, US4, US6, US7 and every Medium or Heavy unit of US9. US1 and US5 change no code |
| Holds stay; production migrations need separate approval (constitution V) | Section 7 of the specification lists every reserved action. #589 and #389 stay on HOLD |

## Phase 0 — research and decisions

| # | Question | Decision | Alternative rejected, and why |
| --- | --- | --- | --- |
| D1 | What runs first | US1. It needs no code and unblocks every later step: PR 3a cannot be applied before PR 1.1 is, and the #759 migration applies after it | Starting with #759 or #760. Neither shortens the critical path, which is the owner's approvals |
| D2 | What runs while the US1 card is pending | The US3 unit. It is Medium, has no migration and touches no production state. One implementation unit is in flight at a time | An idle wait |
| D3 | US3 or US2 next | US3, then US2. US3 ends with a merge. US2 is Heavy and its migration can be applied only after US1 | Building both at once. Both must close before PR 3a whatever the order |
| D4 | Order of card, snapshot and apply | Card, then snapshot, then apply. Nothing is written on the production host before approval. The apply does not start unless the snapshot lists | Snapshot before the card, the order of the YouTube Stage 4 runbook. It writes to the host before approval and the card gains nothing from it |
| D5 | Rollback source for US1 | A mode-`0600` file of the five current definitions, saved before the apply. It is the production state | The PR 1 schema migration. It holds the definitions as the repository had them, which may differ from production |
| D6 | How US1 is applied | From commit `add2b18b` behind a SHA-256 gate, as `supabase_admin`, with `--single-transaction` and `ON_ERROR_STOP=1` | Applying as `postgres`, which does not own the functions. Applying from a working tree |
| D7 | Where PR #753 goes | Stage 3, as the owner ordered. It touches two CI script files that no other unit touches, so the owner can pull it forward into an approval wait without replanning | Closing it first by default |
| D8 | Review accounting for #753 | Two of three shared rounds are used by the Codex reviews. The Neon High round on the final head is the third. The Codex review stands for an identical patch | Counting the earlier local review as the Neon round |
| D9 | Order inside stage 4 | Live customer impact first: capability rows, Arabic Story messages, #765, then the rest as listed in the specification | The 19 December order, which listed #732 and #652 before the publishing tickets |
| D10 | Migration versions | This session reserves the UTC minute `50` it used for `20261219185000`. Recheck the 14-digit prefixes on `origin/main`, open pull requests and active branches before every merge | A fixed list of future versions, which goes stale as other sessions merge |
| D11 | Who wrote the track documents | The manager, directly. They are Light and the owner asked this thread for them. Astra 6.3 High challenges the plan once | Delegating authorship to Astra 6.3 High, the first name of the policy for this role. The handoff would lose the verified production state gathered in this session |

## Stage 2 — post-quota rollout

### US1 — apply PR 1.1 to production (#731)

Follow the [runbook](../../runbooks/post-quota-pr1-1-migration.md) in its order: pre-flight, owner card, snapshot and definitions copy, hash-gated apply, verification, log watch, record and close. The manager runs each step and reports each answer. A pre-flight answer that differs from the runbook stops the release and goes to the owner.

### US3 — retryable lock refusal (#760)

A Medium unit. Its specification is the acceptance of the issue turned into scenarios. The independent test author writes the failing Deno tests first. The implementer changes production code only.

| Entry point | Today | After |
| --- | --- | --- |
| `supabase/functions/enqueue-post-publish/run.ts` | `40001 POST_QUOTA_LOCK_UNAVAILABLE` becomes HTTP 500, one refusal log and zero kicks | A typed transient result, or a bounded retry after an admission proven to have rolled back |
| Action-claim wrapper in `supabase/functions/_shared/postProcessingClaim.ts` | A generic claim error, which `process-post/index.ts` maps to 500 | The same typed result, before any provider dispatch |

The retry must not replay a dispatch, retry an unknown outcome or touch the lock. After the merge, verify the Edge sync by SHA-256 for each changed file per [the deploy runbook](../../runbooks/deploy-edge-function.md).

### US2 — consistent advisory hints (#759)

A Heavy unit with one new migration. Its specification and plan get their own challenge.

- **Scope:** `post_quota_check_service`, `post_quota_check_self` and `post_quota_status`. All three are `STABLE` and are defined only in the PR 1 schema migration. The finding is at migration lines 110 and 172 of the reviewed head `d19b58fe`.
- **Constraint:** the locked admission path keeps its profile read under `FOR SHARE`. The fix belongs to the advisory path.
- **Tests:** a deterministic two-session regression, then the quota unit suite and five consecutive race runs.
- **Release:** merge after the review gates. Apply to production by card and snapshot, after US1 is verified. Then close #759.

### US4 — PR 3a, reservation mode

A Heavy unit. Its own specification, plan and task list carry these inputs.

1. The Appendix A items the specification lists, each satisfied or rebutted in the PR.
2. The switch serialization of PR 1.1. For the whole audit, the cutover lock has to keep row-first writers out. Quota plan §8 takes `EXCLUSIVE` on the same table for the rollback, and the unit's plan debate confirms the mode the enabling procedure uses.
3. The read-only preflight: customers over their limit under the reservation count, and the audit preview. Both lists go on the card.
4. The deployment gate against the deployed revision: SHA-256 of `n8n-api/index.ts`, `process-post/index.ts`, `enqueue-post-publish`, `partner-api`, `tiktok-review` and `mcp` on the server against the `main` commit of the moment, and the web build through `/version.json`.
5. A rehearsal on a restore of a fresh snapshot, in an isolated container on the Contabo host, with the write stall measured.
6. Quota plan §7 steps 4 and 5, and the owner's choice of test account.

### US5 and US6 — override clean-up, PR 3b

US5 follows quota plan §7 step 7 and needs the owner's approval after a read-only dry run. US6 starts only when the specification's gate holds. Its card carries the fallback policy for the unproven-target rows, the inventory query of `supabase/manual-sql/20261209124000_post_quota_verify.sql` section 4, and the Appendix A items. Quota plan §7 step 6 lists the verification.

## Stage 3 — open pull requests

### US7 — PR #753

1. Fetch. Check the branch head is still `8ce104cfd090a90f4cc73c59e6bbecf6bd865e35` and that no one else pushed to it.
2. Rebase onto current `origin/main`. No conflict is expected: `main` has not touched `scripts/ci/lint-i18n-regression.mjs` or its test since `900a5f0d`. A conflict goes to the implementer.
3. `git range-diff` must show both patches identical to `8ce104cf`. Run `git diff --check origin/main...HEAD` and the local test of the branch: `node --test scripts/ci/lint-i18n-regression.test.mjs`.
4. Push with `--force-with-lease=refs/heads/fix/ci-clean-abandoned-lint-workdirs:8ce104cfd090a90f4cc73c59e6bbecf6bd865e35`.
5. CI green on the exact final SHA. Neon High reviews that head. Triage the findings with the delivery policy's table and send accepted defects to the implementer with a regression check each.
6. Verify head, base, mergeability and required results again, then merge. Confirm the lint/i18n job on the next `main` run.

### US8 — #589 and #389

No action. Report them as on HOLD.

## Stage 3 exit, stage 4 — stabilization backlog

Each ticket of the specification's US9 table runs the same lifecycle, one at a time.

1. **Re-triage.** Reproduce or inspect on current `main`. Confirm the ticket is open and that no branch or pull request addresses it. A ticket that later work already closed is closed with that evidence.
2. **Classify and specify.** Fix the tier. Write the specification and plan the tier needs: short for Medium, full with a challenge for Heavy. Resolve Appendix-style requirements by evidence.
3. **Tests.** The independent test author writes the failing tests from the specification, for Medium and Heavy.
4. **Implement.** The implementer owns production code, the guards and a scoped commit.
5. **Review and merge.** One shared Neon High and Codex Bot round, at most three. The manager merges when the gates pass.
6. **Release.** Edge and frontend deploy from the merge and are verified separately. A migration applies only by card.
7. **Close.** Record the closing evidence on the ticket, save the fix history to `mem0` and update the task list.

## Migration version coordination

New migrations in this track: US2, US4, US6, and later 4.6, 4.8, 4.9, 4.10 and the forward migrations of 4.7. Reserve each as a 14-digit UTC timestamp at minute `50`, newer than every migration on the current base and than any migration it depends on. Before each merge: fetch, compare prefixes on `origin/main`, open pull requests and active branches, and renumber only a file that is unmerged, unapplied and owned by this track.

## Verification quickstart

| Unit | Local | CI | Production |
| --- | --- | --- | --- |
| Track documents | Link check over the four files, `git diff --check origin/main...HEAD` | Green on the final SHA | None |
| US1 | File SHA-256 against `origin/main` | `Postgres baseline plus delta` on `main`, which carries the same file | Runbook pre-flight, verification and log watch |
| US3 | `npm run typecheck`, scoped ESLint | Deno service and publishing suites | SHA-256 of each changed Edge file |
| US2, US4, US6 | `git diff --check` | `Postgres baseline plus delta` | Catalog and settings comparison after each apply |
| US7 | `node --test scripts/ci/lint-i18n-regression.test.mjs` | All jobs on the final SHA | Lint/i18n job on the next `main` run |

## Rollout and rollback

The quota plan owns the procedures: [§7 rollout](2026-12-04-post-quota-by-publish-date.md#7-rollout), [§8 rollback](2026-12-04-post-quota-by-publish-date.md#8-rollback) and the [PR 1.1 function restoration](2026-12-19-post-quota-races-731.md#rollout-and-rollback). This track adds three rules.

1. A rule is always disabled before the code that depends on it is reverted.
2. Rolling back PR 3a disables the TikTok cap in the same transaction. PR 3b restarts after a new live verification.
3. Every apply in this track has a fresh snapshot and a recorded receipt. A rollback restores functions from the saved definitions, not by replaying an older migration.

## Delegation and staffing

Provider access was checked on 23 December 2026 through `orchestrator_capabilities`. The policy order and what is available here:

| Responsibility | Policy order | Selected |
| --- | --- | --- |
| Orchestration | Neon Orchestrator → Astra 6.3 High → GLM 5.4 High → MiniMax M4 High | This manager session, GLM 5.4 High |
| Plan challenge for Heavy | The other model, once | `codex` / `gpt-6.3-astra`, high reasoning |
| Implementation | GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 (MiniMax) → DeepSeek 4.1 (OpenCode) | `opencode` / `zai-coding-plan/glm-5.3-flash`, high |
| Independent tests | Gemini Helium Medium → GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 | `antigravity` / `gemini-helium`, medium |
| Review | Neon High on the diff, Codex Bot on the pull request | `antigravity` / `gemini-4-neon`, high |

Recorded gaps: Fable 5.2, the second name for specification and plan, is on a disabled provider instance. If a selected model is unavailable or out of quota, the affected unit pauses and the owner is told. No model is substituted silently.

Every brief names the tier, the base commit, this plan and the specification, `ARCHITECTURE.md` §0, §23 and §24, the constitution path with its applicable principles, the rebase and migration-version rule, the verification commands of the unit and the scope boundary. Medium and Heavy keep the test author and the implementer in separate sessions. PR 3a and PR 3b stay on HOLD until their own cards.

## Plan challenge

One independent challenge by Astra 6.3 High, as the delivery policy requires for a Heavy plan. The outcome is recorded in the [task list](2026-12-23-publish-stabilization-track-tasks.md#review-and-challenge-log).
