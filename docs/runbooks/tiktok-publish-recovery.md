# TikTok publish-attempt recovery (PR A settler)

The migration `supabase/migrations/20261216120000_tiktok_publish_attempts.sql` adds the
durable publish attempt and the settlement of that attempt. PR A ships the **settler**:
the SQL, the recovery pass in `reconcile-deferred-publishes`, and the settlement
consumers. Nothing writes a `tiktok_attempt` until the producer (PR B) deploys, so the
pass is dormant until then.

## What the pass does, every minute

`reconcile-deferred-publishes` runs the pass after its deferred resumes and its sweep.
For each claimed attempt row it:

1. replays the saved, unapplied `tiktok_webhook_events` for the publish id (bounded to
   50 events per replay, independent of the polling horizon);
2. reads the row again — if it is terminal now, it stops, with no provider call;
3. reads the account token; a missing token is an observation, never an outcome;
4. reserves one slot of the shared per-token budget (`reserve_tiktok_status_query`,
   30 status queries per minute, counted across the worker and this pass);
5. reads the status endpoint through the existing `fetchPublishStatus`;
6. settles **only** on `PUBLISH_COMPLETE` or `FAILED`, through
   `settle_tiktok_publish_attempt`.

Everything else reschedules with a bounded, jittered backoff (1, 2, 5, 15, 30 minutes).

Past the 24-hour horizon the pass does **not** invent a failure: it records
`polling_stopped_at`, writes an error row to `system_logs` and leaves the row
`pending`, which keeps the destination retry-blocked
(`post_retry_block_reason` → `publish_in_flight`). A late signed webhook still settles
the same attempt.

## Reading `tiktok_attempt`

`platform_posts.response_data -> 'tiktok_attempt'` holds:

| Key | Meaning |
|---|---|
| `attempt_started_at` | the `posts.processing_started_at` of the claim that recorded it |
| `content_hash` | md5 of the post content at record time; no caption is stored |
| `next_check_at` / `give_up_at` | the schedule and the 24-hour horizon |
| `claimed_until` / `lease_token` | the recovery lease; every write is a compare-and-set on it |
| `checks`, `last_check_at`, `last_observation` | what the pass saw, e.g. `unavailable:TOKEN_INVALID` |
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
```

## Pausing it

There is no rollout key by design. To stop the pass without a deploy, remove the
`recoverTikTokPublishes` port from `createReconcilePorts` and redeploy
`reconcile-deferred-publishes`; the leases then expire by themselves and the rows stay
pending. Rolling the functions back keeps settlement intact: the webhook and the status
reader still match `response_data->>'tiktok_publish_id'`.

## Legacy rows

Pending TikTok rows written before the producer deployed carry no `tiktok_attempt` and
are **never** claimed. They still settle from the webhook exactly as before. Draining
them is a separate, operator-run decision.
