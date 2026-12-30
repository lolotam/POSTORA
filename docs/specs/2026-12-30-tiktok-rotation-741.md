# TikTok fan-out rotation proof (#741)

Medium, test only, base `b20285ac`. [Phase 6](2026-12-29-phase6-publishing.md) T407. Manual fallback: Spec Kit scripts and graphify CLI unavailable. One focused proof, 20 minutes per assignment, two attempts maximum. No migration or worker change. Stop and escalate if a runtime or schema change is needed.

The shipped `20261216150000_tiktok_fanout_preflight_and_rotation.sql` already delays refused work independently from polling and requires a live lease token for release. Existing Q1 accepts just one of five claims, Q2 passes a reason without proving the refusal, and Q4 registers a pending sixth row after the older batch. These checks do not prove the scenario in #741.

- [ ] In isolated SQL, demonstrate five earlier blocked parents and one later eligible parent with an early terminal result and open fan-out. Use real claim, refusal and release; after delaying the five, the sixth recovers without the generic sweep and permits exactly one final notification claim. No new upload or fabricated outcome.
- [ ] A delayed row becomes eligible again and recovers when its blocker clears. Prove replaced/expired lease safety and worker isolation using the existing race harness. Preserve poll/event clocks and owner and content checks.
- [ ] The focused Deno worker checks for refusal, release on throw and no provider calls pass. CI must pass the registered SQL and two-session race suites on the exact head. Tests use synthetic records only. No operational flags, real accounts, tokens, cron or provider calls. Verify merged tree; rollback by reverting the test-only change.
