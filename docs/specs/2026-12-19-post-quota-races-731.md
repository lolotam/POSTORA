# Post-quota concurrency and stale-claim hardening (PR 1.1, #731) — specification

19 December 2026 · tier **Heavy** (database migration) · issue [#731](https://github.com/lolotam/POSTORA/issues/731) · branch `fix/post-quota-races-731` · [implementation plan](../superpowers/plans/2026-12-19-post-quota-races-731.md) · [task list](../superpowers/plans/2026-12-19-post-quota-races-731-tasks.md)

Authored by the orchestrator following `.agents/skills/speckit-specify`. Spec Kit scaffolding (`.specify/` templates, scripts, hooks and constitution) is absent from this checkout; the artifacts use the repository's existing `docs/specs/` and `docs/superpowers/plans/` layout. The specification records the agreed scope of PR 1.1 and the testable acceptance criteria for the implemented change and its review.

## 1. Purpose

A post admitted under `post_quota_rollout.mode = 'reservation'`, or against `tiktok_daily_post_cap.enabled = true`, must never exceed the daily limit when several writers contend for the last slot of a day. Today a writer that blocks on the quota row counts the day with a snapshot taken before the competing transaction committed, and applies the rule (mode, cap, timezone, admin) that was in force when its statement began rather than the rule in force at admission. The claim RPC additionally has a non-strict fallthrough that moves a mismatched row to `processing` when `public_guard` is off. PR 1.1 closes these gaps in SQL only.

## 2. Non-goals

- No enabling of any rollout: `post_quota_rollout` stays `{"mode":"creation_date","public_guard":false}` and `tiktok_daily_post_cap` stays disabled. **PR 3a and PR 3b remain on HOLD.**
- Keep `creation_date` counting, the TikTok hint rule (NF-004) and allowlist semantics. Leave the advisory RPC definitions in place. Their shared counters can observe a concurrent timezone save, as documented in [#759](https://github.com/lolotam/POSTORA/issues/759).
- No table, column, trigger, function signature, owner, security attribute, search path or grant change beyond the volatility of two counters.
- No Edge Function change and no redeploy.
- No edit to an applied migration; PR 1.1 is one new migration only.
- No production apply or data change in this task (separate approval card, snapshot and HOLD gates apply).

## 3. Actors and triggers

- **Post writer** (owner or service role inserting a pending/scheduled post): fires the reservation admission trigger.
- **Retry caller** (service role deciding retry targets for a failed post): calls `post_admit_retry_targets` directly.
- **Claim caller** (scheduler or Edge layer calling `claim_post_processing` with expectations): claims a post for processing.
- **Operator** (admin): can change rollout mode, the TikTok cap, or a profile timezone while a writer is blocked.

## 4. Verified current state (root cause)

| # | Finding | Evidence |
| --- | --- | --- |
| 1 | `post_quota_usage` and `post_tiktok_daily_usage` were `STABLE` and could reuse the calling statement's snapshot | All 20 fixed-limit runs passed before the fix. Lowering the daily limit or TikTok cap from two to one while the waiter was blocked admitted two posts in three of three runs for each counter. This reproduces stale rule reads without isolating volatility as the cause. |
| 2 | Admission and retry prefilter read mode/cap/zone before the lock (NF-003) | Issue #731; reproduced when the limit or cap changed during the wait |
| 3 | Retry path can refuse under a stale cap when the cap is disabled during the wait | Pre-fix reproduction in #731 |
| 4 | `claim_post_processing` non-strict branch admits a mismatch when `post_public_guard_enabled()` is false | Issue comment (Codex P1, PR #733); pre-fix probe accepted 3 requests with wrong expectations |

## 5. User scenarios and acceptance

### Scenario A — contention for the last reservation slot (Case B/B5)
Two sessions reserve the last slot of a day. One commits; the waiter must be refused with `23514 POST_QUOTA_DAILY_EXCEEDED` and exactly one post is admitted. Holds when the daily limit is lowered while the waiter is blocked.

### Scenario B — contingency for the TikTok cap (Case D/D5)
Same as A against `tiktok_daily_post_cap`: exactly one accepted, waiter refused `23514 TIKTOK_DAILY_CAP_EXCEEDED`. Holds when the cap is lowered while the waiter is blocked.

### Scenario C — rule changes while blocked (Cases E, E5, F, G and M)
- With the current day full, disabling the cap while the retry waits permits one addition (E). Enabling a limit of one while it waits causes a logged refusal and zero additions (E5).
- Profile timezone changes UTC → Asia/Kuwait while a waiter is blocked → decision uses the zone in force at lock grant.
- A profile save after the quota lock must not change the timezone used for an in-flight count. Use the same zone for bucket selection, daily and monthly usage, TikTok usage and refusal details.
- Switching back to `creation_date` must not admit an unchecked insert that skipped the legacy check while reservation mode was active.

### Scenario D — neutral writes (block R)
Caption edit, pure release, original retry and the backfill row neither lock nor write `user_quotas`.

### Scenario E — stale claim refusal (block R and issue comment)
A caller passing any expectation (schedule, publish request stamp or explicit unscheduled) that does not match the locked row is refused atomically; the row stays in its prior status. Request stamp takes precedence over schedule, matching `snapshotMatchesExpectation`. A caller passing no expectation keeps the legacy fallback.

## 6. Functional requirements

- **FR-1 (fresh snapshot count):** `public.post_quota_usage` and `public.post_tiktok_daily_usage` are `VOLATILE` and read the profile timezone in their own statement; `post_quota_next_local_midnight` stays `STABLE` and its arithmetic is unchanged.
- **FR-2 (no over-admission):** Under reservation mode and under the TikTok cap, contention for the last slot admits at most one post; the waiter is refused with the typed `23514` error. Repeating the race suite must not produce an over-admission.
- **FR-3 (rule at admission):** Mode, cap, timezone, plan limits and admin role are evaluated from the rule in force once the quota lock is held.
- **FR-4 (safe locking):** `posts_admit_reservations` chooses whether to lock through a timezone-independent prefilter that reads no setting; after the lock it re-reads mode, cap, timezone and admin role in one statement and the plan limits (`effective_user_quotas`) in a second statement, then computes the bucket once. Bound the wait for an active lock holder as well as the number of attempts. Respect a shorter caller timeout and preserve the caller's setting. If no quota row can be locked it raises `POST_QUOTA_LOCK_UNAVAILABLE` (SQLSTATE `40001`) instead of admitting from an unlocked read.
- **FR-5 (no neutral writes):** The admission writes the quota row only on enforced growth. The neutral edits in Scenario D skip the lock. A potential bucket change can require a lock even if the final delta is zero. A change of owner must check the destination owner’s quota. Retry and backfill exemptions apply only to the same owner.
- **FR-6 (retry superset):** `post_admit_retry_targets` locks only in reservation mode with a non-empty candidate set, on a superset of possible additions; the enforced block requires reservation mode, an enabled cap and a non-empty addition set.
- **FR-7 (claim expectations):** `claim_post_processing` reads settings after the `not_found` exit; any caller passing an expectation is refused in SQL on mismatch; publish request stamp takes precedence over schedule and immediate-review branches; the no-expectation fallback remains; a refused claim never moves the row to `processing`.
- **FR-8 (no enablement):** Rollout settings and cap state after migration are identical to before; PR 3a/3b stay on hold.
- **FR-9 (catalog contract):** The five functions keep their signatures, owners, `SECURITY DEFINER`, search path and effective privileges (including `service_role` EXECUTE on the two internal helpers); only the volatility of the two counters changes.
- **FR-10 (tests):** Race suite Cases B (B1–B5), D (D1–D5), E, E5, F, G, L and M must admit no excess posts. E5 must prove the current run logged exactly one refusal. Block R in `post_quota_reservation.sql` covers the catalog, neutral edits, non-strict claims and ownership changes (R38–R42). R43–R56 require `40001` after three failed lock attempts for admission, retry and multi-owner writes. R57–R61 verify that a failed post transferred to a different owner consumes a slot for that owner. The full database harness must pass.

## 7. Success criteria

- 0 over-admissions in repeated race-suite runs (5 consecutive passes recorded locally).
- `db-harness` reports baseline + 240 newer migrations + 142 baseline suites + 1 isolated suite passed, exit 0.
- Post-migration catalog matches expectation: exactly the two counters changed volatility.
- With the cap disabled during a retry wait, the retry is accepted; with timezone changed during the wait, the new zone decides.
- Rollout and cap settings unchanged after migration; nothing deployed or applied to production.

## 8. Key entities and contracts

| Object | Contract |
| --- | --- |
| `public.post_quota_usage(uuid, date, text, uuid)` | `VOLATILE SECURITY DEFINER`; counts non-failed usage for the profile bucket via `SELECT ... INTO` timezone read |
| `public.post_tiktok_daily_usage(uuid, uuid, date, uuid)` | `VOLATILE SECURITY DEFINER`; counts TikTok usage per account/bucket |
| `public.posts_admit_reservations()` | Trigger function; lock prefilter, post-lock rule and plan reads, bucket once, write only on growth, typed lock refusal |
| `public.post_admit_retry_targets(...)` | Retry admission; superset lock, post-lock additions, enforced block conditions |
| `public.claim_post_processing(...)` | Claim RPC; expectation precedence and atomic refusal, legacy no-expectation fallback |

## 9. Assumptions and decisions

- NF-004 stands: the `creation_date` TikTok hint keeps counting the creation date; retry additions stay recorded in `creation_date` mode without locking the quota row.
- The migration takes the online UTC minute-50 slot: `supabase/migrations/20261219185000_post_quota_reservation_races_731.sql` (checked against main, open PRs and active branches; recheck before merge).
- Database verification uses the project's baseline-plus-delta harness and an isolated PostgreSQL cluster matching CI; no production database is touched.

## 10. Rollout, rollback and HOLD

- Waleed authorized merge on green for this run. Verify independent review and green CI on the exact final SHA before merging.
- Applying the migration to Contabo requires a separate approval, a `pg_dump -Fc` snapshot receipt and a clean apply, per the handover and plan.
- Follow the [PR 1.1 rollback procedure](../superpowers/plans/2026-12-19-post-quota-races-731.md#rollout-and-rollback). Removing PR 1 would drop functions required by the publisher.
- **HOLD:** PR 3a (`mode = 'reservation'`) and PR 3b (`tiktok_daily_post_cap.enabled = true`) remain on hold until PR 1.1 is merged and applied.
