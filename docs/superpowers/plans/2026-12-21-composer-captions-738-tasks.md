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
- [x] T008 Verify the implementation, complete independent Neon review and resolve accepted findings.

The pull request tracks CI, the separate Codex bot review count and the merge decision.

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

### Orchestrator checks on `86a7d6cc`

OR-1 through OR-3 passed on the original probes. Switching Otto to Ada preserved the line `Book by Friday #weekend`. A Reel with an empty or whitespace description inherited the credited Facebook copy. A 250 ms pause after selecting Instagram no longer broke the all-custom submission test. All 156 focused tests across 13 suites and 25 publisher contract tests passed. The rebase on `210f831c` left all eight commits unchanged.

Additional probes used a legacy TikTok title with an old credit, changed the photographer, and checked the serialized metadata with the worker resolver. The composer accepted every resulting caption, including the following incorrect ones.

| Finding | Evidence and decision |
| --- | --- |
| OR-4, P2, confirmed | `src/lib/unsplashAttribution.ts` line 83 treats every URL beginning with `https://unsplash.com` as an attribution link. The worker lost `https://unsplash.community/events` and `https://unsplash.com/collections/42/weekend` directly below the old credit, even with another line after the link. Preserve unrelated URLs and remove only an identifiable attribution URL, such as the existing `https://unsplash.com/@otto` case. |
| OR-5, P2, confirmed | In the same file at lines 86–93, the old credit survived above a CTA when the saved text used CRLF or had spaces at the end of the credit line. A plain `Photo by Otto on Unsplash` without the camera symbol also survived above a profile link. These formats pass the existing credit validator. Replace the stale credit once, keeping surrounding prose and the creator's original lines intact. |

## Neon High round 2 of 3

Neon reviewed `210f831c...86a7d6cc` and ran 117 tests plus typecheck. Scoped ESLint still reports existing issues on untouched lines in PlatformSettingsSection and CreatePost. No P0. Merge remains blocked on GR2-001.

| ID, original rating and confidence | Orchestrator decision and evidence |
| --- | --- |
| GR2-001 P1, high | **Accept P1.** In the page fixture at `CreatePost.singlePage.test.tsx` lines 697–715, let selection settle, type `C` into the blank Instagram override, wait 200 ms, then type `ustom IG copy`. The controlled textarea contained the credit between the two fragments and Post Now was enabled. `useUnsplashAttribution.ts` lines 342–378 mistake a new text field value for a new destination. Tie automatic edits to a new credit requirement or a newly selected destination or surface. Manual edits must survive both pending and settled timers. Check the exact caption and disabled state after a pause and allow the creator's repair. |
| GR2-002 P2, high | **Accept P2.** Same defects as OR-4 and OR-5. Cover the host boundary, unrelated paths, plain and camera credit lines, horizontal trailing spaces and CRLF. Avoid treating newlines as indentation. No separate performance finding established. |
| GR2-003 P2, high | **Accept P2 alongside GR2-001.** Recreating the same selection six times at 40 ms intervals left the master uncredited after 240 ms. Only an idle interval produced the expected credit. In `useUnsplashAttribution.ts` lines 342–378 the effect resets the timer on every render. The previous shape guard is redundant because the credited set already contains every key in that shape. Verify unrelated renders cannot postpone the write. |
| GR2-004 P2, high | **Accept P2 test gaps.** `composerCaptionCredit.test.tsx` lines 441–529 only exercise empty descriptions. Commit the whitespace Reel case from OR-2 and assert the worker fallback and null serialized description. `usePlatformSettings.draft.test.tsx` line 70 trims away the very difference GR-008 fixed. Assert an exact empty string. |
| GR2-005 note, high | **No current defect.** The truthy fallback at `usePlatformSettings.tsx` lines 363–368 is never asked to credit a whitespace Reel description. Target selection already routes this to the Facebook copy, and restored map entries pass through `readPlatformCaptions`, which filters blank strings. OR-2 probes confirm the result. |
| GR2-006 note, medium | **Out of scope.** `src/lib/unsplashAttribution.ts` lines 62–73 contain an older extraction pattern. No callers use `extractAttribution` in the repository. The affected runtime path calls `removeAttribution`. |

### Orchestrator checks on `fe72d614`

The 170 focused tests in 13 suites and all 25 publishing contract tests passed. The page fixture now exercises a 200 ms pause after the first letter. Nine independent hook checks passed, including typing before and after the timer, changing selection quickly, adding media last and re-rendering every 40 ms. Attaching the photo after restoring each legacy title also confirmed that the worker receives the collection and community links from OR-4 and exactly one photographer credit in the OR-5 cases. The original six Facebook feed and Reel cases passed with the copy in place before attaching the photo.

Three additional probes exposed incorrect writes.

| ID and priority | Evidence and decision |
| --- | --- |
| OR-6 P2, confirmed | In the page test at `CreatePost.singlePage.test.tsx` lines 697–728, type the uncredited Instagram override, then deselect Facebook and allow the pending write to settle. The Instagram text gained a credit and Post Now became enabled. At `useUnsplashAttribution.ts` lines 420–447 any change to the selection string queues all uncredited sources. The hook reproduced the same rewrite on reordering accounts and adding a sibling. Queue only newly selected destinations or surfaces for a selection change. Keep existing manual text untouched and validation blocked. A new photographer or an enabled credit requirement still applies to every source in use. |
| OR-7 P1, confirmed | With a TikTok override of `Find your next photo by searching for sunsets on Unsplash`, attach a photo by Ada. The worker received only `Find your next` and Ada's credit. `src/lib/unsplashAttribution.ts` line 111 strips any matching sentence fragment at the end of a caption, even on first attachment. Preserve ordinary prose and remove only identifiable credit lines. Verify the worker receives the complete sentence and one credit. |
| OR-8 P2, confirmed | At line 86 of the same file, a creator's `https://unsplash.com/@otto/collections` or `https://unsplash.com?s=sea` directly below an old credit disappeared from the worker text. The pattern accepts every path under a handle and every root query. Retain unrelated links. Match genuine profile and photo URLs and the app's referral URL narrowly. |

Full Vitest on `fe72d614` passed 5,665 tests across 580 suites. Fifteen tests were skipped. The independent probes above cover cases outside this run.

## Neon High round 3 of 3

Neon reviewed `210f831c...fe72d614`. It verified 119 focused tests, scoped lint and the diff. It cancelled typecheck during the review. The implementation run passed typecheck and build. No P0. The two review findings overlap OR-6 and OR-8, leaving three distinct repairs including OR-7. This is the last local review round. Verify its repairs before opening the PR.

| ID, original rating and confidence | Orchestrator decision and evidence |
| --- | --- |
| GR3-001 P1 candidate, high | **Accept P1, upgrading OR-6.** In the page fixture on `fe72d614`, type `C` on Instagram, uncheck Facebook, allow the timer to fire, return to the Instagram field and type `ustom IG copy`. Post Now became enabled after just the first letter. The final text contained the credit between the two parts of the word. The sweep in `useUnsplashAttribution.ts` lines 420–447 must skip sources already in use, including a master reached via reset and a Facebook copy shared between feed and Reel. Cover unrelated additions, removals, reordering and surface changes. Preserve the full text and block submission until the creator fixes the credit. |
| GR3-002 note, high | **Accept P2 with OR-8.** Independent checks on `src/lib/unsplashAttribution.ts` line 86 confirmed that a blog subdomain and `?ref=myblog` were lost and a Postora referral with a slash before the query remained. Keep unrelated addresses and handle both spellings of the app referral, alongside genuine profile and photo URLs. |

### Verification of the last review fixes on `07797951`

All 189 focused tests and 25 publishing contract tests passed. The seven additional selection probes passed, including six that failed before the fix. The nine earlier timing probes also passed. GR3-001 and OR-7 are fixed. The publisher kept both the interrupted word and the full sentence ending in “on Unsplash”. The original OR-8 collection and search links survived and a standalone profile link was removed.

**GR3-002 and OR-8 need a correction before delivery.** The orchestrator reproduced P1 text loss with `https://unsplash.com/@otto Book by Friday #weekend` or `https://unsplash.com/photos/abc — visit my studio` on the line after Otto's credit. The whole line disappeared from the worker's TikTok caption when the required photographer changed to Ada. At `src/lib/unsplashAttribution.ts` lines 96–114, the URL parser encodes embedded spaces and accepts the prose as part of a profile or photo path. Preserve any line containing more than a standalone link. The same check also discarded a root referral URL carrying the extra query parameter `s=sea` because it checked only two parameters. Keep additional user parameters on root links. Preserve the existing standalone profile, photo and exact Postora referral cases.

### Final local verification on `c5aea088`

GR3-002 and OR-8 passed the original reproductions. The worker received the full line beside each profile or photo URL, kept the extra search parameter and included Ada's credit once. A standalone profile link belonging to the old credit was removed. To avoid deleting creator text, the replacement only recognizes a credit on its own line. A creator who wrote an old credit inside a sentence may need to edit that sentence when changing photos.

All three Neon rounds are complete. No accepted local findings remain open. Vitest passed 5,692 tests across 580 suites and skipped 15 tests in two suites. The 25 Deno publishing contract tests passed. Typecheck, build and the Medium guards passed. The lint and translation comparison against `210f831c` found no regressions. Existing lint and translation errors remain in the baseline.

## PR #764, bot round 1 of 3

GitHub Codex completed its first review on `84e4ad3b` without a code finding. [CodeRabbit's review](https://github.com/lolotam/POSTORA/pull/764#pullrequestreview-6438784262) supplied two inferred issues and one question about intended behavior. No P0 or P1 was reproduced.

| Finding and original confidence | Orchestrator decision and evidence |
| --- | --- |
| CR1-1 Minor, inferred | **Accept P2.** In the lost-response page fixture the prior attribution hook from `210f831c` accepted a credited master and uncredited Instagram override `IG copy`. Reloading with that hook recovered the receipt. Reloading with `84e4ad3b` added Ada's credit to the override and returned “Submission changed” with one insert and zero enqueues. `CreatePost.tsx` lines 350–366 and 2002 can rewrite or block the restored text before lines 1286–1365 compare the original intent. Preserve the receipt path without bypassing fresh validation. A rollback to an older client cannot be fixed by changing the new client. Check History before replacing a post with an uncertain receipt. |
| CR1-2 Trivial, inferred | **Accept P2.** With no title and a master starting with three spaces followed by 90 letters and more text, the rendered preview at `PlatformSettingsSection.tsx` lines 551–558 kept 87 letters. `CreatePost.tsx` line 1478 trims before saving, so the publisher keeps 90. Normalize the preview input and cover blank master text too. |
| CR1-3 Minor, unverified | **Clarify the spec, retain behavior.** At `useUnsplashAttribution.ts` line 501, after Instagram received a credited override and the creator removed an earlier master credit, adding TikTok left the master as edited. The probe returned Instagram valid and TikTok invalid, blocking submission. Automatically restoring the removed line would reverse a deliberate edit. US2 now states the manual repair requirement. |

### Verification on `2e1bb872`

CR1-1 and CR1-2 passed the original failing examples. The orchestrator ran 222 focused tests and six additional checks using synthetic accounts and media. In the cross-version check, the earlier hook submitted the uncredited override, the fake server committed the row and lost the response, and the updated composer recovered the receipt. There was one original insert and no second enqueue. A changed draft, missing row, unstamped pending row or read error could not claim the receipt or submit an uncredited post. The Shorts preview kept all 90 letters after leading spaces were trimmed and used the native fallback for a blank master.

During a restored pending submission the composer suspends automatic credit writes so the original intent can be checked. If the creator replaces the photo in that session, they may need to enter the new credit manually. A never-submitted draft still receives automatic credit.

## PR #764, Codex round 2 of 3

[CX2-1](https://github.com/lolotam/POSTORA/pull/764#discussion_r5000412897) · Codex P1, confidence unspecified. **Accept P2, reproduced.** On `545322e6`, restore a matching owner and intent with a pending row, no acceptance stamp and an uncredited Instagram override from the previous client. The guard at `src/pages/CreatePost.tsx` lines 1650–1655 correctly prevents an enqueue, but `src/hooks/usePostForm.tsx` line 595 only displays the error. The cross-version test saw the required-credit toast, one original insert, zero enqueues and zero structured warnings where it expected one. The loss is diagnostic. No duplicate publication or lost draft was observed.

Record one structured refusal in the existing frontend log service before returning. Use the verified post ID and fixed event and reason codes only. Exclude the draft, photographer, URLs, fingerprint, account details and raw errors. A logging failure must leave the same refusal and recovery identity intact. Verify no such warning for accepted receipts, changed intents, missing rows or failed reads. Use the configured Sentry Logs sink. The database event RPC is restricted to OAuth consent and API log writes are reserved for server code. No grants, migrations or new publishing requests are needed.

### Verification of CX2-1 on `18554f39`

The recovered post guard now emits one `composer.recovered_submission_refused` warning with `attribution_required` and the verified post ID. The warning is best effort. If logging throws, the composer still shows the refusal, preserves the pending identity and does not enqueue.

The orchestrator reran all 226 focused tests and six independent checks. The previously failing cross-version case now records one warning. Accepted receipts, changed intent, missing rows and failed reads produced none. An in-memory transport using the installed Sentry SDK captured one structured log with the two application fields and SDK metadata. No test sent telemetry to production. Typecheck, build and both Medium guards passed. Scoped lint reported the four existing CreatePost findings.
