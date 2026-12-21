# Tasks for [#738](2026-12-21-composer-captions-738.md)

## Preparation

- [x] T001 Check active work, inspect the publisher and composer, and document the [three scenarios](../../specs/2026-12-21-composer-captions-738.md).
- [ ] T002 Establish failing regressions using the test fixtures in `src/pages/__tests__/CreatePost.singlePage.test.tsx` and focused hook or component tests for paths those fixtures mock.

## Stories

- [ ] T003 [US1] Restore draft copy in `src/hooks/usePlatformSettings.tsx` and the load handler in `src/components/post/PlatformSettingsSection.tsx`. Verify previously edited and cleared values in the outgoing metadata.
- [ ] T004 [US2] Derive selected caption credit status and apply missing credit in `src/hooks/useUnsplashAttribution.ts`. Test mixed inheritance, legacy fields, selection changes, edits, reset, removal and idempotence.
- [ ] T005 [US2] Connect readiness and submission in `src/pages/CreatePost.tsx` and per-editor status in `src/components/post/ComposerCaptionWorkbench.tsx`. Verify both directions of master and override mismatch and the all-custom case.
- [ ] T006 [US3] Use the shared title resolver in `src/components/post/PlatformSettingsSection.tsx`. Verify the rendered Shorts title with explicit, long, blank and already-tagged inputs.

## Delivery

- [ ] T007 Run the [verification sequence](2026-12-21-composer-captions-738.md#verification-and-release), Medium guards and scoped diff check. Commit only the issue files.
- [ ] T008 Orchestrator verifies the result, gets independent Neon review, triages findings and manages the PR through CI and bot review.

## Orchestrator verification of `8217fd9c`

All 128 tests across the 11 focused suites passed. Additional in-memory probes exercised the real settings and attribution hooks together, then inspected the result of `buildPostMetadata` with the worker's `resolvePlatformCaption`. They used synthetic files without network calls. These are reproducible observations before corrective work.

| Decision | Trigger and evidence | Required regression |
| --- | --- | --- |
| P1, confirmed, block merge | Restore a TikTok or LinkedIn legacy field containing `Legacy text` with no map entry. When the photo credit timer runs, `usePlatformSettings.tsx` lines 315–332 update the empty map slot and populated legacy field independently. The worker prefers the resulting credit-only map entry. | Preserve the words and credit exactly once. Check the real serialized result for legacy-only, map-only and synchronized copy. Never create a credit-only shadow of an existing caption. |
| P2, confirmed | In `useUnsplashAttribution.ts` lines 153–178 the single timer expires with no platforms selected. Selecting Instagram afterwards leaves an inherited master uncredited and validation fails. | Cover adding media first and later selecting a destination, without reappending credit after manual removal or mutating unused overrides. |
| P2, confirmed for combined Facebook feed and Reel | `CreatePost.tsx` lines 305–315 reduce the two destinations to one caption. With only a Reel description the timer created a credit-only feed override instead of preserving inherited master text. A credited Reel also masked uncredited feed text. The publisher resolves feed and Reel separately in `process-post/index.ts` lines 6725 and 6761. | Keep the two texts distinct and check both when both surfaces are selected. Check inheritance as well as explicit feed text. |
