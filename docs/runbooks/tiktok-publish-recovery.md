# TikTok publish-attempt recovery (PR A settler)

The migrations `supabase/migrations/20261216120000_tiktok_publish_attempts.sql`,
`20261216130000_tiktok_publish_attempt_contract.sql`,
`20261216140000_tiktok_publish_fanout_recovery.sql` and
`20261216160000_tiktok_attempt_receipts.sql` add the durable publish attempt,
its admission contract, the settlement of that attempt, the fan-out a dead worker
leaves behind, and the limited attempt receipt that outlives an account deletion.
PR A ships the **settler**: the SQL, the recovery pass in
`reconcile-deferred-publishes`, and the settlement consumers. Nothing writes a
`tiktok_attempt` until the producer (PR B) deploys, so the pass — and the receipt
with it — is dormant until then.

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

## The account read is claim-bound

`readAccount` decides whether a claimed attempt may be polled at all, and it refuses
**before any read** when the claim carries no expected owner or no frozen identity
(`claim_identity_missing`): a claim that proves nothing must never fall through to a
token or to a budget reservation. The single statement it issues carries the token
**and** everything that decides whether the account may still be polled — the owner,
the native platform, `auth_provider = 'native'`, the active flag and the identity the
attempt froze. The refusals, none of which hands back a token:

| Refusal | When |
|---|---|
| `claim_identity_missing` | the claim carries no expected owner or no frozen identity — refused before the read |
| `account_missing` | no account row |
| `account_foreign` | the row belongs to another owner |
| `account_not_native` | the row is not a TikTok account |
| `account_not_native_provider` | `auth_provider` is not `native` — a connector-managed account is not the identity the fingerprint was taken for |
| `account_disconnected` | `is_active` is not true |
| `account_rebound` | the row carries a different identity than the attempt froze |

`supabase/functions/reconcile-deferred-publishes/tiktokRecoveryPorts.test.ts` drives the
real adapter with a synthetic client and pins every row of that table, including the
refusal that happens before a single `from(` call.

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

## The limited attempt receipt (what outlives a disconnect)

`platform_posts.social_account_id` is a foreign key with `ON DELETE CASCADE`, so
deleting a social account deletes its durable attempt rows — the pre-upload receipt
and the retry fence — with it. The owner decided to keep a **limited receipt tied to
the post** instead of nothing. Migration `20261216160000_tiktok_attempt_receipts.sql`
adds `public.tiktok_publish_attempt_receipts`:

| Column | Meaning |
|---|---|
| `post_id` | the post the attempt belonged to — `REFERENCES posts (id) ON DELETE CASCADE` |
| `publish_id` | the provider publish id the attempt was registered with |
| `account_fingerprint` | `tiktok_attempt_account_fingerprint(platform_user_id, post_id)` = `encode(sha256(convert_to(platform_user_id \|\| '\|' \|\| post_id::text, 'UTF8')), 'hex')` |
| `attempt_started_at` | the attempt identity — the `posts.processing_started_at` of the claim that recorded it |
| `outcome` | `pending` / `success` / `failed` / `uncertain` / `cancelled` |

That is the whole table: **no surrogate id, no `created_at`, no `updated_at`**. The key
is the composite `(post_id, publish_id)`. RLS is enabled with **no policy at all**,
every privilege is revoked from `anon` and `authenticated`, and the table is granted to
`service_role` only. Every function of the migration is `SECURITY DEFINER` with a
pinned `search_path` and takes the receipt's **own post**, so no service-only call lets
one tenant read another tenant's receipt.

**What is never stored:** no token, no caption, no media, no handle, no creator id, no
account metadata, no provider payload, no reason text, no owner data.

**The fingerprint is a one-way SHA-256 digest scoped to the post. It is not
anonymisation and must never be described as anonymous.** Two posts of the same account
do not share a fingerprint, and the raw identity is not recoverable from the receipt.
It is unkeyed: a party who already holds both the provider identity and the post id can
recompute it, so it protects against recovering the identity *from the receipt*, not
against someone who already has it.

**Lifetime.** The receipt hangs off the post and has **no foreign key to
`social_accounts`**, so a disconnect is never blocked, delayed or refused. It dies with
the post, and with the Postora account through the post.

### When it is written, and by what

- An `AFTER INSERT` trigger on `platform_posts` writes it **inside the registration
  transaction**, so the attempt row and its receipt commit together or not at all. A
  best-effort copy at deletion time would lose the receipt whenever the deletion won
  the race with the registration.
- It writes from the **verified frozen identity** of the attempt
  (`tiktok_attempt.account_platform_user_id`), and only for a row it can verify: the
  account belongs to the post's owner, the account is a TikTok account, and the
  attempt identity is the post's current attempt. A row it cannot verify gets no
  receipt.
- There is deliberately **no `ON CONFLICT DO NOTHING`**: a second row for the same
  post and publish id fails the whole registration, so a lost acknowledgement can never
  end in a second dispatch.
- An `AFTER UPDATE` trigger follows the settlement of the row it was taken for, and the
  outcome is **monotonic**: a receipt that already reached a terminal winner is never
  rewritten by a generic write.

### The gates that read it

| Gate | Behaviour |
|---|---|
| Registration (`BEFORE INSERT` fence on `platform_posts`) | raises `tiktok_attempt_receipt_protected` (SQLSTATE `serialization_failure`) when a protected receipt covers the **frozen identity of the row being inserted** |
| `post_retry_block_reason` | answers `publish_outcome_protected` only for a TikTok account of the post's own owner whose identity a protected receipt was taken for |
| `sweep_stale_processing_posts` | skips a post whose **current** attempt has receipts; a receipt of an older attempt never freezes the post that superseded it |

A receipt **protects** while its outcome is `pending`, `success` or `uncertain`; a
plain retryable `failed` does not. The match is the fingerprint and nothing else: a
sibling platform and another TikTok identity of the same post are never blocked by a
receipt that was taken for somebody else. The sweep guard is inside the loop; the batch
the sweep selects is unchanged.

### Late evidence after the row is gone

`settle_tiktok_attempt_receipt(post_id, publish_id, platform_user_id, status)` records
the outcome of the **receipt** and then closes the parent that evidence would
otherwise strand:

- parent lock first, then the receipt of that post and publish id;
- the fingerprint is checked against the identity the **event** carries, never against
  whatever identity the live account row holds now; a mismatch is refused
  (`fingerprint_mismatch`) and the evidence stays **unapplied**;
- a receipt that already reached a terminal outcome answers `already_terminal` with
  its **stored winner**; contradicting evidence changes nothing;
- it makes no provider call.

`close_tiktok_attempt_receipt_parent(post_id, publish_id)` is the close. It runs under
the parent lock and writes nothing until the whole frozen scope is classified:

- the parent must still be **processing** — a cancelled, completed or failed parent is
  never revived;
- the receipt must belong to the post's **current** attempt, and the enrolled
  candidate's attempt identity and **content digest** must still match — an edited post
  and a superseded attempt are never closed by old evidence;
- a destination that holds a pending row of **another** attempt, or an open provider
  session, refuses the whole close (`foreign_attempt_pending`,
  `active_provider_session`);
- an unknown sibling is closed with the stable **non-retryable** marker
  (`partner_close_ambiguous_destination`) — never with a retry offer;
- the receipt's own destination has to be identifiable: exactly one destination of the
  scope either lost its account or still carries the identity the receipt was taken
  for. Anything else is refused (`receipt_destination_ambiguous`), and no phantom
  outcome is written for a sibling;
- the roll-up counts the receipt's outcome for its own destination, so a post whose
  video is published is never closed as failed.

In `applyTikTokPublishOutcome` the receipt is consulted **only when no
`platform_posts` row exists for the publish id**. While the result row is alive,
nothing changes. Two receipts carrying one publish id are an ambiguity, not a guess,
and an event with no identity never reaches a receipt.

**Contradictions never mark an event applied.** Only agreeing proof reads as
`already_terminal`; a failed event against a successful receipt (or the reverse) is a
`conflict` with a sanitized log, and the event stays unapplied. A parent close that a
state change can resolve also keeps the evidence unapplied, so the next pass tries
again.

### The cron path after a disconnect

`claim_tiktok_publish_receipt_events(limit)` answers with the publish ids of saved,
unapplied events whose result row is gone with the account and whose receipt still
answers for them. The recovery pass replays each one through the receipt settlement; it
needs no live row, no token and no provider call, and an event whose application failed
stays unapplied and comes back on the next pass.

### Limitations

- A receipt records what the system knew about one attempt. It is not proof that a
  video is public, and it carries no provider post id, no URL and no reason text.
- The receipt stores **no account id**, so its destination is only identifiable when
exactly one destination of the frozen scope either lost its account or still carries
the identity the receipt was taken for. Two such destinations, or an account that was
re-bound to another identity, cannot be resolved: the close refuses
(eceipt_destination_ambiguous) instead of guessing, and resolving it would need extra
retention the owner has not approved.
- A closed parent has **no result row** for the receipt's destination, so the final
  notification cannot show a URL for it.
- The sweep skips a post whose current attempt has receipts. If its close keeps being
  refused for a reason no state change can resolve, the post stays `processing` until an
  operator intervenes.
- Only rows that carry both a verified frozen identity and an attempt identity get a
  receipt, so pending TikTok rows written before the producer deployed are unaffected.

### Proofs

`supabase/tests/tiktok_publish_attempts.sql` (K1–K18) and case I of
`supabase/tests/tiktok_publish_attempts_races.sql`. The Deno side is
`supabase/functions/_shared/tiktokPublishOutcome.test.ts`,
`supabase/functions/reconcile-deferred-publishes/tiktokPublishRecovery.test.ts` and
`supabase/functions/reconcile-deferred-publishes/tiktokRecoveryPorts.test.ts`, all
registered in `.github/workflows/ci.yml`.
