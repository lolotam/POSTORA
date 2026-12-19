# Delivery tiers: Light / Medium / Heavy Implementation Pipeline

Date: 2026-11-19. Decided by Waleed. Relayed by the PosPay manager thread (reference: PosPay PP-195, `lolotam/PayPos.systems#1085`).

## Current workflow

Waleed approved this workflow on 2026-12-19 for new tasks and the remaining stages of [#731](https://github.com/lolotam/POSTORA/issues/731). Keep completed work. Use the new assignments at the next handoff. This decision supersedes the earlier model order, Heavy planning debate and final Claude review. The tier card, scoped commits, ownership of production decisions and release approvals still apply.

### Start from current main

Both the orchestrator and the implementer run `git fetch origin main` before starting work. Start a new task branch at `origin/main`. On an existing task branch, preserve unrelated work and run `git rebase origin/main` before continuing. Check that the work has not already landed through a squash merge. Repeat the fetch and rebase before handoff, push and merge. In a shared checkout, let one writer finish before the other rebases.

For each new migration, the orchestrator and implementer agree on a unique version.

1. Check the version prefixes in `supabase/migrations/` on current main, active branches and open PRs.
2. Use UTC minute `50` for the online session and minute `10` for the local session. Order consecutive files by seconds and coordinate distinct slots within each session.
3. Choose a version later than the newest migration on `origin/main` and all dependencies. Compare all 14 digits even if the descriptions differ. Record the reserved `YYYYMMDDHHMMSS_description.sql` in the brief and PR.
4. Check again after each rebase and immediately before merge. Renumber only an unmerged, unapplied migration owned by this task, update references and rerun the database harness. Escalate any collision involving an applied migration to Waleed.

### Assignments

| Stage | Owner | Required output |
| --- | --- | --- |
| Specification and plan | Codex, the orchestrator | Use `speckit-specify` for scope and testable acceptance criteria, then `speckit-plan` for the implementation plan and `speckit-tasks` for ordered work and verification. Include dependencies, affected files, rollout and rollback where relevant. |
| Implementation and every fix | OpenCode GLM 5.3 Flash, **high** effort (`zai-coding-plan/glm-5.3-flash`) | Implement the agreed tasks, add regression tests, run the tier guards and return a scoped commit with verification results. |
| Independent review | Antigravity Neon, **high** effort (`gemini-4-neon`) | Run `waleed_general_reviewer` on the complete change against its base. Report evidence, impact, test coverage and skipped checks. Leave edits to GLM. |
| Decisions and delivery | Codex, the orchestrator | Verify findings, assign priorities, dispatch accepted fixes to GLM, check results, open the PR and manage CI and reviews through the tier gates. |

Use the project-local skills in `.agents/skills/`. Check the Spec Kit templates, scripts and prerequisites in the working checkout before planning. If a model, effort setting or skill is unavailable, report the gap and continue independent work. Get Waleed's direction before substituting a model. Never claim an unavailable check ran.

The orchestrator handles Light documentation directly without a separate skill or review requirement. For implementation work, follow the assignments above. Medium requires GLM to run `clean-code-guard` and `test-guard` after testing. Heavy also requires `waleed-security-reviewer`. Include the tier, any exception, the base commit, relevant architecture sections and verification commands in every delegation.

### Decide which findings to fix

Codex checks each Neon, Codex bot and other review finding against the current diff and the affected path **before** sending work to GLM. Record the source, file and line, trigger, expected and observed behavior, and the decision. Preserve the reviewer's original severity and confidence alongside the delivery priority.

| Decision | Evidence and action |
| --- | --- |
| P0 | Critical confirmed defect such as cross-tenant access or irreversible data loss. Block merge and fix first. |
| P1 | Confirmed serious failure such as duplicate publication or incorrect quota enforcement. Block merge until verified fixed. |
| P2 | Confirmed lower-impact defect. Send it for repair within the budget and track any remainder in a linked issue. |
| Rejected or unconfirmed | Explain the counterevidence, duplicate, obsolete code, preference or missing reproduction. Investigate uncertainty before dispatch. A speculative report alone does not justify an edit. |

Send GLM only accepted defects, with evidence and a regression check for each. Verify the resulting diff and targeted tests. Record what was fixed, rejected or deferred and why.

### Two independent review limits

For implementation work, count reviews separately from CI checks. The Light documentation path keeps its green-CI merge rule.

1. **Before the PR, at most 3 Neon review rounds.** Each round covers one independent review, Codex triage, GLM fixes where needed and verification. Stop early when clear. Open the PR after local review and verification, including the tier, exceptions, remaining findings and test results.
2. **On the PR, at most 3 Codex bot rounds.** Run CI and check the GitHub Codex review for the current head. For each round, triage the findings, send confirmed bugs to GLM, verify the fixes and push the updated head. Rerun CI after changes. Diagnose CI failures and send reproducible code or test defects to GLM. Track CodeRabbit and MergePilot findings through the same triage. For Medium and Heavy, report any of those two bots skipped after being stuck for more than an hour.
3. Track the two counts separately in the PR. A fix push, rebase or CI rerun does not reset either count. At either cap, unresolved P0/P1 findings block merge and go to Waleed. File linked issues for outstanding P2 findings. Never start a fourth round.

### Before merge

Fetch and rebase again if main advanced. Resolve conflicts on the task branch first, preserving both intended changes. Have GLM repair code conflicts. Review the rebased commits with `git range-diff`, run `git diff --check origin/main...HEAD` and rerun affected tests. When updating a previously pushed rebased branch, check for collaborators' commits and use `--force-with-lease=refs/heads/<branch>:<verified-sha>` only on the task branch. Stop if the lease fails and reconcile the new commits. Recheck mergeability, migration versions and green CI on the exact final SHA. If main advances again, repeat the check. Apply all tier-specific approval, snapshot and HOLD rules.

## Historical decisions

The dated notes below describe the previous workflow. The current workflow above takes precedence, including the decision to assign Neon to review.

### Owner words (verbatim)

«ابعت بقي ملفات وخطة ال3 pip lines دي لكل المديرين علشان يسجلوها وينفزوها كقاعدة عنهم في كل الشغل ويعملولها merg علطول بدون مراجعة light task كاضافة وثائق في ملفات المشاريع cladue.md file and agent file»

### Decision

The three delivery tiers are recorded as a standing rule in `CLAUDE.md` and `AGENTS.md` (section "Delivery tiers (Light / Medium / Heavy Implementation Pipeline)"). Adding that section is itself a Light task, merged on green CI without waiting for review bots.

### Conflicts with earlier project rules and how they were resolved

- Earlier rule: a PR merges only after Waleed says to merge. The tiers replace it for Light work (merge on green CI). A PR that has a migration, money or permissions/auth still merges only after Waleed's card approval.
- Earlier rule: every PR is held for review bots. Light skips the bot wait; Medium and Heavy keep it.
- The implementer order in the tiers (Kimi, MiniMax, GLM, Grok, Claude Sonnet) differs from the earlier instruction of 2026-11-19 that put Antigravity (Gemini 4 Neon, high) first and OpenCode GLM 5.3 Fast as its fallback. This record follows the tier text; whether Antigravity keeps a place in front of the list is left to Waleed.

### Update 2026-11-20: skills per tier and implementer lane

- Waleed agreed to record the skills per tier: Light none; Medium `clean-code-guard` and `test-guard` run by the implementer; Heavy adds `waleed-security-reviewer`; the manager runs `/code-review` once on the whole PR at the end (it is built into Claude Code and not available to other CLIs).
- Waleed replaced Grok with OpenCode `zai-coding-plan/glm-5.3-flash` in the implementer order. The `vercel/zai/...` GLM ids fail on the Vercel free tier and must not be used.
- Still open for Waleed: whether Antigravity (Gemini 4 Neon, high) keeps a place in front of Kimi, as he asked on 2026-11-19.

### Update 2026-11-20 (opening sessions)

- Waleed made it a standing rule that every session the manager opens goes through `delegate_task` (it notifies the manager when the work finishes); another tool is allowed only with "message me when done" in the brief, and running sessions are never polled.

### Update 2026-12-08: Heavy plan author

- Waleed replaced Claude Fable 5.2 with Antigravity Carbon (`gemini-4-carbon`, medium effort) as the implementation plan author for Heavy tasks («بس شيل Claude fabel من كتابة الخطة وخلي antigravity carbone for plane»).

### Update 2026-12-19 — implementation model for all tiers

Waleed selected OpenCode GLM 5.3 Flash for every Light, Medium and Heavy implementation. Use `providerInstanceId` `opencode` and model `zai-coding-plan/glm-5.3-flash`. This replaces the previous fallback order and closes the question about Antigravity's place in that order. If the target is unavailable or out of quota, pause that implementation and report the blocker to Waleed. Switching to another provider or model requires his decision.

The manager coordinates implementation. The fixed implementer target in this entry stays in force. The statement that the existing planning, debate and review rules remain unchanged was true when this entry was written; the planning and review assignments were superseded later on 2026-12-19 by the [Current workflow](#current-workflow) above. See the [online handoff](../handover/handoff-postora-online-731.md).
