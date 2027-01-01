# Plan

The original hook calls Threads before both local deletes and deletes media. Separate the two paths in the UI and hook. Use a single scoped posts delete, checking errors and returned IDs. The platform_posts.post_id foreign key cascades (20260101204652); do not issue an earlier child delete. Preserve existing RLS. Do not change provider contracts, storage, schema or credentials.

Use explicit confirmation and capture immutable selected IDs. Avoid duplicate submissions. Resolve only eligible Threads rows with a provider post ID. Use the existing threads-delete-post bridge by platform_post_row_id, validate success, bound the wait for throttled requests, and show partial failures. Keep the details action on the same path. Verify stale selection and ownership boundaries. Keep unsupported providers unchanged.

Local Spec Kit scripts/templates absent (.specify/memory only). Track manual artifacts here. Release through reviewed PR with independent tests and CI. Verify deployed assets without deleting customer data. If necessary withdraw the new remote action while preserving local-only behavior. Reverting code cannot restore deleted records.
