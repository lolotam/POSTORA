# Quota and lint cleanup proof (#793, #788)

[Phase 8.2](2026-12-30-phase8-release-integrations.md), Medium test and CI tooling only. Base `4a554e2a`. Manual Spec Kit fallback. Twenty minutes per assignment; initial plus one focused correction at most. No migration, deployment helper, production quota or access control changes.

- [ ] #793: Ensure the control fixture has different creation and reservation daily and monthly counts before asserting the advisory result. Accurately describe Case I's checked privileges. Add semicolon-free T18a/T18f negative controls in both migration and rollback with the specific rejection and no writes. Preserve existing controls.
- [ ] #788: A stale symlink target with a matching stale marker must survive. An old marked run with fresh directory timestamp must survive. A non-root POSIX process denied listing a writable root must report the skipped sweep and still emit the report. Reuse one directory lstat for both checks without changing cleanup policy.
- [ ] `node --test scripts/deploy/forward-migration-release.test.mjs scripts/ci/lint-i18n-regression.test.mjs` and registered SQL suite in disposable DB CI pass. Verify the exact head, independent review, backup, reverse patch and merged tree. Rollback by scoped revert. The existing runner already exercises the DB and lint suites; no workflow, scheduling, build, runner or release-control changes.
