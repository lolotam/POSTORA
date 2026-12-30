# Include imported browser helpers in release evidence (#352)

[Phase 7.3](2026-12-30-phase7-integrations.md). Base `261965c4`. Medium: bounded evidence inventory only. Manual Spec Kit fallback. Twenty minutes per assignment; initial change and one correction maximum.

`releaseSources` records required browser test files and a fixed fixture list but its runtime traversal starts in application code. For example `e2e/analytics.spec.ts` imports `./fixtures/auth`, not one of those fixed files. An incomplete ledger must not omit code used to run a listed browser test.

- [ ] Include directly and transitively imported local E2E helpers in the candidate artifact hashes. A missing helper hash yields `source_manifest_incomplete`; an accurate inventory passes that check. Use the existing parser and candidate tree, not working files or execution. Preserve type-only exclusions and existing runtime boundaries.
- [ ] Keep existing unverified-origin and workflow blockers. No new release authority, deployment, workflow, permissions or production changes. Do not alter unrelated checker policies or fixtures.
- [ ] Independent focused regression, final `node --test scripts/check-instagram-release-gates.test.mjs`, diff checks, required review and exact-head CI. Archive checker and test, verify reverse patch before merge and verify merged tree. Rollback by scoped revert.
