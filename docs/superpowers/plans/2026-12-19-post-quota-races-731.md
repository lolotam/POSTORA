# Implementation plan — post-quota concurrency and stale-claim hardening (PR 1.1, #731)

19 December 2026 · tier **Heavy** · [specification](../../specs/2026-12-19-post-quota-races-731.md) · [tasks](2026-12-19-post-quota-races-731-tasks.md) · branch `fix/post-quota-races-731`

Authored by the orchestrator following `.agents/skills/speckit-plan`. `.specify/scripts/powershell/setup-plan.ps1`, the plan template and the constitution are not present in this checkout, so the phases are recorded here directly. **Required reading for every implementer and reviewer:** `ARCHITECTURE.md`, especially §23 Database & Migration Rules (never edit an applied migration; controlled `search_path`, minimal privileges, validate caller scope for `SECURITY DEFINER`) and §24 Service Role Rules; `AGENTS.md` Delivery tiers; `docs/decisions/2026-11-19-delivery-tiers.md#current-workflow`; the original plan `docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md` §4.4 d, §4.5, §4.6, §4.8, §4.9 and its amendment log.

## Technical context

- **Change type:** one new SQL migration replacing the bodies of five existing functions; plus tests and documentation.
- **Migration:** `supabase/migrations/20261219185000_post_quota_reservation_races_731.sql` (online session slot, UTC minute 50; newer than `20261216170000_tiktok_receipt_revalidation.sql`).
- **Touched tests:** `supabase/tests/post_quota_reservation.sql` (new block R), `supabase/tests/post_quota_reservation_races.sql` (strict B1–B5, D1–D5, E, E5, F, G, L and M).
- **Unchanged:** tables, columns, triggers, grants, owners, search paths, Edge Functions, frontend.
- **Verification:** `scripts/db-harness.sh` (baseline + delta, all SQL suites), repeated runs of `post_quota_reservation_races.sql` on an isolated PostgreSQL cluster matching CI, `git diff --check`.

## Architecture and constitution check

| Rule | Status |
| --- | --- |
| Never edit an applied production migration (§23) | Pass — new migration only |
| `SECURITY DEFINER` functions keep controlled `search_path`, no dynamic SQL, minimal privileges (§23) | Pass — `CREATE OR REPLACE` keeps ACL/owner/search_path; block R asserts catalog |
| Keep service-role only in backend (§24) | Pass — no Edge or client change |
| No enablement without approval | Pass — rollout and cap remain unchanged |
| Tests are strict and reproducible | Pass — race and unit suites assert and are repeatable |

## Phase 0 — research and decisions

| Question | Decision | Rationale / alternative rejected |
| --- | --- | --- |
| Count stale under contention | Make both counters `VOLATILE`; read timezone via `SELECT ... INTO` | A `STABLE` function reuses the calling statement's snapshot; alternative "count inside admission only" would leave the TikTok counter stale |
| When to lock | Timezone-independent prefilter reading no setting, then lock loop (insert-or-select `FOR UPDATE`, max 3 attempts), typed `POST_QUOTA_LOCK_UNAVAILABLE` (`40001`) if no row can be locked | Prefilter may over-lock, never under-lock; refusing with a retryable error is safer than admitting on an unlocked read |
| Rule inputs after lock | Mode, cap, zone and admin check re-read in **one** statement after the lock, then the plan limits (`effective_user_quotas`) in a second statement; bucket computed once | The rule read must not straddle a committed change; the plan limits are read the same way after the first `SELECT` has refreshed the snapshot |
| Quota row writes | Write only on enforced growth | Neutral edits must not reset counters or bump `updated_at` |
| Retry path | Lock on a superset of candidate additions only in reservation mode with non-empty candidates; enforced block requires reservation + cap enabled + non-empty additions | The zone-dependent exemption was the stale prefilter |
| Claim expectations | Any expectation triggers SQL refusal on mismatch; request stamp precedence (matches `snapshotMatchesExpectation` in `_shared/postProcessingClaim.ts`); no-expectation legacy fallback kept; settings read after `not_found` exit | DB and Edge must agree on the same row; `SELECT INTO` would clobber `FOUND` |
| NF-004 | Unchanged: `creation_date` hint counts creation date; retry additions recorded in `creation_date` mode without locking | Legacy insert trigger still enforces creation-date rule |

## Phase 1 — design and contracts

- **Data model:** no schema change. Catalog contract asserted in block R: two counters `VOLATILE`; `post_quota_next_local_midnight` stays `STABLE`; all five functions keep owner, `SECURITY DEFINER`, search path, signature and effective privileges (including `service_role` on helpers).
- **Lock order and timeout.** Both admission paths lock the quota row, then the existing profile row with `FOR SHARE`, then read the rules. The profile lock prevents a concurrent timezone save from changing the zone between bucket selection and counting. An absent profile has no row to lock and uses the existing default-zone fallback. Transactions touching both rows should preserve this order to avoid deadlocks.
- **Contention.** Each lock acquisition in the quota loop uses the shorter of one second and the caller's positive `lock_timeout`. A lock timeout rolls back the attempt. After three misses or timeouts, return `40001 POST_QUOTA_LOCK_UNAVAILABLE`. Restore the caller's timeout after success. The bound applies per lock acquisition, not to the entire transaction or the initial post lookup on retry.
- **Admission contract (`posts_admit_reservations`):** owner-scoped prefilter (no settings, no timezone) → lock loop → post-lock rule read → raise `40001 POST_QUOTA_MODE_CHANGED` if reservation mode was disabled while waiting. A fresh submission runs the current rule. Operators must serialize the switch as described under rollback to cover the interval between the legacy and statement triggers. In reservation mode, read plan limits, compute the bucket once and enforce plan and TikTok caps. Write the quota row only on enforced growth.
- **Retry contract (`post_admit_retry_targets`):** returns `accepted` early only when the post is not found or the account list is empty; otherwise it reads mode/timezone, builds the conservative candidate superset, and takes the quota-row lock only when mode is `reservation` and the candidate set is non-empty. Even without the lock it still computes the authoritative additions (`v_new`), deletes released additions on a failed post, and records `v_new` in `post_tiktok_retry_additions` (NF-004). The enforced block needs reservation mode, cap enabled and a non-empty addition set.
- **Claim contract (`claim_post_processing`):** row lookup and `not_found` exit → read settings from post-lock values → strict guard rules → non-strict fallback only when `p_expected_scheduled_at IS NULL AND p_expected_publish_requested_at IS NULL AND NOT COALESCE(p_expect_unscheduled, false)`.
- **Verification quickstart:**
  1. `scripts/db-harness.sh` against a disposable PostgreSQL matching CI → expect `OK — baseline + 240 newer migrations + 142 baseline suites + 1 isolated suites passed`.
  2. Repeat `post_quota_reservation_races.sql` 5 times → expect `ALL CHECKS PASSED` each run.
  3. `git diff --check origin/main...HEAD`.

## Migration version coordination

Reserved version: `20261219185000`. Before merge: re-fetch, check 14-digit prefixes on `origin/main`, open PRs and active branches, and rebase before pushing; renumber only if unmerged/unapplied and owned by this task, then update references and rerun the harness.

## Rollout and rollback

- Waleed authorized merge on green for this run. Require independent Neon High review, triage of findings, green CI on the exact final SHA, and `waleed-security-reviewer` evidence. Track the two remaining P2 findings in the [review log](2026-12-19-post-quota-races-731-tasks.md) before reservation rollout.
- Staging/production apply is a separate approval: take a documented `pg_dump -Fc` snapshot first; apply migration; verify settings unchanged (`mode=creation_date`, `public_guard=false`, TikTok cap disabled). PR 3a/3b stay on HOLD.
**Rolling back PR 1.1 alone.** Keep PR 1 installed. Its [down script](../../../supabase/manual-sql/20261209123000_post_quota_down.sql) removes `claim_post_processing` and other functions the publisher needs. Reserve it for full removal under [§8](2026-12-04-post-quota-by-publish-date.md#8-rollback).

1. Obtain approval and document a fresh snapshot. Follow §8 to disable both rules under the posts lock, then verify the settings. Revert PR 2 first if the deployed consumer depends on behaviour being removed. Keep the flags off.
2. Compare the pre-apply catalog snapshot with the current catalog for the five signatures in [the specification](../../specs/2026-12-19-post-quota-races-731.md#8-key-entities-and-contracts). Stop if any later change depends on these definitions. Prepare a reviewed corrective migration restoring only those definitions, including the original volatility, owner, search path and ACLs. The [PR 1 schema migration](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql) contains the original definitions. Verify against the snapshot before use. Do not replay the whole schema migration or edit an applied version.
3. Rehearse on an isolated restore, compare the five signatures and effective privileges, and run the prior release's creation-date, retry and processing-claim tests. Apply the approved correction transactionally with a bounded lock wait. Recheck the catalog, flags and publisher compatibility. Leave 3a and 3b on HOLD.

## Delegation requirements (Heavy)

Every implementer brief names: tier **Heavy**, base commit, this plan and spec, `ARCHITECTURE.md` §23–§24 and §0, the rebase/migration-version rule, the project-local skills to run (`clean-code-guard`, `test-guard`, `waleed-security-reviewer`), the exact verification commands above, and the scope boundary (SQL + tests + docs only; no enablement; PR 3a/3b HOLD). Independent review is Neon High with `waleed_general_reviewer`. Accepted fixes go only to the assigned implementer with evidence and a regression check per defect.
