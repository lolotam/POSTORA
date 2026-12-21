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
