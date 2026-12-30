# Retry refusal diagnostics (#795)

[Phase 8.2](2026-12-30-phase8-release-integrations.md), Medium, `50cbfcdf`. Manual Spec Kit fallback. Twenty minutes per assignment; one attempt and one correction. No database or policy changes, quota switch, reservation, durable deduplication, authentication or provider calls.

The refusal log names one possible row although admission can contend on either the quota or profile. The shared reader returns a mutable singleton. The rejected transport branch logs arbitrary error text. S6 rejects without modeling a committed write. S5's historical `RETRY_FAILED` suggestion was superseded by #817: locked retries now require 409 `POST_QUOTA_LOCK_UNAVAILABLE` with `retryable: true`; generic failures already assert `RETRY_FAILED` separately in `n8n-api/postActions.test.ts`.

- [ ] Use neutral admission-lock wording and a fixed transport diagnostic without raw error text. Protect the shared conflict value against cross-request mutation. Preserve the exact PT409/message predicate and public responses.
- [ ] For plain and media retries, simulate commit then loss of acknowledgement. Preserve the committed state, one call, generic 500, no retry hint, kick or rollback. Missing message and non-string code stay generic in all three fault matrices. Keep S5's complete current contract.
- [ ] Require independent targeted Deno proof, exact-head CI and review. Prior files archived and scoped reverse patch verified before merge. Verify automatic Edge sync and health; revert the scoped change if needed. No replay or manual deployment.
