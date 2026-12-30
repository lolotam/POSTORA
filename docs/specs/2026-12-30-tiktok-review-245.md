# TikTok review: concurrent create and local acceptance

[Phase 6](2026-12-29-phase6-publishing.md), #245, Medium, base `590fffdf`. Manual Spec Kit fallback. Twenty minutes per assignment; initial attempt and one correction maximum.

The local browser double-click on New post called a never-resolving synthetic gateway twice before `creating` disabled the button. `TikTokReviewWorkspace` checks only `accountId` in the callback; `useTikTokReview` forwards each mutation to `gateway.create`. Rendering the disabled state does not serialize these calls.

- [ ] Two immediate activations in one workspace while the first request is pending call create once. Release the guard after settlement so another intentional create is possible. Keep existing selection and error handling. Prove with an independent regression and the browser fixture.
- [ ] Record local desktop and 390px RTL screenshots, width and keyboard evidence under `docs/qa/tiktok-review/`. Report fixture limitations. No real accounts, media uploads or submission.
- [ ] Verify targeted suite and exact-head CI/review. Archive sources and check reverse patch before merge; verify the deployed bundle. Leave #245 open for durable idempotency, index and live work. No schema, webhook, credential or worker changes.
