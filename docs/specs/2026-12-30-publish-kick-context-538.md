# Failed kick diagnostics (#538 item 4)

Medium T404 of [Phase 6](2026-12-29-phase6-publishing.md), base `59c03cd0`. Manual fallback: no Spec Kit scripts or graphify CLI. Twenty minutes per assignment; initial plus one focused correction at most.

`enqueue-post-publish/index.ts` logs HTTP `status` only on unexpected background outcomes. `run.ts` logs `status: null` if registration throws. Neither tells an operator whether the scheduler can still select the post. `sweep_stale_processing_posts` in `20261216170000_tiktok_receipt_revalidation.sql` defaults to 20 minutes for stale processing, not a guaranteed retry time.

- [ ] At both existing `publish_kick_failed` sites preserve `post_id`, HTTP `status` or null and existing sanitization. Add `post_status` from a bounded post-failure read scoped by post ID and authenticated owner, and `stale_processing_threshold_minutes: 20`. Never infer the post state from HTTP status. Missing/failed reads give `post_status: null`, not a fabricated status or raw error. Keep one warning.
- [ ] Keep the existing 202 acceptance, payload and single kick, no extra dispatch, no state writes, no status lookup for diagnostics on successful or already handled responses. Preserve body draining and waitUntil behavior. Do not put user data in the kick body.
- [ ] Independent Deno `enqueue-post-publish/run.test.ts` exercises background and registration failures with synthetic data. Only `index.ts` and `run.ts` production code. No SQL, worker or policy changes. Exact-head gates, archived function and checked reverse patch before automatic deployment; verify deployed hashes and health. Never replay a publish.
