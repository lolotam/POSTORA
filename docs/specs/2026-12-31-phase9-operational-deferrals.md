# Phase 9 — operational deferrals

[Roadmap and binary exit criteria](../plans/2026-12-30-postora-roadmap.md#phase-9--close-operational-deferrals). Phase 8 closed at `28ee0e19`. The owner started Phase 9 on 31 December. See the [development and activation gates](../plans/2026-12-30-postora-roadmap.md#development-and-activation-gates-2027-01-02) for independent work and Phase 10 holds. No additional spending. Manual Spec Kit fallback: `.specify` contains only the constitution. One initial attempt plus one correction, 20 minutes per assignment. Separate independent test and implementation ownership, review and exact-head CI before merge. Archive prior files, verify the reverse change and report before automatic deployment; separate authorization for production migration or manual release.

## Phase End Goal

Complete 9.1 and 9.2 through verified deployment, including quota qualification, durable TikTok review draft and upload replay, and media fixes. Track 9.3 and 9.4 separately under the [operational follow-ups](../plans/2026-12-30-postora-roadmap.md#separate-operational-follow-ups); neither is a condition for engineering closure.

- **9.1 Heavy:** PR 3a requires [restored isolation, I1–I6](2026-12-31-phase9-t242-qualification.md) including a maximum five-second interruption in both directions, C1–C4, the two restricted previews and separate approval and live verification per T242–T246. `ac93f60d` contains synthetic work, not qualification. #245 covers the same accepted draft request returning the original draft with one durable effect. No derivative lead-flow changes. Heavy design challenge required before implementation.
- **9.2:** #621 covers the eleven recorded lookup, retention, destination, atomic key ledger, ownership, parser and transport findings. #813 must reject extra live columns and preserve valid UUID reservations without editing migration history. #814 already closed by #810: the trusted evidence writers and reader helper remain unchanged; the subsequent process-post edit concerned lock diagnostics only. No reapplication or schema change authorized by this record.
- **9.3:** Correlate the administrator's sanitized delivery evidence with the receiver and document recovery or explicit disposition. No store mutation or synthetic customer delivery.
- **9.4:** Per-recipient owner decisions and evidence of reconnection or intentional exclusion. No guessed link, automatic reconnect or account mutation.

## #815 — bounded Medium correction in 9.2

The retry batch selects failed versions but the adoption refusal inserts with conflict-ignore. A prior failure can retain a stale reason. Change only `openinary-backfill` and its test.

1. A retry persists the current sanitized refusal against the exact media ID, Openinary provider and object version; the original evidence is unchanged.
2. A competing ready row remains untouched. Count one failure and zero successes, with no raw provider or database detail in the refusal.
3. Prove with an independent mocked conflict test, no live transfers. Preserve existing controls and all access checks. Roll back by scoped revert, verify automatic Edge hashes and health.
