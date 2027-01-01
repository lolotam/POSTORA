# Postora delivery roadmap — 10 phases

Owner decision, 2026-12-30. This is the index for the project-wide delivery plan. The 28 December audit (Phase 0) precedes the **10 delivery phases** and is not counted. This amendment extends the original eight-phase plan; it does not renumber feature-specific plans or authorize additional execution.

| Phase | Delivery scope | Delivery record |
| --- | --- | --- |
| 1 | Background-job cleanup without losing Story links | Delivered, #804 |
| 2 | Webhook receipt accuracy and operational diagnosis | Delivered, #805 |
| 3 | Ownership, data minimization and media integrity | Delivered in the revised scope, #807–#812; #621 deferred |
| 4 | Subscription and AI eligibility surfaces | Permitted scope delivered, #816; commercial changes held |
| 5 | [Retry refusal and quota behavior](../specs/2026-12-29-phase5-retry-lock-787.md) | Permitted scope delivered, #817; PR 3a held |
| 6 | [Publishing integrations](../specs/2026-12-29-phase6-publishing.md) | Permitted scope delivered, #818–#825 |
| 7 | [WhatsApp, analytics and AI providers](../specs/2026-12-30-phase7-integrations.md) | Permitted scope delivered, #826, #828, #829 |
| 8 | [Release reliability and integrations](../specs/2026-12-30-phase8-release-integrations.md) | Permitted scope delivered, #830–#832, #834, #835 and [local coverage](../specs/2026-12-30-phase8-local-coverage.md) #836. Production rollback controls #791 and #792 remain held for Phase 10. |
| 9 | [Operational deferrals](../specs/2026-12-31-phase9-operational-deferrals.md) | Started by explicit owner decision after #836. Release actions require their own gates. |
| 10 | Commercial launch | **Not started. All items on HOLD.** Separate decisions and approvals from Walid for each item. |

## Execution and closure

Planning is not authorization. Phase 8 ends without automatically starting Phase 9 or 10. Assigning an item to a future phase does not release its hold. A phase start is not a blanket approval for its items, spending, secrets, destructive actions, production changes or cutover. Apply the [constitution](../../.specify/memory/constitution.md) and [delivery policy](../delivery-pipeline.md).

Once explicitly started, work sequentially toward that phase's full goal through final merge. Use one targeted proof per acceptance criterion and at most two attempts per task; then simplify or escalate. Do not invent missing decisions or substitute a test fixture for live evidence. Record unrelated findings as Deferred/Optional. A blocked item stays blocked, not passed. Close a phase only when every required criterion in its authorized scope has evidence, changes are merged with green CI on the exact head, and applicable deployments are verified. Report PRs, commits, verification links and unresolved holds. Before **any** production migration or deployment, including automatic deployment on merge, require a verified backup, a concrete rollback and a verification report. Manual production actions need separate approval.

## Phase 9 — close operational deferrals

**Phase End Goal:** Complete the authorized quota rollout, durable draft and upload replay, and media fixes through verified deployment. Engineering closure requires 9.1 and 9.2, including their release and recovery gates.

**Start gate:** Phase 8 is closed **and** Walid explicitly starts Phase 9 at that time. Both must be true. PR 3a, server-side durable deduplication and #621 remain on hold or deferred until specifically authorized. No work starts from this document.

| Task | Binary acceptance — all conditions required |
| --- | --- |
| 9.1 PR 3a and server-side durable deduplication | PR 3a meets its approved rollout and rollback checks; replay of the same accepted operation returns the original result with one durable effect. A client-side button lock is not evidence. |
| 9.2 #621 and review notes #813, #814, #815 | Each item has linked verification and a recorded disposition. #621 meets its approved acceptance checks. Reconcile #814 against its existing closure in #810; do not reopen or duplicate completed work without contrary evidence. |

### Separate operational follow-ups

Owner decision, 2027-01-01: 9.3 and 9.4 remain open independently of engineering closure. Neither is resolved by this decision. It does not resume a rehearsal, approve a release or authorize Phase 10.

| Follow-up | Evidence required to close the operational item |
| --- | --- |
| 9.3 xsellpoint store webhook ([#848](https://github.com/lolotam/POSTORA/issues/848)) | Obtain the WooCommerce delivery log from the store administrator through Walid. Correlate deliveries with receiver evidence and document the cause and verified recovery or an explicit owner disposition. Missing log: escalate to Walid, not a pass. |
| 9.4 Meta unmatched and `needs_reauth` accounts ([#849](https://github.com/lolotam/POSTORA/issues/849)) | Record Walid's link/ignore decision per unmatched account. Verify authorized links or intentional exclusions and the resulting state of each account requiring reauthorization. Missing decisions or reconnect evidence: escalate, do not infer. |

## Phase 10 — commercial launch

**Phase End Goal:** Deliver the separately approved payment, entitlement and release-safety items through final merge and verified production release, with a tested recovery path for each change.

**Start gate:** No automatic start after Phase 9. Walid must separately authorize each item below before work starts or that hold changes. Approval for one item does not authorize another or a production action. Every row starts **HOLD**. Require the pre-release evidence above and separate production authorization before applying or deploying each item. No live charge is authorized here.

| Item | Binary acceptance after authorization |
| --- | --- |
| Stripe #574 | Checkout ownership, offer and coupon handling, subscription recovery and a lost checkout response pass the approved checkout contract. |
| Stripe #571 | Replayed webhook events preserve quota exceptions and do not duplicate the approved notification or referral effects. |
| Heavy #697 | Competing requests cannot spend the same remaining slot; failed work releases its reservation without double charging. |
| Heavy #698 | Caption, hashtag and image eligibility agree for the same subscription under Walid's explicit `past_due` decision. |
| Heavy #791 | A changed rollback definition with a consistently rewritten local receipt is rejected before any database write. |
| Heavy #792 | Settings are compared structurally as JSONB. Formatting is immaterial, but changes inside string values are refused before writing. |

These are planning criteria, not claims that a release is ready. Phase 10 is the last phase in this roadmap.
