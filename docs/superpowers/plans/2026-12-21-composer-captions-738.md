# Plan for composer captions and Shorts titles

MEDIUM, no exceptions. Branch `fix/composer-captions-738` from `210f831c`. [Specification](../../specs/2026-12-21-composer-captions-738.md) and [tasks](2026-12-21-composer-captions-738-tasks.md). The Spec Kit scripts and templates under `.specify/` are absent, so this plan uses the repository's docs layout.

## Evidence and decisions

- In `usePlatformSettings.tsx` line 293, loading a truthy title sets only the legacy value. The earlier platform map entry wins in both resolvers. Use the same synchronized writer as normal edits. Treat an explicit empty saved value as a reset. Handle empty master copy in the load handler in `PlatformSettingsSection.tsx`.
- In `CreatePost.tsx` lines 300–341 the attribution hook sees only master text, before the page resolves overrides. The platform panel in `ComposerCaptionWorkbench.tsx` line 125 passes null attribution. Compute overrides first. Use existing publishing caption resolvers, including legacy and Facebook format precedence. Reuse the existing credit helpers in `src/lib/unsplashAttribution.ts`.
- In `PlatformSettingsSection.tsx` line 548 the Shorts preview takes a raw title or caption. The publisher in `process-post/index.ts` line 13482 uses the shared title resolver with the master caption. Use that exact resolver and inputs. A description override is a separate value.

## Reproduction on `210f831c`

The orchestrator exercised the existing hooks in memory with synthetic data and no provider calls. No source edits were made. The existing seven Vitest files passed all 92 tests. The shared caption and title resolvers and simulated publisher passed 25 Deno tests. Those suites did not detect these mismatches.

| Input | Observed before the fix | Expected |
| --- | --- | --- |
| Write TikTok override `stale`, then load title `draft` and master `master` | The legacy title became `draft`, but the map and publisher resolver returned `stale` | Both fields and the resolver use `draft` |
| Repeat with an explicitly empty saved title | Both fields and the publisher resolver kept `stale` | Clear the override and resolve to `master` |
| Unsplash photo by Ada, credited master, uncredited Instagram override | With automatic edits disabled, the hook returned valid while the outgoing caption lacked credit | Reject the uncredited override |
| Same single platform with only its override credited | The hook returned invalid while the outgoing caption had credit | Allow the credited selection |
| Short, blank title, master of 120 lowercase a characters | Evaluating the preview's raw fallback gave 120 characters. The native resolver returned 90 characters plus ` #Shorts` (98 total) | Display the native result |

These probes isolate the underlying values. T002 still needs committed regression tests for the user interactions and automatic attribution.

## State and contracts

Keep master and override text as the only editable sources. Derive per-tab credit status from the effective caption and aggregate only selected recipients for submission. An inherited caption shares one master write. Update distinct selected overrides through synchronized writes without copying master text to an override or collapsing distinct legacy text. Respect the current auto-append opt-in and handle media changes without stale delayed writes. A later edit missing credit must be repairable and must fail validation until repaired. Keep presentation in the workbench and orchestration in the hook. No database, API, RLS, dependency or worker change.

## PR review follow-up

Preserve the immutable caption inputs on a restored submission in `CreatePost.tsx`. Let the existing owner-scoped lookup check the receipt before applying fresh-draft credit rules. Keep the full intent comparison, rejection of changed drafts, read errors, acceptance stamp and duplicate protection intact. A browser snapshot alone cannot prove acceptance. Exercise the lost-response, changed-intent and missing-row cases in `CreatePost.submitRecovery.test.tsx`. In `PlatformSettingsSection.tsx`, pass the same trimmed master used at save into the Shorts title resolver. Assert the exact preview string for whitespace-only and padded long input.

## Verification and release

Use the scenarios in the spec as a local rehearsal with synthetic files. Capture failing focused regressions before implementation, rerun them, then run `npx vitest run src/pages/__tests__/CreatePost src/features/publishing/domain/composerReadiness.test.ts`, all added tests, `npm run typecheck`, scoped ESLint and `npm run build`. Run the Medium guards and review the scoped diff. Follow the [delivery workflow](../../decisions/2026-11-19-delivery-tiers.md#current-workflow) for review, CI and merge. Ship via the normal frontend release. Roll back by reverting this change and rebuilding the frontend. No stored data rewrite or Edge Function deployment.
