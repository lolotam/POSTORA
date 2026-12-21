# Tasks for [#738](2026-12-21-composer-captions-738.md)

## Preparation

- [x] T001 Check active work, inspect the publisher and composer, and document the [three scenarios](../../specs/2026-12-21-composer-captions-738.md).
- [x] T002 Establish failing regressions using the test fixtures in `src/pages/__tests__/CreatePost.singlePage.test.tsx` and focused hook or component tests for paths those fixtures mock.

## Stories

- [x] T003 [US1] Restore draft copy in `src/hooks/usePlatformSettings.tsx` and the load handler in `src/components/post/PlatformSettingsSection.tsx`. Verify previously edited and cleared values in the outgoing metadata.
- [x] T004 [US2] Derive selected caption credit status and apply missing credit in `src/hooks/useUnsplashAttribution.ts`. Test mixed inheritance, legacy fields, selection changes, edits, reset, removal and idempotence.
- [x] T005 [US2] Connect readiness and submission in `src/pages/CreatePost.tsx` and per-editor status in `src/components/post/ComposerCaptionWorkbench.tsx`. Verify both directions of master and override mismatch and the all-custom case.
- [x] T006 [US3] Use the shared title resolver in `src/components/post/PlatformSettingsSection.tsx`. Verify the rendered Shorts title with explicit, long, blank and already-tagged inputs.

## Delivery

- [x] T007 Run the [verification sequence](2026-12-21-composer-captions-738.md#verification-and-release), Medium guards and scoped diff check. Commit only the issue files.
- [ ] T008 Orchestrator verifies the result, gets independent Neon review, triages findings and manages the PR through CI and bot review.

## Orchestrator verification of `8217fd9c`

All 128 tests across the 11 focused suites passed. Additional in-memory probes exercised the real settings and attribution hooks together, then inspected the result of `buildPostMetadata` with the worker's `resolvePlatformCaption`. They used synthetic files without network calls. These are reproducible observations before corrective work.

| Decision | Trigger and evidence | Required regression |
| --- | --- | --- |
| P1, confirmed, block merge | Restore a TikTok or LinkedIn legacy field containing `Legacy text` with no map entry. When the photo credit timer runs, `usePlatformSettings.tsx` lines 315–332 update the empty map slot and populated legacy field independently. The worker prefers the resulting credit-only map entry. | Preserve the words and credit exactly once. Check the real serialized result for legacy-only, map-only and synchronized copy. Never create a credit-only shadow of an existing caption. |
| P2, confirmed | In `useUnsplashAttribution.ts` lines 153–178 the single timer expires with no platforms selected. Selecting Instagram afterwards leaves an inherited master uncredited and validation fails. | Cover adding media first and later selecting a destination, without reappending credit after manual removal or mutating unused overrides. |
| P2, confirmed for combined Facebook feed and Reel | `CreatePost.tsx` lines 305–315 reduce the two destinations to one caption. With only a Reel description the timer created a credit-only feed override instead of preserving inherited master text. A credited Reel also masked uncredited feed text. The publisher resolves feed and Reel separately in `process-post/index.ts` lines 6725 and 6761. | Keep the two texts distinct and check both when both surfaces are selected. Check inheritance as well as explicit feed text. |

## Neon High round 1 of 3

Neon reviewed `210f831c...8217fd9c` and reported all findings below as confirmed. It ran 52 focused tests and scoped lint. Its typecheck was interrupted. The orchestrator verified the findings against the same source and the probes above. No P0. Merge remains blocked.

| ID and original rating | Decision and evidence |
| --- | --- |
| GR-001 P1 | **Accept P1.** The first probe above also explains the inverse case. A map-only Facebook caption created a credit-only Reel description. Use the real synchronized writer in regressions. Preserve independent Facebook surfaces. |
| GR-002 P1 | **Accept P1.** The second probe reproduces a regression in the ordinary media-first flow. Credit a destination when first brought into use. Respect subsequent manual edits. Cover an inheriting account added after all-custom selection. |
| GR-003 P1 | **Accept P2 test defect.** `CreatePost.singlePage.test.tsx` lines 669–687 inspect an already empty override after loading. Assert the old master first and switch back to Master Copy afterwards. Correct the mock description at line 91. The separate component test checks the real empty-caption handler, so this is a gap in the page test. |
| GR-004 P2 | **Accept P2.** Calling reset and manual append in the same React batch restored a credit-only TikTok override. An all-custom selection also changed the unused master in `useUnsplashAttribution.ts` lines 139–148. Preserve inheritance and use one target policy for both write paths. The manual callback currently has no production caller. |
| GR-005 P2 | **Accept P2.** The third probe reproduced both the lost inherited feed text and the false valid status. Test the worker's two Facebook resolutions separately. |
| GR-006 P2 | **Accept P2 hook defect.** With a fresh setter on each render, removing the credit and waiting 155 ms restored it through the dependency list at `useUnsplashAttribution.ts` line 178. The page's current setters are stable. Recreated callbacks must not trigger new writes. |
| GR-007 P2/nit | **Accept cleanup within GR-002.** The destructured master at `useUnsplashAttribution.ts` line 159 is unused. No separate runtime bug. |
| GR-008 P2/nit | **Accept P2 UI and coverage.** A whitespace-only saved title still counts toward the UI length in `TikTokPreviewDialog.tsx` lines 417–424. Normalize only blank draft titles on load. Add the missing empty title and caption case and ordinary video case in `PlatformSettingsSection.draftShorts.test.tsx` lines 194–229. Parameterizing existing tests is optional. |
| GR-009 Note | **Accept documentation update.** Keep T002–T007 open until the fixes and verification pass. T008 tracks the entire review and delivery stage. |

## Fix round for Neon round 1

Implemented on `fix/composer-captions-738` after `31639005`. The regressions live in `src/hooks/composerCaptionCredit.test.tsx`: they wire the real settings hook and the real attribution hook the way the composer does and inspect the serialized metadata plus the worker's `resolvePlatformCaption`. Eleven of the twelve failed on the pre-fix code, in the modes the triage reproduced; the twelfth guards the feed-only Reel description.

| Finding | Resolution |
| --- | --- |
| GR-001 P1 | `setPlatformCaption` resolves the text once against what the platform publishes right now — its own copy, or the legacy field when only that holds words — and writes the same result to both destinations, so a legacy-only, map-only or synchronized copy gains the credit exactly once and never becomes a credit-only shadow. Facebook writes can be scoped to one surface (`surface: "own"` for the feed copy, `"legacy"` for the Reel description), so the two stay distinct. |
| GR-002 P1 | The attribution hook credits a caption when it first enters use: media added before a destination exists is credited when the destination is selected, and an inherited master or pre-existing override entering an all-custom selection is credited too. Text edits alone are never a new caption, and a caption that left use is never written again. |
| GR-003 P2 test defect | The page test now asserts the old master copy before the load and switches back to Master Copy afterwards, and the mock's comment describes the mirror honestly. |
| GR-004 P2 | The manual append computes the same targets as the automatic write, a cleared slot refuses a credit-only write, and a reset in the same batch wins over a stale delayed write. |
| GR-005 P2 | The feed and the Reel are validated as two surfaces when both are selected, including a feed that inherits an uncredited master; the worker's two Facebook resolutions are asserted separately. |
| GR-006 P2 hook defect | The setters live in refs, the effect has no dependency list, and `addAttribution` is stable: recreated callbacks cannot trigger new writes or restore a removed credit. |
| GR-007 P2/nit | The unused destructured master is gone with the rewritten effect. |
| GR-008 P2/nit | Blank saved titles normalize to an empty write through the synchronized writer, and the draftShorts suite gained the empty title and caption case plus the ordinary video case. |
| GR-009 Note | T002–T007 closed after the verification sequence passed; T008 stays open. |

Verification: 142 focused tests across 12 suites, `npm run typecheck`, `npm run build`, scoped ESLint (CreatePost keeps only its pre-existing `no-explicit-any` findings) and `git diff --check` all pass.

### Orchestrator checks on `1eadb6e3` before the second independent review

All 142 focused tests passed again. Real-hook probes now preserve legacy-only text, respect a reset and manual removal, credit a late selection, and leave an unused master alone. Distinct Facebook feed and Reel texts retained their words. Three additional cases require corrections.

| Finding | Evidence and decision |
| --- | --- |
| OR-1, P1, confirmed | Switching the required photographer from Otto to Ada on a TikTok caption containing a credit followed by `Book by Friday #weekend` silently removed that last line. The new override path in `useUnsplashAttribution.ts` line 248 calls `removeAttribution` via `appendAttribution` in `src/lib/unsplashAttribution.ts` lines 80–102. The old expression consumes an arbitrary line after the credit. Preserve user text when replacing a credit. Assert the outgoing caption and exactly one current credit. |
| OR-2, P2, confirmed | With only a Facebook Reel selected, a blank description and `platform_captions.facebook` set to `Just feed`, the worker used that text. Automatic and manual crediting both skipped it. `computeCreditTargets` lines 133–139 requires a selected feed for that field, while `facebookSurfaceViews` lines 166–172 correctly follows the Reel fallback. Credit the actual source once without creating a Reel override. Test blank and whitespace descriptions and combined destinations. |
| OR-3, P2, confirmed test race | The page test at `CreatePost.singlePage.test.tsx` lines 717–739 assumes Master Copy stayed unused. Introducing a 250 ms pause after selecting Instagram reproduced a failure at the final assertion. The inherited master legitimately received credit before the overrides were entered. Explicitly make the master uncredited after both overrides are present and verify the submitted payload regardless of timing. |
