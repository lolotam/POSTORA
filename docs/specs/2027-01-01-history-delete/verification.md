# Release evidence and manual verification

Baseline main 3592428. The deployed History-DVJkEsTk.js contained both the Threads invocation and the old fallback confirmation. In usePostDelete.ts the provider operation ran before local deletion at lines 50 and 93. The local paths also called media cleanup. The original History tests passed (11 files, 81 tests), so a passing baseline alone did not cover this behavior.

## Checks before release

- Exercise single and bulk History confirmation and keyboard acceptance with fake records. Inspect calls for an absence of provider and file deletion requests. Cancel, reopen and check the default. Include a selection spanning pages, changed selections, and denied deletion.
- Exercise explicit remote confirmation with mocked Threads results, mixed platforms and a duplicate target. Confirm no local deletion for success, partial failure, rate limiting, cancellation or unknown outcomes.
- Check that a failed live action never offers cleanup as the next automatic step. Check both languages and that the operator can tell which rows are affected.

## Production verification

Fetch the public /history entry point without cache and follow its referenced History bundle. Compare with the baseline and check for the new confirmation wording and absence of the old fallback. Do not use a real delete to verify deployment. This verifies delivery of the UI code only.

If live deletion behaves unexpectedly, stop using that action, disable the remote entry points in a corrective release and keep the local-only path. Do not replay the batch. A return to the previous coupled path would risk deleting published posts.

## Review and provider boundaries

The owner approved an independent High reviewer in place of unavailable Neon High, alongside Codex review and GitHub checks. Require both reviews against the same revision. The owner analytics workflow applies because the change touches src/.

The existing bridge classifies Meta codes 4, 17, 32 and 613 as rate_limited. A rejection for expired credentials, missing permissions, or an ambiguous network response must not be retried as throttling. Provider confirmation is limited to the bridge response. No destructive verification on a live account.
