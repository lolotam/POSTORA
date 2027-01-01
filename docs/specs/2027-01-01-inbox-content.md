# Single-message inbox content recovery

Heavy: admin-only access to email. Manual Spec Kit fallback (only memory is installed). Current previews ignore HTML, selected threads retain stale query results, and the receiving function authenticates without checking the admin role. Empty live content is not proven: the approved aggregate contained no records.

## Plan and binary checks

1. Edge first. In fetch-email-content, verify authenticated user with getUser and require user_roles admin before any inbox read. Accept POST with a single messageId UUID only. Read one inbound email, never another direction or type. Fail closed on lookup errors with fixed diagnostics. Resolve its own Resend id from existing fields only. Keep the existing Resend and attachment storage workflow. No role, schema or webhook changes. Isolated Deno fixtures must prove denied requests make no provider calls and the allowed path uses the selected message only.
2. UI only after verifying Edge. Show text or sanitized HTML-derived previews without rendering raw HTML in lists. Resolve the open conversation from refreshed messages. Show Fetch content only on an expanded, missing inbound email with a usable provider reference. One click invokes the existing function once for that row, never automatically or in bulk. Show pending and failure/empty outcomes; never infer content from success alone. Mocked React tests verify preview, explicit single retrieval and refreshed selected content. No real recovery or customer data in tests.

## Independent challenge resolution

- Use only getUser().user.id for the admin lookup. No inbox query on auth failure, missing role or role lookup error. Both read and update match id, inbound and email. Reject invalid provider references before writes or provider calls. No raw errors, bodies, credentials or filenames in new diagnostics. Test denied and permitted paths offline.
- Preserve existing attachments, deduplicate stored public IDs and report partial retrieval separately from no content. Test the merge. A provider response alone is not evidence that text exists.
- Test text-only previews in ThreadedMessageList and collapsed ThreadDetail without active markup or resource loading. Recovery belongs in the expanded ThreadDetail row, not the unused MessageDetail component.
- Store the selected thread ID, resolving it from fresh unfiltered messages. Verify filter changes do not replace the selection, vanished threads are not displayed, and a late response never reopens a previous thread.

## Release

Exact-head CI and independent review per release. Archive base and check rollback before merge. Verify Edge runtime hash, health and OPTIONS before UI, then verify the public UI bundle. If recovery misbehaves, disable the UI entry point and keep admin checks; never restore a weaker permission boundary. No production migration, manual deployment or automatic retry.
