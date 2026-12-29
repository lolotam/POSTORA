# Phase 6 — publishing integrations

Base `21f4ef1e`. [US9 acceptance](2026-12-23-publish-stabilization-track.md#us9--each-stabilization-ticket-is-closed-with-evidence-or-a-recorded-decision) and [T401–T413](../superpowers/plans/2026-12-23-publish-stabilization-track-tasks.md#stage-4--stabilization-backlog), plus the phase inventory #245, #550 and #556. Manual specification and task list: Spec Kit scripts/templates and graphify CLI unavailable.

## Phase End Goal

Make publishing failures understandable and recoverable without duplicate publication or lost user intent. Deliver permitted Instagram, composer, scheduling and TikTok fixes and verify the deployed behavior. Keep the reservation switch, credential changes, migrations, production data operations and all other Heavy work out of this release.

## Ordered tasks and binary acceptance

Each row is a bounded work unit. Use one targeted proof of each changed behavior. Existing fixes require evidence, not reimplementation. Stop at 20 minutes or two attempts per assignment and escalate unresolved blockers. No live publish, account contact or paid service call. Do not close a parent issue while held items remain.

| Unit | Pass only if | Evidence |
| --- | --- | --- |
| P2 T402 #538.5 History Story messages (Light) | All eight Story codes in `errorExplanations.ts` have Arabic titles, explanations and next steps in the details dialog, including type unverified. Preserve English defaults, unknown-outcome advice and non-Story behavior. | Targeted History translation test; no new missing or orphaned history keys. |
| P2 T403 #765 Unsplash repair | Only explicit repair edits the same pending, owned, unaccepted row. Preserve original intent until chosen; concurrent acceptance cannot be overwritten. Corrected submission requests publish once. Keep changed intent, foreign rows and uncertain reads safe. | Composer recovery fixture including one warning attempt with original key and intent. Stop if a new database contract is required. |
| P2 T404 #538.4 kick diagnostics | `publish_kick_failed` records the observed post status separately from HTTP status and states the 20-minute stale threshold. Failed reads do not invent state or resubmit. | Targeted enqueue failure fixture. |
| P3 T405 #732 composer polish | Edit remount retains the quota refusal. Schedule documentation distinguishes a parked partner draft from browser publish now. Enqueue imports the public quota barrel. | Targeted refusal/remount assertion and import/document inspection. |
| P2 #556 refresh reporting | Reconcile #594 with remaining items. Capped backlog does not add skipped history per account; oldest due includes accounts without cadence. Null-expiry coverage is not counted healthy without evidence. | Focused reporting fixtures only; protected authority, credential and lease changes held. |
| P2 #245 TikTok review | Credit #518/#522 and existing implementation only where verified. Check remaining draft duplicate prevention and the 390px/keyboard/RTL evidence against existing fixtures. No second draft on repeat create if supported without schema changes. | Existing review tests and permitted local UI evidence; real account/portal or SELF_ONLY actions need separate authorization. |
| P2 T407 #741 TikTok fairness, first TikTok triage | Verify the existing `20261216150000` rotation, delayed eligibility, sixth parent progress and stale lease rejection against the issue. No duplicate dispatch or notification. | Existing Q1–Q5 and recovery evidence; do not claim missing race proof. |
| P2 T407 #742 independent fixture | Simulated orphan refusal must not mutate the result. Cover `submission_superseded`, `target_exists` and preserve successful settlement. | Targeted status refresh tests. Same-ID registration must keep the original status clock; SQL change held. |
| P2 T407 #746 handoff documentation | Distinguish notification claim from confirmed delivery; record safe recovery constraints without reopening a publish or promising exactly-once delivery. | Match runbook to actual worker and claim. Durable infrastructure changes held. |

## Blocked dependencies and decisions

- T401 #538.3 / #550: backfill and atomic attribution are Heavy. Coverage requires Story-ready evidence, an approved exception or an actual reconnect request per account. No outreach without approval. T406 #538.1 requires both no futile retry and authoritative scopes; T412 #538.2 requires agreed partial status across UI, API, MCP and webhook. Both require migrations. T413 #538.6 requires an owner decision for two failed Threads posts; no replay.
- T407/T408: re-triage against main separately. #740 freezes public handles for ordinary and review links without inventing URLs; #743 binds status to the credential revision; #744 accepts equivalent schedule instants across zones but rejects changes; #745 reports actual parent status without expanding event delivery; #749 recovers one original notification without resending siblings. Changes requiring SQL, authentication or durable workers are Heavy, not authorized. Likewise #245 index or persistent draft-key migrations and #556 protected refresh authority changes.
- T409 #647 requires row-revision fencing against stale writes; T410 #692 requires atomic Canvas inserts with zero orphan media on refusal; T411 #652 requires a durable ledger so deletion cannot restore usage. All require Heavy work. PR 3a, Stripe #574/#571 and #698/#697 stay on HOLD.

## Release gate

For each permitted unit: independent tests and mandatory review where required, targeted proof, green CI on the exact head, scoped source backup and checked reverse patch before merge/automatic deployment, then release verification. No manual deployment or production migration. Phase 6 is complete only with merged and verified evidence for every permitted unit, named holds and a short report with PR and verification links.
