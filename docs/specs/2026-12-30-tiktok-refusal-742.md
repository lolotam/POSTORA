# TikTok review refusal fixture (#742)

Medium, test only, [Phase 6](2026-12-29-phase6-publishing.md) T407, base `90597fc8`. Manual Spec Kit fallback; graphify CLI unavailable. Twenty minutes per assignment, one initial pass and at most one focused correction.

The fake `settle_tiktok_orphan_publish` RPC in `statusRefresh.test.ts` assigns `currentPlatformPost` before checking `orphanRefusal`. A later read can therefore observe a result that a refusal did not create. The existing assertion verifies only the logged reason.

- [ ] Return the simulated refusal before changing the result. Prove `submission_superseded` and `target_exists` preserve the returned review state and leave the platform result unchanged, retaining reason checks.
- [ ] Preserve independent successful settlement evidence. Run the focused offline Deno tests and require green exact-head CI and review. Verify the merged test file, rollback via scoped revert.
- [ ] No changes to runtime, SQL, registration or provider calls. Keep #742 open for the held same-ID replay clock work.
