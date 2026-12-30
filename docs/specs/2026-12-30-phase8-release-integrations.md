# Phase 8 — release reliability and integrations

Approved Phase 0 plan, part 3c (28 December). Starting main `1aacf435`. Manual Spec Kit fallback: `.specify` contains only the constitution. Sequential, one initial attempt and one focused correction at most per task. Twenty minutes per assignment. Keep unrelated items deferred. This is Phase 8 of the [10-phase delivery roadmap](../plans/2026-12-30-postora-roadmap.md). This authorization ends at Phase 8; it does not start Phase 9 or 10.

## Phase End Goal

Refuse mismatched rollback inputs before writing and prove existing partner/MCP contracts without widening permissions. Deliver only the authorized subset; record unproved or held conditions as such, never as passing.

## Tasks and binary acceptance

1. **8.1 P1 — rollback and manifest integrity** (#791, #792, #784). A changed rollback file with a matching rewritten receipt must be refused before any write. JSONB comparison must retain whitespace inside values. Each manifest must match its chain catalog. Production rollback trust and deployment precondition changes are Heavy and held; do not use the release helper on a live target. Independent read-only catalog checks in disposable CI are Medium. Do not edit historical manifests, migrations or ACLs to force a match.
2. **8.2 P2 — test and CI reliability** (#783, #793, #795, #788). Drain terminates by deadline with a complete quiet window. Quota fixtures distinguish dates and prove lock refusal and accurate diagnostics without changing admission policy. Cleanup tests protect live directories and symlink targets and report unreadable roots. Keep CI changes separate from product changes.
3. **8.3 P2 — existing partner and MCP contracts** (#174, #650). Certified events match actual routes. Pinterest data names its actual source; cursor, timeout and credential cases pass. Do not widen inbox tools or access, add MCP phases or change authentication.
4. **8.4 P2 — four skipped tests**. Each skipped History, integration or authentication case has a working test or verified replacement. Prove History, authentication and anonymous access refusal locally without live credentials. No access-control or production changes.

## Exit

Require merged and verified permitted work, no outstanding regressions in touched modules, `node --test scripts/deploy/forward-migration-release.test.mjs scripts/ci/lint-i18n-regression.test.mjs` and focused partner/MCP checks. Require independent tests and mandatory review for Medium work, CI on the exact head, backup and checked rollback with verification report before any automatic production deployment, then release verification. No manual production deploy or migration, purchases, upgrades, secrets or irreversible actions. PR 3a, Stripe, all Heavy work including #574/#571/#697/#698 and server-side durable deduplication remain held. #621 stays deferred.
