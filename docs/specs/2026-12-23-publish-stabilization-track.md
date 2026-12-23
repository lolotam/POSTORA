# Publish stabilization track — post-quota rollout, open pull requests, stabilization backlog

23 December 2026 · track document (Light) over Heavy and Medium units · base `origin/main` `341ff20c` · branch `docs/publish-stabilization-track` · [implementation plan](../superpowers/plans/2026-12-23-publish-stabilization-track.md) · [task list](../superpowers/plans/2026-12-23-publish-stabilization-track-tasks.md)

The owner set the work order on 23 December 2026: finish the post-quota rollout (stage 2), then settle the open pull requests (stage 3), then work through the rest of the publish-stabilization backlog (stage 4). This specification sequences work that is designed and approved elsewhere. It authorizes no production action. Every reserved action in section 7 still needs its own explicit approval.

The manager authored it through the Spec Kit stages (specify, clarify, plan, tasks). Spec Kit tooling is absent from this checkout: `.specify/` holds only the [constitution](../../.specify/memory/constitution.md), with no templates, scripts or commands. The artifacts use the repository's `docs/specs/`, `docs/superpowers/plans/` and `docs/runbooks/` layout instead.

## 1. Purpose

The reservation rule for post quotas and the TikTok daily cap are merged but have never been switched on. Production still counts posts by creation date. The switch waits on one migration that is merged and not applied, two P2 follow-ups that must land before reservation rollout, and two cutovers that each need an owner card. Around that track sit one reviewed pull request that has drifted behind `main` and a set of open publishing tickets. This specification fixes the order, the gates and the evidence that close each item.

## 2. Sources and precedence

Each fact keeps one home. This document links to it and does not restate it.

| Subject | Owned by |
| --- | --- |
| Twelve quota owner decisions, design, PR sequence, rollout steps 1–8, rollback, Appendix A requirements | [Post quotas counted by publish date — implementation plan](../superpowers/plans/2026-12-04-post-quota-by-publish-date.md) |
| PR 1.1 scope, acceptance, catalog contract and the function-restoration rollback | [PR 1.1 specification](2026-12-19-post-quota-races-731.md) and [plan](../superpowers/plans/2026-12-19-post-quota-races-731.md) |
| How PR 1.1 is applied to production | [the apply runbook](../runbooks/post-quota-pr1-1-migration.md) |
| #759 and #760 reproduction and acceptance | issues [#759](https://github.com/lolotam/POSTORA/issues/759) and [#760](https://github.com/lolotam/POSTORA/issues/760) |
| Tier, staffing, review rounds and merge authority | [delivery policy](../delivery-pipeline.md) and the [constitution](../../.specify/memory/constitution.md) |
| Per-ticket scope and closing evidence for stage 4 | the issues named in section 6 and the [handover report](../handover/2026-12-19-postora-handoff.md) |

Where this track document and a source disagree, the owner's latest decision wins, then the source document, then this document.

## 3. Verified current state (23 December 2026)

Merged code, deployed code and applied database changes are three different facts and are kept apart.

| Area | Merged on `origin/main` `341ff20c` | Verified in production (read-only) |
| --- | --- | --- |
| Quota PR 0, PR 1, PR 2 | #660, #730, #733 | PR 1 objects present: `post_admit_retry_targets`, `claim_post_processing`, table `post_tiktok_retry_additions`, both admission triggers |
| Quota PR 1.1 | #757, merge commit `add2b18b`; migration `20261219185000_post_quota_reservation_races_731.sql` | **Not applied.** `post_quota_usage` and `post_tiktok_daily_usage` are still `STABLE` |
| Rollout settings | — | `post_quota_rollout = {"mode": "creation_date", "public_guard": false}` and `tiktok_daily_post_cap = {"limit": 10, "enabled": false}` |
| TikTok A and B | #739, #748 | `claim_legacy_notification_snapshot` present |

Other production findings of the same date:

- PostgreSQL 17.6; database 1773 MB; host disk 22 GB free of 96 GB; about 2.9 GB of host memory available; the image production runs, `supabase/postgres:17.6.1.138`, is on the host.
- No `supabase_migrations` schema, so an applied state is proven per object and not by a ledger.
- One `user_quotas` row carries a `max_posts_per_day` override.
- The PR 1 operator steps are in place: `supabase/manual-sql/20261209124000_post_quota_verify.sql` passed. The index `idx_posts_user_reservation` is valid and ready, no row is unclassified, and `posts_created_at_not_null` is validated.
- 8 `posts` rows that target TikTok have unproven targets. All 8 are `completed` or `failed`, reserved in October 2026, and none is in the enabling scope of PR 3b.
- 22 of 27 active Instagram accounts have no `instagram_account_capabilities` row. Of those 22, 5 carry `instagram_content_publish` in their stored scopes and 17 do not. Stored scopes are a hint from connect time, not a live read.
- `claim_post_processing` answers `status = 'refused'` with `reason = 'not_found'` for a missing post, and writes one `system_logs` row per refusal.

| Open pull request | State |
| --- | --- |
| [#753](https://github.com/lolotam/POSTORA/pull/753) | Head `8ce104cf`, mergeable, 8 behind `main`. 14 checks passed and CodeRabbit skipped. 0 unresolved threads. Codex code review completed without findings on `8ce104cf` (review 2 of 3) and its security review on `95dec94`. No Neon review. `main` has not touched its two files since merge-base `900a5f0d` |
| [#589](https://github.com/lolotam/POSTORA/pull/589), [#389](https://github.com/lolotam/POSTORA/pull/389) | On HOLD by owner decision |

Also open: #759 and #760, which gate the reservation rollout; #732, #652, #647, #692, #538 and #765; TikTok follow-ups #740 to #746 and #749.

## 4. Non-goals

- No rollout switch outside PR 3a and PR 3b, and each of them only by its own owner card.
- No change to the twelve owner decisions of the quota plan.
- No resumption of #589 or #389, and no Stripe or MCP work.
- No test publishing on a customer account. Live verification uses a test account without an override.
- No performance work and no new product scope. A defect found during the track gets its own issue and the owner schedules it.
- The track branch adds documents and the release helper of US1 with its test. It changes no application code.

## 5. Stages and gates

| Stage | Scenarios | Entry | Exit |
| --- | --- | --- | --- |
| 2 — Post-quota rollout | US1 to US6 | The plan challenge is resolved | PR 3b applied, merged and verified; #731, #759 and #760 closed |
| 3 — Open pull requests | US7, US8 | Stage 2 exited | #753 merged, or blocked with a recorded reason; #589 and #389 unchanged |
| 4 — Stabilization backlog | US9 | Stage 3 exited | Every ticket in the US9 table is closed with evidence or carries a recorded owner decision |

## 6. Scenarios and acceptance criteria

### US1 — PR 1.1 is applied to production (#731)

US1 is a Heavy unit. Its tool is the release helper `scripts/deploy/post-quota-pr1-1-release.sh`, delivered under the delivery policy with an independent test author, a review and a merge. Its procedure is [the runbook](../runbooks/post-quota-pr1-1-migration.md). Production is touched only through the helper.

The release has two owner cards. The rehearsal result cannot be on a card that is asked for before the rehearsal, so the preparation is approved first and the production migration after the rehearsal passed.

1. The helper passes its tests, which cover every refusal and failure path of its contract, and is merged. Two of those paths: `REHEARSAL=1` never relaxes a check on the production database, and no step runs outside its mode.
2. `preflight` passes on production: the migration file's SHA-256 is `5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145`; at least 10 GB free; both counters `STABLE`; the eight catalog rows and OIDs equal the runbook baseline; settings as in section 3; both gateways `200`; both RPC probes answer `401` with `42501`; the PostgREST log is readable and holds a schema cache load.
3. The owner approves the preparation by card A. It names the migration file and its SHA-256, the helper's commit and its SHA-256, the pre-flight answers, the backup and the rehearsal as they run on the host, and the rollback path.
4. `backup` ends with a receipt: a `pg_dump -Fc` snapshot that lists, the five current function definitions each terminated with `;`, the catalog before the apply, and one complete copy of the migration whose hash was verified.
5. The rehearsal on an isolated restore passes. The helper identifies the restore by its network mode and its image before it writes there. `apply` runs there, `rollback-rehearsal` restores the baseline rows, and the expected catalog is recorded. The production `apply` refuses to run without that catalog.
6. The receipt, the rehearsal answers and the SHA-256 of the expected catalog are recorded on #731 and reported.
7. The owner approves the production migration by card B. It carries the rehearsal result and the rollback path. It covers one apply. A retry after any outcome needs a new card.
8. The apply runs the verified copy in one transaction that stops on the first error, as `supabase_admin`. The catalog is reconciled afterwards whatever the exit code was, and an uncertain outcome is read from the catalog, never from the exit code alone. The helper ends with an `OUTCOME` line that names the class of the outcome table of the runbook: `applied`, `rolled_back`, `applied_acknowledgement_lost` or `unexpected`.
9. `verify` passes: the counters are `VOLATILE` and `post_quota_next_local_midnight` is still `STABLE`; the OID, owner, security attribute, search path and ACL of each function are unchanged; the eight rows equal the catalog the rehearsal recorded; settings are identical to section 3; both gateways answer `200`; both RPC probes answer `401` with `42501`; the PostgREST log shows a schema cache load after the apply started; the claim RPC answers `refused` with reason `not_found`; no new claim-refusal reason appears in `system_logs`. A `200` on the REST root is never read as proof of the reload.
10. `watch` for 30 minutes passes: worker ticks in both windows, no `55P03` and no `40001`, no `PGRST202`, `PGRST204` or `PGRST205`, no new refusal reason, and a scheduled post that falls due publishes normally. If none is due, the report says so. A stop condition goes to the owner with nothing retried.
11. The apply time, exit code and verification answers are recorded on #731, and the issue is closed.

### US2 — Advisory hints stay consistent during a timezone save (#759)

Acceptance is the acceptance of the issue. Each advisory response is internally consistent across zone, day, month, reset times and counts on the owner, service and admin paths, including TikTok and the creation-date semantics. A deterministic two-session regression proves it. The fresh post-lock admission counts and the strict last-slot races still pass. The change is a separate migration with its own rollback and privilege checks, and it preserves caller contracts and rollout settings. Its production apply has its own approval and snapshot and follows the US1 apply.

The scope is four functions: `post_quota_check_service`, `post_quota_check_self`, `post_quota_status`, and `admin_post_quota_usage`, which calls the same counters directly. All four are `STABLE` and defined only in the PR 1 schema migration.

### US3 — A quota lock refusal is retryable in both retry entry points (#760)

Acceptance is the acceptance of the issue. Locking and the fail-closed admission stay. A caller receives a typed transient result, or a bounded retry that is limited to an admission proven to have rolled back. Retry with media and the action claim are covered. Deno tests cover successful recovery, persistent contention, an ambiguous network failure and a genuine quota refusal, and prove no duplicate enqueue, provider call, lost failed evidence or stale claim. Refusal logging is preserved. Nothing is redeployed by hand: the merge triggers the existing sync, verified per file by SHA-256.

Revised on 23 December 2026. The refusal has to reach the caller first. The #731 migration raises it with SQLSTATE `40001`, which PostgREST 12.2.11 retries and does not return. So US3 also delivers a forward migration that replaces the two admission functions with the refusal raised under `PT409`, a transport proof in CI, and one helper for forward migrations. It is Heavy, its migration applies after US1 and before US4, and it has two cards of its own. The current plan is [the re-plan](../superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md).

### US4 — Reservation mode is switched on (PR 3a)

PR 3a is a Heavy unit with its own specification, plan and task list, and one independent plan challenge. It delivers one data-only migration that runs the enabling procedure of quota plan §4.10 in one transaction: public guard on, audit, settle, `mode = 'reservation'`.

1. Every Appendix A item assigned to PR 3a is satisfied or rebutted with evidence in the PR: the cutover lock against row-first retry writers (HIGH), audit touches that preserve overdue reservations (HIGH, shared with PR 1), promotion of untrusted retry metadata (HIGH, shared with PR 1), a live audit that stalls post writes (MEDIUM), and a deployment gate that pins the wrong revision (MEDIUM, shared with PR 3b). Every item assigned to PR 1 and PR 2 is closed with evidence too, as Appendix A rule 2 requires of both cutovers.
2. The switch serialization of PR 1.1 covers one direction only. A writer that waited on the quota row while reservation mode was switched off is refused with `40001 POST_QUOTA_MODE_CHANGED`. Enabling has no such refusal, so the enabling procedure itself keeps writers out for the whole audit, with the lock mode its plan debate confirms and with a bounded audit duration.
3. The deployment gate runs against the revision that is actually deployed, never against the PR 2 merge commit: the SHA-256 of the six handlers of quota plan §7 step 3 (`n8n-api`, `process-post`, `enqueue-post-publish`, `partner-api`, `tiktok-review`, `mcp`) and of the shared modules they import, on the server against the `main` commit of the moment. The live web bundle calls `post_quota_status` and no longer recounts by `created_at`. `/version.json` can carry a null commit, so it is a hint and never the proof.
4. Each prerequisite is evidenced on production by an answer, not by a merged PR: the PR 0 conversion `_shared/scheduleInstant.ts` is deployed; the PR 1 operator steps pass the operator verification on the day; the #759 migration is applied; the #760 Edge changes are deployed.
5. The compatibility gate of quota plan §5 passes on a restore of a snapshot, with its record in the PR.
6. The read-only preflight lists go to the owner on the card: customers whose future days or current month already exceed their limit under the reservation count, and the audit preview.
7. The migration is rehearsed on a restore of a fresh snapshot, with the lock wait bounded and the write stall measured.
8. The owner card approves the apply. The migration is applied, then PR 3a is merged.
9. Live verification follows quota plan §7 step 5 on a test account without an override: an API create for a future day with today full returns 200; a create for a full day returns 429 with the quota object and the plan name; a web reschedule onto a full day shows the Arabic message; Publish Now with today full shows the limit text; a retry of a failed post on a full day is accepted; a direct `process-post` call for a future-scheduled post is refused. The result is recorded.

### US5 — The temporary quota override is removed (quota plan §7 step 7)

While the override stands, a refusal for that customer carries the override wording, "your account allows" with no plan name. That check of quota plan §7 step 7 is recorded before the removal. One production row carries the temporary `max_posts_per_day` override. Removing it is an owner-approved production data write. A read-only dry run with the override ignored lists the buckets that exceed the plan limits. An empty list changes nothing for the customer. A non-empty list goes to the owner before anything is written. The customer identifier and the override value stay out of the repository.

### US6 — The TikTok daily cap is switched on (PR 3b)

PR 3b is gated on verification, not on time, and it repeats the deployment gate, the compatibility gate and the prerequisite evidence of US4. Its card is requested only when all of these hold: the US4 verification is recorded; production is in `reservation` mode at the moment of the apply; the publisher build is verified again; the unproven-target inventory is empty or settled by a policy the owner approves on that card. The full inventory held 8 rows on 23 December 2026, all terminal and none in the enabling scope of PR 3b. The card carries the blocking subset counted on the day and the fallback decision. Quota plan §4.7 describes the recommended conservative policy.

1. Every Appendix A item assigned to PR 3b is satisfied or rebutted with evidence: settling queued unproven retries (HIGH, shared with PR 1), a cutover that asserts before settling the blocking inventory (MEDIUM), and the deployment gate (MEDIUM, shared with PR 3a).
2. PR 3b is a data-only migration and one privilege change: it revokes the browser's residual `DELETE` right on `platform_posts`, which the PR 1 amendment log left for this cutover. The PR states the revoke, its evidence and how it is undone.
3. Inside the migration, the blocking subset is rechecked under the cutover lock, settled by the approved policy, asserted empty, and only then is the cap enabled.
4. The migration is applied, then PR 3b is merged.
5. Verification: the eleventh post for one TikTok account is refused with its handle; a different account passes; a retry of an original target passes; a retry to a new account on a full day is refused.
6. If PR 3a is ever rolled back, the cap is disabled with it, and this scenario restarts after a new US4 verification.

### US7 — PR #753 is settled

1. The branch is rebased onto current `main`. `git range-diff` shows both patches identical to the reviewed head `8ce104cf`, and `git diff --check origin/main...HEAD` is clean.
2. CI is green on the exact final SHA. Pending, cancelled, failed or unexpectedly skipped checks are not green.
3. Neon High and Codex Bot both review the rebased head, as one shared round. The delivery policy wants both on the same revision, so the earlier Codex receipt of `8ce104cf` does not carry over. Two of three shared rounds are used, this is the third, and a further round needs an owner card. The manager triages the combined findings.
4. The manager merges after rechecking the head, the base, the mergeability and the required checks on the final SHA. The next CI run on `main` shows the lint/i18n job healthy.

### US8 — #589 and #389 stay on HOLD

Neither is rebased, merged, closed or re-reviewed. Every report lists them as unchanged. They reopen only on an owner decision.

### US9 — Each stabilization ticket is closed with evidence or a recorded decision

Every ticket starts with a re-triage on current `main`: reproduce or inspect it, confirm it is still open, and check that no other branch or session already addresses it. It then follows the delivery policy for its tier. A unit whose code needs a new function, column or constraint applies its migration by card before that code merges, because a merge deploys the code. That apply comes after the review and CI are green on the exact final SHA: a migration reaches production only from a reviewed commit, and the card names that commit and the file's SHA-256. Each TikTok ticket is triaged on its own. The order below is a recommendation, and the owner may reorder it.

| Order | Ticket | Tier | Closing evidence | Owner decision |
| --- | --- | --- | --- | --- |
| 4.1 | [#538](https://github.com/lolotam/POSTORA/issues/538) item 3 — Instagram capability rows | Heavy if rows are backfilled; none if owners reconnect | 22 of 27 active accounts have a Story refused as unverified. Closed when every active account is in one of three states: verified Story-ready, meaning a capability row with `permission_read_state = 'ok'`, non-null `scopes_read_at`, `login_kind = 'page_linked'` and `instagram_content_publish` in `granted_scopes`; covered by a documented owner-approved exception of the backfill runbook, which is an analytics-only Business success, `installed_inconclusive_exception` or `installed_non_business_exception`; or its owner was asked to reconnect | Backfill under the [backfill runbook](../runbooks/instagram-capability-backfill.md) with its three owner cards, each exception with its own card, or ask owners to reconnect. A backfill cannot grant a missing `instagram_content_publish` scope: an account without it still needs a reconnect before Stories work. On 23 December 2026 that was 17 of the 22 accounts, so a backfill can help at most 5 |
| 4.2 | #538 item 5 — Arabic Story error explanations | Light or small Medium, fixed at triage | Every code in `src/components/history/errorExplanations.ts`, including `story_account_type_unverified`, has an Arabic text in the history dialog | None |
| 4.3 | [#765](https://github.com/lolotam/POSTORA/issues/765) — repair after a refused recovered Unsplash submission | Medium | Acceptance of the issue: the same row is repaired and publishing is requested once | None |
| 4.4 | #538 item 4 — `publish_kick_failed` context | Medium | The log row carries the post status and names the 20-minute stale threshold | None |
| 4.5 | [#732](https://github.com/lolotam/POSTORA/issues/732) — PR 2 polish | Medium | The three items of the issue are verified | None |
| 4.6 | #538 item 1 — Story retry that cannot help | Heavy (migration) | Retry is not offered for `story_account_not_business`, and `retry_instagram_story` refuses non-authoritative scopes | None |
| 4.7 | TikTok follow-ups [#740](https://github.com/lolotam/POSTORA/issues/740), [#741](https://github.com/lolotam/POSTORA/issues/741), [#742](https://github.com/lolotam/POSTORA/issues/742), [#744](https://github.com/lolotam/POSTORA/issues/744), [#745](https://github.com/lolotam/POSTORA/issues/745), [#746](https://github.com/lolotam/POSTORA/issues/746), [#749](https://github.com/lolotam/POSTORA/issues/749) | Medium; a forward migration is Heavy | Acceptance of each issue, with its SQL and Deno suites passing. #741 is triaged first against the fan-out rotation migration `20261216150000`, which already exists | Each production apply |
| 4.8 | [#743](https://github.com/lolotam/POSTORA/issues/743) — credential revision on status observations | Heavy (credential security) | Acceptance of the issue | Production apply |
| 4.9 | [#647](https://github.com/lolotam/POSTORA/issues/647) — row-revision fencing | Heavy (migration) | Acceptance of the issue | Production apply before the code merges |
| 4.10 | [#692](https://github.com/lolotam/POSTORA/issues/692) — atomic Canvas RPC | Heavy (migration) | A failed post insert leaves zero orphaned `media_files` rows | Production apply before the code merges |
| 4.11 | [#652](https://github.com/lolotam/POSTORA/issues/652) — usage ledger | Heavy (migration) | Publish, delete and publish again on the same day cannot exceed the plan limit | Counting policy; production apply before the code merges |
| 4.12 | #538 item 2 — partial post status | Heavy (migration and frontend) | `get_post`, MCP and the partner webhook report a partial result the way the history UI does | Product decision |
| 4.13 | #538 item 6 — Threads media timeout | Owner decision | The two `failed` posts are settled | Whether to publish them again |

## 7. Reserved actions and owner decisions

The manager merges every tier once its gates pass. The actions below stay with the owner.

| Action | Scenario | Approval |
| --- | --- | --- |
| Prepare the #731 release on the host: `backup` and the rehearsal on an isolated restore | US1 | Card A with the migration file and its SHA-256, the helper's commit and its SHA-256, the pre-flight answers and what the preparation does on the host |
| Apply `20261219185000_post_quota_reservation_races_731.sql` to production | US1 | Card B with the receipt, the rehearsal result, the SHA-256 of the expected catalog and the rollback path. One apply; a retry after any outcome needs a new card |
| Prepare the #760 release on the host: `backup` and the rehearsal on an isolated restore of the state after #731 | US3 | Card C with the migration file and its SHA-256, the manifest, the helper's commit and its SHA-256, the transport proof, the pre-flight answers and what the preparation does on the host |
| Apply `20261223235000_post_quota_lock_refusal_760.sql` to production | US3 | Card D with the receipt, the rehearsal result, the SHA-256 of the expected catalog and the rollback path. One apply; a retry after any outcome needs a new card |
| Apply the #759 migration to production | US2 | Card, after a snapshot; follows the #760 apply |
| Apply the PR 3a migration (guard on, reservation mode) | US4 | Card with the over-limit list and the audit preview |
| Name or approve the test account for live verification | US4 | Owner |
| Remove the temporary quota override | US5 | Approval after the read-only dry run |
| Apply the PR 3b migration (TikTok cap on) | US6 | Card with the fallback policy for the unproven-target rows |
| Backfill Instagram capability rows | 4.1 | Decision, then the three owner cards of the backfill runbook |
| Partial post status; publishing the two timed-out Threads posts again | 4.12, 4.13 | Product decisions |
| Apply a later Heavy migration to production (#538 item 1, #647, #692, #652, #743 and the TikTok forward migrations) | US9 | A card per migration, after its review and CI and before the code that needs it merges |

## 8. Success criteria

1. Production runs reservation mode and the TikTok daily cap, each switched on by its own approved card and verified by quota plan §7 steps 5 and 6.
2. #731, #759 and #760 are closed with recorded evidence.
3. #753 is merged with green CI on its final head and both reviews on that head. #589 and #389 are unchanged.
4. Every stage 4 ticket is closed with its closing evidence, or carries a recorded owner decision.
5. Every report separates merged code, verified deployment and applied migrations.

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| A publisher regression right after the US1 apply, because the claim RPC is one of the five replaced functions | A tested release helper, one hash-verified copy applied in a single transaction, a fresh snapshot, a rollback artifact that the rehearsal replayed and that is checked against the receipt before any replay, a catalog compared with the catalog the rehearsal recorded, and a 30-minute log watch with stop conditions |
| A failed or interrupted apply leaves a state nobody expected | The catalog is reconciled after every apply, whatever the exit code was. The outcome is read from the catalog and never from the exit code alone |
| A schema cache reload of PostgREST fails without a gateway going down | The reload has its own evidence: a `Schema cache loaded` line after the apply started, two RPC probes with a pinned answer, and no `PGRST202`, `PGRST204` or `PGRST205` in the watch window. A `200` on the REST root is availability only |
| The rehearsal flag is used against the production database and skips the expected catalog | The helper has two modes only. A rehearsal container is identified by its network mode and its image before any rehearsal write, and the production container can never pass that identification |
| Owner approvals are the critical path | US1 has two cards, preparation and production migration. Units that touch no production state (the design, the tests and the code of US3, US2 until its apply, unit specifications, read-only preflights) run inside the waits |
| #753 has one shared review round left | One combined round of Neon High and Codex Bot on the final head. A P0 or P1 finding goes to an owner card |
| The PR 3a cutover stalls post writes or deadlocks against a row-first retry writer | Its Appendix A items are merge conditions, and the migration is rehearsed on a snapshot restore |
| The PR 3b inventory is not empty (8 rows in the full inventory) | The owner decides the fallback policy on the card, which carries the blocking subset |
| A long stage drifts from `main` | Fetch, rebase and recheck migration versions before every merge |
| Another session works the same ticket | Check open pull requests and active branches before each unit |
| This workspace has no PostgreSQL, Docker or Deno | CI is the authority for SQL and Deno suites, and reports name the local checks that could not run |

## 10. Assumptions, gaps and open questions

- **Spec Kit tooling is absent.** The stages were followed by hand in the repository's docs layout.
- **Role order for this document.** The track documents are Light and were written by the manager, because the owner asked this thread for them. Astra 6.3 High challenged the plan once and returned BLOCK with nine objections. Its first resolution check kept three of them open and raised three new problems, and its second found those six resolved and raised one more. All thirteen were verified against the sources, and where a fact was in question against production read-only, and resolved in these documents. The record is in the [task list](../superpowers/plans/2026-12-23-publish-stabilization-track-tasks.md#review-and-challenge-log). Fable 5.2 is on a disabled provider instance.
- **No separate staging database is known.** Rehearsals use a restore of a fresh snapshot in an isolated container on the Contabo host.
- **Clarify record.** No question blocks US1. The questions below are asked on the card that needs the answer, not earlier.
- **Open questions for later cards:** which test account the US4 verification uses; the fallback policy for the 8 unproven-target rows (US6); backfill or reconnect for capability rows (4.1); the partial-status product decision (4.12); whether to publish the two Threads posts again (4.13).
