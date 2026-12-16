# TikTok publish-attempt recovery (PR A settler)

The migrations `supabase/migrations/20261216120000_tiktok_publish_attempts.sql`,
`20261216130000_tiktok_publish_attempt_contract.sql` and
`20261216140000_tiktok_publish_fanout_recovery.sql` add the durable publish attempt,
its admission contract, the settlement of that attempt and the fan-out a dead worker
leaves behind. PR A ships the **settler**: the SQL, the recovery pass in
`reconcile-deferred-publishes`, and the settlement consumers. Nothing writes a
`tiktok_attempt` until the producer (PR B) deploys, so the pass is dormant until then.

## What the pass does, every minute

`reconcile-deferred-publishes` runs the pass after its deferred resumes and its sweep.
It claims **three** kinds of work, all bounded and all lease-guarded:

- the **polling claim** (`claim_tiktok_publish_checks`): the rows a status query may
  be spent on;
- the **event claim** (`claim_tiktok_publish_event_work`): the rows the polling claim
  cannot take — a row whose horizon has passed, a row whose token answered invalid, a
  row whose account was re-bound. Those rows are drained with **no provider call at
  all**, so a late saved event and the horizon stay reachable exactly where polling is
  not;
- the **fan-out claim** (`claim_tiktok_publish_fanout_work`): the posts whose fan-out a
  dead worker never closed, **including a row an early webhook already settled** —
  that row is invisible to both other claims. It makes no provider call and needs no
  token, so a failing or unreachable provider cannot starve it.

For each claimed row it:

1. replays the saved, unapplied `tiktok_webhook_events` for the publish id (bounded to
   50 events per replay, independent of the polling horizon). An **ambiguous** match
   or a **contradiction** with the stored winner ends the row there: nothing is polled,
   nothing is settled, and the event stays unapplied for an operator;
2. reads the row again — if it is terminal now, it stops, with no provider call;
3. checks the polling cutoff before reading the account token. An expired claim
   stops here. A missing token is an observation, never an outcome;
4. reserves one slot of the shared per-token budget (`reserve_tiktok_status_query`,
   **30** status queries per minute, capped at 30 whatever the caller asks for, counted
   across the worker, the review refresh and this pass). An exhausted budget and a
   missing token stop the row **before** the provider call and are handed back without
   counting a check, so they can never reopen a token that answered invalid;
5. reads the status endpoint through the existing `fetchPublishStatus`;
6. settles **only** on `PUBLISH_COMPLETE` or `FAILED`, through
   `settle_tiktok_publish_attempt`, under its own lease. An already-terminal row
   answers with the **stored winner** whatever the caller's lease says.

Everything else reschedules with a bounded, jittered backoff (1, 2, 5, 15, 30 minutes).
If a row fails, the worker moves the next check on the corresponding schedule
(`next_check_at` for polls or `next_event_check_at` for event work). The worker
checks the cutoff again before reserving budget and before calling TikTok.

Past the 24-hour horizon the pass does **not** invent a failure: it records
`polling_stopped_at`, writes an error row to `system_logs` and leaves the row
`pending`, which keeps the destination retry-blocked
(`post_retry_block_reason` → `publish_in_flight`). A late signed webhook still settles
the same attempt.

## The fan-out a worker never closed (D7)

`recover_tiktok_publish_fanout(post_id, platform_post_id)` closes the notification
fan-out of a post whose worker died between the attempt registration and the closure —
after the registration and before the bytes, after the last byte, or between the
settlement and the closure. It:

- takes the **parent lock first** and refuses a cancelled, edited or replaced parent
  (`parent_not_processing`, `content_changed`, `stale_attempt`);
- **verifies the result row it answers for**: the row has to be a durable TikTok result
  of the same post, of the live owner, of the attempt the candidate enrolled and of the
  same content and target scope (`result_not_found`, `result_not_durable`,
  `result_foreign`, `result_stale`, `result_content_mismatch`, `result_out_of_scope`).
  A row it cannot verify closes nothing;
- waits until the worker of the attempt cannot write any more
  (`tiktok_publish_attempt_quiet_after()`, 150 s, mirroring `WORKER_LIFETIME_MS`);
- reads the **original scope** from the enrolled candidate and the rows the attempt
  owns; a destination with **no row** has an unknown outcome and is closed with the
  stable non-retryable marker of `partner_close_ambiguous_destination` — nothing is
  republished and nothing is guessed;
- refuses a destination that still holds a pending row of **another** attempt
  (`foreign_attempt_pending`) or an **existing provider session**
  (`active_provider_session`);
- readies the enrolled candidate **exactly once**, so the existing notification claim
  delivers one final notice and never a second one. A fan-out that was already closed
  and whose parent was put back into `processing` by a restore of the same attempt is
  closed again from its frozen scope, so a pending notice is neither lost nor reset.

The reconciler counts a dedicated fan-out claim as `fanout_recovered` only when
the RPC returns `recovered: true`. A refusal increments `refused` for that claim.
Look for `tiktok_publish_fanout_recovery_refused` in `system_logs` and inspect
`reason`, `post_id` and `platform_post_id`. A refusal during a regular poll or
event replay leaves that operation's result intact. A worker cannot reopen
a terminal post after its final notification has been consumed.

### The generic sweep never offers a retry for these attempts

`sweep_stale_processing_posts` hands a post that owns a durable TikTok attempt of its
**current** attempt to the recovery above and leaves it alone. It writes no "Safe to
retry" row for a destination whose outcome is unknown, and it does not close the parent
without the notification candidate. The sweep runs **before** the TikTok cron, so this
is the path that has to be right when the cron is late, backed up, failing or racing.
Every other post keeps today's behaviour exactly.

## The admission contract (what PR B must send)

`record_tiktok_publish_attempt` no longer hashes whatever the post holds at record
time. The worker passes what it read **before** `video/init`, and the function compares
it under the parent lock:

| Parameter | Meaning |
|---|---|
| `p_expected_content` | the canonical snapshot (same shape `close_post_fanout` builds) |
| `p_expected_content_hash` | or its md5 digest — at least one of the two is required |
| `p_expected_target_account_ids` | the scope the worker believed it had; it may only AGREE with the database |
| `p_expected_account_platform_user_id` | the TikTok identity validated before init — **required** |

The **intended scope is read from the database**: the durable scope the enrolment wrote
for this attempt, otherwise `posts.metadata.selected_account_ids`, otherwise the attempt
is refused (`target_scope_unverifiable`). An array that holds NULL or a value that is
not a uuid is refused (`target_scope_invalid`), an account outside the scope is refused
(`target_scope_mismatch`), and a caller that names no identity is refused
(`account_identity_unverified`).

Refusals, all of which write nothing and allow no upload: `attempt_changed`,
`content_unverified`, `content_changed` (caption, ordered media, normalised platform
settings), `target_not_intended`, `target_scope_unverifiable`, `target_scope_invalid`,
`target_scope_mismatch`, `account_inactive`, `account_identity_missing`,
`account_identity_unverified`, `account_binding_changed`, `ambiguous_attempt`,
`attempt_open`, `already_published`, `outcome_protected`. A pairing refusal (foreign
account, non-TikTok account) raises `foreign_key_violation`.

For a **review post** PR B calls `record_tiktok_review_publish_attempt` instead: the
submission's `provider_publish_id` and the attempt row are written in one transaction
under the parent lock. `recorded: false` means neither was written; a stale or
superseded submission is refused (`submission_superseded`,
`submission_publish_id_conflict`, `submission_not_dispatching`).

## A re-bound account

The attempt freezes the TikTok identity it was admitted with
(`tiktok_attempt.account_platform_user_id`) and the handle its URL is built from. After
the account is re-bound:

- a saved webhook event matches the **frozen** open id and settles only that historical
  result — the newly bound identity never matches it;
- the claim does not poll the row (`account_platform_user_id` fence) and the review
  refresh refuses to poll it (`IDENTITY_CHANGED`);
- the URL of the historical result is built from the frozen handle, never from the
  identity the account carries now.

## Reading `tiktok_attempt`

`platform_posts.response_data -> 'tiktok_attempt'` holds:

| Key | Meaning |
|---|---|
| `attempt_started_at` | the `posts.processing_started_at` of the claim that recorded it |
| `content_hash` | md5 of the canonical content (TimeZone=UTC); no caption is stored |
| `target_account_ids`, `scope_source` | the scope it was admitted with, and where it came from |
| `account_platform_user_id`, `account_platform_username` | the frozen identity and handle |
| `next_check_at` / `give_up_at` | the polling schedule and the 24-hour horizon |
| `claimed_until` / `lease_token` | the polling lease; every write is a compare-and-set on a **live** lease |
| `checks`, `last_check_at`, `last_observation` | what the polling saw, e.g. `unavailable:TOKEN_INVALID` |
| `next_event_check_at`, `event_checks`, `last_event_check_at`, `last_event_observation` | the event clock |
| `fanout_claimed_until`, `fanout_lease_token` | the fan-out lease, separate from the polling one |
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

## Read-only preflight: legacy ambiguous pending rows

Before any operator decision about draining the legacy rows, these aggregates are
**read-only** and change nothing. Run them against a read replica if one exists.

```sql
-- 1. how many legacy pending TikTok rows exist at all, and how old they are.
--    coalesce() matters: a row whose response_data is NULL would otherwise
--    drop out of the count and make the inventory look smaller than it is.
SELECT count(*) AS legacy_pending_rows,
       count(*) FILTER (WHERE created_at < now() - interval '24 hours') AS older_than_24h,
       min(created_at) AS oldest
  FROM public.platform_posts
 WHERE platform = 'tiktok'
   AND status = 'pending'
   AND NOT (coalesce(response_data, '{}'::jsonb) ? 'tiktok_attempt');

-- 2. how many of them carry a saved, unapplied webhook event
SELECT count(DISTINCT pp.id) AS legacy_rows_with_saved_events
  FROM public.platform_posts pp
  JOIN public.tiktok_webhook_events e
    ON e.publish_id = pp.response_data ->> 'tiktok_publish_id'
   AND e.applied_at IS NULL
 WHERE pp.platform = 'tiktok'
   AND pp.status = 'pending'
   AND NOT (coalesce(pp.response_data, '{}'::jsonb) ? 'tiktok_attempt');

-- 3. how many posts would be touched, by status
SELECT p.status, count(DISTINCT p.id) AS posts
  FROM public.posts p
  JOIN public.platform_posts pp ON pp.post_id = p.id
 WHERE pp.platform = 'tiktok'
   AND pp.status = 'pending'
   AND NOT (coalesce(pp.response_data, '{}'::jsonb) ? 'tiktok_attempt')
 GROUP BY p.status
 ORDER BY p.status;
```

Draining those rows is a separate, operator-run decision. Nothing in PR A adopts them.

## Rolling back

**Revert the producer only.** PR B is the producer; PR A is the settler. Reverting PR B
puts new posts back to today's behaviour and changes nothing about the attempts that
already exist.

While any attempt row still exists (`response_data ? 'tiktok_attempt'`), **keep**:

- the attempt-aware settlement (`settle_tiktok_publish_attempt`),
- the webhook path and the saved-event replay,
- the recovery pass and the fan-out recovery.

They are what turns the evidence that is already stored into a terminal row. Removing
them leaves rows that only authoritative evidence may close, and no one to close them.

**Do not settle such a row by hand through `partner_settle_platform_post`.** That
function does not know the attempt, the frozen identity or the fan-out scope, so a
manual call can roll a cancelled parent up, write a second row for a destination whose
outcome is unknown, or skip the notification candidate. The recovery is the only
supported way to close an attempt row.

**Delivery is one notification claim, not exactly-once delivery.** The notification
path is the existing consumer: it claims the ready candidate once. The recovery readies
that candidate exactly once and refuses a consumed one, which is what this design
promises — it is not a delivery guarantee of the consumer itself.

To stop the pass without a deploy, remove the `recoverTikTokPublishes` port from
`createReconcilePorts` and redeploy `reconcile-deferred-publishes`; the leases then
expire by themselves and the rows stay pending. The sweep keeps delegating to the SQL
recovery, which is why the pause is a decision and not a safety mechanism.

## Legacy rows

Pending TikTok rows written before the producer deployed carry no `tiktok_attempt` and
are **never** claimed — not by the polling claim, not by the event claim and not by the
fan-out claim. They still settle from the webhook exactly as before.

## What an account deletion does to a pending attempt (evidence, not a change)

Verified on the disposable harness database: `platform_posts.social_account_id` is a
foreign key with `ON DELETE CASCADE`, so deleting a social account deletes its attempt
rows with it. A pending durable attempt therefore disappears with the account, and with
it the pre-upload receipt and the retry fence that would have refused a second upload.
The owner is never blocked from disconnecting, and that stays true.

This is a **retention decision, not a bug in this change**, so it is recorded here
rather than fixed here. The minimal additive shape, if the owner wants it:

- a service-role-only table that keeps, per deleted account, the post id, the publish
  id, the attempt identity and the attempt's own outcome markers — **no token, no
  caption, no media, no account metadata**;
- a `BEFORE DELETE ON social_accounts` trigger that copies the pending durable TikTok
  attempt rows of that account into it and does nothing else, so the disconnect is
  never refused and no other foreign key or product flow changes;
- the retry gate reads that table before it admits a new attempt for the same post, so
  a destination whose outcome was unknown stays refused.

It would keep a small, non-personal record after a disconnect. That is a privacy
decision the owner has to take, and nothing in PR A creates it.
