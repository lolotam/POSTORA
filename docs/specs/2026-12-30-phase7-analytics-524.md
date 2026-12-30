# Stale failure receipt in analytics dispatch (#524)

[Phase 7.3](2026-12-30-phase7-integrations.md), base `2009dd67`. Medium: bounded per-platform error handling only. No changes to SQL, admission policy, credentials, permissions, deadlines, job lifecycle, retry budgets, activation or live collection. The other #524 items involve protected fixture deletion and permission writes and stay held. Manual Spec Kit fallback. Twenty minutes per assignment, one implementation and at most one focused correction.

`record_meta_analytics_admission_failure` calls `commit_meta_analytics_dispatch_target` in `20261115100000_facebook_analytics_all.sql:414`; a changed ticket can raise MAH04. The store distinguishes definitive refusals from uncertain writes. Unlike a stale commit, a stale failure receipt thrown at `dispatch.ts:83` reaches the outer catch and ends the entire enumeration.

- [ ] In an all-platform synthetic run, a definitive MAH04 from recording provider failure stops just that platform. Visit the eligible peer within the existing budget, return partial with `dispatch_changed`, and count only actual outcomes, without retrying the stale ticket.
- [ ] An uncertain recording error still stops the entire run as unavailable, without peer dispatch. Preserve current storage uncertainty, other error paths and single-platform semantics.
- [ ] Independent targeted dispatch regression, required analytics checks and exact-head CI/review. Archive current sources and check scoped reverse patch before merge. Verify automatic Edge sync and health. Revert the scoped commit if necessary; never replay jobs.
