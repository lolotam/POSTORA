# Post quotas counted by publish date — implementation plan

- **Date:** 2026-12-04
- **Tier:** HEAVY (owner card, 2026-12-04). Contains a migration, so the merge needs Waleed's card approval.
- **Status:** plan only. No production code, no migration applied, nothing deployed. One debate round follows before implementation.
- **Required reading for the implementer:** `ARCHITECTURE.md` (§3, §10, §11, §16, §23, §24, §28, §33, §36, §38), `CLAUDE.md` (delivery tiers), `docs/specs/2026-08-23-unified-plan-quotas.md`, `supabase/tests/README.md`, `docs/runbooks/deploy-edge-function.md`.

## 1. Problem

A Pro customer (30 posts per day) prepared a month of content in one sitting and was refused after the 30th post, although most of the posts were scheduled for later days. Two defects:

1. **Counting by creation date.** `enforce_post_quota_on_insert()` and `can_create_post(uuid)` (current bodies: `20260823140300_quota_writers_clear_overrides.sql:123`, `20260823140200_quota_readers_use_arbiter.sql:16`) count `posts` rows with `created_at >= date_trunc('day', now())`, in the database timezone. `src/hooks/useQuotas.tsx:338-351` and `:449-462` repeat the same count on the browser's local day and refuse before the server is asked.
2. **Hard-coded Free text.** `supabase/functions/n8n-api/index.ts:2030` answers every plan with "Free plans are limited to 2 posts per day and 30 posts per month".

## 2. Owner decisions (cards, 2026-12-04)

| # | Decision | How this plan applies it |
|---|---|---|
| 1 | Unit: each platform post row counts as one (unchanged) | The unit today is one `public.posts` row, whatever number of platforms it targets; `platform_posts` rows do not exist when the post is created. The plan keeps one `posts` row = one. See open question Q1. |
| 2 | A day holds the posts reserved for it: scheduled + pending/processing + successfully published. Failed, cancelled and deleted posts do not count and free their slot. Enforcement at create or schedule time, not at publish time. Reschedule re-checks the target day. | Count rows with `status IS DISTINCT FROM 'failed'`. Cancel and delete remove the row (there is no `cancelled` status; `posts_status_check` allows `pending, processing, completed, failed, scheduled`). A post is `failed` only when no platform succeeded (`20261119120000_close_post_fanout_safe_timestamp.sql:240`). |
| 3 | Day boundary: the customer's own timezone | `profiles.preferred_timezone` (IANA name, written by `src/components/settings/TimezoneSection.tsx`). Fallback when NULL or not a valid zone: `UTC`. |
| 4 | Monthly limit also by publish month | Same instant, calendar month in the same timezone. |

**Publish instant** of a row: `GREATEST(COALESCE(scheduled_at, created_at), created_at)`. That is `scheduled_at` when set, else the creation time. The `GREATEST` covers a backdated `scheduled_at`: a post cannot be published before it exists, so a row inserted with a past `scheduled_at` counts on its creation day, which is the day it actually publishes.

## 3. What exists today (verified in the tree at `origin/main` 56109d4c)

**Writers of `posts` that the insert trigger sees**

| Path | Where | Notes |
|---|---|---|
| Web create | `src/pages/CreatePost.tsx:1091-1128` | direct insert, `scheduled_at` set |
| Web bulk | `src/components/post/BulkScheduler.tsx:198-223` | one insert per row |
| Web canvas | `src/hooks/useCanvasWorkflow.ts:281,364` | direct insert |
| n8n-api create | `supabase/functions/n8n-api/index.ts:2019-2065` | preflight + insert |
| MCP `create_post` | `supabase/functions/mcp/index.ts` via `callN8n` | same route as n8n-api |
| Partner API | `partner_create_post()` in `20260902150000_partner_api_posts.sql:233` | **two-step**: inserts with `scheduled_at` NULL, then `UPDATE ... SET scheduled_at` |
| TikTok review | RPC in `20261002150000_tiktok_review_lifecycle.sql:526` | inserts with the real `scheduled_at` |
| AI agent admin tool | `supabase/functions/ai-agent-reply/admin-tools.ts:174` | service-role insert, `scheduled_at` set, `status: "pending"` |

Opened and ruled out (they read `posts` or change other columns, they never insert a post or move `scheduled_at`): `enqueue-post-publish/index.ts`, `process-scheduled-posts/index.ts:129,141`, `src/pages/MediaLibrary.tsx:377`, `src/hooks/usePostForm.tsx:343`, the other two reads in `admin-tools.ts`. The implementer repeats this sweep on the implementation branch (`grep -rn "from(.posts.)"` and `INSERT INTO public.posts`), because `main` moves.

**Writers of `posts.scheduled_at` on an existing row (reschedule)**

| Path | Where |
|---|---|
| Web Scheduled page | `src/pages/ScheduledPosts.tsx:329` and `:400` (direct update) |
| Web calendar drag | `src/pages/Calendar.tsx:82` (direct update) |
| n8n-api `/api/v1/posts/reschedule` | `postActions.ts:677` → RPC `mcp_reschedule_post` (`20261021130000_mcp_post_action_claims.sql:295`), with an app-clock fallback update at `postActions.ts:923` |
| MCP `reschedule_post` | `mcp/index.ts:747` → the n8n-api route |
| Partner `/v1/posts/{id}/schedule` and unschedule | `partner-api/v1/posts.ts:473` and `:523` (direct update) |

Because the web app writes `posts` directly, reschedule cannot be enforced per caller. It has to live in the database.

**Retry never creates a `posts` row.** n8n-api `/posts/retry`, MCP `retry_failed_post` (`postActions.ts:2014`) and the web retry (`src/hooks/history/usePostRetry.ts:54`, `enqueuePostPublish` mode `retry`) all republish the same row, which goes `failed → processing → completed|failed`. The retry is requested through `request_post_retry()` (latest body `20261118190000_post_action_processing_claim.sql:138`), which stamps `posts.publish_requested_at` and leaves `scheduled_at` alone.

**Telegram.** No file under `supabase/functions` mentions Telegram (case-insensitive search, 2026-12-04). A Telegram or n8n "retry failed platforms" flow therefore lives outside this repository and can only reach posts through the n8n-api routes above, so it inherits their behaviour: no new row.

**"Publish Now" on a scheduled post.** `src/pages/ScheduledPosts.tsx:464` calls `enqueuePostPublish({ mode: "publish_now" })`, which goes through `request_immediate_publish()` (`20261106120000_publish_requests.sql:101`). It stamps `publish_requested_at` and does **not** change `scheduled_at`. `process-scheduled-posts/index.ts:139-146` then publishes the row because of the stamp. Under this plan such a post publishes today but keeps counting on its scheduled day. See §4.7 and D6.

**String matching on the trigger message** (must keep working): `CreatePost.tsx:1134`, `BulkScheduler.tsx:222`, `n8n-api/index.ts:2057`, `partner-api/v1/posts.ts:362`, `tiktok-review/errors.ts:89`.

**Grants.** `can_create_post(uuid)` is granted to `authenticated, service_role, anon` and takes any user id. `effective_user_quotas(uuid)` is `service_role` only.

**Indexes on `posts`:** `(user_id)`, `(status)`, `(scheduled_at) WHERE scheduled_at IS NOT NULL`, `(created_at DESC)`, `(user_id, status)`, `(user_id, created_at DESC)`. None serves a per-user range on the publish instant.

## 4. Design

### 4.1 Principles

1. The database is the only authority (ARCHITECTURE §38). One counting function, called from an insert trigger and a new update trigger.
2. A slot is freed by predicate, not by bookkeeping: a row counts while it exists and is not `failed`. No transition trigger, no ledger.
3. Additive and backward compatible (ARCHITECTURE §36): the migration is applied before any edge or web code changes, so the old callers must keep working against the new database, and the new code must degrade safely against the old database.
4. `POST_QUOTA_DAILY_EXCEEDED`, `POST_QUOTA_MONTHLY_EXCEEDED` and `POST_QUOTA_DENIED` prefixes are kept, with SQLSTATE `23514`.

### 4.2 SQL objects (one migration, `supabase/migrations/20261204120000_post_quota_by_publish_date.sql`)

All functions: `SECURITY DEFINER`, `SET search_path = public, pg_temp`, no dynamic SQL.

**a. `post_quota_timezone(p_user_id uuid) RETURNS text` (STABLE, service_role only)**
Reads `profiles.preferred_timezone`. Returns it when Postgres accepts it as a zone, else `'UTC'`. Validity is tested with `now() AT TIME ZONE v_tz` inside a `BEGIN ... EXCEPTION WHEN OTHERS` block, so free text in the column can never raise inside a trigger.

**b. `post_quota_usage(p_user_id uuid, p_from timestamptz, p_to timestamptz, p_exclude_post_id uuid) RETURNS integer` (STABLE, service_role only)**
The only place the counting predicate is written:

```sql
SELECT count(*)::integer FROM public.posts p
WHERE p.user_id = p_user_id
  AND GREATEST(COALESCE(p.scheduled_at, p.created_at), p.created_at) >= p_from
  AND GREATEST(COALESCE(p.scheduled_at, p.created_at), p.created_at) <  p_to
  AND p.status IS DISTINCT FROM 'failed'
  AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id);
```

`IS DISTINCT FROM` and not `<>`: `posts.status` is nullable and the CHECK passes NULL, so `<>` would let a NULL-status row escape the count.

**c. `post_quota_check(p_user_id uuid, p_publish_at timestamptz, p_exclude_post_id uuid DEFAULT NULL) RETURNS jsonb` (STABLE, service_role only)**
Read-only, takes no lock. Steps: admin bypass (`has_role`), limits from `effective_user_quotas()`, timezone from (a), bounds computed as instants:

```sql
v_local     := GREATEST(p_publish_at, now()) AT TIME ZONE v_tz;      -- a past instant counts as now
v_day_start := date_trunc('day',   v_local) AT TIME ZONE v_tz;
v_day_end   := (date_trunc('day',  v_local) + interval '1 day')   AT TIME ZONE v_tz;
v_mon_start := date_trunc('month', v_local) AT TIME ZONE v_tz;
v_mon_end   := (date_trunc('month',v_local) + interval '1 month') AT TIME ZONE v_tz;
```

(The `AT TIME ZONE` form is DST-safe and does not depend on the three-argument `date_trunc` of newer Postgres versions.)

Result shape, the single contract every caller reads:

```json
{
  "allowed": false,
  "scope": "daily",
  "unlimited": false,
  "plan_slug": "pro",
  "plan_name": "Pro",
  "limit_source": "plan",
  "timezone": "Asia/Kuwait",
  "timezone_source": "profile",
  "daily":   { "limit": 30,  "used": 30,  "day": "2026-12-04", "resets_at": "2026-12-04T21:00:00Z" },
  "monthly": { "limit": 900, "used": 412, "month": "2026-12",  "resets_at": "2026-12-31T21:00:00Z" }
}
```

- `scope`: `null` when allowed, else `daily` or `monthly` (daily is reported first, as today).
- `limit_source`: `override` when the column in `user_quotas` is non-null, `plan` when it came from the plan row, `fallback` for the free literal. Computed per scope, the top-level value describes the refusing scope. The plan name is resolved with the same subscription predicate and tie-breaker as `effective_user_quotas()` (`status IN ('active','past_due')`, `ORDER BY current_period_end DESC NULLS LAST, created_at DESC, id DESC`); extract that selection into one shared SQL helper rather than writing it a third time.
- `-1` stays "unlimited": the scope is skipped and its `limit` is `-1`.
- `resets_at` is the end of the target day or month as a UTC instant; callers format it in `timezone`.

**d. `post_quota_status(p_publish_at timestamptz DEFAULT NULL, p_exclude_post_id uuid DEFAULT NULL) RETURNS jsonb` (granted to `authenticated` only)**
The browser entry point. Uses `auth.uid()`; raises when it is NULL. `p_exclude_post_id` is honoured only when that post belongs to the caller. Calls (c). This is a new name on purpose: a second overload of `can_create_post` risks PostgREST overload ambiguity, and a function that takes any user id must not be reachable from the browser (ARCHITECTURE §23).

**e. `can_create_post(p_user_id uuid) RETURNS boolean`** — kept, same grants, body becomes `(post_quota_check(p_user_id, now()) ->> 'allowed')::boolean`. Marked deprecated in its comment. Removal is a follow-up after no caller is left.

**f. `enforce_post_quota_on_insert()`** (trigger function, replaced)
1. `user_id` NULL → `POST_QUOTA_DENIED` (unchanged). Admin → return.
2. `NEW.created_at := COALESCE(NEW.created_at, now())`.
3. If the transaction-local setting `postora.post_quota_deferred` is `'on'` → return without checking (see 4.4; set only by `partner_create_post`).
4. Ensure the `user_quotas` row exists and lock it `FOR UPDATE` (unchanged pattern).
5. `v := post_quota_check(NEW.user_id, COALESCE(NEW.scheduled_at, NEW.created_at))`. Not allowed → raise (4.3).
6. Counters: see 4.6.

**g. `enforce_post_quota_on_reschedule()`** + trigger
`BEFORE UPDATE OF scheduled_at ON public.posts FOR EACH ROW WHEN (NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at)`.
1. Admin → return. `NEW.status = 'failed'` → return (the row does not count).
2. `NEW.scheduled_at IS NULL` (unschedule) → return. Removing a schedule releases the target day; the row falls back to its creation day and is never refused.
3. **Past-day refusal:** if `NEW.status IN ('pending','scheduled')` and the local day of `NEW.scheduled_at` is before the customer's current local day → raise `POST_SCHEDULE_IN_PAST` (`23514`). Without this, moving a post to "yesterday 23:59" would publish it now while it counts on a day that is already over.
4. Ensure the `user_quotas` row exists (`INSERT ... ON CONFLICT (user_id) DO NOTHING`, as the insert trigger does) and lock it `FOR UPDATE`. Without the insert, a user with no row would lock nothing and two reschedules would not be serialised.
5. Compare the old and new publish instants in the customer's timezone. If `OLD.scheduled_at IS NOT NULL` and the local day is unchanged, skip the daily scope; if the local month is unchanged, skip the monthly scope. If `OLD.scheduled_at IS NULL`, both scopes are always checked (first scheduling of a parked post).
6. `post_quota_check(NEW.user_id, NEW.scheduled_at, NEW.id)` — **the row itself is excluded**, so a post on a day that is already at or over its limit can still be moved within that day, and a full day never blocks editing its own posts.

**h. Index**

```sql
CREATE INDEX IF NOT EXISTS idx_posts_user_publish_instant
  ON public.posts (user_id, (GREATEST(COALESCE(scheduled_at, created_at), created_at)))
  WHERE status IS DISTINCT FROM 'failed';
```

The expression needs no timezone, so one index serves every customer. Before applying, read the live row count of `posts`; a plain `CREATE INDEX` takes a write-blocking lock for the build. If the build is estimated above a second or two, build it `CONCURRENTLY` out of band first (it cannot run inside the migration's transaction) and let the migration's `IF NOT EXISTS` no-op. The implementer must confirm with `EXPLAIN` in the harness that `post_quota_usage` uses it.

**i. Grants.** `REVOKE ALL ... FROM PUBLIC, anon, authenticated` on (a), (b), (c) — named explicitly, as `20260823140100` documents the default ACL grants them individually. `GRANT EXECUTE` on (a)-(c) to `service_role`; on (d) to `authenticated`.

### 4.3 Error contract

Trigger raise:

```
MESSAGE: POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached: your Pro plan allows 30 posts per day and 30 are already reserved for 2026-12-04 (Asia/Kuwait). Choose another day or upgrade your plan.
DETAIL:  <the post_quota_check jsonb as text>
ERRCODE: 23514
```

- With `limit_source = 'override'` the text says "your account allows" and does not name a plan. With `fallback`, "the Free plan".
- Monthly: `POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached: ... reserved for 2026-12 ...`.
- PostgREST returns `DETAIL` as `details`; a plpgsql caller (`partner_create_post`, `mcp_reschedule_post`, the TikTok review RPC) lets it bubble unchanged.
- The message carries only plan name, numbers, a date and a zone name. No SQL, table or policy text (ARCHITECTURE §16).

HTTP surface (n8n-api, and through it MCP): status `429`, code `POST_QUOTA_EXCEEDED` (unchanged), plus a new object:

```json
"quota": {
  "scope": "daily", "plan": "pro", "plan_name": "Pro", "limit_source": "plan",
  "limit": 30, "used": 30,
  "target_day": "2026-12-04", "target_month": "2026-12",
  "resets_at": "2026-12-04T21:00:00Z",
  "resets_at_local": "2026-12-05T00:00:00+03:00",
  "timezone": "Asia/Kuwait"
}
```

The preflight path and the trigger-mapped path build this object from the same jsonb through one shared edge helper, so the two can never disagree again.

### 4.4 The partner two-step

`partner_create_post` inserts with `scheduled_at` NULL (the binding row must exist before `trg_partner_post_scheduled` fires) and sets the real time in a second statement. Left alone, the insert trigger would check **today** and reproduce the reported bug for partners.

Change, in the same migration (`CREATE OR REPLACE`, same signature and grants):

```sql
IF p_scheduled_at IS NOT NULL THEN
  PERFORM set_config('postora.post_quota_deferred', 'on', true);   -- transaction-local
END IF;
INSERT INTO public.posts (...);                                    -- insert trigger defers
PERFORM set_config('postora.post_quota_deferred', 'off', true);
...
UPDATE public.posts SET scheduled_at = p_scheduled_at WHERE id = v_id;  -- update trigger: OLD NULL → full check on the target day
```

The whole function is one transaction, so a refused update rolls the insert back. An unscheduled partner post (`p_scheduled_at` NULL) never sets the flag and is checked against today, as now.

Why this is acceptable: a custom setting can only be set by a session that runs SQL. PostgREST clients cannot issue `SET`, and no function in an exposed schema may wrap `set_config` with a caller-chosen name (the implementer greps the schema and the harness asserts it). This is the weakest point of the design and is listed for the debate (§9, D1).

### 4.5 Concurrency

Both triggers take `SELECT ... FROM user_quotas WHERE user_id = ... FOR UPDATE` before counting, exactly as the insert trigger does today. One row lock per user serialises every insert and every reschedule of that user, and covers the daily and the monthly scope together. Two inserts racing for the last slot of a day: the second blocks on the row lock, then counts the first one's committed row and is refused.

A per-day advisory lock was considered and rejected: it would not cover the monthly count, and two different days of the same month would need a second lock and an ordering rule.

Lock order (deadlock analysis, to be asserted in the race suite):
- insert: `user_quotas` row → new `posts` row (uncontended).
- reschedule: existing `posts` row (taken by the UPDATE before the BEFORE trigger runs) → `user_quotas` row.
- A cycle would need a transaction that holds the `user_quotas` lock and then updates an **existing** `posts` row of the same user. `partner_create_post` updates only the row it just inserted. **Invariant for future code:** never update a pre-existing `posts` row in a transaction that already inserted a post for the same user.

`post_quota_check` and `post_quota_status` take no lock: a preflight is advisory, the trigger decides.

### 4.6 Counters `user_quotas.posts_today` / `posts_this_month`

They are already documented as drifting ("real usage is source of truth"). New definition: *reservations for the customer's current local day and month, as of the last insert that targeted them*. The insert trigger writes them only when the target day (month) is the current local day (month) — the numbers are already computed by the check, so no extra query. Otherwise they are left alone. No customer-facing decision or display may read them after this change; `useQuotas` reads `post_quota_status` instead. `useQuotas.tsx:547-556` (the client-side increment) is removed. Columns are not dropped.

### 4.7 Status transitions and retry

| Transition | Effect on the slot |
|---|---|
| insert `pending` / `scheduled` | reserved, checked |
| `scheduled → processing → completed` | stays reserved on its publish day |
| `processing → failed` (no platform succeeded) | freed by predicate, no code |
| cancel (`mcp_cancel_scheduled_post`, web delete of a scheduled post) | row deleted, freed |
| delete from History (`usePostDelete.ts`, `mcp_delete_claimed_post`) | row deleted, freed (see Q3) |
| reschedule | old day freed, new day checked excluding self |
| unschedule (partner) | target day freed, row counts on its creation day, never refused |
| retry `failed → processing` | **re-occupies its original day without a check** (recommended, see Q2) |
| retry `completed → processing` (partial) | already reserved, no change |
| "Publish Now" on a scheduled post | publishes today, **keeps counting on its scheduled day** unless D6 is adopted |

Retry: the row passed its check when it was created or scheduled, and decision 2 puts enforcement at create/schedule time, not publish time. Refusing a retry would mean a new refusal inside `request_post_retry()` and its callers in the publish pipeline, which ARCHITECTURE §41 names legacy-critical and asks to change as little as possible, preserving its scheduling and result-persistence semantics. The cost is bounded: a day can exceed its limit only by the number of posts that failed on it and were retried after the customer refilled the freed slots.

### 4.8 Timezone

- Source: `profiles.preferred_timezone` only. The per-request `timezone` field of the API (`n8n-api/index.ts:1766`) converts naive timestamps and is **not** used for quota, or a caller could pick its own day boundary per request.
- Fallback: `UTC`, reported as `timezone_source: "default"` so the UI can invite the customer to set a timezone.
- Changing the timezone moves every day boundary by up to a day. Nothing is re-checked retroactively; only later writes see the new boundaries. The monthly limit bounds any gain.
- Database default today is the server's `date_trunc('day', now())`; for a customer with no timezone the behaviour stays UTC-based provided the server runs in UTC (implementer confirms with `SHOW timezone`).

### 4.9 Edge functions

New `supabase/functions/_shared/postQuotaContract.ts` (pure parsing and formatting, plus one RPC call). ARCHITECTURE §40 lists `billingQuotaLogic` as a bad shared module, so this file must stay on the right side of that rule: at least two functions use it (`n8n-api`, `partner-api`, `tiktok-review`), and it holds **no policy** — no limit, no counting, no decision. It only reads the jsonb contract of §4.2c and shapes responses. Every decision stays in SQL.
- `checkPostQuota(client, userId, publishAt, excludePostId?)` → the jsonb, or `{ unavailable: true }` when the RPC is missing (`PGRST202`) or errors. Unavailable never blocks: the trigger is the backstop, which is today's behaviour on a preflight error.
- `parsePostQuotaDbError(error)` → the jsonb from `error.details`, tolerating an old-format message with no details.
- `postQuotaResponseFields(q)` → `{ message, quota }` for 4.3.

Callers:
1. **`n8n-api/index.ts:2017-2065`** — preflight calls `checkPostQuota(userId, finalScheduledAt ?? now)`; both refusals use the shared fields. The hard-coded Free sentence is deleted.
2. **`n8n-api/postActions.ts`** — `rescheduleRow` (`:867`) and `rescheduleRowOnAppClock` (`:943`): an error with SQLSTATE `23514` and a `POST_QUOTA_` message maps to `429 POST_QUOTA_EXCEEDED` with the quota object, instead of today's `500 INTERNAL_ERROR`. `POST_SCHEDULE_IN_PAST` maps to the existing `400 SCHEDULED_AT_IN_PAST`. Both are recorded through the existing `refuse` path.
3. **`partner-api/v1/posts.ts`** — create (`:362`) keeps `quota_exceeded`, message from the new text. `/schedule` (`:473`): a `POST_QUOTA_` error answers `quota_exceeded` (429) instead of a 500; `POST_SCHEDULE_IN_PAST` answers the route's existing invalid-`scheduled_at` error. The **create** route needs the same `POST_SCHEDULE_IN_PAST` mapping: `partner_create_post` sets the time through the update trigger, so a previous-day `scheduled_at` on create now raises inside the RPC (verify what `parseScheduledAt` at `:206` already rejects). Check `contractConformance.test.ts:60` wording for `quota_exceeded` and extend it to the schedule action.
4. **`tiktok-review/errors.ts:89`** — already maps the prefix; pass the new message through.
5. **`mcp/toolRegistry.ts`** — add `POST_QUOTA_EXCEEDED` to `reschedule_post` errors (`:1383`), describe the `quota` object on `create_post`, regenerate `__snapshots__/tools-list.*.json`.
6. **API docs** — `src/components/api-docs/data/apiEndpoints.ts` and `src/pages/Documentation.tsx`: document the `quota` object on create and reschedule. Run `docs-guard`.
7. **n8n community node** — no change required; it passes the error body through. Note for a later node release: surface `quota.resets_at_local`. Not part of this work (the node lives in `F:\N8N\Postora-n8n-community-node`).

### 4.10 Web app

New slice `src/features/post-quota/` (ARCHITECTURE §3; dependency direction of §4: `ui → application → domain`, `infrastructure → domain`):
- `domain/postQuota.ts` — the result type, `parsePostQuotaError(error)` (reads `details`, falls back to the message prefix), pure, no Supabase import.
- `infrastructure/postQuotaGateway.ts` — the only place that calls `supabase.rpc("post_quota_status", ...)` (§11: no new raw query in a page or component).
- `ui/postQuotaMessage.ts` — `formatPostQuotaMessage(t, quota)`; dates formatted with `Intl.DateTimeFormat` in `quota.timezone`.
- `tests/` and `index.ts` (public surface).

`useQuotas` is a legacy hook that already mixes several concerns (§10). This change must not add to that: the hook calls the gateway and returns its answer, and the three reschedule sites call the slice's parser and formatter — they add no query of their own (the existing direct `update` calls in `ScheduledPosts.tsx` and `Calendar.tsx` are left where they are, per §35, no refactor during a fix).

Changes:
1. **`src/hooks/useQuotas.tsx`** — `canCreatePost(publishAt?: Date, excludePostId?: string)` asks `post_quota_status` and returns its verdict. The browser-local `created_at` recount (`:338-351`, `:449-462`) is removed from the decision; usage shown in `QuotaIndicators` comes from the same RPC for the current day and month. On RPC failure: allow and let the database decide — today the hook falls back to its own recount when the RPC errors, and that recount is the thing being removed; the trigger refusal is then shown through item 3. The F6 rule at `:224-232` (never decide while the limits are still the Free placeholder) stays. Public return shape stays compatible (`allowed`, `message`, `remaining`), plus `quota`.
2. **Callers pass the target time:** `CreatePost.tsx:1008` (`scheduleEnabled ? scheduledAt : undefined`), `BulkScheduler.tsx:198` (each row's `scheduled_at`), `useCanvasWorkflow.ts:281`.
3. **Trigger refusals:** `CreatePost.tsx:1134` and `BulkScheduler.tsx:222` replace the regex with `parsePostQuotaError` + `formatPostQuotaMessage`.
4. **Reschedule:** `ScheduledPosts.tsx:329`, `:400` and `Calendar.tsx:82` handle a `POST_QUOTA_` or `POST_SCHEDULE_IN_PAST` error with the formatted toast and leave the post where it was (the calendar drag reverts). No preflight is needed; the database answers in the same round trip.
5. **Types:** regenerate `src/integrations/supabase/types.ts` for the new functions (ARCHITECTURE §23).

### 4.11 i18n

English defaults are inline (`t(key, default)`); Arabic lives in `src/i18n/locales/ar/`. New keys in `ar/post.json` under `toast`, mirrored where the calendar and scheduled pages keep their strings:

| Key | English default |
|---|---|
| `postQuotaDaily` | "Daily limit reached: your {{plan}} plan allows {{limit}} posts per day and {{used}} are already reserved for {{day}}. Choose another day or upgrade." |
| `postQuotaDailyOverride` | "Daily limit reached: your account allows {{limit}} posts per day and {{used}} are already reserved for {{day}}." |
| `postQuotaMonthly` | "Monthly limit reached: your {{plan}} plan allows {{limit}} posts per month and {{used}} are already reserved for {{month}}. It resets on {{resetsAt}}." |
| `postQuotaMonthlyOverride` | same, "your account allows" |
| `postQuotaResets` | "The limit for that day resets at {{resetsAt}} ({{timezone}})." |
| `postQuotaNoTimezone` | "Days are counted in UTC. Set your timezone in Settings." |
| `postScheduleInPast` | "That day has already passed. Choose a later time." |

`toast.postQuotaReached` stays as the fallback for an unparseable error. Arabic follows the register already in `ar/post.json`.

## 5. Tests

**SQL harness** — `supabase/tests/post_quota_publish_date.sql` (rolls back) and `supabase/tests/post_quota_publish_date_races.sql` (two sessions over `dblink`, the pattern of `whatsapp_account_operation_claims.sql`). Register both in `scripts/db-harness.sh` and the table in `supabase/tests/README.md`.

1. The reported case: limit 30/day, 30 posts created today and scheduled for 30 different days → the 31st scheduled for a free day passes; a 31st scheduled for a full day is refused `POST_QUOTA_DAILY_EXCEEDED`.
2. Immediate post counts on its creation day.
3. `failed` frees the slot; `completed`, `processing`, `pending`, `scheduled` hold it; a NULL status holds it.
4. Row deletion frees the slot.
5. Timezone: a post at 22:30 UTC counts on the next day for `Asia/Kuwait` and on the same day for UTC; NULL timezone and an invalid string both fall back to UTC without raising.
6. DST: a zone with a 23-hour and a 25-hour day yields correct bounds.
7. Monthly by publish month: a post created 30 November and scheduled for 1 December counts in December; month-end boundary in the customer's zone.
8. Reschedule: to a full day refused; within the same day allowed when the day is over its limit; self-exclusion; month change checks the monthly scope; `OLD.scheduled_at` NULL always checks.
9. Unschedule never refused. Past-day reschedule refused with `POST_SCHEDULE_IN_PAST`.
10. Backdated insert: `scheduled_at` last week counts today.
11. Override: `user_quotas.max_posts_per_day = 100` wins, `limit_source = 'override'`; set back to NULL → plan limit, `limit_source = 'plan'`. `-1` unlimited. Admin bypass. `past_due` still entitled.
12. Error contract: SQLSTATE `23514`, message prefix, `DETAIL` parses as jsonb with every field of 4.2c.
13. `can_create_post(uuid)` wrapper equals `post_quota_check(..., now()).allowed`.
14. `partner_create_post`: scheduled for a free day passes while today is full; a previous-day `scheduled_at` raises `POST_SCHEDULE_IN_PAST` and leaves no row; scheduled for a full day is refused and leaves no `posts` or `partner_api_posts` row; unscheduled is checked against today; the deferral setting is off after the call.
15. Grants: `anon` and `authenticated` cannot execute (a)-(c); `authenticated` can execute (d) and cannot read another user's quota through it; no function in `public` exposes `set_config` with a caller-chosen name.
16. `EXPLAIN` of `post_quota_usage` uses `idx_posts_user_publish_instant`.
17. Races: two inserts for the last slot of one day → exactly one commits; two reschedules by a user who has no `user_quotas` row yet → exactly one commits; insert vs reschedule into the same last slot → exactly one commits; two reschedules of different posts into the last slot → one commits; none deadlocks.
18. Applying the migration twice is a no-op.

**Edge (Deno)**
- `_shared/postQuotaContract.test.ts`: parse details, old-format message, missing RPC → unavailable, response fields for plan / override / fallback / monthly.
- `n8n-api`: create preflight refusal carries the `quota` object and no "Free plans" text for a Pro user; trigger-mapped refusal yields the same object; preflight unavailable still inserts. Update the `can_create_post` stubs in `phase1Options.test.ts:447` and `instagramAutomation.test.ts:46`.
- `n8n-api/postActions.test.ts`: reschedule quota refusal → 429 on the RPC path and on the app-clock fallback; in-past → 400.
- `partner-api/v1/posts.test.ts`: `/schedule` quota refusal → `quota_exceeded` 429; extend C11.
- `mcp/toolRegistry.test.ts` and the regenerated snapshots.

**Frontend (Vitest)**
- `features/post-quota`: `parsePostQuotaError`, `formatPostQuotaMessage` (plan, override, monthly, no timezone, Arabic).
- `useQuotas`: decision comes from `post_quota_status`; the target time is forwarded; RPC failure allows. The existing suites that assume the `created_at` recount (`useQuotas.commitOrdering`, `.entitlementsReady`, `.subscriptionReady`, `.resolution`) are updated, not deleted.
- `CreatePost`, `BulkScheduler`: plan-aware toast from a trigger error. `ScheduledPosts`, `Calendar`: refused reschedule shows the toast and the post stays put.

**E2E (Playwright, ARCHITECTURE §33 "scheduling", "billing-critical")** — one scenario with a seeded low-limit user: fill a day, schedule one more for the next day (passes), drag it onto the full day (refused, reverts). Check `e2e/seed-test-data.ts` for the quota row it seeds.

Guards per CLAUDE.md, run by the implementer: `clean-code-guard`, `test-guard`, `waleed-security-reviewer`. The manager runs one final review on the whole PR.

## 6. Tasks

Two PRs, so the migration is reviewed alone and the fix reaches customers with the second.

**PR 1 — database (HEAVY, migration, merges only on Waleed's card)**
1. Write the migration (§4.2, §4.4) and a matching down script under `supabase/manual-sql/` (the existing home of hand-run SQL; follow the naming already used there).
2. Write both SQL suites, register them, run `scripts/db-harness.sh` locally and in CI.
3. Regenerate `src/integrations/supabase/types.ts`.
4. Read-only pre-flight on production (via `supabase_postora_mcp`): row count of `posts`, `SHOW timezone`, distinct `preferred_timezone` values that Postgres rejects, customers whose scheduled days already exceed their limit under the new count (they are not blocked retroactively, but cannot add to those days — report the list to Waleed).

**PR 2 — edge + web (after PR 1 is applied to production)**
5. `_shared/postQuotaContract.ts` and its tests.
6. n8n-api create, reschedule; partner-api; tiktok-review; MCP registry and snapshots.
7. `src/features/post-quota/`, `useQuotas`, the four callers, the three reschedule sites.
8. i18n keys, API docs, `docs-guard`.
9. E2E scenario.

PR 1 alone does not fix the customer: the API preflight (old code) and the web hook still check "today". `can_create_post(uuid)` keeps answering and creation becomes strictly more permissive for future days. It is **not** neutral for reschedule, though: between the two merges a reschedule onto a full day, which succeeds today, is refused by the database, and the old code shows it badly — `500 INTERNAL_ERROR` from n8n-api and MCP, a 500 from the partner `/schedule` route, and a raw English trigger message in the web toast. Keep the gap short (PR 2 ready and green before PR 1's migration is applied), or take D5's single-PR option.

## 7. Rollout

1. Tier card and plan debate done; PR 1 green on its exact head commit.
2. **Owner card** to apply the migration. Before it: database snapshot, receipt kept (CLAUDE.md, HEAVY). Apply to production, run the smoke queries (`post_quota_check` for the affected customer today and for a future day; `EXPLAIN`).
3. **Owner card** to merge PR 1. (The migration must already be applied: a merge to `main` syncs edge code within minutes.)
4. PR 2 green → merge under the standing merge rule for HEAVY work without a migration. Edge functions deploy from the merge; verify SHA256 per `docs/runbooks/deploy-edge-function.md`. Frontend deploys from `main`.
5. Verify live: API create for a future day with today full → 200; create for a full day → 429 with the `quota` object and the Pro plan named; web reschedule onto a full day → Arabic toast.
6. **Override clean-up (owner approval, production data write).** One customer has `user_quotas.max_posts_per_day = 100` as a temporary measure. After step 5 passes for that customer, and after confirming none of their days holds more than the plan limit they would fall back to (or telling Waleed which do):

   ```sql
   UPDATE public.user_quotas SET max_posts_per_day = NULL, updated_at = now()
   WHERE user_id = '<customer id>' AND max_posts_per_day = 100;
   ```

   Until then that customer's messages say "your account allows 100". Note that any later plan change clears overrides anyway (`handle_subscription_change`).
7. Save the fix history to `mem0`; plan summary to Waleed.

## 8. Rollback

- **PR 2** (edge + web): revert the merge. The old code works against the new database (the wrapper and the message prefixes are unchanged).
- **PR 1** (database): run the down script — restore `enforce_post_quota_on_insert()` from `20260823140300`, `can_create_post(uuid)` from `20260823140200`, `partner_create_post` from `20260902150000`; drop the update trigger and its function, `post_quota_status`, `post_quota_check`, `post_quota_usage`, `post_quota_timezone`; drop the index. No data is rewritten by the migration, so nothing has to be restored from the snapshot. Roll back PR 2 first: the new edge code tolerates a missing RPC, but the new web hook would lose its usage numbers.
- Posts created under the new rule that the old rule would have refused stay as they are.

## 9. Points for the debate round

- **D1. The deferral setting (§4.4).** Alternative: make `trg_partner_post_scheduled` find the binding another way so `partner_create_post` can insert the real `scheduled_at` in one statement. Cleaner, but it touches the partner event contract.
- **D2. Past-day refusal (§4.2g step 3).** Every writer of `scheduled_at` must be checked for a legitimate write of a previous-day instant onto a `pending`/`scheduled` row (the `process-post` deferred and TikTok review paths mention the column). If one exists, scope the refusal to `auth.role() = 'authenticated'`.
- **D3. Counters (§4.6)** — keep the cheap partial write, or stop writing them and migrate the admin readers.
- **D4. Direct-write holes under RLS.** An owner can update their own `posts` row from the browser. Rewriting `created_at` to free today's slots exists today. So does inserting a row with a past `created_at` (the `GREATEST` in the publish instant covers a backdated `scheduled_at`, not a backdated `created_at`); the guard below should also pin `created_at` to `now()` on an insert from `authenticated`. New with this change: setting a reserved post to `failed`, refilling the slot, and setting it back. Proposed guard, small enough to include: for `auth.role() = 'authenticated'`, the update trigger also fires on `status` and `created_at`, pins `created_at` to its old value, and runs the check (excluding self) when a row leaves `failed`. Confirm no browser path legitimately does either.
- **D5. One PR or two (§6).** Two PRs give the migration its own review; one PR removes the window in which reschedule refusals surface as 500s.
- **D6. "Publish Now" on a scheduled post (§3, §4.7).** As planned, a customer can schedule posts on future days and publish them today with one click each, so today's limit is not applied to them (the monthly limit still is). Two ways to close it, both need `request_immediate_publish()` read in full first: (a) when the row has a future `scheduled_at`, the RPC sets `scheduled_at = now()` in the same statement that stamps the request, so the update trigger checks today excluding the row — verify the side effects on `trg_partner_post_scheduled` and on the TikTok consent comparison in `process-post`; (b) widen the publish instant to prefer a non-retry `publish_requested_at` — verify first that the stamp survives completion. Recommended: (a) if the side effects are clean, otherwise ship without and open an issue.

## 10. Open questions for the owner

- **Q1. Unit.** Decision 1 says "each platform post row counts as one (unchanged)". Today one `posts` row counts as one, whatever number of platforms it targets, and this plan keeps that. If the intent is one per platform target (a post to 3 platforms = 3), that is a change of unit and a separate decision.
- **Q2. Retry of a failed post whose slot was reused.** Recommended: the retry is never refused, and the day may exceed its limit by the number of such retries. The alternative (refuse the retry) needs changes in the publish pipeline.
- **Q3. Deleting a published post from History frees its slot**, as it does today, because the count reads live rows. Decision 2 says deleted posts do not count; applied literally this lets a customer publish, delete and publish again. Closing it needs a usage ledger — recommended as a follow-up issue, not part of this change.
- **Q4. Fallback timezone UTC** for customers who never set one, with a hint in the message to set it. Alternative: Kuwait time as the default.
