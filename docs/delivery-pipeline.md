# Unified delivery pipeline v1.0

The project manager classifies and starts each new task automatically. Record the tier, reason, scope, acceptance checks and exceptions in the brief and PR. Reclassify when risk changes. Ask the owner in Arabic about unresolved business choices, exceptions or reserved actions. Present every such request, decision card, or recommendation via the interactive input card tool with the recommended option first per [Constitution Principle IV](../.specify/memory/constitution.md#iv-owner-communication). Keep work already reviewed and carry forward the review count.

This policy supersedes prior tier cards, role assignments, review budgets and routine merge approvals. Project-specific checks, constitutions, release constraints and explicit holds still apply. The policy guides agents. It does not configure branch protection, provision models or activate deployments.

## Choose the highest applicable tier

| Tier | Examples and exclusions | Required work |
| --- | --- | --- |
| Light | Documentation, translation and isolated visual changes up to roughly 150 lines. Excludes application logic, API, dependencies, CI changes, databases, money and access controls. | The manager may implement directly. Write a short scope, check claims and links or affected views, then run applicable CI. No general review-bot wait. |
| Medium | Ordinary features, forms, search, bounded refactors, routine bug fixes and CI setup outside sensitive paths. | Use a proportionate specification and plan, independent tests, local checks and joint review. |
| Heavy | Money, stock accounting, authentication, permissions, tenant isolation, security, schema changes, long jobs, destructive data changes and production infrastructure. | Full specification, rollout and recovery plan, one independent plan debate before implementation, independent tests and full review. Include failure, integration, isolation and rollback checks as applicable. |

Risk overrides size. A one-line payment change is Heavy. Assign difficult implementation directly to GLM 5.4 High even if the task is Medium.

## People and models

Use the first available approved option for each role. Check provider access, exact model and supported effort before delegation. Record actual selections and gaps. Do not claim a tool ran if unavailable. If the list is exhausted, ask for a decision and continue independent work.

| Responsibility | Order and boundaries |
| --- | --- |
| Orchestration | Gemini Neon Orchestrator → Astra 6.3 High → GLM 5.4 High → MiniMax M4 High. The manager coordinates scope, acceptance criteria, ownership, CI and delivery. |
| Specification and plan | Astra 6.3 High first, Fable 5.2 Medium second. For Heavy, the other model challenges the plan once. Resolve objections before implementation. |
| Application implementation | GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 via MiniMax → DeepSeek 4.1 via OpenCode. Request High where supported. Route difficult work or two unsuccessful ordinary fixes to GLM 5.4 High. |
| All Medium and Heavy tests | Gemini Helium Medium → GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 via the implementation providers in order. Use the same fallback effort as implementation. Exclude every model that implemented this task, even under a different provider. Keep a separate session. |
| Review | Neon High independently reviews the diff. Codex Bot reviews the PR. The manager verifies evidence and coordinates corrections. |

## Project constitution

Read the [project constitution](../.specify/memory/constitution.md) at the start of every
task or handoff. Apply the approved version. Use `speckit-constitution` for adoption
or an approved amendment. Include the link in every delegation brief and check the
applicable principles when planning and reviewing.

## Medium in three stages

For ordinary Medium work with Spec Kit available, the manager coordinates three stages.
1. **Specify.** Use `speckit-specify`. Run `speckit-clarify` when ambiguity affects
   behavior, scope or acceptance. Resolve those questions before planning.
2. **Plan.** Run `speckit-plan`, then automatically run `speckit-tasks` in the same
   assignment. Verify `plan.md` and `tasks.md` cover the current `spec.md` and its
   acceptance criteria. Use `speckit-analyze` when dependencies overlap, artifacts
   disagree or a project rule requires it. Repair gaps before implementation.
3. **Implement.** Use `speckit-implement` with the verified task list. Regenerate stale
   or missing tasks first. Keep test ownership independent throughout.

These stages describe the manager's work. A constitution file alone does not install
Spec Kit or run its commands. When tooling is missing, record the gap and use the
existing proportionate Medium process. Do not report an unrun command as successful.

## Heavy and independent tests

For Heavy use specify → clarify → plan → tasks → analyze → implement. Keep the independent
plan debate and all project checks. If tooling is missing, record which step is blocked.
The independent test author starts from the specification and acceptance criteria, owns
all test changes including regressions and fixes, and verifies expected failure and
success where reproducible. The implementer owns production code only. Preserve this
separation on escalation.

## Review and merge

1. Run the relevant code, documentation and test guards and project checks. Open a scoped PR and record the actual commands, failures and omissions.
2. For Medium and Heavy, collect Neon High and Codex Bot findings on the same revision. Combine them in **one round**. Verify evidence, deduplicate and send fixes together to the respective authors. Repeat only when needed. Never count CI reruns as reviews or reset the counter on a push, rebase or handoff.
3. Allow at most **three shared rounds**. Ask the owner by decision card before each additional round. Stop early when clear and project minimums are met. P0/P1 and failed mandatory checks block merge at any round. File a linked GitHub issue for each safely deferred P2/P3 with impact and acceptance criteria. Escalate unresolved blockers. A missing required review is not a pass.
4. Verify the latest PR head, current base, mergeability and required results immediately before merging. Record the tested merge revision when CI uses one. Rerun affected checks on changes. Missing, pending, failed, cancelled or unexpectedly skipped checks are not green. Respect documented path filters.
5. The manager may merge **all tiers** once all applicable gates pass, including for money, migrations and permissions. This includes an existing automatic production deployment triggered by that merge. An explicit hold, branch restriction or unmet release prerequisite blocks the affected action.
6. Manual deployments and applying production migrations require separate explicit owner approval. If a merge would apply a production migration, obtain that approval first. Preserve backup, staging and recovery procedures. Never change deployment settings or lift a hold by inference.
7. Report the PR, tested commit, CI and reviews, deferred issues, remaining work and next recommendation in Arabic. Distinguish merged code from a verified deployment.

## Repository requirements

Keep the [release and migration checks](decisions/2026-11-19-delivery-tiers.md#start-from-current-main), migration reservations and final conflict checks. Run [the main CI suites](../.github/workflows/ci.yml) and the [analytics workflow](../.github/workflows/owner-analytics-local.yml) when its paths match. Retain project guards and record the verified base and head.
