# Preflight new Library batches (#239)

Heavy: caller-scoped quota read. Base `05d39c7e`, independent of held #810. Manual Spec Kit fallback; scripts and templates absent. Owner selected Library only. Settings read failures were handled in #518 and the unrelated connector switch in #258. No changes to limits, counters, storage-only assets, RLS or grants.

## Evidence and contract

The [retry hook](../../src/hooks/history/usePostRetry.ts) starts independent uploads and inserts with `Promise.allSettled`. Deleting a successful sibling does not refund its durable counter. [Canvas](../../src/hooks/useCanvasWorkflow.ts) already inserts the rows in a single transaction, but can reject an oversized batch before attempting that write. `can_upload_media` is boolean and `media_upload_quota_remaining(uuid)` is service-only. The existing [quota trigger](../../supabase/migrations/20261002130000_media_upload_quota.sql) remains authoritative at insert time.

- Use the existing authenticated `media-direct-upload` boundary with a strict `{action: "check_batch", count: positive safe integer}` request. Never accept a body owner. Call the existing service-only remaining RPC once for the verified user. A successful response is `{success:true, allowed:true}` when remaining is null (unlimited/admin) or a nonnegative integer at least `count`. For a known shortfall log via `refuse` and return HTTP 429 with `{success:false, code:"MEDIA_QUOTA_DAILY_EXCEEDED", error:"Not enough daily uploads remaining for this batch."}`. On RPC error, missing/malformed result or exception log a sanitized refusal and return 503. Do not start a provider, issue signed targets, increment quotas or consume start slots. Preserve existing authentication and request cap.
- Expose `checkLibraryBatch(count: number): Promise<void>` from `src/features/media-upload` via its infrastructure adapter. Skip zero and one item, preserving single-file behavior. Reject unavailable or malformed responses, never treat a read failure as available. Only show a fixed quota or unavailable message. Call before any new retry upload and before a new Canvas media insert, after pending-attempt reconciliation and counting generated items. Reuse committed retry IDs without rechecking. Keep Canvas step timeout, lease and session checks, release failed attempts to permit retry. Preserve upload cleanup and ambiguous-write handling.
- This is a preflight per the issue, not a reservation: concurrent unrelated uploads can change remaining slots after the check. No stronger guarantee is claimed.

## Independent challenge resolution

- Bound the browser preflight to 10 seconds including response handling, abort the request on timeout and release the caller even if the request never settles. Bound the Edge RPC to 5 seconds with cancellation. Neither timeout may start uploads or inserts. Use fixed `Could not check the upload limit. Please try again.` for unavailable reads. Canvas must call `assertLiveAttempt` again after the check before insertion and retain the existing failure cleanup. Retry must clear its busy state and allow a fresh attempt.
- The two-file Retry cleanup test must allow exactly the successful `check_batch` invocation, still forbid `enqueue-post-publish` after sibling failure, and retain the storage-before-row cleanup assertions. Single-item paths must not make any new call.

## Ordered gates

1. Independent plan challenge then independent Deno and Vitest tests with synthetic identities, no real operations. Prove insufficiency and unavailable reads stop all batch writes, exact-fit and unlimited pass, and reuse remains intact.
2. Implement only the authenticated Edge action and helper, feature adapter/export, retry and Canvas hooks. Verify affected suites, typecheck, CI and independent review on the exact head. No migration. Keep #810 and #621 separate.
3. Verify automatic Edge sync and frontend deployment separately. During a mixed deployment an unavailable action must not allow a batch. Revert UI before removing the action; never replay uploads. No manual deployment without explicit approval.
