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

Other production findings of the same date: PostgreSQL 17.6; database 1773 MB; host disk 22 GB free of 96 GB; no `supabase_migrations` schema, so an applied state is proven per object and not by a ledger; one `user_quotas` row carries a `max_posts_per_day` override; 8 `posts` rows that target TikTok have unproven targets, which is the full inventory and not its blocking subset; 22 of 27 active Instagram accounts have no `instagram_account_capabilities` row.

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
- This branch changes documentation only.

## 5. Stages and gates

| Stage | Scenarios | Entry | Exit |
| --- | --- | --- | --- |
| 2 — Post-quota rollout | US1 to US6 | The plan challenge is resolved | PR 3b applied, merged and verified; #731, #759 and #760 closed |
| 3 — Open pull requests | US7, US8 | Stage 2 exited | #753 merged, or blocked with a recorded reason; #589 and #389 unchanged |
| 4 — Stabilization backlog | US9 | Stage 3 exited | Every ticket in the US9 table is closed with evidence or carries a recorded owner decision |

## 6. Scenarios and acceptance criteria

### US1 — PR 1.1 is applied to production (#731)

The owner approves the apply by a card that names the migration file, its SHA-256, the pre-flight answers and the rollback path. The apply follows [the runbook](../runbooks/post-quota-pr1-1-migration.md).

1. Pre-flight answers on production match the runbook: file SHA-256 `5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145`; both counters `STABLE`; each of the five functions defined once, owned by `supabase_admin`, `SECURITY DEFINER`, `search_path = public, pg_temp`; definition hashes equal to the runbook baseline; settings as in section 3.
2. Before the apply, a fresh `pg_dump -Fc` snapshot and a mode-`0600` copy of the five current function definitions are stored, and their path, byte size and SHA-256 are recorded.
3. The apply runs from the fetched commit `add2b18b` after the hash gate, in one transaction that stops on the first error, as `supabase_admin`. A failed apply changes nothing.
4. After the apply, `post_quota_usage` and `post_tiktok_daily_usage` are `VOLATILE`, `post_quota_next_local_midnight` is still `STABLE`, and each of the five functions keeps its signature, OID, owner, security attribute, search path and ACL. No overload was added.
5. Rollout settings are identical to section 3. Nothing is enabled.
6. `claim_post_processing` answers `not_found` for a random UUID, and the REST and functions gateways answer as before the apply.
7. Worker and function logs for the 30 minutes after the apply show no new claim error, and a scheduled post that falls due in that window publishes normally. If none is due, the report says so.
8. The snapshot receipt, apply time, exit code and verification answers are recorded on #731, and the issue is closed.

### US2 — Advisory hints stay consistent during a timezone save (#759)

Acceptance is the acceptance of the issue. Each advisory response is internally consistent across zone, day, month, reset times and counts on the owner, service and admin paths, including TikTok and the creation-date semantics. A deterministic two-session regression proves it. The fresh post-lock admission counts and the strict last-slot races still pass. The change is a separate migration with its own rollback and privilege checks, and it preserves caller contracts and rollout settings. Its production apply has its own approval and snapshot and follows the US1 apply.

### US3 — A quota lock refusal is retryable in both retry entry points (#760)

Acceptance is the acceptance of the issue. Locking and the fail-closed admission stay. A caller receives a typed transient result, or a bounded retry that is limited to an admission proven to have rolled back. Retry with media and the action claim are covered. Deno tests cover successful recovery, persistent contention, an ambiguous network failure and a genuine quota refusal, and prove no duplicate enqueue, provider call, lost failed evidence or stale claim. Refusal logging is preserved. Nothing is redeployed by hand: the merge triggers the existing sync, verified per file by SHA-256.

### US4 — Reservation mode is switched on (PR 3a)

PR 3a is a Heavy unit with its own specification, plan and task list, and one independent plan challenge. It delivers one data-only migration that runs the enabling procedure of quota plan §4.10 in one transaction: public guard on, audit, settle, `mode = 'reservation'`.

1. Every Appendix A item assigned to PR 3a is satisfied or rebutted with evidence in the PR: the cutover lock against row-first retry writers (HIGH), audit touches that preserve overdue reservations (HIGH, shared with PR 1), promotion of untrusted retry metadata (HIGH, shared with PR 1), a live audit that stalls post writes (MEDIUM), and a deployment gate that pins the wrong revision (MEDIUM, shared with PR 3b).
2. The enabling procedure respects the switch serialization PR 1.1 introduced: a writer that waited on the quota row while the mode changed is refused with `40001 POST_QUOTA_MODE_CHANGED`.
3. The read-only preflight lists go to the owner on the card: customers whose future days or current month already exceed their limit under the reservation count, and the audit preview.
4. Before the apply, the deployed Edge Functions and the web build are verified against the revision that is actually deployed, not against the PR 2 merge commit.
5. The migration is rehearsed on a restore of a fresh snapshot, with the lock wait bounded and the write stall measured.
6. The owner card approves the apply. The migration is applied, then PR 3a is merged.
7. Live verification follows quota plan §7 step 5 on a test account without an override: an API create for a future day with today full returns 200; a create for a full day returns 429 with the quota object and the plan name; a web reschedule onto a full day shows the Arabic message; Publish Now with today full shows the limit text; a retry of a failed post on a full day is accepted; a direct `process-post` call for a future-scheduled post is refused. The result is recorded.

### US5 — The temporary quota override is removed (quota plan §7 step 7)

One production row carries a temporary `max_posts_per_day` override. Removing it is an owner-approved production data write. A read-only dry run with the override ignored lists the buckets that exceed the plan limits. An empty list changes nothing for the customer. A non-empty list goes to the owner before anything is written. The customer identifier and the override value stay out of the repository.

### US6 — The TikTok daily cap is switched on (PR 3b)

PR 3b is gated on verification, not on time. Its card is requested only when all of these hold: the US4 verification is recorded; production is in `reservation` mode at the moment of the apply; the publisher build is verified again; the unproven-target inventory is empty or settled by a policy the owner approves on that card. The full inventory holds 8 rows today, so the card carries the blocking subset and a fallback decision. Quota plan §4.7 describes the recommended conservative policy.

1. Every Appendix A item assigned to PR 3b is satisfied or rebutted with evidence: settling queued unproven retries (HIGH, shared with PR 1), a cutover that asserts before settling the blocking inventory (MEDIUM), and the deployment gate (MEDIUM, shared with PR 3a). The browser's residual `DELETE` right on `platform_posts` is closed there, as the PR 1 amendment log records.
2. The migration is applied, then PR 3b is merged.
3. Verification: the eleventh post for one TikTok account is refused with its handle; a different account passes; a retry of an original target passes; a retry to a new account on a full day is refused.
4. If PR 3a is ever rolled back, the cap is disabled with it, and this scenario restarts after a new US4 verification.

### US7 — PR #753 is settled

1. The branch is rebased onto current `main`. `git range-diff` shows both patches identical to the reviewed head `8ce104cf`, and `git diff --check origin/main...HEAD` is clean.
2. CI is green on the exact final SHA. Pending, cancelled, failed or unexpectedly skipped checks are not green.
3. Neon High reviews the final head and the manager triages the findings. The completed Codex review of `8ce104cf` stands for the identical patch. Two of three shared review rounds are used, and a further round needs an owner card.
4. The manager merges. The next CI run on `main` shows the lint/i18n job healthy.

### US8 — #589 and #389 stay on HOLD

Neither is rebased, merged, closed or re-reviewed. Every report lists them as unchanged. They reopen only on an owner decision.

### US9 — Each stabilization ticket is closed with evidence or a recorded decision

Every ticket starts with a re-triage on current `main`: reproduce or inspect it, confirm it is still open, and check that no other branch or session already addresses it. It then follows the delivery policy for its tier. The order below is a recommendation, and the owner may reorder it.

| Order | Ticket | Tier | Closing evidence | Owner decision |
| --- | --- | --- | --- | --- |
| 4.1 | [#538](https://github.com/lolotam/POSTORA/issues/538) item 3 — Instagram capability rows | Heavy if rows are backfilled; none if owners reconnect | 22 of 27 active accounts have a Story refused as unverified. Closed when every active account either has a capability row with `permission_read_state = 'ok'` or its owner was asked to reconnect | Backfill under the [backfill runbook](../runbooks/instagram-capability-backfill.md), or ask owners to reconnect |
| 4.2 | #538 item 5 — Arabic Story error explanations | Light or small Medium, fixed at triage | Every code in `src/components/history/errorExplanations.ts`, including `story_account_type_unverified`, has an Arabic text in the history dialog | None |
| 4.3 | [#765](https://github.com/lolotam/POSTORA/issues/765) — repair after a refused recovered Unsplash submission | Medium | Acceptance of the issue: the same row is repaired and publishing is requested once | None |
| 4.4 | #538 item 4 — `publish_kick_failed` context | Medium | The log row carries the post status and names the 20-minute stale threshold | None |
| 4.5 | [#732](https://github.com/lolotam/POSTORA/issues/732) — PR 2 polish | Medium | The three items of the issue are verified | None |
| 4.6 | #538 item 1 — Story retry that cannot help | Heavy (migration) | Retry is not offered for `story_account_not_business`, and `retry_instagram_story` refuses non-authoritative scopes | None |
| 4.7 | TikTok follow-ups [#740](https://github.com/lolotam/POSTORA/issues/740) to [#746](https://github.com/lolotam/POSTORA/issues/746), [#749](https://github.com/lolotam/POSTORA/issues/749) | Medium; a forward migration is Heavy | Acceptance of each issue, with its SQL and Deno suites passing | Each production apply |
| 4.8 | [#647](https://github.com/lolotam/POSTORA/issues/647) — row-revision fencing | Heavy (migration) | Acceptance of the issue | Production apply |
| 4.9 | [#692](https://github.com/lolotam/POSTORA/issues/692) — atomic Canvas RPC | Heavy (migration) | A failed post insert leaves zero orphaned `media_files` rows | Production apply |
| 4.10 | [#652](https://github.com/lolotam/POSTORA/issues/652) — usage ledger | Heavy (migration) | Publish, delete and publish again on the same day cannot exceed the plan limit | Counting policy; production apply |
| 4.11 | #538 item 2 — partial post status | Heavy (migration and frontend) | `get_post`, MCP and the partner webhook report a partial result the way the history UI does | Product decision |
| 4.12 | #538 item 6 — Threads media timeout | Owner decision | The two `failed` posts are settled | Whether to publish them again |

## 7. Reserved actions and owner decisions

The manager merges every tier once its gates pass. The actions below stay with the owner.

| Action | Scenario | Approval |
| --- | --- | --- |
| Apply `20261219185000_post_quota_reservation_races_731.sql` to production | US1 | Card with file, SHA-256, pre-flight answers and rollback path |
| Apply the #759 migration to production | US2 | Card, after a snapshot; follows the US1 apply |
| Apply the PR 3a migration (guard on, reservation mode) | US4 | Card with the over-limit list and the audit preview |
| Name or approve the test account for live verification | US4 | Owner |
| Remove the temporary quota override | US5 | Approval after the read-only dry run |
| Apply the PR 3b migration (TikTok cap on) | US6 | Card with the fallback policy for the unproven-target rows |
| Backfill Instagram capability rows | 4.1 | Decision, then the trial card the backfill runbook requires |
| Partial post status; publishing the two timed-out Threads posts again | 4.11, 4.12 | Product decisions |
| Apply a later Heavy migration to production (#538 item 1, #647, #692, #652, TikTok forward migrations) | US9 | A card per migration |

## 8. Success criteria

1. Production runs reservation mode and the TikTok daily cap, each switched on by its own approved card and verified by quota plan §7 steps 5 and 6.
2. #731, #759 and #760 are closed with recorded evidence.
3. #753 is merged with green CI on its final head and a Neon review. #589 and #389 are unchanged.
4. Every stage 4 ticket is closed with its closing evidence, or carries a recorded owner decision.
5. Every report separates merged code, verified deployment and applied migrations.

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| A publisher regression right after the US1 apply, because the claim RPC is one of the five replaced functions | Hash-gated apply in one transaction, fresh snapshot, saved prior definitions, catalog comparison and a 30-minute log watch |
| Owner approvals are the critical path | Units that touch no production state (US3, unit specifications, read-only preflights) run inside the waits |
| #753 has one shared review round left | One Neon round on the final head. A P0 or P1 finding goes to an owner card |
| The PR 3a cutover stalls post writes or deadlocks against a row-first retry writer | Its Appendix A items are merge conditions, and the migration is rehearsed on a snapshot restore |
| The PR 3b inventory is not empty (8 rows in the full inventory) | The owner decides the fallback policy on the card, which carries the blocking subset |
| A long stage drifts from `main` | Fetch, rebase and recheck migration versions before every merge |
| Another session works the same ticket | Check open pull requests and active branches before each unit |
| This workspace has no PostgreSQL, Docker or Deno | CI is the authority for SQL and Deno suites, and reports name the local checks that could not run |

## 10. Assumptions, gaps and open questions

- **Spec Kit tooling is absent.** The stages were followed by hand in the repository's docs layout.
- **Role order for this document.** The track documents are Light and were written by the manager, because the owner asked this thread for them. Astra 6.3 High challenges the plan once. Fable 5.2 is on a disabled provider instance.
- **No separate staging database is known.** Rehearsals use a restore of a fresh snapshot in an isolated container on the Contabo host.
- **Clarify record.** No question blocks US1. The questions below are asked on the card that needs the answer, not earlier.
- **Open questions for later cards:** which test account the US4 verification uses; the fallback policy for the 8 unproven-target rows (US6); backfill or reconnect for capability rows (4.1); the partial-status product decision (4.11); whether to publish the two Threads posts again (4.12).
