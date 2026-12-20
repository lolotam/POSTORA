# Post quotas counted by publish date, and a TikTok daily cap — implementation plan

- **Date:** 2026-12-04 (reworked after debate round 1; final revision after the Sol 6.2 round-3 ruling the same day)
- **Tier:** HEAVY (owner card, 2026-12-04). Every PR that contains a migration merges only on Waleed's card.
- **Status:** plan only. No production code, no migration applied, nothing deployed. Sol 6.2 final ruling: **approved for implementation after the nine P1 changes**, all applied here (§9.2). This is review round 3 of the cap; no further plan review follows. Every MergePilot thread is answered in §10.
- **Required reading for the implementer:** `ARCHITECTURE.md` (§3, §4, §10, §11, §16, §23, §24, §28, §33, §35, §36, §38, §40, §41), `CLAUDE.md` (delivery tiers), `docs/specs/2026-08-23-unified-plan-quotas.md`, `supabase/tests/README.md`, `docs/runbooks/deploy-edge-function.md`.
- **References.** File and line references were read on the PR branch (`4a7ecbc6`, based on `main` `56109d4c`). The ones marked † were carried over from round 1 and were not re-opened; the implementer re-verifies them first, because `main` moves.

## 1. Problem

A Pro customer (30 posts per day) prepared a month of content in one sitting and was refused after the 30th post, although most of the posts were scheduled for later days. Two defects:

1. **Counting by creation date.** `enforce_post_quota_on_insert()` (`20260823140300_quota_writers_clear_overrides.sql:123-196`) and `can_create_post(uuid)` (`20260823140200_quota_readers_use_arbiter.sql`†) count `posts` rows with `created_at >= date_trunc('day', now())`, in the database timezone. `src/hooks/useQuotas.tsx:448-462` repeats the count on the browser's local day and refuses before the server is asked.
2. **Hard-coded Free text.** `supabase/functions/n8n-api/index.ts:2030` answers every plan with "Free plans are limited to 2 posts per day and 30 posts per month".

A second requirement arrived with the rework: a daily cap per connected TikTok account (§2, decision 9).

## 2. Owner decisions (2026-12-04, final)

| # | Decision | How this plan applies it |
|---|---|---|
| 1 | **Unit (Q1):** one `posts` row counts as 1, whatever number of platforms it targets. | Unchanged unit. The TikTok cap (decision 9) is a separate count and does not change it. |
| 2 | A day holds the posts reserved for it: scheduled, pending or processing, and published. Failed and deleted posts do not count and free their slot. Enforcement at create or schedule time, not at publish time. A reschedule re-checks the target day. | A row counts while it holds a reservation and is not `failed` (§4.2, §4.3). |
| 3 | Day boundary: the customer's own timezone. | `profiles.preferred_timezone`. |
| 4 | **Fallback timezone (Q4):** UTC when `preferred_timezone` is empty or invalid. | §4.6. |
| 5 | Monthly limit also by publish month. | Same reservation instant, calendar month in the same timezone. |
| 6 | **Retry (Q2):** a retry of a failed post is never refused by the quota, even if its day or month is full again. | The exemption belongs to the trusted retry paths only, never to anything the browser can write (§4.4). |
| 7 | **Delete (Q3):** deleting a published post frees its slot for now. | No change: the count reads live rows. The usage ledger is issue #652, not part of this work. |
| 8 | Cancel removes the row (there is no `cancelled` status), which frees the slot. | No change. |
| 9 | **New: TikTok daily cap.** At most 10 posts per day per connected TikTok account, for every plan including Pro and Business. Business stays unlimited on other platforms. It applies to publishing and scheduling, counted by publish day with the same reservation rules, day bounds and timezone as the main quota. Reason: stay under TikTok's own per-creator Direct Post cap (`spam_risk_too_many_posts`), so customers do not get provider-side failures. | §4.8. |
| 10 | **TikTok cap and admins (was OQ1):** the cap applies to admins and to every plan. | §4.5, §4.8. |
| 11 | **TikTok cap and retries (was OQ2):** a trusted retry is exempt from the cap for the post's **original** TikTok targets only. Adding a new TikTok account to a retry is subject to the cap. A retry of the original targets always stays available. | §4.8, `post_admit_retry_targets`. |
| 12 | **Create with a past `scheduled_at` (was OQ3):** accepted on every channel, reserves today, and is treated as due now: the first eligible scheduler sweep publishes it. | §4.2, §4.5. |

## 3. What exists today

### 3.1 Writers that insert a `posts` row

| Path | Where | Notes |
|---|---|---|
| Web create | `src/pages/CreatePost.tsx:1085-1131` | direct insert; `scheduled_at` set or NULL; `publish_requested_at` stamped when immediate; `metadata.selected_account_ids` from `usePlatformSettings.tsx:485` |
| Web bulk | `src/components/post/BulkScheduler.tsx:208-215` | one insert per row, `status: "pending"`, **no account selection in metadata** |
| Web canvas | `src/hooks/useCanvasWorkflow.ts:355-372` | direct insert; the preflight at `:281` runs before the schedule is resolved at `:305` |
| n8n-api create | `supabase/functions/n8n-api/index.ts:2017-2065` | preflight on `can_create_post`, then insert; `selected_account_ids` only when the caller sent account ids (`:947-949`) |
| MCP `create_post` | through the n8n-api route† | same as n8n-api |
| Partner API | `partner_create_post()`, `20260902150000_partner_api_posts.sql:233-327` | **two-step**: inserts with `scheduled_at` NULL (`:305`), writes the binding, then `UPDATE ... SET scheduled_at` (`:320`) |
| TikTok review | RPC in `20261002150000_tiktok_review_lifecycle.sql:526-538` | inserts with the `scheduled_at` the customer chose, NULL for an immediate submission (`p_scheduled_at`, `:526-538`), and `selected_account_ids = [the draft's account]` |
| AI agent admin tool | `supabase/functions/ai-agent-reply/admin-tools.ts:173-184` | service-role insert, `status: "pending"`, no account selection |

### 3.2 Writers that change the reservation of an existing row

| Path | Where | What it writes |
|---|---|---|
| Web Scheduled page, bulk | `src/pages/ScheduledPosts.tsx:327-330` | **one statement, many rows**: `update({ scheduled_at }).in("id", …)` |
| Web Scheduled page, edit | `ScheduledPosts.tsx:396-404` | `scheduled_at`, `platforms`, `metadata.selected_account_ids` |
| Web calendar drag | `src/pages/Calendar.tsx:82` | `scheduled_at`; nothing stops a drop on a past day |
| Web composer, edit mode | `CreatePost.tsx:1106-1114` | the whole payload: can clear `scheduled_at`, stamp `publish_requested_at` and set `status: "pending"` in one update. The only entry into edit mode is the Scheduled page (`ScheduledPosts.tsx:804`). |
| "Publish Now" | `ScheduledPosts.tsx:460-467` → `enqueue-post-publish` → `request_immediate_publish()` (`20261106120000_publish_requests.sql:101-142`) | stamps `publish_requested_at`; **for a scheduled post it also writes `scheduled_at = now()`** (`:133-137`); TikTok review posts are excluded (`:122`); a queued retry keeps its request and nothing is written (`:126-128`) |
| n8n-api / MCP reschedule | RPC `mcp_reschedule_post` (`20261021130000_mcp_post_action_claims.sql:295-345`) | refuses an instant that is not in the future (`:316-318`) |
| Partner schedule | `partner-api/v1/posts.ts:471-477` | `scheduled_at`, `status: "scheduled"`; the parser only checks the format (`:452-457`) |
| Partner unschedule | `partner-api/v1/posts.ts:521-527` | `scheduled_at: null, status: "pending"`. The row is **parked**: the cron selects a row only by a due `scheduled_at` or by a publish request (`process-scheduled-posts/index.ts:128-146`), so it does not publish until it is scheduled again. |

### 3.3 Paths that move a row out of `failed` or `completed`

These never create a `posts` row. They are different transitions and the plan treats each one:

| Path | Where | Transition |
|---|---|---|
| Web retry | `enqueue-post-publish/run.ts:82-87` → `request_post_retry()` (`20261118190000_post_action_processing_claim.sql:138-268`) | `failed`/`completed` → **`pending`**, new `publish_requested_at`, `metadata.retry_request` (`:247-259`) |
| Web retry with new media | `request_post_retry_with_media()` (`20261118121000_post_retry_replacement_media.sql:2-47`) | calls `request_post_retry`, then updates `media_file_ids` |
| n8n / MCP retry | `n8n-api/postActions.ts:2014-2046`: takes an action lease, then `claim_post_action_processing()` (`20261118190000…:305-411`) | `failed`/`completed` → **`processing`** directly (`:400-403`) |
| Story retry | `retry_instagram_story()` (`20261108160000_instagram_story_jobs.sql:176-203`), from `enqueue-post-publish/index.ts:38-42` and `postActions.ts:2023-2036` | changes the story job and its `platform_posts` row; **the `posts` row is not written** |
| Scheduler failure mark | `process-scheduled-posts/markScheduledFailed.ts:24-41` | `pending`/`scheduled` → `failed` before any claim |
| Publisher claim | `_shared/postProcessingClaim.ts:39-62` | `pending`/`scheduled` → `processing` (service role) |
| Publisher status writes | `process-post/index.ts:2966`, `:3023` (→ `failed`), `:3175-3177` and `:4296-4299` (keep or restore `processing`) | service role |
| Settlement and recovery in SQL | status writes in `20261029180000_deferred_publishes.sql`, `20261108160000_instagram_story_jobs.sql`, `20261116120000_threads_image_durable_completion.sql`, `20261117120000_threads_image_inline_completion.sql`, `20261118120000_youtube_resumable_upload_sessions.sql`, `20261118173000_youtube_pending_handoff_guard.sql`, `20261118220000_post_action_claim_status_key.sql` | found by grep, **bodies not read in this rework**. All are `SECURITY DEFINER` functions or service-role callers. The implementer classifies each one (does it move a row out of `failed`, and to what) before writing the tests. |

**Callers that start `process-post`** (six, found by grep of `supabase/functions`; no file under `src/` invokes it):

| Caller | What it sends | Claim today |
|---|---|---|
| `process-scheduled-posts/index.ts:403-404` | service role; `expected_scheduled_at` (due sweep) or `expected_publish_requested_at` (request sweep) | compare-and-set with a status guard (`_shared/postProcessingClaim.ts:53-63`) |
| `enqueue-post-publish/run.ts:59` | service role; `expected_publish_requested_at` | the same |
| `n8n-api/index.ts:2085-2093` (the row it just created) | service role; **only `post_id`** | **no expectation: a bare `.eq("id")` update, no status guard** |
| `n8n-api/postActions.ts:1820-1835` (agent retry) | service role; `platforms`, `account_ids`, `action_claim_id` | `claim_post_action_processing` |
| `tiktok-review/dispatch.ts:60` | service role; `expected_scheduled_at: null` | `scheduled_at IS NULL`, **no status guard** |
| `reconcile-deferred-publishes/run.ts:77` | service role; `resume_platform_post_id` | none: continues the original run |

**The direct entry.** `process-post` also accepts an owner JWT (`index.ts:2414-2442`), checks only that the caller owns the post (`:2585-2592`), and then claims with the service-role client (`:2865-2914`). The request schema lets any caller send `platforms` and `account_ids` overrides (`:296-297`); only resume, notification and YouTube continuation are limited to the service role. With no expectation the claim is unconditional, so an owner can today publish a parked row, a future-scheduled row, or a `failed` row to accounts of their choice, without any accepted request. §4.4 closes this.

**Dispatch reads before it claims.** The publisher reads the row at `:2575-2579`, claims at `:2913`, and resolves targets from the pre-claim read at `:2971-3000`. The claim returns only `id, processing_started_at`.

### 3.4 Other facts the design depends on

- **RLS on `posts` checks ownership only.** "Users can update own posts" is `USING (auth.uid() = user_id)` with no `WITH CHECK` (`20260101204652_…sql:146-148`). An owner can write any column of their row from the browser, including `created_at`, `status` and `user_id`.
- **The request sweep has no `scheduled_at` filter** (`process-scheduled-posts/index.ts:140-146`): a browser that stamps `publish_requested_at` on a future-scheduled row gets it published today. `trg_posts_pin_publish_requested_at` pins the value to the database clock (`20261106120000…:45-65`) and `trg_posts_drop_request_on_reschedule` drops an unclaimed request when the schedule changes (`:294-317`).
- **`post.scheduled` outbox.** `trg_partner_post_scheduled` is `AFTER INSERT OR UPDATE OF scheduled_at` and reads the binding row `partner_api_posts` (`20260902150000…:136-214`). That is the reason for the partner two-step.
- **`posts.created_at` is nullable** (`DEFAULT NOW()`, no `NOT NULL`; `20260101204652_…sql`).
- **String matching on the trigger message** (must keep working): `CreatePost.tsx:1134`, `BulkScheduler.tsx:222-224`, `n8n-api/index.ts:2057`, `partner-api/v1/posts.ts:362`, `tiktok-review/errors.ts`†.
- **Grants.** `can_create_post(uuid)` is granted to `authenticated, service_role, anon` and takes any user id†.
- **Admin screen** `src/pages/admin/AdminUsers.tsx:1236-1240` shows `user_quotas.posts_this_month` and `posts_today`.
- **Rollout switches already live in `app_settings`** (for example `youtube_comments_stage4_rollout`, `20261122130000_…sql:2144`). Only admins can write that table.
- **Telegram.** No file under `supabase/functions` mentions Telegram†; such a flow reaches posts only through the n8n-api routes.

### 3.5 TikTok today

- **Where a post's target accounts are recorded.** At creation time the only record is `posts.metadata.selected_account_ids`. `platform_posts` rows are written by `process-post` at publish time, so they cannot serve a check at insert or schedule time. `process-post/index.ts:2971-3000` resolves the targets like this: a non-empty `selected_account_ids` narrows the user's active accounts on the post's platforms to those ids; an absent or empty selection means **every active account** of the user on those platforms. BulkScheduler, the AI admin tool and an n8n call without account ids write no selection.
- **Provider refusal handling exists, prevention does not.** `spam_risk_too_many_posts` is translated to a customer message in `_shared/tiktokContentPostingApi.ts:13`, classified as `TIKTOK_POSTING_BLOCKED` in `_shared/platformPostError.ts:72-74`, read from creator info in `tiktok-oauth/index.ts:566-579`, and mapped again in `tiktok-demo-publish/index.ts:13`. All of it runs after TikTok has refused. Nothing limits the number of TikTok posts beforehand.
- **Reconnect keeps the account id.** `tiktok-oauth/index.ts:118-141` upserts on `(user_id, platform, platform_user_id)`.

## 4. Design

### 4.1 Principles

1. The database is the only authority (ARCHITECTURE §38). Preflight reads are display only; the write decides.
2. **The reservation is a stored, server-owned fact**, not an expression over columns the browser can write. Server-owned columns on `posts`: `reservation_at`, `tiktok_reserved_account_ids`, `retry_request_at` and `reservation_rule_version`. Checking and counting read the same stored values, so an accepted write always consumes capacity in the bucket it was checked against.
3. **Trust has two sources, and both are needed.** In the database: the executing role. A direct PostgREST write runs as `authenticated`; the retry and claim RPCs are `SECURITY DEFINER`; edge functions run as `service_role`. In the publisher: the service role alone proves nothing, because `process-post` runs with it on behalf of any caller (§3.3). So every publish is tied to **an accepted request or a due schedule, checked inside the atomic claim**, and the publisher dispatches from the snapshot that claim returns (§4.4). Nothing is trusted because it is written in `metadata`.
4. **Field ownership and the reservation computation are identical in both rollout modes.** Only refusals are switched (§4.10). Deploying is not enabling, and switching off is the first rollback step.
5. A slot is freed by predicate: a row counts while `reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed'`. No ledger (issue #652 covers that).
6. The message prefixes `POST_QUOTA_DAILY_EXCEEDED`, `POST_QUOTA_MONTHLY_EXCEEDED` and `POST_QUOTA_DENIED` are kept, with SQLSTATE `23514`.

### 4.2 The reservation instant

`posts.reservation_at timestamptz` is the instant at which the row holds a slot. `NULL` means the row holds none (it is parked). The term replaces "publish instant" everywhere.

`posts_compute_reservation()` is a `BEFORE INSERT OR UPDATE ... FOR EACH ROW` trigger function with no column list, so a value sent by a client is always overwritten. It takes no lock and counts nothing. **It computes from the row as it stands after the other row triggers have run**: `trg_posts_a_guard_public_write` (§4.4) fires first, then the existing `trg_posts_drop_request_on_reschedule` and `trg_posts_pin_publish_requested_at`, and the compute trigger last (`trg_zzz_posts_compute_reservation`; Postgres fires same-kind triggers in name order). The read-only preflight lists every trigger on `posts` from `pg_trigger`, and the harness asserts that the compute trigger is the last `BEFORE ROW` trigger.

**Two definitions.**
- *Active request*: the row is `pending` or `scheduled` and its final `publish_requested_at` is non-null. The scheduler's request sweep publishes such a row whatever its `scheduled_at` says (`process-scheduled-posts/index.ts:140-146`).
- *Queued retry*: an active request whose `retry_request_at` equals `publish_requested_at`. `retry_request_at` is written only by `request_post_retry` (§4.4), so this does not depend on `metadata`.

**The rule, first match wins.** It is the same for INSERT and UPDATE, for every role, and in both rollout modes.

| # | Final state of the row | `reservation_at` becomes |
|---|---|---|
| 1 | Status is `processing`, `completed` or `failed`; or the row is a queued retry; or the old status was `failed`/`completed` (a retry leaving a terminal status) | unchanged. A retry goes back to the day the post was reserved for, and a row being published never moves. |
| 2 | Active request (ordinary) | `publish_requested_at`, which the pin trigger has set to the database clock. **This wins over a future `scheduled_at`**, on INSERT as well as on UPDATE: the request sweep will publish the row today, so it reserves today. It keeps that value while the request stands, so a request that is delayed past midnight keeps the day it was accepted on. |
| 3 | No request, `scheduled_at` in the future | `scheduled_at` |
| 4 | No request, `scheduled_at` not in the future, and this write changed `scheduled_at`, cleared a request, or is an INSERT | `now()`. The row is **due now**: the next eligible sweep publishes it. On an UPDATE that moved `scheduled_at` more than five minutes into the past, the write is refused instead when the public guard is on (§4.5); with the guard off it reserves the acceptance time, `now()`. |
| 5 | No request, `scheduled_at` not in the future, nothing relevant changed | unchanged |
| 6 | No request, `scheduled_at` NULL, INSERT | `now()` (the creation day; the asymmetry is explained in §4.3) |
| 7 | No request, `scheduled_at` NULL, UPDATE that cleared the schedule or the request | `NULL`: the row is parked and releases its slot |
| 8 | Anything else | unchanged |

What the rule means for the cases reviewers raised:

- **Insert with a future schedule and a publish request:** rule 2. Today is checked, not the future day.
- **Clearing a publish request on its own** (allowed for a `pending`/`scheduled` row with an ordinary request): the row is recomputed from what remains. A future schedule gives rule 3, so the reservation moves to the scheduled day and that day is checked as an addition; a NULL schedule gives rule 7; a past schedule gives rule 4. A request that `trg_posts_drop_request_on_reschedule` set to NULL is handled the same way, because the compute trigger sees the final row.
- **A queued retry cannot be rescheduled, unscheduled, or have its request cleared or re-stamped**, by any role, until the publisher has claimed it and the attempt has settled. The refusal is `POST_RETRY_PENDING` (§4.4). There is no cancel path today and none is added; a queued retry is claimed by the kick or by the next sweep. With the guard off the write is not refused, and rule 1 still keeps the reservation where it was.
- **`request_immediate_publish`** moves both columns to `now()` in one write: rule 2. For a queued retry it writes nothing (`20261106120000_publish_requests.sql:126-128`).
- **Legacy rows.** A row whose `reservation_rule_version` is NULL has never been computed. The first write that touches it computes it with the backfill classification of §4.7 instead of the table above, so the trigger and the backfill give the same answer.

Accepting a publish request and fixing its reservation are therefore **one row write in one statement**, and the admission check of §4.5 runs in the same transaction. A refusal rolls back the schedule change, the request stamp and the partner outbox row together.

### 4.3 Status rules

| Status | Counts? | Note |
|---|---|---|
| `pending`, `scheduled`, `processing`, NULL | yes, when `reservation_at` is set | `posts.status` is nullable and the CHECK passes NULL, hence `IS DISTINCT FROM 'failed'` |
| `completed` | yes | a partial success settles as `completed` and keeps its slot |
| `failed` | no | released by predicate; `reservation_at` keeps its value for a later retry |

- **Total failure** and the **scheduler's failure mark** before any claim (`markScheduledFailed.ts:24-41`) both release the slot.
- **Indeterminate result:** the row stays `processing`, and therefore counted, until `process-post`, the reconciler or the stale-processing sweeper settles it.
- **Retry after a partial success** (`completed → pending` or `→ processing`): the row was counted all along; nothing is added.
- **Retry after a total failure** (`failed → pending` or `→ processing`), and a reconciliation that settles a `failed` row as `completed`: the row re-occupies its stored reservation. Under decision 6 this is not checked, on the trusted paths only (§4.4). A day can exceed its limit by the number of such retries.
- **Parked rows.** Recommended and adopted: an explicit unschedule **releases** the reservation. A parked row cannot publish: no sweep selects it, and the processing claim refuses it (§4.4). Every way out of the parked state (schedule it, or request a publish) gains a reservation with a full check. The alternative, counting it on its creation day, would have to refuse an unschedule when the creation day is full, which makes no sense to a customer. One asymmetry is accepted for new rows: a post inserted without a schedule and without a request is indistinguishable at insert time from an immediate API post whose publish is started by the same request, so it reserves its creation day. Existing rows in that state are classified by evidence in the backfill (§4.7).

### 4.4 Trust boundary: public writes, retries, and the publish claim

**(a) Field ownership, always on, both modes.** `posts_guard_public_write()` is a `BEFORE INSERT OR UPDATE ... FOR EACH ROW` trigger function, **`SECURITY INVOKER`**, so `current_user` is the role that issued the statement. It uses only built-ins and the two setting helpers of §4.10. When `current_user IN ('authenticated', 'anon')` it pins, without refusing: `retry_request_at` (NULL on insert, the old value on update) and the key `metadata -> 'retry_request'` (removed on insert, the old value on update; a non-object `metadata` is left alone). It pins `reservation_at` and `reservation_rule_version` as well (NULL on insert, the old value on update), so a browser never names the day of a row and never marks a row as a row the backfill has not reached. `reservation_at`, `tiktok_reserved_account_ids` and `reservation_rule_version` are overwritten for every role by the compute trigger, with one exception that exists for the settlement of unproven targets (§4.7): a role other than `authenticated`/`anon` may change `tiktok_reserved_account_ids` from `NULL` to a value on a row that is not `pending`/`scheduled`. No other direct write to these columns survives. No file under `src/` writes `retry_request`, so the pin changes no shipped browser path. A browser can therefore not create, alter or remove a retry marker, in either mode.

**(b) Refusals, on when `public_guard` is on (§4.10).** For `authenticated` and `anon`:

- **INSERT:** `created_at := now()`. `status` must be NULL, `pending` or `scheduled`. A review row (`source = 'tiktok_review'`) may not carry a `publish_requested_at`: the instant of a review request belongs to the review flow.
- **UPDATE:** `created_at` and `user_id` keep their old values. `status` may change only between `pending` and `scheduled`. `scheduled_at`, `publish_requested_at`, `platforms` and `metadata -> 'selected_account_ids'` may change only while the old status is `pending` or `scheduled`. The `publish_requested_at` of a review row may not change.
- Anything else is refused with `POST_TRANSITION_NOT_ALLOWED` (SQLSTATE `42501`).

For **every** role: while the row is a queued retry, a change of `scheduled_at`, `publish_requested_at`, `platforms` or `metadata -> 'selected_account_ids'` is refused with `POST_RETRY_PENDING` (SQLSTATE `23514`). The publisher's claim changes only `status` and `processing_started_at`, and the scheduler's failure mark changes only `status`, so neither is affected.

Every shipped browser path stays inside these rules: the inventory in §3.1-§3.2 shows the browser only inserts `pending`/`scheduled` rows and only edits rows opened from the Scheduled page. For every other role, an insert keeps `COALESCE(NEW.created_at, now())` and an update keeps the old `created_at`; the reservation does not depend on `created_at`.

**(c) How the retry exemption is bound to a trusted attempt.** A row leaves `failed` or `completed` only through `request_post_retry` / `request_post_retry_with_media` (web, reached through `enqueue-post-publish/index.ts:66-73`) or `claim_post_action_processing` (n8n and MCP, under an action lease). The settlement and recovery functions listed in §3.3 are classified by the implementer before the tests are written; each either does not leave a terminal status or is added to this list with its own test. `request_post_retry` gains one column in its `UPDATE`: `retry_request_at = v_requested_at`. That column is the attempt identity; the admission check (§4.5) and the freeze of §4.8 read it, and nothing reads `metadata.retry_request` to decide trust. The compute trigger clears `retry_request_at` when the row reaches `failed` or `completed` again. The Story retry RPC does not write the `posts` row and gets a test that proves it adds no reservation.

**(d) The publish claim: one RPC, the same rule for every caller.** `claim_post_processing(p_post_id, p_expected_scheduled_at, p_expect_unscheduled, p_expected_publish_requested_at)` is `SECURITY DEFINER`, `service_role` only, and replaces the PostgREST update in `claimPostForProcessing`. It locks the row and moves it to `processing` only when one of these holds:

| Accepted when | Used by |
|---|---|
| status `pending`/`scheduled`, `publish_requested_at` equals the expectation (an **accepted request**, ordinary or a queued retry) | request sweep, `enqueue-post-publish`, and the n8n-api create, which from PR 2 stamps `publish_requested_at` in its insert and sends it as the expectation |
| status `pending`/`scheduled`, `scheduled_at` equals the expectation **and is not in the future** (a **due schedule**) | due sweep |
| `source = 'tiktok_review'`, status `pending`/`scheduled`, `scheduled_at IS NULL`, and the review submission's `dispatch_state` is one that allows a dispatch (the states are listed at `20261002150000_tiktok_review_lifecycle.sql:66-67`; the function names the allowed ones explicitly) | `tiktok-review/dispatch.ts`, which sends `expected_scheduled_at: null` (`:60`) and so only ever claims a review post without a schedule. A review post submitted with a schedule is claimed under the due-schedule rule above, like any scheduled post. |

The consent of a review is checked on **both** branches. The unscheduled branch (a review post without a schedule) and the due branch (a review post with a schedule) read the same submission and compare the same things: the dispatch state, the consented time, the consented account and the provider id. A due claim of a review post is refused with `review_consent_mismatch` exactly like an unscheduled one, and a review that was already published -- its `provider_publish_id` is not null -- is refused with `review_not_dispatchable`, on both branches. The dispatch state of an immediate review is `pending_dispatch` before the dispatch starts and `dispatching` while it runs, because `tiktok-review/dispatch.ts` sets it before it calls the publisher; both states allow a dispatch.

Everything else is refused before any provider is touched: a parked row, a schedule that is not yet due without an accepted request, a call with no expectation, a terminal row (those go through `claim_post_action_processing` only), a mismatch. The strict refusals are active when `public_guard` is on; before that the function applies exactly today's predicates, so PR 2 can ship ahead of the switch. In both cases it **returns the claimed row**: `user_id`, `platforms`, `metadata`, `scheduled_at`, `publish_requested_at`, `retry_request_at`, `processing_started_at`, the TikTok allowlist (`tiktok_reserved_account_ids` plus this post's rows in `post_tiktok_retry_additions`, §4.8) and the flag `tiktok_allowlist_enforced`. `claim_post_action_processing` keeps its gate and gains the same fields in its result. A resumed run makes no claim; it re-reads the row, which must be `processing` and is frozen (b).

A due claim is refused with `request_mismatch` when the row carries a request the caller did not expect: the request path and the due path disagree about the time, and a sweep that selected the row before the request was accepted would claim a row the request owns. A row that has already settled, or that is being published, is refused with `not_claimable` and not with `request_mismatch`: it is gone from the set of claimable rows, whatever request the caller expected.

**(e) The publisher dispatches from the claim snapshot.** `process-post` resolves platforms, the account selection and the retry targets from the row the claim returned, not from the read at `index.ts:2575`. A Scheduled-page edit that commits between that read and the claim is therefore either inside the snapshot (and was admitted), or arrives after the claim and is refused by (b). The retry targets are taken from `metadata.retry_request` only when the snapshot's `retry_request_at` equals its `publish_requested_at`.

**(f) The direct entry.** For a caller that is not the service role, `process-post` refuses `platforms` and `account_ids` overrides (403), requires `expected_publish_requested_at`, and keeps the ownership check. Such a caller can therefore only do what `enqueue-post-publish` already does for it: start a publish that the database accepted as a request. This part is not switched; no shipped client uses the direct entry (§3.3).

`publish_requested_at` is protected in four layers: the existing pin trigger, the pin of the retry marker (a), the refusals (b), and the compute rule that turns any ordinary request into a reservation for the moment it was accepted.

### 4.5 Admission: one statement-level check, one lock order

Two `AFTER ... FOR EACH STATEMENT` triggers with transition tables call `posts_admit_reservations()`: one for INSERT (`NEW TABLE`), one for UPDATE (`OLD TABLE`, `NEW TABLE`). Postgres does not allow transition tables on a trigger with a column list or with more than one event, so they are two triggers that filter inside; the harness proves this on the production Postgres version. The function is `VOLATILE` and `SECURITY DEFINER`.

Steps:

1. **Net change per bucket.** For each affected user, in that user's timezone, compute per local day and per local month: the number of rows of this statement that count there now, minus the number that counted there before. Exempt retries (§4.4) are treated as having counted before. The same is done per (TikTok account, local day) from `tiktok_reserved_account_ids` (§4.8). Daily and monthly scopes are independent: a move inside the same month adds nothing to the month, a move inside the same day adds nothing to the day, and giving a time to a row that already counted on that day adds nothing.
2. **Fast exit.** If no bucket has a net increase, return without locking. Releases, same-bucket edits, exempt retries and writes to other columns never touch `user_quotas`.
3. **Lock.** For each user with a net increase, in `user_id` order: `INSERT INTO user_quotas (...) VALUES (...) ON CONFLICT (user_id) DO NOTHING` with every override column NULL, then `SELECT ... FOR UPDATE`. The insert comes first on every path, so a user without a row is still serialised.
4. **Count in a separate statement after the lock.** Under READ COMMITTED each statement of a `VOLATILE` function takes a new snapshot, so the count sees the row a competing transaction committed while this one waited. The count includes this statement's own rows (the trigger runs after them), so the rule is: refuse when a bucket with a net increase now holds more than its limit. A bucket that is already over its limit never blocks an edit that adds nothing to it.
5. **Write the lock row** (`updated_at = now()`) on every admission that passed a check. Under REPEATABLE READ or SERIALIZABLE the snapshot cannot be refreshed; a transaction that waited on the row then fails with a serialization error instead of admitting on stale data. PostgREST runs READ COMMITTED; the stronger levels fail safe.
6. **Refuse** by raising (§4.9). The whole statement rolls back, including a partner outbox row written by `trg_partner_post_scheduled`, which fires per row before this trigger.

**Lock order, for every writer:** the `posts` rows of the statement first (taken by the DML itself), then `user_quotas` rows in `user_id` order. The legacy insert trigger takes `user_quotas` before a row that does not exist yet, which cannot be contended. The bulk reschedule of `ScheduledPosts.tsx:327` is one statement and takes the quota lock once, after all of its rows, so it has the same order as a single reschedule. Two bulk updates over overlapping sets of posts can still deadlock on the `posts` rows themselves; that exists today, Postgres aborts one, and it does not involve the quota lock.

**Invariant for future code:** a transaction that has already added a checked reservation for a user must not update a pre-existing `posts` row of that user afterwards. The retry RPCs keep the order: each locks its `posts` row first, then `post_admit_retry_targets` takes the quota lock, and the later `UPDATE` is on the row already locked. Otherwise no path does: PostgREST writes are one statement, and `partner_create_post` becomes a single insert (§4.7).

**Admin and unlimited.** `has_role(..., 'admin')` and a limit of `-1` skip the plan scopes only. They do not skip the TikTok cap.

**Create and move rules (per operation type).**
- *Create*, all channels (decision 12): the database never refuses a create for a past `scheduled_at`. The row reserves today (rule 4 of §4.2), today is checked, and the row is **due now**. It is not published by the create call: the n8n-api route keeps a non-null `scheduled_at` and skips its immediate dispatch (`n8n-api/index.ts:2081-2082`), so the first eligible scheduler sweep publishes it. If that sweep runs after local midnight, the post goes out on the next day and stays charged to the day it was admitted on. That is the policy, and test 55 pins it. One rule for the web, n8n-api, MCP, the partner API, the TikTok review RPC and the AI admin tool.
- *Move*, web and API alike: an existing `pending`/`scheduled` row cannot be moved to an instant more than five minutes in the past. The refusal is `POST_SCHEDULE_IN_PAST` (SQLSTATE `23514`) from the compute trigger, for every role, when `public_guard` is on. The Calendar drag and the partner schedule route gain the refusal and its mapping (§4.12, §4.13).
- *MCP is stricter, on purpose and for now.* `mcp_reschedule_post` refuses any instant that is not after `now()` and answers `in_past` before writing (`20261021130000_mcp_post_action_claims.sql:316-318`). It has no five-minute tolerance. This is kept as a documented, tested exception (test 56); the RPC is not changed in this work, and the API docs state the rule per channel.

### 4.6 Counting and timezone

- **Timezone of a user:** `post_quota_timezone(p_user_id)`. An empty string is treated as NULL. The value is accepted only when it is a name in `pg_timezone_names` of the form `Area/Location` (or exactly `UTC`), which excludes the abbreviations and POSIX strings that Postgres accepts and `Intl.DateTimeFormat` does not. Anything else falls back to `UTC` and is reported as `timezone_source: "default"`. The function never raises. The client formatter still wraps `Intl` in a fallback to UTC.
- **Membership is by local calendar value.** A row belongs to day `D` when `(reservation_at AT TIME ZONE tz)::date = D`, and to month `M` when `date_trunc('month', reservation_at AT TIME ZONE tz) = M`. No bound is ever converted from local midnight, so a skipped or repeated midnight cannot put a post outside its own day.
- **Index use.** The count first narrows by a coarse instant range that no timezone can exceed (`D 00:00 UTC − 15 hours` to `D+1 00:00 UTC + 15 hours`; the same with the month's first and last day), then applies the exact predicate above to the few rows left.
- **`resets_at`** (display only) is the first instant whose local date is after the bucket, found from Postgres's conversion of the next local midnight and corrected by stepping back while the earlier instant still belongs to the next day.
- **Changing the timezone redistributes reservations.** `TimezoneSection.tsx:33-36` lets the customer change or clear the zone at any time. Reservations are stored as instants, so their local day and month shift at once. Nothing is re-checked; a bucket can end up over its limit and then only blocks additions. Documented in the Settings help text.
- The per-request `timezone` field of the API converts naive timestamps and is not used for quota, or a caller could choose its day boundary per request.
- **tzdata and ICU can differ.** Postgres decides membership with its own tzdata. The browser and Deno format with ICU. A zone the database knows and a runtime does not (or a rule change one of them has not received yet) must never change which bucket a post is in: the formatter falls back to showing the day and `resets_at` in UTC, labelled as UTC, and still shows the `day` string the database returned. Showing an instant in UTC is display only; reservation membership is always the database's local-date predicate above (test 58).
- **Naive timestamps are converted before they reach the database.** The quota can only be as right as the instant it receives. The conversion defect in `n8n-api/index.ts:1965-2014` is fixed in PR 0, a prerequisite of PR 3a (§4.12 item 9).

### 4.7 SQL objects

All functions: `SET search_path = public, pg_temp`, no dynamic SQL. **Every** new function gets `REVOKE ALL ... FROM PUBLIC, anon, authenticated` before any grant. All SQL of this work is in PR 1, so PR 2 carries no migration.

| Object | Kind | Access |
|---|---|---|
| `posts.reservation_at timestamptz`, `posts.tiktok_reserved_account_ids uuid[]`, `posts.retry_request_at timestamptz`, `posts.reservation_rule_version smallint` | columns, all nullable, no default (a catalog-only `ALTER`); server-owned (§4.4 a) | — |
| `post_tiktok_retry_additions (post_id, account_id, reserved_at)` | table; primary key `(post_id, account_id)`; `post_id` references `posts` `ON DELETE CASCADE`; RLS enabled with no policy | `service_role` and definer functions only |
| `post_quota_mode()`, `post_public_guard_enabled()` | STABLE, DEFINER; read `app_settings` (§4.10) | `authenticated`, `service_role` (each returns one word; the INVOKER guard needs them) |
| `post_quota_timezone(uuid)` | STABLE, DEFINER | `service_role` |
| `post_tiktok_targets(uuid, text[], jsonb)` | STABLE, DEFINER; the resolution of §4.8 | `service_role` |
| `post_legacy_reservation(posts)` | STABLE, DEFINER; the backfill classification below, used by the compute trigger for a row it has never computed | none |
| `post_quota_usage(uuid, date, text)` | STABLE, DEFINER; the one place the counting predicate is written | `service_role` |
| `post_quota_check_service(uuid, timestamptz, uuid)` | STABLE, DEFINER; advisory answer in the contract of §4.9 for any user; honours the mode | **`service_role` only** |
| `post_quota_check_self(timestamptz, uuid)` | STABLE, DEFINER; the same answer for `auth.uid()`; raises when `auth.uid()` is NULL; the excluded post must belong to the caller | `authenticated` only |
| `post_quota_status(timestamptz, uuid)` | browser entry point; a thin wrapper over `post_quota_check_self` | `authenticated` only |
| `admin_post_quota_usage(uuid[])` | DEFINER; requires `has_role(auth.uid(), 'admin')` | `authenticated` |
| `posts_guard_public_write()` | trigger function, **INVOKER** | none |
| `posts_compute_reservation()` | trigger function, DEFINER | none |
| `posts_admit_reservations()` | trigger function, DEFINER, VOLATILE | none |
| `post_admit_retry_targets(uuid, uuid, uuid[])` | VOLATILE, DEFINER; admission of new TikTok destinations of a retry (§4.8) | none (called by the two retry RPCs) |
| `claim_post_processing(uuid, timestamptz, boolean, timestamptz)` | VOLATILE, DEFINER (§4.4 d) | `service_role` |
| `enforce_post_quota_on_insert()` | existing; gains one line: return at once when the mode is `reservation`. In `creation_date` mode the body is today's, unchanged. | none |
| `can_create_post(uuid)` | existing signature and boolean result; becomes **`SECURITY INVOKER`**, see below. `anon` loses EXECUTE. | `authenticated`, `service_role` |
| `request_post_retry(...)` | existing; two additions: `retry_request_at` in its `UPDATE`, and one call to `post_admit_retry_targets` **before its `DELETE` of the failed `platform_posts` rows** (`:225`), so a refusal returns before anything is written | unchanged |
| `claim_post_action_processing(...)` | existing gate unchanged; additions: the call to `post_admit_retry_targets` before its `UPDATE`, and the snapshot fields of §4.4 d in its result | unchanged |
| `partner_create_post(...)` | same signature and grants, restructured below | `service_role` |
| `posts_created_at_not_null` | `CHECK (created_at IS NOT NULL) NOT VALID`, validated in a separate step | — |
| `idx_posts_user_reservation` | `(user_id, reservation_at) WHERE reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed'` | — |

`request_immediate_publish`, `request_post_retry_with_media` and `mcp_reschedule_post` are not replaced: the triggers do the work. The two retry RPCs change only by the additions named in the table; the publish pipeline that ARCHITECTURE §41 calls legacy-critical keeps its provider code, and its claim and target resolution change as §4.4 and §4.12 state, with regression tests.

**`can_create_post` and the quota read path.** `current_user` does not identify the caller inside a `SECURITY DEFINER` function: there it is the function owner. The wrapper is therefore `SECURITY INVOKER`, so at entry `current_user` is the real role, and the privilege checks on the two helpers enforce the result independently of the wrapper's own logic:

- `current_user = 'service_role'`: returns `post_quota_check_service(p_user_id, now(), NULL) ->> 'allowed'`. The old n8n-api build calls it this way for the user it acts for.
- otherwise: requires `auth.uid() IS NOT NULL AND auth.uid() = p_user_id` and returns `post_quota_check_self(now(), NULL) ->> 'allowed'`; anything else raises SQLSTATE `42501`.

An `authenticated` session without claims, a JWT for another user and `anon` all get a refusal; `authenticated` cannot execute the service helper even by calling it directly. No SQL function calls `can_create_post` today (its callers are `n8n-api/index.ts` and `src/hooks/useQuotas.tsx`); an internal caller would call the service helper under its own grant.

**`partner_create_post` without the two-step.** The id is allocated first with `gen_random_uuid()`. The foreign key `partner_api_posts.post_id → posts(id)` is altered to `DEFERRABLE INITIALLY IMMEDIATE` (a catalog change; the constraint name is read from the catalog, not assumed). Inside the function: `SET CONSTRAINTS <fk> DEFERRED`, insert the binding row, insert the post with its final `scheduled_at` and status, then `SET CONSTRAINTS <fk> IMMEDIATE`, which validates the key and restores the mode before the function returns. The insert fires `trg_partner_post_scheduled` once with the binding visible, and the admission check runs once on the real target day.

**Production order of PR 1 (five separate steps, never one transaction).**

1. **Schema, in one short transaction** with `SET LOCAL lock_timeout = '3s'`: the four columns, the additions table, the `NOT VALID` check, the deferrable key, every function, the four triggers, the two settings rows (`creation_date`, guard off, cap disabled), grants and revokes. No statement rewrites or scans `posts`. The same migration is applied to staging first with the same `lock_timeout` while a write load runs; on a timeout it is retried, never run without the timeout. From this point every write computes the server-owned columns.
2. **Backfill, in resumable batches outside any migration** (`supabase/manual-sql/post_quota_backfill.sql`, run by the operator). Each batch is its own transaction over about 1,000 rows chosen by `id` keyset with `reservation_rule_version IS NULL ... FOR UPDATE SKIP LOCKED`, and its only statement is a touch: `UPDATE posts SET reservation_rule_version = NULL WHERE id = ANY(batch) AND reservation_rule_version IS NULL`. The compute trigger sees a row it has never computed, classifies it with `post_legacy_reservation`, and sets the version. The version condition is evaluated again under the row lock, so a row that a customer write computed in the meantime is skipped and **the backfill can never overwrite a newer state**. An interrupted run is simply started again. The admission trigger treats a row whose old version was NULL as having counted before, so the backfill and the first write to a legacy row are never checked or refused. The touches emit realtime `UPDATE` events for `posts`; the batches are paced and run off-peak.
3. **Index, outside a transaction:** `CREATE INDEX CONCURRENTLY idx_posts_user_reservation ...` from `supabase/manual-sql/`, after the backfill so it is built once over final values. An invalid leftover from a failed build is dropped and rebuilt, never skipped by `IF NOT EXISTS`.
4. **Verification, as a migration that only asserts:** it raises unless `pg_index.indisvalid` and `indisready` are true and `pg_get_indexdef` equals the expected definition; unless no row has `reservation_rule_version IS NULL`; and unless the legacy-row inventory below is empty. It records `EXPLAIN (ANALYZE, BUFFERS)` of the count for the user with the most posts.
5. **Constraint validation, on its own:** `ALTER TABLE posts VALIDATE CONSTRAINT posts_created_at_not_null` (it does not block writes). Anything else that must be validated before enabling is a step of PR 3a, not of PR 1.

**Backfill classification (`post_legacy_reservation`), by status and by source of evidence.** "Retry marker" here is the pre-migration `metadata.retry_request` whose `requested_at` equals `publish_requested_at`; it is accepted as evidence only together with at least one `platform_posts` row or a `processing_started_at`, which a row that never ran cannot have.

| Row at backfill | `reservation_at` | `retry_request_at` |
|---|---|---|
| `pending`/`scheduled` with an ordinary publish request (also `processing` with one) | `publish_requested_at`: the day the request was accepted, **even when the request is overdue** | NULL |
| `pending`/`scheduled` with a retry marker and run evidence (a queued trusted retry) | its original reservation, `COALESCE(scheduled_at, created_at)` | `publish_requested_at` |
| `pending`/`scheduled`, no request, `scheduled_at` set (future or overdue) | `scheduled_at` | NULL |
| `pending`/`scheduled`, **no schedule, no request and no run evidence** (no `platform_posts` row, no `processing_started_at`), whatever its source | **NULL: parked.** The partner's unschedule and a partner draft both look like this, and neither can publish; the row gains a reservation with a full check when it is scheduled or requested. | NULL |
| `pending`/`scheduled`, no schedule, no request, **with** run evidence | `created_at` | NULL |
| `processing` (no ordinary request), `completed`, `failed` | `COALESCE(scheduled_at, created_at)` | NULL |
| both dates NULL | a terminal row takes `COALESCE(posted_at, '2000-01-01')`, an open row takes the backfill time, and `created_at` is filled with the same value | NULL |

**Backfill of `tiktok_reserved_account_ids`.** `'{}'` means "no TikTok target". `NULL` means "TikTok post, original targets not proven".

| Row | Value |
|---|---|
| `tiktok` not in `platforms` | `'{}'` |
| `pending`/`scheduled`, not a queued retry | `post_tiktok_targets(...)`: the accounts dispatch would use |
| `processing`, `completed`, `failed`, or a queued retry | recovered from **row-linked evidence**, in this order: the TikTok `platform_posts` rows of the post (any status); the review record's account for `source = 'tiktok_review'`; `metadata.retry_request.account_ids` of a marker with run evidence; the accounts named for the post in the attempt log (`system_logs`). `request_post_retry` deletes the failed `platform_posts` rows it replaces (`20261118190000…:225-246`), so a queued retry often has only the marker. |
| none of that evidence exists | **`NULL`**, never `'{}'` |

The targets of a `completed` row are frozen (§4.8): a later metadata edit cannot replace them.

**Inventories that block enabling.** (1) *Legacy rows:* any row with both dates NULL before the fix, reported by the preflight; step 4 fails while one remains. (2) *Unproven TikTok targets in the enabling scope:* rows with `tiktok_reserved_account_ids IS NULL` that are `processing`, a queued retry, or have `reservation_at` on or after the day before the cutover in any timezone (`now() - interval '2 days'`). **PR 3b cannot be applied while this list is non-empty** (its migration raises). Each row is settled by an explicit policy that Waleed approves on the 3b card with the list attached, written by the 3b migration through the one exception of §4.4 a (`NULL` to a value, non-public role); the recommended policy is the conservative one, charging every TikTok account the owner had connected at the reservation instant. A row is never left to count as zero. Rows outside the scope keep `NULL`: they are in no bucket that can still receive an addition, and if one is retried later, its TikTok targets are admitted as new destinations (§4.8).

### 4.8 TikTok daily cap per connected account

**What is counted.** For TikTok account `A` and local day `D`: (1) the `posts` rows that count (§4.3), whose `tiktok_reserved_account_ids` contains `A`, and whose `reservation_at` falls on `D` in the post owner's timezone; plus (2) the rows of `post_tiktok_retry_additions` for `A` whose `reserved_at` falls on `D` and whose post is not `failed`. Same day bounds and timezone as the plan quota. One post that targets two TikTok accounts takes one slot on each.

**Source of the targets.** `post_tiktok_targets(user_id, platforms, metadata)` mirrors `process-post/index.ts:2971-3000`: empty when `tiktok` is not in `platforms`; otherwise the user's active TikTok accounts, narrowed to `metadata.selected_account_ids` when that is a non-empty array of uuids (a non-array is treated as absent, as `partner_post_scheduled_emit` does). The compute trigger stores the result in `tiktok_reserved_account_ids`. `platform_posts` cannot be the source for an open row: it has no rows until `process-post` runs.

**When the stored targets change, and when they are frozen.** They are recomputed on insert, and on an update only when **all** of these hold: the old and the new status are `pending` or `scheduled`; the row is not a queued retry; and `platforms` or `metadata -> 'selected_account_ids'` really changed, or a parked row gains a reservation. In every other case they keep their value. So they are frozen while the row is `processing`, `completed` or `failed`, and for the whole life of a queued retry, including the window between `request_post_retry` and the publisher's claim, during which the row is `pending` again. In that window an edit of the platforms or the selection is also refused (`POST_RETRY_PENDING`, §4.4 b). A change made only to `social_accounts` (connect, reactivate, deactivate) never changes a stored value.

**Admission and dispatch share the same targets.** The stored list is the **dispatch allowlist**, not only a counter. The publisher takes it from the claim snapshot (§4.4 d, e) and, when `tiktok_allowlist_enforced` is true, restricts TikTok to the intersection of three sets: the accounts it resolved as today (selection, or every active account), the allowlist (`tiktok_reserved_account_ids` plus this post's additions), and the accounts that are active now. **An empty allowlist means zero TikTok targets**: the TikTok part is reported like today's "no active account for this platform" case, with its own message, and the other platforms publish. This applies to every dispatch: the scheduler sweeps, the TikTok review dispatch, web and agent retries, `platforms`/`account_ids` overrides, and resume. A TikTok account that the customer connects or reactivates after a post was admitted does not receive that post until the customer edits the post, which runs admission for the new account. The flag is true when the mode is `reservation` and the cap is enabled, so the publisher carries no setting logic and behaves as today until PR 3b.

**Retries and new destinations (decision 11).** `post_admit_retry_targets(p_post_id, p_user_id, p_account_ids)` is called by `request_post_retry` and by `claim_post_action_processing`, under the row lock each already holds, after the targets are known and before anything is written: in `request_post_retry` that is before the `DELETE` of the failed `platform_posts` rows, in `claim_post_action_processing` before its `UPDATE`.

- A TikTok target that is in `tiktok_reserved_account_ids` or already has a row in `post_tiktok_retry_additions` for this post is an **original destination**: exempt, nothing is locked, nothing is counted. A retry of the original targets is always available, after a total failure and after a partial success, even when the account's day is full again.
- Any other TikTok target is a **new destination**. The function locks `user_quotas` (same lock order as §4.5: the `posts` row, then the quota row), counts that account for today, and when the cap is enforced and the account's day is full it returns the quota detail without writing. The RPC then answers `{"status": "refused", "reason": "tiktok_daily_cap", "quota": …}` and changes nothing: no status change, no deleted `platform_posts` row. Otherwise it inserts the addition with `reserved_at = now()`, so the new destination is charged to the day of the retry, not to the post's original day.
- A row whose stored targets are `NULL` (unproven, §4.7) has no original destination; every TikTok target of its retry is new.
- Additions are recorded in both modes and checked only when the cap is enforced. They are released when the post ends `failed`, kept when it ends `completed`, and removed with the post.

**Where the cap is enforced.** In `posts_admit_reservations()` (§4.5), as a third scope next to day and month, for inserts, reschedules, "Publish Now", a publish request on a parked post and the Scheduled-page edit of platforms or accounts (`ScheduledPosts.tsx:396-404`); old and new (account, day) pairs are compared, so only a real addition is checked. And in `post_admit_retry_targets` for new destinations of a retry.

**Locking key: per user.** A `social_accounts` row belongs to one user (`UNIQUE (user_id, platform, platform_user_id)`), so the per-user `user_quotas` lock serialises every writer of that account. A per-account lock would add a second lock and an ordering rule and protect nothing more.

**Applies to every plan and to admins (decision 10).** Unlimited (`-1`) plans and admins skip the plan scopes but not this cap.

**Where the constant lives: `app_settings`.** Key `tiktok_daily_post_cap`, value `{"enabled": false, "limit": 10}`. A SQL helper reads it, clamps `limit` to 1-100 and uses 10 when the value is missing or malformed, so a bad edit can lower or raise the cap but cannot remove it once enabled. TikTok can change its own cap, and tuning should not need a schema migration. The cap is enforced only when the plan quota runs in `reservation` mode.

**Error.**

```
MESSAGE: TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @handle can take 10 posts per day and 10 are already reserved for 2026-12-04 (Asia/Kuwait). Choose another day or another TikTok account.
DETAIL:  {"scope":"tiktok_daily","account_id":"…","account_handle":"handle","limit":10,"used":10,"requested":1,"day":"2026-12-04","timezone":"Asia/Kuwait","resets_at":"…"}
ERRCODE: 23514
```

The handle is `social_accounts.platform_username`. `post_quota_status` also returns a `tiktok` array (account, handle, limit, used) for the caller's accounts on the target day, so the composer can show it before the customer submits.

**Limits of the cap, stated plainly.** TikTok counts a rolling window and counts posts made outside Postora; the cap counts a local calendar day and only Postora's posts. It lowers the number of provider refusals and cannot remove them. The existing `spam_risk_too_many_posts` handling (§3.5) stays as the backstop and is not changed. Two further gaps are accepted and documented: an account that is deleted and connected again gets a new id and an empty count for that day (a plain reconnect keeps the id), and the same TikTok creator connected under two Postora users is counted separately for each.

### 4.9 Error contract

Plan quota refusal, raised by the admission trigger:

```
MESSAGE: POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached: your Pro plan allows 30 posts per day and 30 are already reserved for 2026-12-04 (Asia/Kuwait). Choose another day or upgrade your plan.
DETAIL:  <the jsonb below>
ERRCODE: 23514
```

```json
{
  "allowed": false, "mode": "reservation", "scope": "daily", "unlimited": false,
  "plan_slug": "pro", "plan_name": "Pro", "limit_source": "plan",
  "timezone": "Asia/Kuwait", "timezone_source": "profile", "requested": 1,
  "daily":   { "limit": 30,  "used": 30,  "day": "2026-12-04", "resets_at": "2026-12-04T21:00:00Z" },
  "monthly": { "limit": 900, "used": 412, "month": "2026-12",  "resets_at": "2026-12-31T21:00:00Z" },
  "tiktok":  []
}
```

- `scope`: `daily`, `monthly` or `tiktok_daily`; daily is reported first.
- `used` is the number already reserved before this statement, in every scope of the payload: the scope that is refused and the sibling scopes alike; `requested` is how many this statement tried to add (more than 1 for a bulk reschedule).
- `limit_source`: `override` (non-null column in `user_quotas`), `plan`, or `fallback`. With `override` the text says "your account allows" and names no plan. The plan name uses the same subscription predicate and tie-breaker as `effective_user_quotas()`, extracted into one shared SQL helper.
- `mode`: in `creation_date` mode `post_quota_check_service` and `post_quota_check_self` answer with today's rule (it ignores the target instant), so consumers carry no mode logic of their own.
- Other refusals: `POST_SCHEDULE_IN_PAST` (`23514`), `POST_RETRY_PENDING` (`23514`), `POST_TRANSITION_NOT_ALLOWED` (`42501`), `TIKTOK_DAILY_CAP_EXCEEDED` (`23514`). The `POST_RETRY_PENDING` refusal applies to every role while the row is a queued retry, not to the browser roles only. The retry RPCs do not raise for the cap; they answer `refused` with the reason `tiktok_daily_cap` and the same `quota` object (§4.8).
- Messages carry a plan name, numbers, a date, a zone name and, for TikTok, the account handle. No SQL, table or policy text (ARCHITECTURE §16).

HTTP surface (n8n-api, and MCP through it): `429 POST_QUOTA_EXCEEDED` (unchanged code) or `429 TIKTOK_DAILY_CAP_EXCEEDED`, both with a `quota` object built from the jsonb by one shared helper; `400 SCHEDULED_AT_IN_PAST` for a past move; `409 POST_RETRY_PENDING` for a change to a queued retry. The partner API stays generic on purpose (§4.12).

### 4.10 Rollout switches

`app_settings` key `post_quota_rollout`, value `{"mode": "creation_date" | "reservation", "public_guard": false | true}`. A missing or malformed value reads as `creation_date` with the guard off. `post_quota_mode()` answers `reservation` only when the guard is on as well, so the plan quota can never run in reservation mode without the refusals it relies on.

| Behaviour | deployed (`creation_date`, guard off) | guard on, `creation_date` | `reservation` (guard on) |
|---|---|---|---|
| Server-owned columns, the pins of §4.4 a, the reservation computation of §4.2, the target freeze, retry additions | **identical in all three states** | identical | identical |
| Transition refusals, `POST_RETRY_PENDING`, past-move refusal, strict publish claim | off (a past move reserves the acceptance time) | on | on |
| Plan quota | the legacy insert trigger, today's rule exactly | the legacy insert trigger | the admission trigger |
| TikTok cap and dispatch allowlist | off | off | on when `tiktok_daily_post_cap.enabled` |
| `post_quota_status`, `can_create_post` | today's rule | today's rule | reservation rule |

Because computation and field ownership never change, the stored values are right before enforcement starts. What the refusals protect cannot be recomputed after the fact, though: with the guard off a browser can still move a `failed` row to `pending` by itself, or write a status the guard would refuse. **Enabling is therefore an ordered procedure, not a flag flip** (PR 3a, §7 step 4), and it is repeated every time the guard is switched on again:

1. The consumers that map the new refusals are deployed and verified (PR 2).
2. One transaction: `LOCK TABLE posts IN SHARE ROW EXCLUSIVE MODE` under a `lock_timeout` (writers wait for a moment, readers do not); set `public_guard = true`; run the audit; settle what it finds; set `mode = 'reservation'`; commit. Every writer that starts after the commit sees both settings.
3. **The audit** lists rows that only the unguarded state allows: an open row whose stored reservation differs from what §4.2 gives for its final state; an open row with an active request and run evidence but no `retry_request_at` (a retry the browser made itself); a row with a status outside the allowed values. Each is recomputed by a touch. A row from the second group is treated as an ordinary request and reserves its request time. Buckets that end up over their limit are not blocked retroactively; the list goes to Waleed, as in the preflight.

Only an admin can write `app_settings`. The switches are changed by reviewed data-only migrations, PR 3a and PR 3b, each on an owner card (§6, §7).

### 4.11 Counters and admin screens

- `user_quotas.posts_today` and `posts_this_month` are not written in `reservation` mode and are read by nothing that decides or displays. The columns stay; dropping them is a later clean-up.
- **Admin screens use live reads.** `AdminUsers.tsx:1236-1240` switches to `admin_post_quota_usage(...)`, which returns each listed user's usage for their current local day and month.
- `useQuotas` stops writing post counters from the browser: the increment (`:547-556`†) and the daily and monthly post resets (`:284-302`). The media reset (`:304-312`) is a different quota and stays. `getUsageCounts().postsUsed` (`:576`†) reads the RPC answer.

### 4.12 Edge functions (compatible with both modes)

New `supabase/functions/_shared/postQuotaContract.ts`: parsing and formatting only, no limit, no counting, no decision (ARCHITECTURE §40). `parsePostQuotaDbError(error)` reads the jsonb from `error.details` and tolerates an old-format message; `postQuotaResponseFields(q)` builds `{ code, message, quota }`.

1. **`n8n-api/index.ts:2017-2065`** — the `can_create_post` preflight is **removed**. The insert is the authority, so the final answer always comes from the locked write and a preflight can no longer refuse something the database would accept. The hard-coded Free sentence goes with it. The insert error mapping uses the shared helper and also maps `TIKTOK_DAILY_CAP_EXCEEDED`.
2. **`n8n-api/postActions.ts`** reschedule (RPC path and app-clock fallback†): `POST_QUOTA_*` and `TIKTOK_DAILY_CAP_EXCEEDED` → 429 with the quota object, instead of `500 INTERNAL_ERROR`; `POST_SCHEDULE_IN_PAST` → the existing `400 SCHEDULED_AT_IN_PAST`.
3. **`enqueue-post-publish`** — `index.ts:61-65` throws the RPC error and `run.ts:123-127` turns it into a 500. A quota, cap or past refusal from `request_immediate_publish` becomes a typed refusal through the existing `refuse` path with a new reason `quota_exceeded` and the quota object. Everything else keeps the 500.
4. **`partner-api/v1/posts.ts`** — create (`:359-369`) and schedule (`:471-482`) answer `quota_exceeded` for `POST_QUOTA_*` and for the TikTok cap, with the **generic** message kept: the quota belongs to the account owner, who need not be the API key holder, so no plan, count, zone or handle is disclosed. `POST_SCHEDULE_IN_PAST` on schedule answers the route's existing `invalid_request`. On a refusal that is known to have rolled back, the idempotency claim is released with its attempt token so a same-key retry can succeed later (read `claimIdempotency` and its settlement RPCs first; today the claim is completed only on success, `:372`).
5. **`tiktok-review/errors.ts`**† — map the cap as well as the quota prefix.
6. **`mcp/toolRegistry.ts`**† — add the new errors to `create_post` and `reschedule_post`, regenerate the `tools-list` snapshots.
7. **API docs** — `src/components/api-docs/data/apiEndpoints.ts`† and `src/pages/Documentation.tsx`†. Run `docs-guard`.
8. **n8n community node** — no change required; it passes the error body through. It lives in `F:\N8N\Postora-n8n-community-node` and is not part of this work.
9. **Time conversion, PR 0, prerequisite of PR 3a.** New `supabase/functions/_shared/scheduleInstant.ts`: `toScheduleInstant(value, zone)`, pure, the only conversion of a schedule string to an instant. A value with an explicit offset or `Z` is kept exactly. A naive value is read as wall-clock time in the IANA zone, using the zone's real offset at that local time, to the minute. Two cases are defined, not left to the runtime: a **repeated** local time (clocks go back) resolves to the **earlier** instant; a **non-existent** local time (clocks go forward) resolves to the instant the same amount of time **after** the gap starts. An unknown zone keeps today's result (the value is read as UTC). The only copy of the old arithmetic is `n8n-api/index.ts:1965-2014`: it compares day-of-month numbers, which inverts at a month or year boundary, and uses whole hours only. MCP `create_post` goes through the same route. The n8n reschedule (`postActions.ts:832`) and the partner schedule (`partner-api/v1/posts.ts:453-457`) already require an explicit offset and are not changed. No new dependency: the implementer uses `Temporal` only if the deployed edge runtime already provides it, otherwise `Intl.DateTimeFormat` with a second pass at the candidate instant.
10. **`process-post` and `_shared/postProcessingClaim.ts`** (ARCHITECTURE §41: no provider code is touched, the change is extracted, regression tests are added). `claimPostForProcessing` calls `claim_post_processing` and returns the snapshot. Target resolution moves to a new pure module `_shared/publishTargets.ts`: it takes the snapshot and the active accounts and returns the accounts to publish to, applying the TikTok allowlist of §4.8 when the snapshot says it is enforced. The direct-entry rules of §4.4 f are applied at validation. The retry RPC's `tiktok_daily_cap` refusal is mapped in `enqueue-post-publish` (typed refusal `quota_exceeded`) and in `postActions.ts` (429 `TIKTOK_DAILY_CAP_EXCEEDED`).
11. **`n8n-api` immediate create** stamps `publish_requested_at` in its insert and sends the stamp it reads back as `expected_publish_requested_at` (today it sends only `post_id`, `index.ts:2092`). The post then also has the scheduler's request sweep as a safety net if the invocation is lost. A create with a `scheduled_at` is unchanged.
12. **`POST_RETRY_PENDING`** is mapped to a conflict on every route that can hit it: `postActions.ts` reschedule (409), partner schedule and unschedule (the route's existing conflict answer), and the web (§4.13).

### 4.13 Web app (compatible with both modes)

New slice `src/features/post-quota/` (ARCHITECTURE §3, §4): `domain/postQuota.ts` (result type, `parsePostQuotaError`, pure), `infrastructure/postQuotaGateway.ts` (the only caller of `post_quota_status` and `admin_post_quota_usage`, §11), `ui/postQuotaMessage.ts` (`formatPostQuotaMessage(t, quota)`, dates through `Intl` with a UTC fallback), tests, `index.ts`.

1. **`useQuotas`: the preflight is display only.** `post_quota_status(publishAt?, excludePostId?)` returns the expected capacity for the target day and month and the TikTok usage of the caller's accounts. The web shows it next to the date picker and, when a bucket looks full, as a notice: "This day looks full. You can still submit; the server decides." **It never disables or blocks a submit**, and `canCreatePost` no longer returns a verdict that a caller may return on. The only refusal a customer gets comes from the write, formatted by `formatPostQuotaMessage`. The hint does not know the write's TikTok targets or the normalised time of a past-dated create, which is one more reason it cannot be a gate. This **supersedes the earlier choice that the web keeps a blocking preflight**; the cost is that a refusal can come after a media upload, and the notice is shown before the upload starts to make that rare. The browser-local `created_at` recount (`:448-462`) is removed. On RPC failure nothing is shown.
2. **Callers pass the target time.** `CreatePost.tsx:1008`, `BulkScheduler.tsx:198` (each row's time), and `useCanvasWorkflow.ts`: resolve `scheduledTime` (`:305`) **before** the preflight (`:281`), and parse the structured database error before wrapping it (`:374` discards it today).
3. **Refusals from a write.** `CreatePost.tsx:1134`, `BulkScheduler.tsx:222`, the composer's edit update (`CreatePost.tsx:1106-1114`), `ScheduledPosts.tsx:327` (bulk: "N selected, the day has room for M"), `:396`, and `Calendar.tsx:82` use `parsePostQuotaError` and `formatPostQuotaMessage`; the post stays where it was and the calendar drag reverts.
4. **"Publish Now".** `enqueuePostPublish.ts:21-23` learns the reason `quota_exceeded` and carries the quota object; `ScheduledPosts.tsx:460-467` and the composer's publish flow show the formatted message instead of "Could not confirm the publish request". The unconfirmed message stays for a genuinely unknown outcome.
5. **Types:** regenerate `src/integrations/supabase/types.ts`.
6. **Settings:** one line under the timezone picker saying that daily limits follow this timezone.

### 4.14 i18n

English defaults inline (`t(key, default)`), Arabic in `src/i18n/locales/ar/`, in the register already used in `ar/post.json`.

| Key | English default |
|---|---|
| `postQuotaDaily` | "Daily limit reached: your {{plan}} plan allows {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day or upgrade." |
| `postQuotaDailyOverride` | the same with "your account allows", no plan name |
| `postQuotaDailyBulk` | "{{requested}} posts selected, but {{day}} has room for {{room}} more (limit {{limit}})." |
| `postQuotaMonthly`, `postQuotaMonthlyOverride` | "Monthly limit reached: … {{used}} are already reserved for {{month}}. It resets on {{resetsAt}}." |
| `tiktokDailyCap` | "TikTok daily limit reached: @{{handle}} can take {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day or another TikTok account." |
| `postQuotaNoTimezone` | "Days are counted in UTC. Set your timezone in Settings." |
| `postScheduleInPast` | "That time has already passed. Choose a later time." |
| `postTransitionNotAllowed` | "This post can no longer be changed." |
| `postRetryPending` | "This post is being retried. You can change it once the retry has finished." |
| `postQuotaHintFull` | "This day looks full. You can still submit; the server decides." |

`toast.postQuotaReached` stays as the fallback for an unparseable error.

## 5. Tests

**SQL harness** — `supabase/tests/post_quota_reservation.sql` (rolls back) and `post_quota_reservation_races.sql` (sessions over `dblink`, the pattern of `whatsapp_account_operation_claims.sql`). Both registered in `scripts/db-harness.sh` and `supabase/tests/README.md`. Each case runs with the mode set inside its own transaction.

*Mode*
1. `creation_date` mode reproduces today's rule: 30 posts created today and scheduled for 30 days, the 31st is refused; the columns are still maintained.
2. Switching the mode needs no backfill and changes no stored value **when no write happened in between**; with writes in between, the enabling procedure applies (test 50).

*Reservation and status*
3. The reported case: limit 30, 30 posts created today on 30 different days, a 31st on a free day passes.
4. Negative control in a separate fixture with monthly room: one day filled to its limit, one more on that day is refused `POST_QUOTA_DAILY_EXCEEDED`.
5. The table of §4.2, row by row, including: a past `scheduled_at` on insert counts today; a past `created_at` supplied by a client is ignored; a client value for `reservation_at` is overwritten.
6. Status rules of §4.3: `failed` releases; NULL status counts; partial success stays counted; the scheduler's failure mark releases; a `processing` row with no result stays counted.
7. Delete frees the slot.

*Per-scope membership*
8. A day over its limit: an edit inside the same day passes. A month over its limit: a move to a free day of the same month passes; a move into another full month is refused monthly.
9. Giving a time on the same day to a row that already counted there passes on a full day.
10. Bulk reschedule: 5 rows onto a day with room for 3 is refused as a whole, `requested = 5`, nothing moved; with room for 5 it passes.

*Parked rows*
11. Partner unschedule with a **full creation day** succeeds and releases the slot; scheduling it again onto a full day is refused; a publish request on a parked row with today full is refused; with room it reserves today.

*Publish Now and the request*
12. `request_immediate_publish` on a future-scheduled post with today full: refused, and `scheduled_at`, `publish_requested_at`, `reservation_at` and the partner outbox are unchanged. With room: the reservation moves to today and the old day is free.
13. The composer edit that clears the schedule and stamps a request is checked against today.
14. A browser stamp of `publish_requested_at` on a future-scheduled row moves the reservation to today and is checked.
15. A TikTok review post and a queued retry are left alone by `request_immediate_publish`, as today.

*Retry, one test per path, with the day and the month full*
16. `request_post_retry`; `request_post_retry_with_media`; `claim_post_action_processing` (the lease path of n8n and MCP); a retry after an earlier partial success; a reconciliation that settles `failed` as `completed`. Each passes and the row is back on its original day.
17. `retry_instagram_story` adds no reservation.
18. **Under real PostgREST roles** (`SET LOCAL ROLE authenticated` with JWT claims, and the same through PostgREST in the API suite): `failed → pending`, `completed → pending`, a change of `created_at`, of `user_id`, of `status` to `failed` and back, an insert with `status = 'completed'`, and a schedule change on a `processing` row are each refused `POST_TRANSITION_NOT_ALLOWED`. The same writes as `service_role` are accepted. Forging `metadata.retry_request` from the browser changes nothing.

*Move and create rules*
19. Create with a past time: direct insert, n8n route and `partner_create_post` all reserve today. Move to a past time: web update, partner update and `mcp_reschedule_post` all end in the same refusal code; inside the five-minute tolerance the move reserves now.

*Timezone*
20. 22:30 UTC counts on the next day for `Asia/Kuwait` and the same day for UTC. NULL, empty string, `EST`, a POSIX string and free text all fall back to UTC without raising.
21. DST **at midnight**: a zone whose clock skips local midnight and a zone that repeats it (candidates `Africa/Cairo` and `America/Havana`; confirm against the server's tzdata). Posts in both occurrences of the repeated hour land on the right day; the 23-hour and 25-hour days count correctly; `resets_at` is the first instant of the next local day.
22. Changing `preferred_timezone` moves existing reservations between days and re-checks nothing.

*Partner create*
23. One `posts` row, one binding, **exactly one** `post.scheduled` outbox event with the right workspace. A refusal on a full target day leaves no post, no binding and no event. The foreign key is immediate again after the call, and still rejects a binding without a post.

*TikTok cap*
24. 10 posts for one account on a day, the 11th refused with the handle, limit, used and day in the detail; another TikTok account of the same user passes; another day passes.
25. No selection in metadata counts against every active TikTok account; a selection of an Instagram account only counts against none; malformed metadata does not raise.
26. Unlimited plan and admin are still capped. Disabled setting: no cap. Malformed setting: limit 10.
27. Edit that adds `tiktok` to `platforms`, or swaps the selected account, is checked; removing TikTok releases.
28. Retry of a failed TikTok post on a full day passes for its original targets (decision 11); new destinations are covered by test 44.
28a. Freeze: connect a second TikTok account, then retry a `completed` post with no account selection on a day that is full for the new account; the retry passes and the stored targets are unchanged. A publisher metadata write on a `processing` row does not change them either.

*Contract, grants, index*
29. SQLSTATE and prefix of each refusal; `DETAIL` parses with every field of §4.9. Override and `-1` and admin bypass and `past_due`.
30. `anon` and `authenticated` cannot execute any helper other than the ones §4.7 grants them; `anon` cannot execute `post_quota_status` or `can_create_post`; `admin_post_quota_usage` refuses a non-admin. The `can_create_post` cases are test 52.
31. `EXPLAIN (ANALYZE, BUFFERS)` of the count uses `idx_posts_user_reservation`; the validity assertion raises on an invalid index; lock hold time with 10,000 rows is recorded.
32. Backfill: a row with both dates NULL is fixed and inventoried; a second run of the backfill script changes nothing. The classification is test 48.

*Races (no deadlock in any of them)*
33. Two inserts for the last slot; two reschedules by a user with **no `user_quotas` row**; insert against reschedule; **bulk against single** on the same user; **bulk against bulk** on disjoint posts into the same day. Exactly the allowed number commits. A waiter under REPEATABLE READ fails with a serialization error instead of over-admitting. Two TikTok posts for the last slot of one account: one commits.
34. Trigger firing order is the one §4.2 requires.

*Final revision: request and reservation together (§4.2, §4.4)*
35. Insert with a future `scheduled_at` **and** a publish request: the reservation is the pinned request time; it is refused when today is full although the future day is free, and accepted when today has room although the future day is full.
36. An ordinary request accepted at 23:58 local and swept at 00:01 keeps the day it was accepted on.
37. Clearing an ordinary request on its own: with a future schedule the reservation moves to the scheduled day and that day is checked (full: refused, the request and the reservation stay); with no schedule the row is parked; with a past schedule it reserves now.
38. Queued web retry, one case before and one after the request sweep has selected it: changing or clearing `scheduled_at`, clearing or re-stamping the request, and changing `platforms` or the selection are each refused `POST_RETRY_PENDING`, as `authenticated` and as `service_role`, and no column changes. After the claim and the settlement the normal rules apply again. With the guard off the same writes are accepted and the reservation and the stored targets are still unchanged.
39. Client-modified metadata, as `authenticated`: adding `metadata.retry_request` to a row with an ordinary request and then moving its schedule (the forged marker is dropped, so the request is dropped and the new day is checked); removing or editing the marker of a queued retry (restored); writing `retry_request_at`, `reservation_at`, `tiktok_reserved_account_ids` or `reservation_rule_version` (overwritten). Each in both modes.

*Final revision: one set of targets for admission and dispatch (§4.4, §4.8)*
40. `claim_post_processing` with the guard on refuses: a parked row; a future schedule with no request; a call with no expectation; a terminal row; a stale stamp. It accepts a due schedule, an accepted request and an approved review post, and returns the snapshot. With the guard off it matches today's claim, case by case.
41. Race (dblink, and a Deno test with an injected edit): a target-only edit commits between the publisher's read and its claim. The run publishes to the targets of the snapshot, which are the ones admission reserved. The same edit after the claim is refused.
42. Account connect and account reactivation after a post without a selection was admitted: with the cap enforced the new account gets nothing; after an edit that selects it, admission checks it and dispatch includes it. An empty allowlist gives zero TikTok targets while the other platforms publish. With the cap off dispatch is today's.
43. Direct entry with an owner JWT: `platforms` or `account_ids` refused 403; no expectation refused; another user's post 403; a parked, a future-scheduled and a `failed` post are not published; a post with an accepted request is.
44. New destination on a retry, four fixtures (total failure and partial success, each through the web RPC and through the MCP action claim): a new TikTok account whose day is full is refused `tiktok_daily_cap` and the post, its `platform_posts` rows and its additions are unchanged; the same retry limited to the original targets is accepted on the same full day; with room the addition is written, counts on the day of the retry, and dispatch includes the account.
45. An edit of the account selection between the acceptance of a web retry and the publisher's claim is refused, and the stored targets are the original ones when the claim returns them.
46. Resume, review dispatch and the scheduler sweeps all apply the allowlist; an override account outside it is dropped.
47. Additions: released when the post ends `failed`, kept when it ends `completed`, exempt when the same account is retried again, deleted with the post.

*Final revision: backfill (§4.7)*
48. The classification table row by row, including: an overdue ordinary request keeps its request day; a queued retry with run evidence keeps its original reservation and gets `retry_request_at`; a partner row that is `pending` with no schedule, no request and no run evidence is parked, and the identical row with a `platform_posts` row keeps its creation day (the ambiguity, pinned in both directions); a legacy row written by a customer before the backfill reaches it gets the same values and is then skipped by the backfill; an interrupted backfill resumes; neither path is checked or refused by admission.
49. TikTok target recovery: a `completed` row from `platform_posts`; a review row from its record; a queued retry whose failed rows were deleted, from the marker; a row with no evidence gets `NULL` and appears in the inventory; a metadata edit on a `completed` row leaves its targets; a retry of a `NULL` row admits its TikTok targets as new. The settlement path: `service_role` can set a `NULL` value on a settled row once; it cannot change a non-`NULL` value or a `pending`/`scheduled` row, and `authenticated` cannot write the column at all.

*Final revision: both modes (§4.10)*
50. The same sequence of writes gives the same server-owned values with the guard off and on (the §4.2 table as a property test). Then, with the guard off: a past move reserves the acceptance time; a browser moves `failed` to `pending`. Run the enabling procedure: the audit lists exactly those rows, they are settled, the mode switches. Roll back to `creation_date`, write again, enable again: the audit runs again and nothing drifts.
51. `post_quota_mode()` answers `creation_date` when the value says `reservation` with the guard off, and for a malformed value.

*Final revision: read path (§4.7)*
52. `can_create_post`: `authenticated` without claims is refused; a JWT for another user is refused; the owner gets its own answer; `service_role` gets any user's; `anon` cannot execute; `authenticated` cannot execute `post_quota_check_service` directly; a call from inside a definer function is not treated as `service_role`: it gets the client branch, so only the JWT's own user id is answered.

*Final revision: rollout gates and P2/P3 requirements*
53. The PR 3b migration raises in `creation_date` mode, with the guard off, and while the unproven-target inventory is non-empty. Rolling 3a back disables the cap in the same statement.
54. Schema step under load on staging: with `lock_timeout` it either completes or fails cleanly, and no write waits longer than the timeout.
55. Past-dated create across midnight: created at 23:58 local with a past `scheduled_at`; the create call starts no publish; the 00:01 sweep publishes it; it counts on the admission day.
56. MCP reschedule to an instant inside the five-minute tolerance answers `in_past`, while the same move through the web and the partner route is accepted. Recorded as the documented exception.
57. Down script: applied to a database that has PR 1, then `pg_dump --schema-only` (ACLs included) equals the dump of the schema before PR 1; the previous release's SQL suites and the previous edge and web builds pass against it.
58. tzdata and ICU: every name the validator accepts is compared with `Intl.supportedValuesOf('timeZone')` in the edge runtime and in the E2E browser; for a zone only the database knows, and for a transition only one side has, the formatter shows UTC with a UTC label and the `day` the database returned, and the bucket is unchanged.
59. Override check without the override: the dry-run query of §7 step 7 returns the customer's days that exceed the plan limit and matches a direct count.

**Time conversion (Deno, PR 0)** — `_shared/scheduleInstant.test.ts` and the `n8n-api` create route, each also through the MCP `create_post` tool: naive times on the last day of a month and on 31 December that cross into the next month and year in both directions; `Asia/Kolkata` (+05:30) and `Asia/Kathmandu` (+05:45); a spring-forward gap and an autumn repeat in `Europe/Berlin` and `America/New_York`; an explicit offset and `Z` kept unchanged whatever `timezone` says; an unknown zone.

**Edge (Deno)** — `_shared/postQuotaContract.test.ts`; `n8n-api`: no preflight call, insert refusal carries the quota object and no "Free plans" text, TikTok cap code, immediate create stamps and sends its request (update the `can_create_post` stubs†); `postActions.test.ts`: reschedule refusals on both paths, `POST_RETRY_PENDING` → 409, retry `tiktok_daily_cap` → 429; `enqueue-post-publish`: typed `quota_exceeded` refusal for Publish Now and for a retry, other errors still 500; `_shared/publishTargets.test.ts` and `postProcessingClaim.test.ts`: snapshot used for dispatch, allowlist, empty list, claim refusals (tests 40-46); `process-post`: direct-entry rules (test 43); `partner-api`: generic message, no numbers or handle, claim released after a refusal and a same-key retry succeeds; `mcp/toolRegistry.test.ts` and snapshots.

**Frontend (Vitest)** — the slice (parser and formatter: plan, override, bulk, monthly, TikTok, retry pending, no timezone, a zone `Intl` rejects, Arabic); `useQuotas` (target time forwarded, no post-counter writes, RPC failure shows nothing); **display-only hint**: with a hint that says the day is full the submit control stays enabled and the insert is sent; a slot freed between the hint and the submit lets the insert succeed; a refusal from the write is shown with the formatted message; `CreatePost`, `BulkScheduler`, `useCanvasWorkflow` (schedule resolved before the hint, structured error kept); `ScheduledPosts` (bulk, edit, Publish Now refusal text); `Calendar` (refusal reverts the drag). Existing `useQuotas.*` suites are updated, not deleted.

**Compatibility gate (staging, before PR 3a and again before PR 3b).** Four combinations, each with its own expectation:

| Client | Edge | Database | Expected |
|---|---|---|---|
| previous web bundle, left open in a tab | **updated** (PR 2) | `reservation` | create on a free future day, create on a full day, reschedule onto a full day, Publish Now with today full: no crash; every refusal arrives from the updated edge or PostgREST as a **typed** error, and the old tab shows the text after the prefix. An old tab can still refuse locally when today's creations reach the limit, until it reloads; recorded, not fixed. |
| current | **updated** | `reservation`, then cap on | typed errors for every refusal of §4.9, including `TIKTOK_DAILY_CAP_EXCEEDED` and `POST_RETRY_PENDING` |
| previous | **previous** edge build | `creation_date`, guard off (PR 1 only) | exactly today's behaviour: the old n8n-api preflight calls `can_create_post` as `service_role` and gets its answer; nothing new is refused |
| any | previous edge build | `reservation` | **not supported and never reached**: the previous `enqueue-post-publish` answers 500 for a refused Publish Now and the previous n8n-api does not know the cap. The order rule below prevents it. |

Two rules follow. Before 3a and before 3b, the deployed `n8n-api`, `enqueue-post-publish`, `partner-api`, `tiktok-review`, `mcp` and `process-post` are verified by SHA256 against the PR 2 merge commit; the publisher in particular must be the build that uses `claim_post_processing` before 3b, because the cap depends on its allowlist. And **before any of those handlers or the publisher is rolled back, the rule that depends on it is disabled first** (§8).

**E2E (Playwright, ARCHITECTURE §33)** — seeded low-limit user: fill a day, schedule one more for the next day (passes), drag it onto the full day (refused, reverts), Publish Now with today full (refused with the limit text). TikTok: the eleventh post for one account is refused with its handle.

Guards per CLAUDE.md, run by the implementer on each PR: `clean-code-guard`, `test-guard`, `waleed-security-reviewer`. The manager runs one final review per PR.

## 6. Tasks: the PR sequence

| PR | Content | Migration | Merge |
|---|---|---|---|
| **PR 0 — time conversion fix** | `_shared/scheduleInstant.ts`, its use in the n8n-api create route, the conversion tests of §5 (§4.12 item 9). Its own PR, no quota code. **Prerequisite of PR 3a.** | **no** | no owner card: the manager merges when every gate is green |
| **PR 1 — preparatory SQL** | the schema step in one short transaction with `lock_timeout`; the batched backfill script; the concurrent index script; the asserting verification migration; the constraint validation; both SQL suites; regenerated types; the down script and the object inventory of §8 under `supabase/manual-sql/`. Everything deployed inert: `creation_date`, guard off, cap disabled. | **yes** (schema), plus operator-run backfill and index | **Waleed's card**, after a database snapshot; applied in the order of §4.7 before the merge |
| **PR 2 — compatible consumers** | §4.12 edge (including the publisher claim, the dispatch allowlist and the direct-entry rules), §4.13 web with the display-only hint, §4.14 i18n, admin live reads, API docs, Deno and Vitest suites, E2E. Works in every state of §4.10. | **no** | **Waleed's card**: no migration, but it changes authorisation (the publish claim and the direct `process-post` entry, §4.4 d-f), and a HEAVY PR that touches permissions merges only on the owner card |
| **PR 3a — plan quota switch** | one data-only migration that runs the enabling procedure of §4.10 (guard on, audit, settle, `mode = 'reservation'`) in one transaction; the compatibility-gate record and the verification record of §7 step 3 in the PR body | **yes** (data only) | **Waleed's card**; applied to production, then merged |
| **PR 3b — TikTok cap switch** | one data-only migration: it raises unless the mode is `reservation` and the unproven-target inventory is empty, applies the approved fallback policy to the listed rows, then sets `tiktok_daily_post_cap.enabled = true` | **yes** (data only) | **Waleed's card**, only after §7 step 5 has passed in production; applied, then merged |

Order: PR 0 and PR 1 are independent and can run in parallel; PR 2 needs PR 1; PR 3a needs PR 0, PR 1 and PR 2; PR 3b needs PR 3a verified. PR 1 is behaviour-neutral for customers with three intended exceptions: `can_create_post` no longer answers `anon` or a foreign user id; the partner create becomes a single insert with the same result; and a browser can no longer write a retry marker. PR 2 alone changes messages, removes the n8n preflight and makes the hint display only; it does not fix the customer until PR 3a is applied. Each of 3a and 3b is applied before its own merge, so `main` never claims a state that production does not have.

Before PR 1 is applied, a read-only preflight on production (through `supabase_postora_mcp`): row count of `posts`; `SHOW timezone`; the Postgres version and its tzdata version; every trigger on `posts` from `pg_trigger`, in firing order; rows with both dates NULL; distinct `preferred_timezone` values that the validator would reject; the name of the `partner_api_posts` foreign key; the number of rows in each line of the two backfill tables of §4.7, with the unproven-target rows listed; customers whose future days or current month already exceed their limit under the reservation count, and TikTok accounts with more than 10 reservations on a day (they are not blocked retroactively, they just cannot add to those buckets; the list goes to Waleed).

**Requirements carried into the implementation PRs (P2/P3 of the final ruling).** Each is a merge condition of the PR named, not an optional follow-up: "due now, executed by the worker" documented in the API docs and tested across midnight (PR 2, test 55); the stricter MCP rule kept as a tested, documented exception (PR 2, test 56); the inventory of every new object, ACL and constraint with a down script rehearsed against the previous schema (PR 1, test 57, §8); tzdata and ICU differences tested, and UTC display kept apart from reservation membership (PR 2, test 58); no production customer identifier or entitlement in the repository (§7 step 7).

## 7. Rollout

1. **PR 0** merged on green; its edge deploy verified by SHA256.
2. **PR 1** green on its exact head commit. **Owner card** to apply: snapshot first, receipt kept. Apply in the production order of §4.7: schema step (rehearsed on staging with the same `lock_timeout`), batched backfill, concurrent index, verification migration, constraint validation. Then check: mode reads `creation_date` with the guard off; the verification migration passed; both inventories are reported; `post_quota_check_service` answers for a test account; a create, a partner create, a web retry and an agent retry behave as before. **Owner card** to merge PR 1 (the SQL is applied before the merge, because a merge to `main` syncs edge code within minutes).
3. **PR 2** green on its exact head commit, then **owner card** to merge (authorisation change). Edge functions deploy from the merge; verify SHA256 per `docs/runbooks/deploy-edge-function.md`. Frontend deploys from `main`. **Verify the deployed versions before enabling:** `n8n-api/index.ts` on the server has no `can_create_post` preflight and stamps its immediate create; the live web bundle calls `post_quota_status` and no longer recounts by `created_at`; `process-post` uses `claim_post_processing`; `enqueue-post-publish`, `partner-api`, `tiktok-review` and `mcp` match the merge commit. Run the compatibility gate of §5 on staging.
4. **Owner card, PR 3a.** Apply the enabling procedure of §4.10 in production (guard on, audit, settle, `reservation`), then merge 3a. The audit list is attached to the card.
5. **Verify live, on a seeded test account that has no override:** API create for a future day with today full → 200; create for a full day → 429 with the `quota` object and the plan named; web reschedule onto a full day → Arabic toast; Publish Now with today full → the limit text; a retry of a failed post on a full day → accepted; a direct `process-post` call for a future-scheduled post → refused. Record the result.
6. **Owner card, PR 3b — gated on verification, not on elapsed time.** Conditions, all required: step 5 passed and is recorded; production is in `reservation` mode at the moment of applying (the migration raises otherwise); the publisher build is verified again; the unproven-target inventory is empty or settled by the policy approved on this card. If PR 3a was rolled back at any point, the cap is disabled with it (§8) and this step starts again after a new step 5. Then apply, merge 3b, and verify: the eleventh post for one account is refused with its handle, a different account passes, a retry of an original target passes, a retry to a new account on a full day is refused.
7. **Override clean-up (owner approval, production data write).** One customer has a temporary `user_quotas.max_posts_per_day` override. The customer's identifier and the override value are **not** in this repository: the manager keeps them, with the executed statement and its result, in the restricted operations log. Step 5 cannot pass for that customer, because an override changes the message and the limit, so the check for them is different:
   - verify that a refusal for that customer uses the override wording ("your account allows", no plan name);
   - **dry run with the override ignored:** a read-only query that counts the customer's reservations per local day (from today on) and for the current month, and lists the buckets that exceed the limits of the plan they fall back to. An empty list means the clean-up changes nothing for them; a non-empty list goes to Waleed before anything is written.

   ```sql
   UPDATE public.user_quotas SET max_posts_per_day = NULL, updated_at = now()
   WHERE user_id = '<customer-user-id>' AND max_posts_per_day = <temporary-override>;
   ```

   A later plan change clears overrides anyway (`handle_subscription_change`).
8. Save the fix history to `mem0`; plan summary to Waleed.

## 8. Rollback

In this order. **A rule is always disabled before the code it depends on is rolled back.**

1. **Disable the rules.** In one approved transaction set a short local `lock_timeout` and acquire `LOCK TABLE public.posts IN EXCLUSIVE MODE` before changing either setting. Let in-flight writers and row-locking claims finish first. If the lock times out, abort the transaction and retry the entire procedure later. Under the lock, one statement sets `tiktok_daily_post_cap.enabled = false` and `post_quota_rollout` to `{"mode": "creation_date", "public_guard": false}`; rolling back the plan quota always disables the cap with it, so re-enabling later cannot switch both on at once. Commit both changes together before releasing writers. The legacy trigger then enforces the creation-date rule on new inserts. Nothing is dropped, the server-owned columns keep being maintained identically, and re-enabling goes through the full procedure of §4.10 again, audit included.
2. **Revert PR 2**, only after step 1, if a consumer or the publisher is at fault. The previous edge and web builds work against PR 1's database with the rules off: the wrapper, the message prefixes and the partner RPC's result are unchanged, and the previous publisher uses its own claim. Reverting only one handler is the same: its rule goes off first (the cap before the publisher; the mode before `n8n-api` or `enqueue-post-publish`).
3. **Revert PR 0** only if the conversion itself is at fault, and only with the mode back at `creation_date`: it is a prerequisite of the reservation rule.
4. **Remove PR 1's objects** only if they themselves misbehave, with the down script, and only after steps 1 and 2. The down script is generated from, and checked against, this inventory:
   - **triggers on `posts` (4):** `trg_posts_a_guard_public_write`, `trg_zzz_posts_compute_reservation`, and the two admission triggers (INSERT, UPDATE);
   - **functions (new):** the setting helpers, `post_quota_timezone`, `post_tiktok_targets`, `post_legacy_reservation`, `post_quota_usage`, `post_quota_check_service`, `post_quota_check_self`, `post_quota_status`, `admin_post_quota_usage`, `post_admit_retry_targets`, `claim_post_processing`, the three trigger functions and the shared plan-name helper;
   - **functions restored to their previous body and ACL:** `partner_create_post` (`20260902150000`), `can_create_post` (`20260823140200`, `SECURITY DEFINER` and the `anon` grant included), `enforce_post_quota_on_insert` (`20260823140300`), `request_post_retry` and `claim_post_action_processing` (`20261118190000` and the later migrations that replaced them, read from the catalog at PR 1 time and stored next to the down script);
   - **table:** `post_tiktok_retry_additions`; **index:** `idx_posts_user_reservation`; **columns (4):** the server-owned columns of §4.7;
   - **constraints:** `posts_created_at_not_null` dropped; the `partner_api_posts` foreign key set back to not deferrable;
   - **settings rows:** `post_quota_rollout`, `tiktok_daily_post_cap`.

   The down script is rehearsed before PR 1 merges (test 57): after it runs, the schema dump with ACLs equals the dump taken before PR 1, and the previous release's suites and clients pass. The data it leaves behind: `created_at` values filled for the NULL-date rows, which is harmless. Nothing is restored from the snapshot.
- Posts accepted under the reservation rule that the creation-date rule would have refused stay as they are.

## 9. Debate resolution

### 9.1 Round 1 (Sol 6.2: REWORK)

Where a row below names a rule that the final ruling changed, §9.2 is the current answer.

| # | Item | Change | Section |
|---|---|---|---|
| 1 | Pin `created_at`; forbid quota-affecting public writes outside allowed transitions; protect `publish_requested_at`; make accepting a publish request and fixing its reservation one operation | `created_at` pinned by an INVOKER guard and removed from the reservation entirely; allowed public transitions listed and enforced by role; a publish request sets the reservation in the same row write and is checked in the same statement | §4.2, §4.4 |
| 2 | Bind the Q2 exemption to trusted retry paths only; tests per path; refusals under real PostgREST roles | exemption defined by "left `failed` through a non-public role"; nothing reads `metadata`; inventory of the four paths; tests 16-18 | §3.3, §4.4, §5 |
| 3 | One effective reservation instant for counting and checking; separate insert normalisation from moves; per-day and per-month membership with per-scope exemptions; legacy rows; rename | stored `reservation_at`; separate rules for insert and move; net change per bucket per scope; backfill and NULL-date inventory before enabling; "reservation instant" | §4.2, §4.5, §4.7 |
| 4 | D6 was wrong; keep `request_immediate_publish`, check the move to today in the same transaction; cover both Publish Now callers; map the refusal; test that a refusal changes nothing | the RPC is untouched and its write is admitted by the statement trigger; typed `quota_exceeded` refusal through `enqueue-post-publish` to the web; tests 12-15 | §3.2, §4.2, §4.12, §4.13 |
| 5 | Partner unschedule parks the row; decide | parked rows release the reservation; every exit from parked is checked; test 11 with a full creation day | §4.3 |
| 6 | Lock order under bulk updates; statement-level trigger; fresh snapshot; ensure the quota row on every path | AFTER STATEMENT admission with transition tables; posts rows then `user_quotas` in `user_id` order for every writer; count in a separate statement after the lock; `ON CONFLICT DO NOTHING` first; REPEATABLE READ fails safe; races 33 | §4.5 |
| 7 | Replace the D1 session setting with structure | pre-allocated id, deferrable foreign key, binding before the post, one insert with the final schedule; test 23 | §4.7 |
| 8 | Document the status rules and test them | status table, failure mark, indeterminate result, partial success, reconciliation | §4.3, tests 6 and 16 |
| 9 | D2 per operation type; no reliance on `auth.role()` | create rule (never refused, reserves today) and move rule (refused, one code) stated per operation for every channel; the move rule applies to every role. The n8n-api create route was found not to reject a past instant, so the single create rule needs no channel exception | §4.5, test 19 |
| 10 | Timezone and DST | membership by local calendar value; coarse index range plus exact predicate; midnight-transition tests; empty string as NULL; names restricted to what `Intl` accepts; redistribution documented | §4.6, tests 20-22 |
| 11 | D5: separate enabling from deploying | `app_settings` switch read by the triggers; one PR per step (the enablement step is two small PRs); deployed versions verified before enabling; old-client tests; rollback starts by disabling | §4.10, §6, §7, §8 |
| 12 | Index, validity, EXPLAIN and lock load, revokes, `can_create_post`, admin screens | index equals the count predicate; validity assertion; `EXPLAIN (ANALYZE, BUFFERS)` and lock timing; revoke on every new function; `can_create_post` limited to the owner or the service role and closed to `anon`; admin screens use live reads | §4.7, §4.11 |

### 9.2 Final ruling (Sol 6.2, round 3: approved for implementation after these changes)

Thread suffixes are the MergePilot review threads the item answers.

| # | Item [threads] | Change | Section, tests |
|---|---|---|---|
| P1-1 | Request and reservation together [`_4OqJ`, `_4OqQ`] | The reservation is computed from the row after the pin and drop triggers. An active ordinary request reserves its pinned request time, on insert too and against a future schedule. A queued retry is identified by `retry_request_at`, written by the trusted RPC and pinned against the browser; while it is queued, changing or clearing the schedule or the request is refused for every role. | §4.2, §4.4 a-c; tests 35-39 |
| P1-2 | Admission and the publisher share the same targets [`_4Oq3`, `_4OqX`] | One claim RPC that accepts only an accepted request or a due schedule and returns the row; the publisher dispatches from that snapshot; TikTok is the intersection of resolved, admitted and active accounts, and an empty list is zero; applied to scheduler, review, retry, overrides and resume. The direct `process-post` entry is documented and restricted. A new destination of a retry is admitted separately before any send; original destinations stay retryable. | §3.3, §4.4 d-f, §4.8, §4.12 items 10-11; tests 40-47 |
| P1-3 | Split DDL, backfill and index [`_4Oqh`, `_4Oqn`] | Five ordered production steps: short schema transaction with `lock_timeout` and a staging rehearsal; resumable batches under the row lock with a version condition; `CREATE INDEX CONCURRENTLY`; an asserting verification migration; separate constraint validation. | §4.7, §6, §7 step 2; tests 48, 54 |
| P1-4 | Backfill by status and source [`_4Oqu`, `_4OrX`, `_4Org`] | Classification table: an ordinary request keeps the day it was accepted, a trusted retry keeps its original reservation, an unscheduled row with no request and no run evidence is parked. TikTok targets of settled and retry rows are recovered from row-linked evidence and frozen; unproven rows are `NULL`, inventoried, and block PR 3b until settled by an approved policy. | §4.7; tests 48-49, 53 |
| P1-5 | Reservation stable in both modes [`_4Oq-`] | Computation and field ownership are identical in every state; only refusals are switched. With the guard off a past move reserves the acceptance time. Enabling is an ordered, locked procedure with an audit, repeated on every re-enable. | §4.1, §4.10; tests 50-51 |
| P1-6 | Close the quota read path [`_1Ded`] | `can_create_post` is `SECURITY INVOKER`; the client branch needs a non-NULL `auth.uid()` equal to the argument; other users only through a helper granted to `service_role` alone. | §4.7; test 52 |
| P1-7 | Preflight is display only [`_4Orl`, `_1De8`] | The hint shows expected capacity and never blocks a submit; the refusal comes from the write. Supersedes the blocking web preflight. | §4.13 item 1; Vitest hint tests |
| P1-8 | Compatibility gate [`_4Orq`] | Four client/edge/database combinations with their own expectations; typed errors required from the updated edge in 3a and 3b; the publisher build verified before 3b; a rule is disabled before its handler or the publisher is rolled back. | §5 gate, §7, §8 |
| P1-9 | Time conversion before 3a [`_4Or7`, `_1DfB`] | One IANA conversion that keeps explicit offsets and defines repeated and non-existent local times; n8n and MCP tests; its own PR 0, prerequisite of 3a. Replaces the earlier plan to defer it as an issue. | §4.12 item 9, §6; conversion tests |
| P2/P3 | [`_4OrH`] due now, executed by the worker | Stated as policy and tested across midnight. | §4.5; test 55 |
| P2/P3 | [`_4OrQ`] MCP grace period | The stricter MCP rule is kept for now as a documented, tested exception. | §4.5; test 56 |
| P2/P3 | [`_4Or2`] down script | Inventory of every new object, ACL and constraint; down and restore rehearsed against the previous schema. | §8; test 57 |
| P2/P3 | [`_1DeR`] tzdata and ICU | Differences tested; UTC display separated from reservation membership. | §4.6; test 58 |
| P2/P3 | [`_4Oru`] customer identifier | Replaced by placeholders; the real record lives in the restricted operations log. | §7 step 7 |

## 10. MergePilot and Codex threads

### 10.1 Round 1

| Thread | Covered by |
|---|---|
| Retry inventory conflates web and agent transitions | §3.3 lists the paths separately; §4.4; tests 16-17 |
| Publish Now already moves the reservation into today | §3.2; §4.2; tests 12-15 |
| Bulk reschedule inverts the lock order | §4.5; races 33 |
| Publish Now refusals lack a client mapping (also the Codex P2 thread) | §4.12 item 3; §4.13 item 4 |
| Past-date validation depends on the create write sequence | §4.5 create rule; §4.7 single insert; test 19 |
| Enforcement and usage derive different dates; insert checks use a different instant | §4.2 |
| Partner exemption trusts transaction-wide state | §4.7 |
| Status-only reservation changes; browser-writable quota inputs | §4.4 |
| Clearing a schedule can request an unchecked publish | §4.2; test 13 |
| Reschedule without the quota lock row | §4.5 step 3 |
| Checker cannot skip unchanged scopes; skipping depends on schedule presence | §4.5 step 1; tests 8-9 |
| Row lock does not guarantee a fresh count | §4.5 steps 4-5 |
| Database-first rollout exposes 500s | §4.10; §6; §7 |
| Partner create refusal leaves the idempotency claim unsettled | §4.12 item 4 |
| Canvas preflight before its schedule is known | §4.13 item 2 |
| Timezone names the client cannot format; ambiguous midnight | §4.6 |
| Legacy wrapper readable for other users; missing revokes on the browser RPC | §4.7 |
| Concurrent index failure hidden by `IF NOT EXISTS` | §4.7 |
| Browser resets still overwrite post counters | §4.11 |
| Advisory reads issue final refusals | n8n preflight removed (§4.12); the web hint is display only (§4.13 item 1, final ruling P1-7) |
| Partner errors disclose another member's quota | §4.12 item 4 |
| Regression test never fills a day | tests 3-4 |
| Naive API timestamps reserve the wrong local date at month and year boundaries (`n8n-api/index.ts:1965-2014`) | Fixed in PR 0, a prerequisite of PR 3a (§4.12 item 9, final ruling P1-9) |

### 10.2 MergePilot threads on `6e1426e7` and `4a7ecbc6`

| Thread | Answer | Section, tests |
|---|---|---|
| `_4OqJ` Insert admission ignores active publish requests | rule 2 applies on insert | §4.2; test 35 |
| `_4OqQ` Retained retry requests invalidate the parked state | a queued retry cannot be moved or parked; its reservation never changes | §4.2, §4.4 b; test 38 |
| `_4OqX` Retry exemption masks newly added TikTok accounts | new destinations are admitted by `post_admit_retry_targets` and charged to the day of the retry | §4.8; test 44 |
| `_4Oqh` Concurrent index build precedes its required schema | the index is step 3, after the schema and the backfill | §4.7 |
| `_4Oqn` Transactional backfill holds the schema lock | the backfill is outside every migration, in batches | §4.7; test 48 |
| `_4Oqu` Completed TikTok usage is neither backfilled nor preserved | recovered from evidence, frozen, `NULL` when unproven | §4.7, §4.8; test 49 |
| `_4Oq3` Dispatch can expand beyond reserved TikTok accounts | the stored list is the dispatch allowlist | §4.8; test 42 |
| `_4Oq-` Inert mode does not preserve reservation invariants | identical computation in every state, plus the enabling audit | §4.10; test 50 |
| `_4OrH` Past-scheduled creates do not use immediate dispatch | due now, executed by the worker, charged to the admission day | §4.5; test 55 |
| `_4OrQ` MCP rejects reschedules within the grace period | documented, tested exception | §4.5; test 56 |
| `_4OrX` Backfill ignores outstanding immediate publish requests | classified by the request, overdue included | §4.7; test 48 |
| `_4Org` Backfill gives already parked posts a reservation | parked when there is no schedule, no request and no run evidence | §4.7; test 48 |
| `_4Orl` Blocking preflight lacks the proposed write inputs | the hint no longer blocks | §4.13 item 1 |
| `_4Orq` Old-client compatibility gate expects unmapped errors | the gate separates old tabs against the updated edge from old edge builds | §5 gate |
| `_4Oru` Plan records a production customer identifier | placeholders; restricted operations log | §7 step 7 |
| `_4Or2` Down migration leaves admission objects behind | four triggers, the constraint and every other object listed; rehearsal | §8; test 57 |
| `_4Or7` Naive timestamps can land in the wrong quota bucket | PR 0 | §4.12 item 9 |
| `_4VBD` Clearing a publish request leaves the wrong reservation | a standalone clear recomputes from what remains: future schedule (checked), no schedule (parked), past schedule (now); refused for a queued retry | §4.2; tests 37, 38 |
| `_4VBO` Processing claims do not fence target-only edits | dispatch uses the row the atomic claim returns; later edits are refused | §4.4 d-e; test 41 |
| `_4VBX` Queued web retries can unfreeze TikTok targets | the freeze covers the whole life of a queued retry, and edits in that window are refused | §4.8, §4.4 b; tests 38, 45 |
| `_4VBn` TikTok enablement does not require successful quota verification | PR 3b is gated on a recorded step 5 and on live `reservation` mode (its migration raises otherwise); a rollback of 3a disables the cap and restarts the gate | §6, §7 step 6, §8; test 53 |
| `_4VBt` Override cleanup requires a check the override prevents | step 5 runs on a test account without an override; the affected customer gets the override-wording check and a dry run with the override ignored | §7 step 7; test 59 |
| `_1Ded`, `_1De8`, `_1DfB`, `_1DeR` (round-1 threads reopened by the ruling) | P1-6, P1-7, P1-9 and the tzdata requirement | §9.2 |

## 11. Owner decisions and what is left open

There is no open question. Q1-Q4 and the three questions of the previous revision (OQ1-OQ3) are decided and recorded in §2 as decisions 1-12.

Two decisions remain Waleed's at the time they arise, by design, and neither blocks implementation: the audit list on the PR 3a card (§4.10), and the fallback policy for rows whose original TikTok targets cannot be proven, on the PR 3b card (§4.7). The recommended answer for the second is the conservative policy described there.

Not part of this work: the usage ledger (issue #652), and bringing `mcp_reschedule_post` in line with the five-minute tolerance (kept as the tested exception of §4.5).

## Appendix A: review items raised after the three-round cap (requirements for the implementation PRs)

MergePilot raised these on `4edefeff` after the three-round cap; the manager added them here; none was verified against code in the plan; the implementation PR for the phase named must verify each one and either satisfy it or rebut it with evidence.

Three rules apply to every item in this appendix.

1. **Precedence.** Where an item conflicts with an earlier section, an acceptance test or a test number of this plan, the item wins, unless the implementation PR rebuts that item with evidence in its description; a rebutted item changes nothing and the earlier section or test stays in force. When an item wins, the implementation PR amends the conflicting section or test in the same PR, and its description lists each plan section and test it changed and why.
2. **Gate before production.** The implementation PR must resolve or rebut each of its items, with evidence in the PR description, before it is deployed to production: before its migration or switch is applied, and, for a PR that has no migration, before its merge to `main`, because merging deploys edge functions and the frontend. The owner card for that PR lists every item with its status: satisfied, rebutted with evidence, or deferred to a named issue. The owner approves a PR only when no HIGH item is open. PR 3a and PR 3b also require every item assigned to PR 1 and PR 2 to be closed.
3. **Deferral.** Only a MEDIUM item may be deferred, and only to a named GitHub issue linked on the owner card. A deferred item counts as closed for the gate, and the owner approves each deferral on the card. A HIGH item cannot be deferred: it is satisfied or rebutted.

| Item | Severity | Implementation PR | Thread |
|---|---|---|---|
| **TikTok review rejects past-dated creates before admission.** Decision 12 promises past-dated creates are accepted on every channel, but the existing TikTok review submit RPC rejects them before inserting a post and the plan changes error mapping rather than this validator. | HIGH | PR 1, PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463394 |
| **Definer compute trigger cannot identify public writers.** The trusted-only exception for filling unproven TikTok targets is assigned to the `SECURITY DEFINER` compute trigger, where `current_user` is the function owner rather than the issuing role, and the invoker guard does not describe sanitizing this field for test 49. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463405 |
| **Non-object metadata clears queued retry targets.** Leaving non-object `metadata` alone does not preserve the old retry marker; a queued retry can retain `retry_request_at` while losing the account and platform payload the publisher needs, and the plan does not require the publisher to fail closed or test whole-document replacement. | HIGH | PR 1, PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463416 |
| **Scheduled TikTok claims do not verify review consent.** The plan checks review dispatch state only on the unscheduled branch, routes scheduled review posts through the generic due branch, and allows open-post edits to their schedule and targets rather than verifying the consented submission snapshot. | HIGH | PR 1, PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463424 |
| **Direct agent retries lack an explicit admission exemption.** Only the web retry RPC sets `retry_request_at`, while the agent claim moves the row directly from `failed` to `processing` with no queued marker or separate trusted discriminator for the statement admission trigger. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463435 |
| **Existing request helpers still trust legacy retry metadata.** The plan makes `retry_request_at` authoritative but leaves Publish Now and reschedule request-drop checks on the old metadata-based predicate, allowing a non-trusted retained marker to keep or preserve an earlier-day request. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463447 |
| **Backfill misses scheduled rows with null creation dates.** PR 1 installs a `NOT VALID` check on `created_at` (enforced on updates) before backfill, while the classification and preflight only cover rows where both dates are `NULL` rather than scheduled rows missing `created_at`. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463460 |
| **Verification migration needs an index the harness never builds.** The verification migration asserts that the concurrent index is valid, but the index build is in an operator-run manual script and the DB harness applies migrations before running SQL suites without a step between schema and verification. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463468 |
| **Backfill promotes untrusted retry metadata to trusted state.** Because both legacy `metadata` and `processing_started_at` were browser-writable, promoting that combination to `retry_request_at` during backfill can cause publisher and admission logic to treat unverified requests as trusted retries. | HIGH | PR 1, PR 3a | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463481 |
| **Backfill parks review posts that can still dispatch.** An immediate TikTok review submission can be `pending` with no schedule, request, or run evidence while its linked submission authorizes dispatch; backfill classifies it as parked while the review claim accepts it. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463492 |
| **Partial retry history can omit original TikTok destinations.** First-match recovery prioritizes surviving `platform_posts` rows over the queued retry marker, even though the retry RPC deletes failed rows; in a partial TikTok retry this can freeze an incomplete allowlist and drop the failed account. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463501 |
| **Cap cutover cannot settle queued unproven retries.** The blocking unproven-target inventory includes queued retries (`pending`/`scheduled`), but the only permitted settlement write excludes `pending`/`scheduled` rows and the PR 3b step asserts emptiness before applying the fallback. | HIGH | PR 1, PR 3b | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463512 |
| **Failed retry additions become permanent quota exemptions.** The retry helper treats any existing row in `post_tiktok_retry_additions` as an original destination exempt from re-checking, even after that attempt failed and released its addition, and test 47 encodes that behavior. | HIGH | PR 1 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463520 |
| **Cutover lock conflicts with row-first retry writers.** `SHARE ROW EXCLUSIVE` allows `ROW SHARE` (`SELECT FOR UPDATE`), so a retry or claim can hold a post row lock and block on `UPDATE` while the cutover audit waits on that row lock, causing a deadlock abort. | HIGH | PR 3a | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463529 |
| **Audit touches preserve the overdue reservations they must repair.** The enablement audit promises to repair suspect reservations with a touch, but rule 5 of the compute trigger preserves an unchanged overdue reservation (such as an unguarded reopened terminal row) unless a distinct repair path is used. | HIGH | PR 1, PR 3a | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463538 |
| **Agent retry refusal is dropped at the publisher boundary.** `process-post` calls `claim_post_action_processing` and returns a generic 409 on refusal, while `postActions.ts` treats upstream 429s as uncertain `pending` and retains the lease; a typed pre-dispatch refusal across the boundary is needed to surface `429 TIKTOK_DAILY_CAP_EXCEEDED` with quota detail. | HIGH | PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463545 |
| **Due claims can accept a stale schedule decision.** The due-schedule branch checks `scheduled_at` and status without matching request state, so an ordinary publish request accepted after sweep selection can be claimed by a stale due sweep bypassing request expectation and grace period. | MEDIUM | PR 1, PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463550 |
| **Publish Now can fail its own past-move check.** The unchanged `request_immediate_publish` RPC captures transaction `now()` before locking and writes it to `scheduled_at`; comparing against wall-clock time can trigger a past-move refusal, which `enqueue-post-publish` maps to `quota_exceeded` without a quota object. | MEDIUM | PR 1, PR 2 | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463559 |
| **Live cutover audit can stall all post writes.** The enabling procedure holds a writer-excluding lock across the audit and repairs; `lock_timeout` bounds lock acquisition rather than hold time, and staging rehearses the schema step rather than a production-scale audit. | MEDIUM | PR 3a | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463570 |
| **Deployment gate pins the wrong revision for parallel PRs.** PR 0 modifies `n8n-api/index.ts` and PR 2 does not depend on it, so if PR 0 lands after PR 2 the deployed `n8n-api/index.ts` will not match the PR 2 merge commit's SHA256. | MEDIUM | PR 3a, PR 3b | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463579 |
| **TikTok cutover asserts before settling the blocking inventory.** The PR 3b migration description raises if the unproven-target inventory is non-empty before applying the approved settlement policy, making the permitted migration-time settlement unreachable whenever a listed row exists. | MEDIUM | PR 3b | https://github.com/lolotam/POSTORA/pull/651#discussion_r4805463586 |

## Amendment log of PR 1

Appendix A Rule 1: where an item of Appendix A conflicts with an earlier
section, an acceptance test or a test number of this plan, the item wins. The
implementation PR amends the conflicting section or test in the same PR, and
this log lists every section and every test that PR 1 changed, with the reason
and the item that forced the change. Nothing else of this plan changed.

| Section or test | Change | Why | Item |
|---|---|---|---|
| Section 4.4 a | The pin of the key `metadata -> 'retry_request'` on an update no longer leaves a non-object document alone: when the new document is not an object, the whole old document is restored. A non-object document cannot carry the key without changing its type, and a queued retry must keep the account and platform payload the publisher needs. | The old sentence is the defect. | r4805463416 |
| Section 4.4 a | The settlement exception of `tiktok_reserved_account_ids` now also covers a row that is a queued retry, so the queued retries of the unproven-target inventory can be settled at the 3b cutover. A browser still cannot produce the transition, because the guard pins the column for a public write. | The old sentence leaves the queued retries un-settleable, so the cutover can never clear the inventory. | r4805463512 |
| Section 4.4 a, the guard | The guard pins `created_at` on an update for **every** role once the public guard is on, and `user_id` only for the browser roles, as section 4.4 b says. The compute trigger refills a missing creation date of a row the backfill has not reached yet, so a legacy row still leaves the write with a date. On an insert the creation date is filled with `COALESCE(NEW.created_at, now())` for every role, because the `NOT VALID` check of section 4.7 is enforced on every new row. The plan put the field ownership of the creation date inside the guard-on block; PR 1 is behaviour-neutral, so the update pin follows the guard. | PR 1 must change no customer-visible behaviour outside the three intended exceptions. | -- |
| Section 4.4 b, the refusals | The refusals are implemented in PR 1 and not switched on: `POST_TRANSITION_NOT_ALLOWED` (42501) and `POST_RETRY_PENDING` (23514) in the guard, `POST_SCHEDULE_IN_PAST` (23514) in the compute trigger. The trigger order is the one of section 4.2, with one correction: the legacy quota trigger fires BEFORE the guard, because Postgres orders same-kind triggers by name, and `trg_enforce_post_quota_on_insert` sorts before `trg_posts_a_guard_public_write`. The creation-date rule of today therefore keeps counting the creation date it was given, which is what makes PR 1 behaviour-neutral. | The plan's order does not hold against the names in the catalog. | -- |
| Section 4.5, the admission | The admission function has two branches, because the INSERT trigger has no OLD transition table. A row that leaves a terminal status counts as having counted before, on the strength of the status transition, so no marker is read and a browser cannot forge the exemption. | The plan asks for the explicit trusted discriminator of a direct agent retry. | r4805463435 |
| Section 4.7, the backfill evidence | The pre-migration marker is accepted as evidence only together with a **server-written** run record: a `platform_posts` row, or a linked review submission. `processing_started_at` is NOT evidence, because it was browser-writable, so the pair a naive rule would trust could have been written by the browser. | The old sentence trusts a browser-writable field. | r4805463481 |
| Section 4.7, the backfill coverage | The backfill fills the creation date of **every** row whose `created_at` is NULL, not only of the rows whose two dates are NULL, and the compute trigger writes it back, so a legacy row always leaves a write with a creation date. | The `NOT VALID` check is enforced on updates, so a scheduled row with a missing creation date would be refused. | r4805463460 |
| Section 4.7, the TikTok targets | The targets of a settled row, of a queued retry and of a review row are the **union** of every row-linked source (the surviving result rows, the review submission, the accounts of the marker), never the first match. | A first match freezes an incomplete allowlist and drops the failed account. | r4805463501 |
| Section 4.7, the review rows | A TikTok review post with a linked submission is not parked: the submission is a server-written record, so the row keeps its creation day. | A review post that can still dispatch must not be parked. | r4805463492 |
| Section 4.7, step 4, the verification | The verification is split. The assertions that hold right after the schema step stay the migration `20261209110000_post_quota_reservation_verify.sql`; the assertions that need the backfill and the index build move to the operator script `supabase/manual-sql/20261209124000_post_quota_verify.sql`. The harness runs the backfill, the index build, the validation and the verification in the production order, between the migrations and the suites, so the verification no longer depends on a concurrent index build that never ran inside the harness. | A migration is applied in the same batch as the schema step, so it cannot observe the backfill or the index. | r4805463468 |
| Section 4.7, the objects | The object list of the section gains the functions the implementation needs and the plan names only by role: `post_tiktok_daily_cap_setting`, `post_quota_next_local_midnight`, `post_quota_usage_creation_date`, `post_tiktok_daily_usage` and `post_repair_reservation` (the distinct repair path of the enabling audit). The retry predicate changes signature: `publish_request_is_retry(posts)` replaces the two-argument form, which is dropped. | The list of section 4.7 is not exhaustive, and the column-based predicate needs the row. | r4805463447, r4805463538 |
| Section 4.7, the access of the setting helpers | `anon` may execute `post_quota_mode()` and `post_public_guard_enabled()`. The guard is `SECURITY INVOKER` and runs as `anon` for an anonymous write, and it needs the flag. | The old access column listed `authenticated` and `service_role` only, and the guard could not read the flag. | -- |
| Section 4.8, the additions | An addition whose attempt **failed** is not an original destination: it was released with the failed post, so the same account is checked again when the post is retried. | A failed addition was a permanent exemption. | r4805463520 |
| Section 4.9, the contract | The refusals carry the prefixes and the SQLSTATEs of the section: `POST_TRANSITION_NOT_ALLOWED` 42501, `POST_RETRY_PENDING` 23514, `POST_SCHEDULE_IN_PAST` 23514, `POST_QUOTA_DAILY_EXCEEDED` and `POST_QUOTA_MONTHLY_EXCEEDED` 23514. The plan's `POST_RETRY_PENDING` refusal applies to every role while the row is a queued retry, and it is implemented in the guard. | The refusals of section 4.4 b are implemented in PR 1. | r4805463424 |
| Section 4.9, the review claim | A TikTok review post is claimed only when the dispatch state of its submission allows a dispatch and the row still matches the consented submission, on the due branch as well as on the unscheduled one. The dispatch state of an immediate review is `pending_dispatch` or `dispatching`, because the dispatch sets the second one before it calls the publisher, and a review whose `provider_publish_id` is set was already published and is not dispatchable again. | The plan checked the review consent on one branch only. | r4805463424 |
| Section 5, test 39, and `supabase/tests/publish_requests.sql` (R7b) | The fixture of R7b ages the attempt identity with the stamp, because the attempt identity is the column now. The marker alone no longer decides: the new assertion R7d proves that a marker on a classified row does not make it a queued retry. | The plan makes `retry_request_at` authoritative, so the old fixture, which aged only the stamp and the marker, no longer describes a queued retry. | r4805463447 |
| Section 5, test 48 | The classification accepts the marker only with server-written run evidence, and the backfill fills the creation date of every row whose `created_at` is NULL. | The evidence rule and the coverage above. | r4805463481, r4805463460 |
| Section 5, the suites | The suites are `post_quota_reservation.sql` and `post_quota_down.sql`, and the down-script rehearsal (test 57) is the second one. The races suite of test 33 is not in PR 1: it needs the publisher and the MCP paths of PR 2. | PR 1 carries the preparatory SQL and its suites. | -- |
| Section 4.4 b, the review submission | The review submission is replaced by the baseline function of `20261002150000_tiktok_review_lifecycle.sql` with exactly one change: the schedule validation reads the mode in force. In reservation mode a review that was consented for a time in the past is a legitimate write, because a scheduled review is a reservation of a publish time and the consent exists; in creation_date mode the baseline rule stands unchanged, so the lifecycle suite of today stays exactly as green as it was. | Decision 12 promises that a past-dated create is accepted on every channel, and the baseline validator refused it before the post was even written. | r4805463394 |
| Section 4.7, the browser writes of `platform_posts` | A browser may read its own `platform_posts` and delete its own rows, but it may not write them: PR 1 drops the two write policies and revokes `INSERT` and `UPDATE` from `anon` and `authenticated`. A row of `platform_posts` is the record of a publication, so a forged row would let a caller claim a publication it never made, and a rewritten row would hide one it did. The publisher writes these rows with its own role. The legacy target recovery is sanitised at the same time: a foreign or non-TikTok account can never enter `tiktok_reserved_account_ids`, and a malformed id in a legacy marker is dropped instead of aborting the classification. | A browser-writable result table lets a caller forge a publication, and an unsanitised legacy marker lets a foreign account pollute the allowlist. | r4805463481, r4805463501 |
| Section 4.7, the `DELETE` residual of `platform_posts` | The `DELETE` right of a browser on `platform_posts` stays until the cutover of PR 3b; it is a residual, and it is closed there. | The lockdown of PR 1 is about forged publications, and a deletion cannot forge one. | r4805463481 |
| Section 4.9, the review claim | The due-schedule claim of a strict write refuses a row that carries a publish request, with `request_mismatch`. The request path and the due path disagree about the time, so a sweep that selected the row before the request was accepted would claim a row the request owns. A row that has already settled, or that is being published, is refused with `not_claimable` and not with `request_mismatch`: it is gone from the set of claimable rows, whatever request the caller expected. | The due branch checked the schedule and the status without matching the request state. | r4805463550 |
| Section 4.4 b, the past-move check | Rebuttal with evidence: `request_immediate_publish` and `posts_compute_reservation` both read the **transaction** timestamp `now()`, never the wall clock. The stamp of a request and the check of the compute trigger are taken in the same transaction and therefore agree exactly, so a wait on a row lock can never make a request look like a past move and can never raise `POST_SCHEDULE_IN_PAST`. The item reads the two as if they used the wall clock. | The lock wait cannot move the transaction timestamp. | r4805463559 |
| Section 4.4 a, the guard | The guard pins `reservation_at` and `reservation_rule_version` as well (NULL on insert, the old value on update), so a browser never names the day of a row and never marks a row as a row the backfill has not reached. The compute trigger still overwrites both for every role, so the pin changes nothing that the compute trigger decides. | The day of a row and the version of the rule that gave it are server-owned, and the guard is the only place that can tell a browser write from a server write. | -- |
| Section 4.4 b, the refusals | A browser may not name the instant of a review request: a review row may not be created with a `publish_requested_at`, and the `publish_requested_at` of a review row may not be changed. Both are refused with `POST_TRANSITION_NOT_ALLOWED` (42501), like the other browser refusals. | A forged review request is a request the publisher never consented to. | -- |
## Amendment log of PR 2

PR 2 is the layer that publishes through the claim of section 4.5, that shows the
capacity of a day in the browser, and that answers every refusal with a typed
code. It carries **no SQL**: `supabase/migrations/` is untouched, because the
schema of the reservation is the schema of PR 1 and the rollout of section 7
keeps the mode at `creation_date` with the guard off.

### What PR 2 changed against the plan

| The plan says | PR 2 does | Why |
| --- | --- | --- |
| `claim_post_processing(p_post_id, p_expected_scheduled_at, p_expected_immediate, p_expected_publish_requested_at)` (section 4.4 d, §4.5) | The call is `claim_post_processing(p_post_id, p_expected_scheduled_at, p_expect_unscheduled, p_expected_publish_requested_at)` | The third parameter of the RPC of PR 1 is the boolean `p_expect_unscheduled`. The migration is the contract, and the plan text named the parameter after the idea rather than after the signature. The name is the one the database answers to. |
| The claim returns the row of the post | The claim returns the whole snapshot: `user_id`, `platforms`, `metadata`, `scheduled_at`, `publish_requested_at`, `retry_request_at`, `processing_started_at`, `reservation_at`, `tiktok_reserved_account_ids`, `tiktok_allowlist_enforced` | The publisher must decide its destinations from the claim and not from a second read of the row, or a row that changed between the claim and the read would publish to destinations the claim never reserved. |
| A call with no expectation is refused, and a settled row goes through `claim_post_action_processing` only (section 4.4 d) | The claim of PR 1 refuses a row that is not open: a row that is being published and a row that has settled are `not_claimable`, in every mode. The publisher therefore refuses a second concurrent publish of the same post at the claim, with a typed 409 and a `claim_declined` log row, and a post that has failed is published again only through the action claim of the agent route | The RPC of PR 1 is the contract, and it is stricter than the PostgREST claim of `origin/main`, which had no status guard for the callers that hold no expectation. The behaviour was measured in the harness database: an open row with no expectation is claimed, a row in `processing` and a row in `failed` are refused with `not_claimable`. | -- |
| The browser asks `can_create_post` before it writes (section 4.13) | The browser asks `post_quota_status` and shows the answer as a **notice**. `canCreatePost` never refuses any more (only "not signed in"), and no caller may return on its verdict | The browser counted the creation date; the limit is counted on the publish day in the zone of the account. A browser that counts answers a different question from the one the server answers. The insert is the only authority. |
| The preflight of the canvas and the bulk scheduler | The same: the insert is the authority, and the refusal of the insert is parsed and shown | The same reason. The canvas keeps the call of `canCreatePost` as the LIVENESS gate of the attempt (its timeout is what keeps an attempt reconcilable, see the tests of #705), and not as a quota verdict. |
| The quota message of the refusal is one key per bucket (section 4.14) | The keys are `postQuotaDaily`, `postQuotaDailyOverride`, `postQuotaDailyBulk`, `postQuotaMonthly`, `postQuotaMonthlyOverride`, `tiktokDailyCap`, `postQuotaNoTimezone`, `postScheduleInPast`, `postTransitionNotAllowed`, `postRetryPending`, `postQuotaHintFull`, and `toast.postQuotaReached` stays the fallback | The list of section 4.14 is the list of PR 2. The keys carry their namespace (`post:key`), because the quota is talked about from pages whose own namespace is something else, and a qualified key resolves in the bundle that owns the copy wherever it is read from. The English copy lives in `src/features/post-quota/ui/postQuotaCopy.ts`, so the key has one English default and one Arabic bundle entry. |
| The message of the partner API is generic | It stays generic: no plan name, no count, no zone and no `@handle` reach a holder of an API key. The typed code and the quota object are for the surfaces that own the account (the web, the MCP, the edge) | A key of the partner API belongs to the owner of the account, and the owner knows the plan. The holder of the key does not. |
| "Due now, executed by the worker" is documented (test 55) | It is documented in `src/pages/Documentation.tsx` and in the API docs, and the rule that decides it lives in `supabase/functions/_shared/publishSchedule.ts` | A create with a time keeps its schedule, even when the time has come: the database reserves the admission day and the sweep publishes it. Only a create with no time is due now, and only a create that is due now starts a publish from the create call. The module is pure, so the rule of midnight is a test and not a hope. |
| The stricter MCP rule stays a tested, documented exception (test 56) | It stays: `mcp_reschedule_post` answers `in_past` with `SCHEDULED_AT_IN_PAST` (400) for an instant that has come, and the tolerant routes accept an instant that is only five minutes late. The tolerance is `MCP_PAST_TOLERANCE_MS` of the shared publish schedule, and the edge boundary is tested in `postActions.test.ts` | The exception is a rule of a surface, not of the database: the database reserves now inside the five minutes, and the MCP route refuses it. |
| The web shows the capacity next to the date picker (section 4.13) | `useQuotas(publishAt, excludePostId)` reads `post_quota_status` and the composer shows the notice next to the date picker; the bulk scheduler shows the notice of the day it would fill | The notice is a notice: the submit is never disabled by it, and the wording says so ("You can still submit; the server decides"). |

### The requirements carried into PR 2 (section 6)

- Test 55 (a past-dated create across midnight) is closed by
  `supabase/functions/_shared/publishSchedule.ts` and its suite, and by the
  documentation of "due now, executed by the worker". The admission day is the
  day of the database, and PR 2 does not touch it.
- Test 56 (the stricter MCP rule) is closed by the refusal of
  `mcp_reschedule_post` in `postActions.ts` and by the tolerance of the shared
  publish schedule.
- Test 58 (the UTC display apart from the reservation membership) is closed by
  `src/features/post-quota/ui/postQuotaMessage.ts`: a zone the runtime rejects
  falls back to UTC **and says so**, and the day is shown as the database
  returned it.
- The E2E of the notice is `e2e/post-quota-hint.spec.ts` (section 33 of
  ARCHITECTURE.md): a full day leaves the submit enabled, and a refusal of the
  write is shown with the numbers of the server.

### The finding of PR 2: the reservation mode over-admits under concurrency

The races suite of test 33 is `supabase/tests/post_quota_reservation_races.sql`,
and it is registered in `scripts/db-harness.sh`. It runs the race over two
sessions of `dblink`: one writer takes the lock of the quota row of the user and
holds it, and the second writer of the same day waits for it.

- Under the **creation-date rule** (the mode the deployment runs in) the waiter
  is always refused with `POST_QUOTA_DAILY_EXCEEDED`. The case is asserted.
- Under the **reservation rule** (the rule of the plan) the waiter is admitted in
  a part of the runs: measured over fifteen runs of the race, the day held two
  posts of a limit of one in a part of them. The case therefore **measures and
  reports** instead of asserting, because a part is not a promise.

The cause is in the SQL of PR 1, not in PR 2: the admission counts the day
through `public.post_quota_usage()`, and that function is `STABLE`. A `STABLE`
function reads the snapshot of its calling query, and the calling query of a
waiter is the write that started before the competing transaction committed. The
waiter therefore counts the day as it was before the lock was granted.

**The TikTok daily cap of §4.8 has the same defect, on the same cause.** The cap
counts the day of one connected account through
`public.post_tiktok_daily_usage()`, and that function is `STABLE` as well, so a
waiter that blocked for the quota lock counts the day of the account as it was
before the competing transaction committed. The races suite therefore carries a
case of its own for the cap, with the cap enabled and its limit at one, and the
plan scopes of its user unlimited so that the cap of the account is the only
limit that can refuse. It measures and reports, like the case of the plan
scope, because the same part-of-the-runs behaviour cannot be asserted.

**PR 1.1 carries the fix, and it carries all of it.** The decision is not to
change the count of the admission but to change the volatility of the two
functions it reads through, and to re-read the inputs of the rule after the
lock is held:

- `public.post_quota_usage` becomes `VOLATILE`, so a waiter counts the day
  with a fresh snapshot instead of the snapshot of its calling query.
- `public.post_tiktok_daily_usage` becomes `VOLATILE` as well (NF-001), so the
  cap of §4.8 counts the day of the account the same fresh way.
- `public.post_quota_mode()`, `public.post_tiktok_daily_cap_setting()`,
  `public.post_quota_timezone()`, `public.effective_user_quotas()` and the
  check `public.has_role(..., 'admin')` are re-read **after** the quota lock
  is acquired (NF-003), so the rule that refuses the post is the rule that is
  in force at the moment the post is admitted, and not the one that was in
  force when the statement began.
- The reservation case and the TikTok-cap case of
  `supabase/tests/post_quota_reservation_races.sql` are then upgraded from the
  diagnostic measurement to strict `ASSERT`s, and PR 1.1 is merged **before**
  `PR 3a` and `PR 3b`, which are the pieces that turn the reservation mode on.

**The consequence for the rollout:** the reservation mode must stay OFF until
the admission counts the day with a fresh snapshot. The fix is a change of the
schema of PR 1 (the count of the admission, or the volatility of
`post_quota_usage`), and PR 2 carries no SQL by contract, so the fix is NOT in
this PR. Until it is, the creation-date rule of PR 0 is the rule that runs, and
it is proven by the suite. PR 2 publishes under the rule that runs, and it never
counts a limit of its own.

### The claim of the database is the claim of the publisher

PR 2 replaces the PostgREST claim of `origin/main` with the RPC of PR 1, and
the RPC is stricter than the update it replaces. The status gate of
`claim_post_processing` holds in every mode: a row that is `processing` or
that has settled is refused with `not_claimable`, and only a row that is
`pending` or `scheduled` is claimable. The claim of `origin/main` had no such
guard for the callers that hold no expectation, so a second run of the same
post used to be able to take the row over.

The behaviour was measured, not read: in the harness database an open row with
no expectation is claimed, and the same row in `processing` and in `failed` are
refused with `not_claimable`, even with an accepted publish request.

Two consequences follow, and both are inside the plan:

1. **A second concurrent publish of the same post is refused at the claim**
   (409, with a `claim_declined` log row), instead of racing the first run for
   the image checkpoint. The publisher therefore never publishes the same post
   twice, and the refusal is typed instead of the 500 the old claim answered
   with. The checkpoint fence of the database stays, and it keeps its own
   coverage: a checkpoint of an attempt that no longer holds the claim of the
   row is still refused, and the suite proves it.
2. **A post that has failed is published again only through the agent route**,
   which holds the lease of the post and asks the database through
   `claim_post_action_processing`. That is the route the plan names for a
   terminal row, and the fixture of the publisher now drives it, with the lease
   and the durable admissibility of every destination.

The callers of the publisher in production are unaffected: the sweep, the
immediate request, the n8n-api create and the TikTok review dispatch all claim
a row that is open, and they all pass the expectation of their branch.

The fixtures of the publisher follow the database. The suite that owns the
notification path answers the claim with the stamp of the attempt and covers
the enrollment and the fan-out with it. The suites that own a media or a
provider answer the claim without that stamp, because the notification
recovery of a publish is not what they are about; the claim they assert is the
one the database has: a row that is open is claimed, a row that is not is
refused.

### The rest of the amendments

- The `can_create_post` preflight is gone from the n8n-api create route, and
  the "Free plans" text with it. The insert is the single authority, and the
  immediate create is stamped with `publish_requested_at` so that the sweep can
  pick the post up if the asynchronous invocation is dropped.
- The refusal of a quota is one code per cause: `POST_QUOTA_DAILY_EXCEEDED`,
  `POST_QUOTA_MONTHLY_EXCEEDED`, `TIKTOK_DAILY_CAP_EXCEEDED`,
  `POST_SCHEDULE_IN_PAST`, `POST_RETRY_PENDING` and
  `POST_TRANSITION_NOT_ALLOWED`. The shared parsers read the code out of the
  sentence of the database, and they read a sentence that IS the code as well.
- The web writes `user_quotas` no more: the browser does not count posts, so it
  does not reset the counters of the day and does not increment them. The
  reset of the media quota is untouched.

## Amendment log of PR 1.1

PR 1.1 is the fix the finding of PR 2 named: the admission of §4.5 and the
TikTok cap of §4.8 must count the day with a snapshot that is fresh once the
quota lock is granted, and the rule that refuses a post must be the rule that
is in force at the moment the post is admitted. It carries SQL and nothing
else: one migration,
`supabase/migrations/20261219185000_post_quota_reservation_races_731.sql`,
which replaces the bodies of five functions of PR 1 and changes no table, no
grant, no owner, no security attribute and no search path. It sorts after
`20261216170000_tiktok_receipt_revalidation.sql` and takes the online slot of
minute 50 UTC. PR 3a and PR 3b stay on hold until it is merged, and no edge
function changed, so nothing is redeployed with it.

### What PR 1.1 changed against the plan

| The plan says | PR 1.1 does | Why |
| --- | --- | --- |
| The fix is "the count of the admission, or the volatility of `post_quota_usage`" (the finding of PR 2) | It takes the volatility route, for both counters: `public.post_quota_usage` and `public.post_tiktok_daily_usage` become `VOLATILE` | A `STABLE` function reads the snapshot of its calling query, and the calling query of a waiter is the write that began before the competing transaction committed. The count is unchanged; the snapshot it reads is not. |
| §4.6: the zone of the profile is read through `public.post_quota_timezone()` | Both counters read it with `SELECT ... INTO`, and `public.post_quota_next_local_midnight` keeps its `STABLE` volatility | The two counters are now `VOLATILE` and must read the zone in their own statement; the midnight helper reads no table and no row, so its volatility is not a snapshot problem. |
| §4.5: the admission takes the lock of the quota row | The lock is taken through a loop of at most three attempts (`INSERT ... ON CONFLICT DO NOTHING`, then `PERFORM ... FOR UPDATE`, `v_locked := FOUND`, `EXIT WHEN v_locked`), and when no attempt finds a row to lock the function raises `POST_QUOTA_LOCK_UNAVAILABLE` with SQLSTATE `40001` | The loop proves the row is really held: an insert that lost to a concurrent insert leaves nothing for the select to lock. A caller gets a typed, retryable refusal instead of a silent admission. |
| §4.5: the inputs of the rule are re-read after the lock (NF-003) | The mode, the cap, the zone and the admin check are re-read in **one** statement after the lock, and an insert that has skipped the creation-date check must not commit unchecked if the mode changes during the wait | A rule read in four statements can be a rule that changed between two of them; one statement cannot. |
| §4.5: the bucket of the day is computed once | The prefilter that decides whether to take the lock is **timezone-independent** and reads no setting: it may over-lock, it may never under-lock, and the authoritative bucket is computed once, after the lock | A prefilter that reads the zone or a setting can decide not to lock on a value that is stale by the time the lock is granted. |
| §4.5: an admitted write bumps `updated_at` of the quota row | Only **enforced growth** writes the quota row: a bucket that grows, or a statement the TikTok cap enforces. A statement that grows nothing takes the lock and writes nothing | Acquiring a row lock and writing the row are two different things, and a neutral edit must not reset the counters of the day. |
| §4.8: the retry path counts its additions | `public.post_admit_retry_targets` locks on a **superset** of the candidate set (the timezone-dependent exemption is dropped from the prefilter), and only when the mode is `reservation` and the candidate set is not empty. The authoritative addition set is computed once after the lock, and the enforced block needs `mode = reservation`, the cap enabled and a non-empty addition set | The same stale-prefilter defect, on the same cause: the exemption that depends on the zone is exactly the value that can change while the waiter is blocked. |
| §4.4 d: the claim refuses a caller whose expectation does not match | The non-strict fallback now applies only to a caller that passes **no** expectation at all (`p_expected_scheduled_at IS NULL`, `p_expected_publish_requested_at IS NULL`, `NOT p_expect_unscheduled`). A caller that passes a schedule, a request stamp or an explicit "unscheduled" is refused in SQL, atomically, and the row is never moved to `processing` | The fallback exists for the legacy caller of `origin/main`. A caller that holds an expectation and is refused in the Edge layer after a read is a caller that raced the row it selected. |
| §4.4 d: the branches of the claim | The request stamp takes precedence over the schedule and over the immediate-review branch, including the mixed case of a stale stamp with a matching schedule | The database must answer what `snapshotMatchesExpectation` of `supabase/functions/_shared/postProcessingClaim.ts` answers, or the Edge and the database disagree about the same row. |
| §4.4 d: the settings of the claim | The settings are read **after** the `not_found` exit, and `tiktok_allowlist_enforced` is computed from the post-lock values | A `SELECT INTO` always returns a row, so reading it between the row lookup and the `NOT FOUND` test would erase `FOUND`, and a missing post would carry a `strict_guard` that belongs to no row. |
| Section 5, test 33: the reservation and TikTok-cap cases "measure and report" | Both are strict `ASSERT`s, and the waiter proves the actual blocker with `pg_blocking_pids`. The suite adds B5 (the daily limit falls while the waiter is blocked), D5 (the TikTok cap falls while it is blocked), E (the cap is switched off while a retry waits, and the retry is accepted), E5 (enabling a cap of one on a full day refuses the retry and logs the refusal) and F (the profile zone moves from UTC to `Asia/Kuwait` while the waiter is blocked) | A measurement is not a promise. The new cases are the ones a fresh-snapshot count cannot pass by accident: they change the rule while the waiter holds nothing. |
| Section 5: the suites of PR 1 | `supabase/tests/post_quota_reservation.sql` gains block R: the catalog (volatility, owner, definer security, search path, effective privileges), the statements that must neither lock nor write the quota row (caption edit, pure release, original retry, backfill row), the non-strict claim, refusal of reassignment into a full day (R38–R42) and refusal on lock exhaustion for admission, retry and multi-owner writes (R43–R56) | The races prove the timing; the unit suite proves what a race cannot: the catalog and the neutral edits. |

### What PR 1.1 did not change

- NF-004 stands: the `creation_date` hint, the advisory path and the allowlist
  semantics are untouched, and the `creation_date` mode stays lock-free and
  refusal-free.
- No owner, grant, signature or API surface changed. The catalog of the five
  functions is identical to the one PR 1 left, apart from the volatility of the
  two counters, and block R asserts it.
- Reserve the PR 1 down script for full removal under §8. For a PR 1.1-only rollback, follow the [function restoration procedure](2026-12-19-post-quota-races-731.md#rollout-and-rollback).
