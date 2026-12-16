# TikTok publish-attempt recovery (PR A settler)

The migrations `supabase/migrations/20261216120000_tiktok_publish_attempts.sql` and
`supabase/migrations/20261216130000_tiktok_publish_attempt_contract.sql` add the
durable publish attempt, its admission contract and the settlement of that attempt.
PR A ships the **settler**: the SQL, the recovery pass in
`reconcile-deferred-publishes`, and the settlement consumers. Nothing writes a
`tiktok_attempt` until the producer (PR B) deploys, so the pass is dormant until then.

## What the pass does, every minute

`reconcile-deferred-publishes` runs the pass after its deferred resumes and its sweep.
It claims **two** kinds of work, both bounded and both lease-guarded:

- the **polling claim** (`claim_tiktok_publish_checks`): the rows a status query may
  be spent on;
- the **event claim** (`claim_tiktok_publish_event_work`): the rows the polling claim
  cannot take — a row whose horizon has passed, a row whose token answered invalid, a
  row whose account was re-bound to another TikTok identity. Those rows are drained
  with **no provider call at all**, so a late saved event and the horizon stay
  reachable exactly where polling is not.

For each claimed row it:

1. replays the saved, unapplied `tiktok_webhook_events` for the publish id (bounded to
   50 events per replay, independent of the polling horizon). An **ambiguous** match
   or a **contradiction** with the stored winner ends the row there: nothing is polled,
   nothing is settled, and the event stays unapplied for an operator;
2. reads the row again — if it is terminal now, it stops, with no provider call;
3. reads the account token; a missing token is an observation, never an outcome;
4. reserves one slot of the shared per-token budget (`reserve_tiktok_status_query`,
   **30** status queries per minute, capped at 30 whatever the caller asks for, counted
   across the worker, the review refresh and this pass);
5. reads the status endpoint through the existing `fetchPublishStatus`;
6. settles **only** on `PUBLISH_COMPLETE` or `FAILED`, through
   `settle_tiktok_publish_attempt`, under its own lease.

Everything else reschedules with a bounded, jittered backoff (1, 2, 5, 15, 30 minutes).

Past the 24-hour horizon the pass does **not** invent a failure: it records
`polling_stopped_at`, writes an error row to `system_logs` and leaves the row
`pending`, which keeps the destination retry-blocked
(`post_retry_block_reason` → `publish_in_flight`). A late signed webhook still settles
the same attempt.

Every row the pass touches also asks for the fan-out recovery below; that call makes
no provider call and never republishes.

## The fan-out a worker never closed (D7)

`recover_tiktok_publish_fanout(post_id, platform_post_id)` closes the notification
fan-out of a post whose worker died between the attempt registration and the closure —
after the registration and before the bytes, after the last byte, or between the
settlement and the closure. It:

- takes the **parent lock first** and refuses a cancelled, edited or replaced parent
  (`parent_not_processing`, `content_changed`, `stale_attempt`);
- waits until the worker of the attempt cannot write any more
  (`tiktok_publish_attempt_quiet_after()`, 150 s, mirroring `WORKER_LIFETIME_MS`);
- reads the **original scope** from the enrolled candidate and the rows the attempt
  owns; a destination with **no row** has an unknown outcome and is closed with the
  stable non-retryable marker of `partner_close_ambiguous_destination` — nothing is
  republished and nothing is guessed;
- refuses a destination that still holds a pending row of **another** attempt
  (`foreign_attempt_pending`);
- readies the enrolled candidate **exactly once**, so the existing notification claim
  delivers one final notice and never a second one.

## The admission contract (what PR B must send)

`record_tiktok_publish_attempt` no longer hashes whatever the post holds at record
time. The worker passes what it read **before** `video/init`, and the function compares
it under the parent lock:

| Parameter | Meaning |
|---|---|
| `p_expected_content` | the canonical snapshot (same shape `close_post_fanout` builds) |
| `p_expected_content_hash` | or its md5 digest — at least one of the two is required |
| `p_expected_target_account_ids` | the intended target scope of this attempt |
| `p_expected_account_platform_user_id` | the TikTok identity validated before init |

Refusals, all of which write nothing and allow no upload: `attempt_changed`,
`content_unverified`, `content_changed` (caption, ordered media, normalised platform
settings), `target_not_intended`, `target_scope_mismatch`, `account_inactive`,
`account_binding_changed`, `ambiguous_attempt`, `attempt_open`, `already_published`,
`outcome_protected`. A pairing refusal (foreign account, non-TikTok account) raises
`foreign_key_violation`.

For a **review post** PR B calls `record_tiktok_review_publish_attempt` instead: the
submission's `provider_publish_id` and the attempt row are written in one transaction
under the parent lock. `recorded: false` means neither was written; a stale or
superseded submission is refused (`submission_superseded`,
`submission_publish_id_conflict`, `submission_not_dispatching`).

## Reading `tiktok_attempt`

`platform_posts.response_data -> 'tiktok_attempt'` holds:

| Key | Meaning |
|---|---|
| `attempt_started_at` | the `posts.processing_started_at` of the claim that recorded it |
| `content_hash` | md5 of the canonical content; no caption is stored |
| `target_account_ids`, `account_platform_user_id` | the binding the attempt was admitted with |
| `next_check_at` / `give_up_at` | the polling schedule and the 24-hour horizon |
| `claimed_until` / `lease_token` | the lease; every write is a compare-and-set on a **live** lease |
| `checks`, `last_check_at`, `last_observation` | what the polling saw, e.g. `unavailable:TOKEN_INVALID` |
| `next_event_check_at`, `event_checks`, `last_event_check_at`, `last_event_observation` | the event clock |
| `polling_stopped_at` | set when the horizon passed; the row stays pending |
| `settled_at`, `settled_status`, `settled_parent_current` | written by the settlement |

Useful operator queries:

```sql
-- attempts still waiting for evidence
SELECT id, post_id, response_data -> 'tiktok_attempt' AS attempt
  FROM public.platform_posts
 WHERE platform = 'tiktok' AND status = 'pending' AND response_data ? 'tiktok_attempt';

-- rows the horizon stopped
SELECT id, post_id, response_data #>> '{tiktok_attempt,polling_stopped_at}' AS stopped_at
  FROM public.platform_posts
 WHERE platform = 'tiktok' AND status = 'pending'
   AND response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NOT NULL;

-- posts whose fan-out a dead worker left open
SELECT id, metadata #>> '{legacy_notification_candidate,fanout_state}' AS fanout_state
  FROM public.posts
 WHERE status = 'processing'
   AND metadata #>> '{legacy_notification_candidate,fanout_closed}' IS DISTINCT FROM 'true';
```

## Pausing it

There is no rollout key by design. To stop the pass without a deploy, remove the
`recoverTikTokPublishes` port from `createReconcilePorts` and redeploy
`reconcile-deferred-publishes`; the leases then expire by themselves and the rows stay
pending. Rolling the functions back keeps settlement intact: the webhook and the status
reader still match `response_data->>'tiktok_publish_id'`.

## Legacy rows

Pending TikTok rows written before the producer deployed carry no `tiktok_attempt` and
are **never** claimed — not by the polling claim and not by the event claim. They still
settle from the webhook exactly as before. Draining them is a separate, operator-run
decision.
