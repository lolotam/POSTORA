# Phase 5 — publishing quotas and retry feedback

Sources: [stabilization tasks, US4–6](../superpowers/plans/2026-12-23-publish-stabilization-track-tasks.md#24-us4--reservation-mode-pr-3a--heavy), [release criteria](2026-12-23-publish-stabilization-track.md), [#760 §10](../superpowers/plans/2026-12-23-post-quota-lock-refusal-760.md#10-risks-and-open-questions), [#787](https://github.com/lolotam/POSTORA/issues/787). Base `23c69b96`. Manual planning: Spec Kit scripts/templates and graphify CLI unavailable.

## Phase End Goal

Make confirmed transient post quota lock refusals actionable in the browser and n8n without changing quota policy, lease safety or publishing outcomes. Deliver every permitted unit through verified deployment. The original reservation, override and TikTok rollout objectives remain gated; this release does not enable them.

## Ordered tasks and binary acceptance

### P1 — #787, consumer contract (Medium, active)

Depends on #760 and #777, not PR 3a. #780 and #777 shipped the database and Edge halves. `enqueue-post-publish/run.ts` returns the typed conflict for post retry, not Story retry. The browser currently tests `error` against a reason allowlist; the actual human message falls through. n8n dispatch currently maps this refusal to 502. No change to admission, status classification of other responses, worker, lease implementation, auth, billing, SQL or flags. One independent test assignment then one implementation assignment, 20 minutes each and at most two attempts per task.

- [ ] Browser: in `enqueuePostPublish.ts` document and return `{accepted:false, reason:"POST_QUOTA_LOCK_UNAVAILABLE", retryable:true}` only for retry HTTP 409 with exact `code` and boolean `retryable:true`. No quota object. In `usePostRetry.ts` show the fixed localized History message `This retry was not accepted. Please try again shortly.` using `ar/history.json`; no automatic submission. Preserve unrelated refusals, hard limits and unknown outcomes.
- [ ] n8n `postActions.ts`: document and expose that same exact delivered conflict as HTTP 409, `{success:false,error:{code:"POST_QUOTA_LOCK_UNAVAILABLE",message:"This retry was not accepted. Please try again shortly.",details:{retryable:true}}}` following the existing action error envelope. Never relay raw details. Record the normal refusal, release only the matching action claim once and skip replaced-result cleanup. Keep unrelated 409 handling, hard quota and uncertain 202 results distinct.
- [ ] Independent targeted Vitest adapter and History hook tests plus Deno `postActions.test.ts` prove both boundaries including release and preservation. No live publish or automatic retry.
- [ ] Exact-head CI and required review pass, backup and rollback prepared before deployment, merge and close #787, verify automatic Edge and browser delivery. Recover by reverting the isolated consumer change; no data reversal or replay.

### HOLD — P1 reservation switch (US4, T241–246, PR 3a)

- [ ] Deployment identity and prerequisites confirmed for the release candidate; restored compatibility and preflight evidence complete.
- [ ] Reviewed data-only migration, measured rehearsal, both lists and separate owner authorization before apply and merge.
- [ ] All six live verification outcomes recorded on the designated account. Historical checks are not release approval.

### HOLD — P2 override removal (US5, T247; depends on US4)

- [ ] Verify override-specific wording and record a restricted dry run ignoring the override.
- [ ] Owner-approved removal verified and recorded outside the repository.

### HOLD — P1 TikTok cap (US6, T250–254; depends on verified PR 3a)

- [ ] Repeat deployment and compatibility gates, resolve blocking inventory using approved policy and document privilege change and rollback.
- [ ] Approved cap change applied and merged only after the required evidence.
- [ ] Verify eleventh-post refusal, other-account success, original-target retry success and full-day new-account refusal. Record stage summary.

## Exit gate

All permitted criteria above must pass with merged revision, targeted checks, CI and release evidence. No additional review rounds or speculative tests. Escalate failure after one focused correction, and stop before spending, secrets or irreversible actions. PR 3a, dependent work, Stripe #574/#571 and #698/#697 stay out of scope. Do not start Phase 6.
