# Same-post Unsplash repair (#765)

Medium T403 of [Phase 6](2026-12-29-phase6-publishing.md), base `51f3fbfd`. Manual fallback: Spec Kit scripts and graphify CLI unavailable. Twenty minutes per assignment, one attempt plus one targeted correction maximum. No migration or live publish.

## Approved single correction after review of 3e8bb0b3

Astra and Codex identified two repair saves that can both pass the null-stamp filter before either enqueue starts. Save corrected copy and a non-null `publish_requested_at` in **one** conditional UPDATE in `features/publishing/infrastructure`. The existing `trg_posts_pin_publish_requested_at` stamps server time; `enqueue-post-publish` reuses that stamp. Only the returned winner may enqueue. A second writer must match zero rows and be directed to History. Never put the original text or fingerprint in the filter. Preserve the existing read-time intent comparison. Verify the winning write itself carries the stamp and simulate a competing repair committed before enqueue.

Record each new repair refusal once before returning using the existing non-throwing structured logger. Only the previously verified post ID and a fixed reason are allowed: distinguish read failure, state conflict and write failure; preserve the existing attribution refusal. No raw database details or content. Keep controls and targeted composer suite. No SQL changes.

## Evidence and contract

`CreatePost.tsx` compares the submitted fingerprint before recovering a row. At the attribution refusal the immutable snapshot survives but a corrected caption subsequently fails that comparison. The normal edit write currently filters only by ID. Do not silently relax the original retry or reuse that unconditional edit for a repair.

1. On a recovered matching pending unstamped row refused for credit, retain the refusal and one sanitized warning. Offer an accessible localized **Repair this post** action in the composer. Until explicitly chosen, preserve both retry keys and original intent. A throwing logger must not change this. An accepted receipt remains a receipt.
2. Explicit selection enters same-row edit, without inserting or publishing. Require valid credit in the effective caption and preserve the original comparison for ordinary retries. Before saving, recheck the original owner, submission identity and saved intent; apply a conditional update filtered by original ID, current owner, pending status and `publish_requested_at IS NULL` so a concurrent acceptance wins. Do not put caption text or full fingerprints into URLs. Keep the saved media. On a missing, foreign, changed, accepted or unreadable repair target or ambiguous write, stop, direct the creator to History and never enqueue a replacement.
3. A confirmed corrected save requests immediate publishing exactly once for the same ID. No new row, duplicate upload or automatic resubmission. Verify with synthetic `CreatePost.submitRecovery.test.tsx`, including the existing throwing-logger case, before exact-head CI and required review. Preserve normal edit and scheduling behavior. Back up changed sources and verify a reverse patch before automatic deployment; rollback is a scoped revert, never replay a post.
