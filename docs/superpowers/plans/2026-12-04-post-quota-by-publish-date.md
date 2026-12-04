# Post quotas counted by publish date, and a TikTok daily cap — implementation plan

- **Date:** 2026-12-04 (reworked the same day after debate round 1)
- **Tier:** HEAVY (owner card, 2026-12-04). Contains migrations, so every PR with a migration merges only on Waleed's card.
- **Status:** plan only. No production code, no migration applied, nothing deployed. Debate round 1 (Sol 6.2) returned REWORK; this revision answers every item (§9) and the MergePilot round-1 threads (§10).
- **Required reading for the implementer:** `ARCHITECTURE.md` (§3, §4, §10, §11, §16, §23, §24, §28, §33, §35, §36, §38, §40, §41), `CLAUDE.md` (delivery tiers), `docs/specs/2026-08-23-unified-plan-quotas.md`, `supabase/tests/README.md`, `docs/runbooks/deploy-edge-function.md`.
- **References.** File and line references were read on the PR branch (`a6e93fb8`, based on `main` `56109d4c`). The ones marked † were carried over from round 1 and were not re-opened in this rework; the implementer re-verifies them first, because `main` moves.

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
| TikTok review | RPC in `20261002150000_tiktok_review_lifecycle.sql:526-538` | inserts with the real `scheduled_at` and `selected_account_ids = [the draft's account]` |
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

Callers that start `process-post`: `enqueue-post-publish`, `n8n-api` (the row it just created, and the retry action), `process-scheduled-posts`, `reconcile-deferred-publishes`, `tiktok-review/dispatch.ts`. None was found that publishes an existing `pending` row which has neither a due schedule nor a publish request; the parked-row decision of §4.3 depends on that, so the implementer confirms it for each caller.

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

1. The database is the only authority (ARCHITECTURE §38). Preflight reads are hints; the write decides.
2. **The reservation is a stored, server-owned fact**, not an expression over columns the browser can write. Two new columns on `posts`, written only by a trigger: `reservation_at` and `tiktok_reserved_account_ids`. Checking and counting read the same stored value, so an accepted write always consumes capacity in the bucket it was checked against.
3. **Trust comes from the executing database role**, not from a session setting and not from `metadata`. A direct PostgREST write runs as `authenticated`; the retry and claim RPCs are `SECURITY DEFINER` and run as their owner; edge functions run as `service_role`.
4. **Deploying is not enabling.** The new objects are deployed inert. Enforcement is switched on later by a setting, and switching it off is the first rollback step (§4.10).
5. A slot is freed by predicate: a row counts while `reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed'`. No ledger (issue #652 covers that).
6. The message prefixes `POST_QUOTA_DAILY_EXCEEDED`, `POST_QUOTA_MONTHLY_EXCEEDED` and `POST_QUOTA_DENIED` are kept, with SQLSTATE `23514`.

### 4.2 The reservation instant

`posts.reservation_at timestamptz` is the instant at which the row holds a slot. `NULL` means the row holds none (it is parked). The term replaces "publish instant" everywhere.

`posts_compute_reservation()` is a `BEFORE INSERT OR UPDATE ... FOR EACH ROW` trigger function with no column list, so a value sent by a client is always overwritten. It takes no lock and counts nothing.

| Event | `reservation_at` becomes |
|---|---|
| INSERT, `scheduled_at` NULL | `now()` |
| INSERT, `scheduled_at` in the future | `scheduled_at` |
| INSERT, `scheduled_at` in the past | `now()`. **Normalising a new insert**: the post publishes at once, so it counts today. A create is never refused for being in the past (§4.5). |
| UPDATE that leaves `scheduled_at`, `publish_requested_at` and `status` as they were | unchanged |
| UPDATE, `scheduled_at` changed to a future instant | the new `scheduled_at` |
| UPDATE, `scheduled_at` changed to a past instant, no publish request in the same write | **refused** `POST_SCHEDULE_IN_PAST` when older than `now() - 5 minutes`; inside that tolerance, `now()`. **Moving an existing reservation** is a different rule from normalising an insert (§4.5). |
| UPDATE, a new publish request on a `pending`/`scheduled` row (`publish_requested_at` set or changed), whatever happens to `scheduled_at` | `now()`. This covers `request_immediate_publish` (both columns move to `now()`), the composer edit that clears the schedule and requests a publish, and a browser stamp on a future-scheduled row. |
| UPDATE, `scheduled_at` cleared with no publish request (partner unschedule) | `NULL`: the row is parked and releases its slot |
| UPDATE, the row leaves `failed` or `completed` (a retry) | unchanged: the post goes back to the day it was reserved for |
| Any other UPDATE | unchanged |

**Precedence, first match wins.** (1) The old status is `failed` or `completed`: unchanged, whatever else the write stamps. `request_post_retry` leaves a terminal status and stamps a request in one write, and it must match this rule, not the publish-request rule. (2) A new publish request, which means `NEW.publish_requested_at` is non-null and distinct from the old value; a request that `trg_posts_drop_request_on_reschedule` set to NULL is not a new request. (3) A change of `scheduled_at`. (4) Unchanged. Rules 2 and 3 apply only while the old status is `pending` or `scheduled`; a row that is `processing` or terminal never moves its reservation.

Because the compute trigger must see the final `publish_requested_at`, it is named to fire after `trg_posts_drop_request_on_reschedule` and `trg_posts_pin_publish_requested_at` (Postgres fires same-kind triggers in name order). The harness asserts the order.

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
- **Parked rows.** Recommended and adopted: an explicit unschedule **releases** the reservation. A parked row cannot publish, and every way out of the parked state (schedule it, or request a publish) gains a reservation with a full check. The alternative, counting it on its creation day, would have to refuse an unschedule when the creation day is full, which makes no sense to a customer. One asymmetry is accepted: a partner post created without a schedule is indistinguishable at insert time from an immediate n8n post, so it reserves its creation day like every other insert, as it does today.

### 4.4 Trust boundary: what a public write may do

`posts_guard_public_write()` is a `BEFORE INSERT OR UPDATE ... FOR EACH ROW` trigger function, **`SECURITY INVOKER`**, so `current_user` is the role that issued the statement. It uses only built-ins and `post_quota_mode()` (§4.10). It fires before the compute trigger. When `current_user IN ('authenticated', 'anon')`:

- **INSERT:** `created_at := now()`. `status` must be NULL, `pending` or `scheduled`.
- **UPDATE:** `created_at` and `user_id` keep their old values. `status` may change only between `pending` and `scheduled`. `scheduled_at` and `publish_requested_at` may change only while the old status is `pending` or `scheduled`.
- Anything else is refused with `POST_TRANSITION_NOT_ALLOWED` (SQLSTATE `42501`).

Every shipped browser path stays inside these rules: the inventory in §3.1-§3.2 shows the browser only inserts `pending`/`scheduled` rows and only edits rows opened from the Scheduled page. For every other role, an insert keeps `COALESCE(NEW.created_at, now())` and an update keeps the old `created_at`; the reservation no longer depends on `created_at` at all.

**How the retry exemption is bound.** A row can leave `failed` only through a role other than `authenticated`/`anon`. The paths read in this rework are `request_post_retry` and `request_post_retry_with_media` (web retry, reached through `enqueue-post-publish/index.ts:66-73`) and `claim_post_action_processing` (n8n and MCP); the settlement and recovery functions listed in §3.3 are the remaining candidates and are classified by the implementer. The rule does not depend on that list being complete: whatever the path, it is a definer function or the service role, never the browser. The admission check (§4.5) treats "old status `failed`, new status counted, reservation unchanged" as exempt. Nothing in that rule reads `metadata.retry_request`, which the owner can write. The Story retry RPC does not write the `posts` row, so it needs no exemption and gets a test that proves it adds no reservation.

`publish_requested_at` is protected in three layers: the existing pin trigger, the guard above (no change on a row that is not `pending`/`scheduled`), and the compute rule that turns any new request into a reservation for today.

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

**Invariant for future code:** a transaction that has already added a checked reservation for a user must not update a pre-existing `posts` row of that user afterwards. Today no path does: PostgREST writes are one statement, and `partner_create_post` becomes a single insert (§4.7).

**Admin and unlimited.** `has_role(..., 'admin')` and a limit of `-1` skip the plan scopes only. They do not skip the TikTok cap.

**Create and move rules (per operation type).**
- *Create*, all channels: the database never refuses a create for a past `scheduled_at`; it reserves today and checks today. This is one rule for the web, n8n-api, MCP, the partner API, the TikTok review RPC and the AI admin tool. The debate note said n8n and MCP reject a past instant on create; in this tree the n8n-api create route does not (`n8n-api/index.ts:1961-2047` converts the timezone and inserts), only the reschedule route does, and the partner parser checks the format only. No channel therefore needs a new refusal on create (see owner question OQ3).
- *Move*, all channels, web and API alike: an existing `pending`/`scheduled` row cannot be moved to an instant more than five minutes in the past. The refusal is `POST_SCHEDULE_IN_PAST` (SQLSTATE `23514`) from the compute trigger, for every role; it does not depend on `auth.role()`. `mcp_reschedule_post` already answers `in_past` before writing. The Calendar drag and the partner schedule route gain the refusal and its mapping (§4.12, §4.13).

### 4.6 Counting and timezone

- **Timezone of a user:** `post_quota_timezone(p_user_id)`. An empty string is treated as NULL. The value is accepted only when it is a name in `pg_timezone_names` of the form `Area/Location` (or exactly `UTC`), which excludes the abbreviations and POSIX strings that Postgres accepts and `Intl.DateTimeFormat` does not. Anything else falls back to `UTC` and is reported as `timezone_source: "default"`. The function never raises. The client formatter still wraps `Intl` in a fallback to UTC.
- **Membership is by local calendar value.** A row belongs to day `D` when `(reservation_at AT TIME ZONE tz)::date = D`, and to month `M` when `date_trunc('month', reservation_at AT TIME ZONE tz) = M`. No bound is ever converted from local midnight, so a skipped or repeated midnight cannot put a post outside its own day.
- **Index use.** The count first narrows by a coarse instant range that no timezone can exceed (`D 00:00 UTC − 15 hours` to `D+1 00:00 UTC + 15 hours`; the same with the month's first and last day), then applies the exact predicate above to the few rows left.
- **`resets_at`** (display only) is the first instant whose local date is after the bucket, found from Postgres's conversion of the next local midnight and corrected by stepping back while the earlier instant still belongs to the next day.
- **Changing the timezone redistributes reservations.** `TimezoneSection.tsx:33-36` lets the customer change or clear the zone at any time. Reservations are stored as instants, so their local day and month shift at once. Nothing is re-checked; a bucket can end up over its limit and then only blocks additions. Documented in the Settings help text.
- The per-request `timezone` field of the API converts naive timestamps and is not used for quota, or a caller could choose its day boundary per request.

### 4.7 SQL objects

All functions: `SET search_path = public, pg_temp`, no dynamic SQL. **Every** new function gets `REVOKE ALL ... FROM PUBLIC, anon, authenticated` before any grant.

| Object | Kind | Access |
|---|---|---|
| `posts.reservation_at timestamptz`, `posts.tiktok_reserved_account_ids uuid[]` | columns, written only by the compute trigger | — |
| `post_quota_mode()` | STABLE, DEFINER; returns `'creation_date'` or `'reservation'` from `app_settings` | `authenticated`, `service_role` (it returns one word; the INVOKER guard needs it) |
| `post_quota_timezone(uuid)` | STABLE, DEFINER | `service_role` |
| `post_tiktok_targets(uuid, text[], jsonb)` | STABLE, DEFINER; the resolution of §4.8 | `service_role` |
| `post_quota_usage(uuid, date, text)` | STABLE, DEFINER; the one place the counting predicate is written, returns day and month usage for a local date | `service_role` |
| `post_quota_check(uuid, timestamptz, uuid)` | STABLE, DEFINER; read-only advisory answer in the contract of §4.9; honours the mode | `service_role` |
| `post_quota_status(timestamptz, uuid)` | DEFINER; browser entry point, `auth.uid()` only, raises when NULL; the excluded post must belong to the caller | `authenticated` only |
| `admin_post_quota_usage(uuid[])` | DEFINER; requires `has_role(auth.uid(), 'admin')` | `authenticated` |
| `posts_guard_public_write()` | trigger function, **INVOKER** | none |
| `posts_compute_reservation()` | trigger function, DEFINER | none |
| `posts_admit_reservations()` | trigger function, DEFINER, VOLATILE | none |
| `enforce_post_quota_on_insert()` | existing; gains one line: return at once when the mode is `reservation`. In `creation_date` mode the body is today's, unchanged. | none |
| `can_create_post(uuid)` | existing signature and boolean result. Body: authorise, then `post_quota_check(p_user_id, now()) ->> 'allowed'`. A caller with a JWT may ask only about its own id; `service_role` and sessions without a JWT may ask about any. `anon` loses EXECUTE. | `authenticated`, `service_role` |
| `partner_create_post(...)` | same signature and grants, restructured below | `service_role` |
| `idx_posts_user_reservation` | `(user_id, reservation_at) WHERE reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed'` | — |

`request_immediate_publish`, `request_post_retry`, `claim_post_action_processing` and `mcp_reschedule_post` are **not** replaced: the triggers do the work, so the publish pipeline that ARCHITECTURE §41 calls legacy-critical keeps its code.

**`partner_create_post` without the two-step (replaces the round-1 session setting).** The id is allocated first with `gen_random_uuid()`. The foreign key `partner_api_posts.post_id → posts(id)` is altered to `DEFERRABLE INITIALLY IMMEDIATE` (a catalog change; the constraint name is read from the catalog, not assumed). Inside the function: `SET CONSTRAINTS <fk> DEFERRED`, insert the binding row, insert the post with its final `scheduled_at` and status, then `SET CONSTRAINTS <fk> IMMEDIATE`, which validates the key and restores the mode before the function returns. The insert fires `trg_partner_post_scheduled` once with the binding visible, and the admission check runs once on the real target day.

**Index.** The predicate and key match the count exactly. Before applying, read the live row count of `posts`. A table of a few thousand rows builds inside the migration. Above that, build `CONCURRENTLY` out of band first. In both cases the migration ends with an assertion that raises unless `pg_index.indisvalid` and `indisready` are true and `pg_get_indexdef` equals the expected definition; an invalid leftover is dropped and rebuilt, never skipped by `IF NOT EXISTS`. The preflight records `EXPLAIN (ANALYZE, BUFFERS)` of the count for the user with the most posts, and the harness measures how long the quota lock is held for a user with 10,000 rows.

**Backfill and legacy rows (inside the first migration, before the triggers are created).**
- `reservation_at := COALESCE(scheduled_at, created_at)` for every row, `failed` included.
- Rows with both dates NULL are inventoried in the read-only preflight and reported. The fix applied by the migration: a terminal row takes `COALESCE(posted_at, '2000-01-01')`, an open row takes the migration time, and `created_at` is filled with the same value. `created_at` then gets `NOT NULL` through a `CHECK ... NOT VALID` plus `VALIDATE`.
- `tiktok_reserved_account_ids` is filled with `post_tiktok_targets(...)` for rows that are still open.
- Enforcement cannot be enabled while the inventory query returns a row (§7).

### 4.8 TikTok daily cap per connected account

**What is counted.** For TikTok account `A` and local day `D`: the `posts` rows that count (§4.3), whose `tiktok_reserved_account_ids` contains `A`, and whose `reservation_at` falls on `D` in the post owner's timezone. Same reservation rules, same day bounds, same timezone as the plan quota. One post that targets two TikTok accounts takes one slot on each.

**Source of the targets.** `post_tiktok_targets(user_id, platforms, metadata)` mirrors `process-post/index.ts:2971-3000`: empty when `tiktok` is not in `platforms`; otherwise the user's active TikTok accounts, narrowed to `metadata.selected_account_ids` when that is a non-empty array of uuids (a non-array is treated as absent, as `partner_post_scheduled_emit` does). The result is stored in `tiktok_reserved_account_ids` by the compute trigger, and recomputed only in three cases: on insert; when `platforms` or `metadata->'selected_account_ids'` really changes; and when a parked row gains a reservation. **It is frozen once the status leaves `pending`/`scheduled`.** The retry RPC writes `metadata.retry_request` and the publisher writes metadata too; without the freeze, a retry or a settlement write would re-resolve "every active account", pick up an account connected since, and raise the cap in the middle of the publish pipeline. Storing the value makes the count a simple containment test, keeps it out of reach of a direct write, and keeps it stable when an account is deactivated or added later. `platform_posts` cannot be the source: it has no rows until `process-post` runs.

**Where it is enforced.** In `posts_admit_reservations()` (§4.5), as a third scope next to day and month. It therefore covers inserts, reschedules, "Publish Now", a publish request on a parked post, and the Scheduled page edit that changes the platforms or the selected accounts (`ScheduledPosts.tsx:396-404`). Old and new (account, day) pairs are compared, so only a real addition is checked.

**Locking key: per user.** A `social_accounts` row belongs to one user (`UNIQUE (user_id, platform, platform_user_id)`), so the per-user `user_quotas` lock that the admission already takes serialises every writer of that account. A per-account lock would add a second lock and an ordering rule and protect nothing more.

**Applies to every plan.** Unlimited (`-1`) plans and admins skip the plan scopes but not this cap (admins: see OQ1). Retries of a failed post are exempt in the same way as for the plan quota (see OQ2).

**Where the constant lives: `app_settings`, recommended.** Key `tiktok_daily_post_cap`, value `{"enabled": false, "limit": 10}`. A SQL helper reads it, clamps `limit` to 1-100 and uses 10 when the value is missing or malformed, so a bad edit can lower or raise the cap but cannot remove it once enabled. Reasons against a code constant: TikTok can change its own cap, and tuning should not need a migration and an owner card. The cap is only enforced when the plan quota runs in `reservation` mode.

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
- `used` is the number already reserved before this statement; `requested` is how many this statement tried to add (more than 1 for a bulk reschedule).
- `limit_source`: `override` (non-null column in `user_quotas`), `plan`, or `fallback`. With `override` the text says "your account allows" and names no plan. The plan name uses the same subscription predicate and tie-breaker as `effective_user_quotas()`, extracted into one shared SQL helper.
- `mode`: in `creation_date` mode `post_quota_check` answers with today's rule (it ignores the target instant), so consumers carry no mode logic of their own.
- Other refusals: `POST_SCHEDULE_IN_PAST` (`23514`), `POST_TRANSITION_NOT_ALLOWED` (`42501`), `TIKTOK_DAILY_CAP_EXCEEDED` (`23514`).
- Messages carry a plan name, numbers, a date, a zone name and, for TikTok, the account handle. No SQL, table or policy text (ARCHITECTURE §16).

HTTP surface (n8n-api, and MCP through it): `429 POST_QUOTA_EXCEEDED` (unchanged code) or `429 TIKTOK_DAILY_CAP_EXCEEDED`, both with a `quota` object built from the jsonb by one shared helper; `400 SCHEDULED_AT_IN_PAST` for a past move. The partner API stays generic on purpose (§4.12).

### 4.10 Rollout switch

`app_settings` key `post_quota_rollout`, value `{"mode": "creation_date"}` or `{"mode": "reservation"}`. A missing or malformed value reads as `creation_date`.

| Behaviour | `creation_date` (deployed, inert) | `reservation` |
|---|---|---|
| `reservation_at`, `tiktok_reserved_account_ids` | maintained | maintained |
| Plan quota | the legacy insert trigger, today's rule exactly | the admission trigger |
| Public write guard, past-move refusal | off | on |
| TikTok cap | off | on when `tiktok_daily_post_cap.enabled` |
| `post_quota_status`, `can_create_post` | today's rule | reservation rule |

The columns are maintained in both modes, so the data is correct before enforcement starts and the switch can go back and forth without a backfill. Only an admin can write `app_settings`; the two switches are changed by reviewed data-only migrations, PR 3a and PR 3b, each on an owner card (§6, §7).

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

### 4.13 Web app (compatible with both modes)

New slice `src/features/post-quota/` (ARCHITECTURE §3, §4): `domain/postQuota.ts` (result type, `parsePostQuotaError`, pure), `infrastructure/postQuotaGateway.ts` (the only caller of `post_quota_status` and `admin_post_quota_usage`, §11), `ui/postQuotaMessage.ts` (`formatPostQuotaMessage(t, quota)`, dates through `Intl` with a UTC fallback), tests, `index.ts`.

1. **`useQuotas`** — `canCreatePost(publishAt?, excludePostId?)` returns the RPC's verdict; the browser-local `created_at` recount (`:448-462`) leaves the decision. The web keeps this check as a blocking hint, because a refusal after a long media upload is worse than a rare stale answer; the insert remains the authority and its refusal is shown the same way. On RPC failure: allow and let the database decide.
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

`toast.postQuotaReached` stays as the fallback for an unparseable error.

## 5. Tests

**SQL harness** — `supabase/tests/post_quota_reservation.sql` (rolls back) and `post_quota_reservation_races.sql` (sessions over `dblink`, the pattern of `whatsapp_account_operation_claims.sql`). Both registered in `scripts/db-harness.sh` and `supabase/tests/README.md`. Each case runs with the mode set inside its own transaction.

*Mode*
1. `creation_date` mode reproduces today's rule: 30 posts created today and scheduled for 30 days, the 31st is refused; the columns are still maintained.
2. Switching the mode back and forth needs no backfill and changes no row.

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
28. Retry of a failed TikTok post on a full day passes (pending OQ2).
28a. Freeze: connect a second TikTok account, then retry a `completed` post with no account selection on a day that is full for the new account; the retry passes and the stored targets are unchanged. A publisher metadata write on a `processing` row does not change them either.

*Contract, grants, index*
29. SQLSTATE and prefix of each refusal; `DETAIL` parses with every field of §4.9. Override and `-1` and admin bypass and `past_due`.
30. `anon` and `authenticated` cannot execute any helper; `anon` cannot execute `post_quota_status` or `can_create_post`; `authenticated` gets only its own answer from both; `admin_post_quota_usage` refuses a non-admin.
31. `EXPLAIN (ANALYZE, BUFFERS)` of the count uses `idx_posts_user_reservation`; the validity assertion raises on an invalid index; lock hold time with 10,000 rows is recorded.
32. Backfill: a row with both dates NULL is fixed and inventoried; the migration applied twice is a no-op.

*Races (no deadlock in any of them)*
33. Two inserts for the last slot; two reschedules by a user with **no `user_quotas` row**; insert against reschedule; **bulk against single** on the same user; **bulk against bulk** on disjoint posts into the same day. Exactly the allowed number commits. A waiter under REPEATABLE READ fails with a serialization error instead of over-admitting. Two TikTok posts for the last slot of one account: one commits.
34. Trigger firing order is the one §4.2 requires.

**Edge (Deno)** — `_shared/postQuotaContract.test.ts`; `n8n-api`: no preflight call, insert refusal carries the quota object and no "Free plans" text, TikTok cap code (update the `can_create_post` stubs†); `postActions.test.ts`: reschedule refusals on both paths; `enqueue-post-publish`: typed `quota_exceeded` refusal, other errors still 500; `partner-api`: generic message, no numbers or handle, claim released after a refusal and a same-key retry succeeds; `mcp/toolRegistry.test.ts` and snapshots.

**Frontend (Vitest)** — the slice (parser and formatter: plan, override, bulk, monthly, TikTok, no timezone, a zone `Intl` rejects, Arabic); `useQuotas` (decision from the RPC, target time forwarded, no post-counter writes, RPC failure allows); `CreatePost`, `BulkScheduler`, `useCanvasWorkflow` (schedule resolved before the hint, structured error kept); `ScheduledPosts` (bulk, edit, Publish Now refusal text); `Calendar` (refusal reverts the drag). Existing `useQuotas.*` suites are updated, not deleted.

**Old clients (before enabling, on staging in `reservation` mode)** — the previous web bundle kept open in a tab and the previous n8n-api build: a create on a free future day, a create on a full day, a reschedule onto a full day and Publish Now. Expected: no crash and no 500; the old tab shows the trigger text after the prefix. A stale tab can still refuse a future-day post when today's creations reach the limit, until it reloads; that is recorded, not fixed.

**E2E (Playwright, ARCHITECTURE §33)** — seeded low-limit user: fill a day, schedule one more for the next day (passes), drag it onto the full day (refused, reverts), Publish Now with today full (refused with the limit text). TikTok: the eleventh post for one account is refused with its handle.

Guards per CLAUDE.md, run by the implementer on each PR: `clean-code-guard`, `test-guard`, `waleed-security-reviewer`. The manager runs one final review per PR.

## 6. Tasks: one PR per rollout step (the third step is two small PRs)

| PR | Content | Migration | Merge |
|---|---|---|---|
| **PR 1 — preparatory SQL** | columns, backfill, legacy-row fix, functions and triggers of §4.7 in `creation_date` mode, index with its validity assertion, grants and revokes, `can_create_post` authorisation, `partner_create_post` restructure and the deferrable key, the two settings rows (`creation_date`, cap disabled), both SQL suites, regenerated types, down script under `supabase/manual-sql/` | **yes** | Waleed's card, after a database snapshot |
| **PR 2 — consumers that work in both modes** | §4.12 edge, §4.13 web, §4.14 i18n, admin live reads, API docs, Deno and Vitest suites, E2E | **no** | manager merges when every gate is green (standing rule for HEAVY work without a migration) |
| **PR 3a — enable the plan quota** | one data-only migration: `post_quota_rollout.mode = 'reservation'`; the verification record of §7 step 3 in the PR body | **yes** (data only) | Waleed's card; applied to production, then merged |
| **PR 3b — enable the TikTok cap** | one data-only migration: `tiktok_daily_post_cap.enabled = true` | **yes** (data only) | Waleed's card, at least one day after 3a; applied, then merged |

PR 1 is behaviour-neutral for customers with two intended exceptions: `can_create_post` no longer answers `anon` or a foreign user id, and the partner create becomes a single insert with the same result. PR 2 alone changes messages and removes the n8n preflight; it does not fix the customer until PR 3a is applied. Each of 3a and 3b is applied before its own merge, so `main` never claims a mode that production does not have.

Before PR 1 is applied, a read-only preflight on production (through `supabase_postora_mcp`): row count of `posts`; `SHOW timezone`; rows with both dates NULL; distinct `preferred_timezone` values that the validator would reject; the name of the `partner_api_posts` foreign key; customers whose future days or current month already exceed their limit under the reservation count, and TikTok accounts with more than 10 reservations on a day (they are not blocked retroactively, they just cannot add to those buckets; the list goes to Waleed).

## 7. Rollout

1. PR 1 green on its exact head commit. **Owner card** to apply the migration: snapshot first, receipt kept. Apply, then check: mode reads `creation_date`, the index assertion passed, the legacy-row inventory is empty, `post_quota_check` for the affected customer answers, a create and a partner create behave as before. **Owner card** to merge PR 1 (the migration is applied before the merge, because a merge to `main` syncs edge code within minutes).
2. PR 2 merged on green. Edge functions deploy from the merge; verify SHA256 per `docs/runbooks/deploy-edge-function.md`. Frontend deploys from `main`.
3. **Verify the deployed versions before enabling:** the SHA of `n8n-api/index.ts` on the server shows no `can_create_post` preflight (`index.ts:2017`); the live web bundle calls `post_quota_status` and no longer recounts by `created_at` (`useQuotas.tsx:448-462`); `enqueue-post-publish`, `partner-api`, `tiktok-review` and `mcp` match the merge commit. Run the old-client tests of §5 on staging in `reservation` mode.
4. **Owner card**, PR 3a: enable `reservation` mode in production, then merge 3a.
5. Verify live: API create for a future day with today full → 200; create for a full day → 429 with the `quota` object and the Pro plan named; web reschedule onto a full day → Arabic toast; Publish Now with today full → the limit text; a retry of a failed post on a full day → accepted.
6. **Owner card**, PR 3b: enable the TikTok cap, at least one day after step 4 so the two changes can be told apart, then merge 3b. Verify: the eleventh post for one account is refused with its handle, a different account passes.
7. **Override clean-up (owner approval, production data write).** The customer `1870eed2-8353-4991-86d8-1d92c429dd3e` has `user_quotas.max_posts_per_day = 100` as a temporary measure. After step 5 passes for that customer, and after confirming none of their days holds more than the plan limit they fall back to (or telling Waleed which do):

   ```sql
   UPDATE public.user_quotas SET max_posts_per_day = NULL, updated_at = now()
   WHERE user_id = '1870eed2-8353-4991-86d8-1d92c429dd3e' AND max_posts_per_day = 100;
   ```

   Until then that customer's messages say "your account allows 100". A later plan change clears overrides anyway (`handle_subscription_change`).
8. Save the fix history to `mem0`; plan summary to Waleed.

## 8. Rollback

In this order. Each step stands alone and the first one is enough to stop a problem.

1. **Disable the new rule.** Set `tiktok_daily_post_cap.enabled = false` and/or `post_quota_rollout.mode = 'creation_date'`. One statement each; the legacy trigger enforces today's rule at once. Nothing is dropped, the columns keep being maintained, and enforcement can be re-enabled later.
2. **Revert PR 2** if a consumer is at fault. The old edge and web code work against PR 1's database in `creation_date` mode: the wrapper, the message prefixes and the partner RPC's result are unchanged.
3. **Remove PR 1's objects** only if they themselves misbehave, with the down script, and only after steps 1 and 2: drop the three triggers, then their functions, then the read functions, then the index, then the two columns; restore `partner_create_post` from `20260902150000`, `can_create_post` from `20260823140200`, `enforce_post_quota_on_insert()` from `20260823140300`; set the foreign key back to not deferrable. The migration rewrote no customer data other than filling the new columns and the NULL dates, so nothing is restored from the snapshot.
- Posts accepted under the reservation rule that the creation-date rule would have refused stay as they are.

## 9. Debate resolution (Sol 6.2, round 1: REWORK)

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

## 10. MergePilot and Codex round-1 threads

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
| Advisory reads issue final refusals | n8n preflight removed (§4.12); the web keeps a blocking hint on purpose (§4.13 item 1) |
| Partner errors disclose another member's quota | §4.12 item 4 |
| Regression test never fills a day | tests 3-4 |
| **Not addressed here:** naive API timestamps reserve the wrong local date at month and year boundaries (`n8n-api/index.ts:1964-2010`, the offset arithmetic) | A defect of the existing conversion, independent of quotas. Recommended as its own issue. |

## 11. Open questions for the owner

Q1-Q4 are answered (§2). Three new ones come from the TikTok cap and the create rule. The plan proceeds on the recommended answer for each, and none blocks PR 1.

- **OQ1. Does the TikTok cap apply to admin accounts?** Recommended: yes. The cap protects the TikTok account from the provider, not the plan.
- **OQ2. Is a retry of a failed TikTok post exempt from the cap, as it is from the plan quota (Q2)?** Recommended: yes, for one rule everywhere; a failed post did not reach TikTok, and TikTok's own refusal remains the backstop. The alternative refuses the retry when the account's day is full again.
- **OQ3. A create with a `scheduled_at` in the past (n8n-api, MCP, partner API).** Today it is accepted and published at once. Recommended: keep that on every channel (no API contract change); it reserves today. The alternative is to reject it on every channel with the code the reschedule routes already use.
