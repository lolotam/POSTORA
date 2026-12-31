# Protect video evidence before #810

Heavy database prerequisite of #600, based on `71a1f822`. Reserved `20261229005000_media_video_evidence_600.sql`. Manual specification, plan, tasks and analysis: .specify contains memory only; Spec Kit scripts/templates and graphify CLI unavailable. Timebox each assignment to 20 minutes or two attempts, whichever comes first.

## Evidence and scope

Codex P1 `PRRT_kwDOTBx00c7JvT6b`: the grants in `20261001100000_media_retention.sql` and owner RLS permit edits to `media_files.metadata`. #810's `_shared/reelVideo.ts` accepts true evidence for the current version; removing both keys restores legacy eligibility. The application cannot establish provenance with this alone. Protect these two keys at the table, not a caller-supplied role or application check. No quota, retention, grants, existing owner policies, ledger or storage changes.

## Acceptance and design

1. A BEFORE INSERT OR UPDATE row trigger with an invoker function and fixed search path permits only the trusted service writer to supply or alter `video_track_confirmed` or `video_track_version`. Reject other attempts with 42501, including removal and changing JSON null to absence. Compare both key presence and exact JSON values. Keep both positive and negative evidence protected. Do not grant execution to clients. Fail migration before changes if either key is already present without an established guard; never certify pre-existing client metadata.
2. Evidence may not silently follow different content. For a row with either key, reject client changes to identity (id, owner, path, bucket, public ID, object version, file type, MIME, size or content_sha256). Trusted swaps must invalidate stale evidence or provide fresh, version-matched evidence on an advanced version. Include workspace_id in identity. If a trusted swap of an evidenced row (including replacement by non-video) omits evidence or carries old evidence, persist the unverified sentinel instead of deleting both keys. A fresh boolean pair must match the final stored version. Never convert an evidenced video to eligible legacy status by dropping the keys. Preserve #810's explicit unverified sentinel (JSON null without version). Do not reinterpret a negative as legacy.
3. Keep legacy rows and ordinary uploads without evidence working under existing policies. Changes to unrelated metadata and associations must preserve evidence. Preserve legitimate trusted insert, rename and replace; unrelated service writes must not disturb evidence. No bulk rewrite. Test owner and other-owner behavior separately; verify persisted values, not just status.
4. Independent transactional regression suite in `supabase/tests/media_video_evidence_600.sql`, registered after media_upload_quota in `scripts/db-harness.sh`. Prove RED on baseline and GREEN after migration with synthetic identities, reapply safely, rehearse rollback. No provider traffic or production mutations in tests.

## Plan challenge resolution

- Compatibility describes an existing Library ID supplied for publication, not a row creation date or proof of inspection. Direct uploads (`media-direct-upload/register.ts`), Canvas and Retry without evidence retain the approved Library ID policy: explicit video, no contradictory MIME, owner or authorized workspace. They never qualify as positive proof for a new n8n upload. No evidence is inferred from filenames, timestamps or the absence of keys. Once a row has evidence it cannot return to keyless state, even on non-video replacement.
- Evidence keys count only in a top-level JSON object, not array elements or scalars. Under one transaction take SHARE ROW EXCLUSIVE on public.media_files before preflight and hold through trigger installation. Use a short lock timeout, bounded statement timeout and fail closed on unrelated or disabled objects with the same name. Check all existing rows for either key before first install. No new grants. Name the trigger `media_video_evidence_guard` so it follows `media_admitted_identity_guard` (20261118260000); exercise an open synthetic YouTube session that bumps the version and read back the final evidence. A service identity change without a new matching pair must leave `video_track_confirmed: null` with no version, preserving unrelated metadata. Never trust an old pair on a path change with no version advance. Unchanged evidence and identity permit normal edits.
- Before first evidence, verify baseline writers still work (including two-step keyless rename) and clean rollback restores the original catalog. After first evidence, retain the guard AND compatible upload, replace and rename writers while rolling back readers only. Never redeploy the original two-step rename or old metadata-copy replacement over protected rows. Prove compatible writer operations with readers reverted in isolated tests before releasing #810. Stop for reconciliation rather than deleting proof or disabling the guard.

## Round one correction (#812)

Astra and Codex (`PRRT_kwDOTBx00c7J2a5c`) identified the same missing invariant: a protected Library ID must not reappear without evidence after deletion. The owner approved one additional focused correction. Preserve ordinary deletion, including cleanup and cascades. Permanently reserve each UUID once it carries either key, in `media_evidence_private.protected_ids(media_file_id uuid PRIMARY KEY)` with no owner column, payload, timestamps or cascading FK. Reserve the ID at first evidence, not at deletion. Keep this dedicated schema inaccessible to browser roles. Do not expose it through client grants or APIs. Enforce in the same transaction with a narrowly scoped trigger-only definer function, locked search path, fully qualified references and no client EXECUTE. Keep the existing invoker decision separate. Reject reuse on insertion or reassignment of an ID with SQLSTATE 42501, including by another owner. Serialize on uniqueness, not only a snapshot lookup. Preserve unrelated edits, new keyless IDs, and writes to the original live row. Reapply must preserve the registry; rollback must refuse if any protected ID remains, including after media deletion. Before first use remove only objects created by this release in dependency order. Do not drop a shared schema.

Test legitimate deletion, persistence of the UUID-only reservation, refusal of reuse, and ordinary new upload. CI on `578fbbca` exposed a fixture ordering bug: compare the full row in V7 immediately after the cross-owner attempt, before the posts insert fires `media_retention_touch_posts` and updates last_used_at. Do not remove the comparison or disable bookkeeping.

## Mandatory precheck before reapplication (#813)

For an **existing installation only**, the operator must run [the complete column check](../../supabase/manual-sql/check_media_video_registry_813.sql) on the intended database before any reapplication. The shipped migration counts only columns named `media_file_id`. This separate gate checks all live columns, retaining the original UUID, ordinal and primary-key requirements. It is not automatically executed by the historical migration. Keep schema changes paused throughout the approved maintenance window; any intervening DDL invalidates the result.

From the repository root in the approved `psql` session:

```sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
\i supabase/manual-sql/check_media_video_registry_813.sql
ROLLBACK;
```

Stop on any error or missing result. Roll back the read-only transaction if still open; do not remove columns or reservations. A pass neither authorizes reapplication nor replaces the other gates below. [Isolated test](../../scripts/test-media-registry-preflight.mjs): a valid registry retains its reservation; an additional live column causes `P0001` and both the column and the reservation survive.

## Ordered gates and recovery

Challenge plan once, resolve objections, independent test author, separate SQL implementer, isolated checks, independent review and Codex plus exact-head CI. Merge prerequisite separately without closing #600. Before live application require separate authorization, fresh restricted same-host backup, isolated restore, forward/rollback proof, zero pre-existing evidence, catalog and resource checks. Use bounded locks/timeouts and atomic DDL. Roll back before dependent writers by dropping only this migration's trigger then its function in a transaction after confirming ownership and baseline. Never remove protection while consumers depend on it. If evidence exists after release, first revert dependent consumers and stop for an approved reconciliation plan; never erase or promote evidence automatically.

Only after protection is live may #810 deploy. Its browser uploader currently uses a user client and rename updates as the user; move only verified writes to the trusted boundary, retaining authenticated owner binding, quota enforcement, scoped associations and rename version checks. Verify browser upload, replacement, rename, rejection and legacy compatibility before #810 round four. That round has separate authorization; no fifth round implied. #621 follows #600. Phase 4 starts only after Phase 3 exit evidence.
