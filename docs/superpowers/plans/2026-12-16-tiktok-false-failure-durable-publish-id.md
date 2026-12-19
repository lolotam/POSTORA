# TikTok false failure: durable publish id before upload — design and implementation plan

- **Date:** 2026-12-16
- **Tier:** HEAVY (owner approved, no exceptions). The recommended option contains a migration, so the PR merges only on Waleed's card after every other gate.
- **Status:** debated and amended. The one debate round (Codex Astra 6.2) ran on 2026-12-16 and its decisions are **binding** — see §12. Implementation of PR A (settler) follows this document as amended; PR B (producer) follows after PR A is merged and one clean cron run is confirmed.
- **Base:** `origin/main` at `316aef373`. Every `file:line` below was read at that commit. The implementer re-verifies them first, because `main` moves.
- **Required reading for the implementer:** `ARCHITECTURE.md` §0, §1 (zero dead modules), §12–§17, §23, §24, §26–§28, §33–§36, §40, §41, §45; `AGENTS.md` "What a reviewer should hold this repo to" (rules 1–4); `docs/runbooks/deploy-edge-function.md`; `supabase/tests/README.md`.
- **Out of scope:** the correction of the affected production post (the manager handles it separately), and any personal data. This document names no user, account, post or publish id.

## 1. Incident and proven cause

A scheduled `source=api` post with one MP4, published natively to TikTok as a direct post:

1. The upload completed.
2. The status poll answered `PROCESSING_UPLOAD`, then an error envelope with code `internal_error`.
3. The worker threw and stored a `failed` result with no `response_data.tiktok_publish_id`.
4. TikTok's signed `post.publish.complete` webhook for the same publish id arrived 601 ms later and matched nothing.

The code path that produces exactly this, with no speculation needed:

| Step | Evidence |
|---|---|
| The publish id exists only in a local variable until the function returns. | `supabase/functions/process-post/index.ts:11716` |
| Only the review flow records it before the upload. Normal posts pass no callback. | `index.ts:11723-11735`, call site `index.ts:5010-5019` |
| Any error envelope from the status endpoint throws, whatever the code. | `index.ts:11797-11799` |
| The catch settles a new row with `platformPostId: null`, status `failed`, and no response data. | `index.ts:5510-5530` |
| The publish id is written only on the success path, after the handler returned. | `index.ts:5141`, `index.ts:5158-5174` |
| The webhook matches rows only by `response_data->>tiktok_publish_id`. No row has it, so the answer is `unmatched` and the event stays unapplied. | `supabase/functions/_shared/tiktokPublishOutcome.ts:123-142`, `:233` |
| Nothing replays unapplied events for a normal post. `applyPendingWebhookEvents` is called only by the webhook itself and by `tiktok-review`. | `tiktok-webhook/handler.ts:242-243`, `tiktok-review/statusRefresh.ts:199,222` |

Two more defects sit on the same path and are fixed by the same change:

- **The failed row invites a duplicate.** A retry deletes plain failed rows and publishes again (`20261118190000_post_action_processing_claim.sql:225-245`). The video is already on TikTok, so the retry posts it a second time.
- **A pending TikTok row has no durable settler.** The only poller after the worker returns is an in-memory `EdgeRuntime.waitUntil` loop that stops at the first error code and dies with the worker (`index.ts:1985-2095`, started at `index.ts:5206-5224`). The stale sweep deliberately skips any post that has a pending row (`20261118120000_youtube_resumable_upload_sessions.sql`, `sweep_stale_processing_posts`). A lost webhook therefore leaves the post in `processing` for ever.

A correct status reader already exists and is not used by this path: `fetchPublishStatus` in `supabase/functions/_shared/tiktokContentPostingApi.ts:213-262` has a 10 s timeout, validates the envelope with Zod, and maps every error, token errors included, to `unavailable`. It never turns a failed read into a failed publish. The loop in `process-post` is an older copy that does.

## 2. Approved design, as one invariant

The owner approved: store the publish id durably before the upload, retry only transient status checks, leave the outcome pending until there is authoritative evidence, and protect against a repeat upload, webhook races and lost acknowledgements.

**Invariant.** Once the attempt row exists, only these make it terminal:

1. the status endpoint answering `PUBLISH_COMPLETE` or `FAILED`;
2. a signature-verified webhook event (`post.publish.complete`, `post.publish.publicly_available`, `post.publish.failed`);
3. proof on our side that the bytes never fully reached TikTok (§4.4);
4. the give-up horizon, which closes the row as *uncertain*, never as a plain failure (§4.6).

Everything else leaves the row `pending`: any status error code, an invalid token, a timeout, a malformed answer, an ambiguous upload error, a worker that died.

**No upload without a row.** If the row cannot be recorded, the worker stops before the first byte. An init with no upload never goes live. The review flow already relies on this (`index.ts:11727-11733`).

## 3. What the code already gives us

The plan reuses these and changes none of them:

| Existing piece | Use |
|---|---|
| `fetchPublishStatus` (`_shared/tiktokContentPostingApi.ts:213`) | The one status reader for the worker and the recovery pass. |
| `applyTikTokPublishOutcome`, `applyPendingWebhookEvents` (`_shared/tiktokPublishOutcome.ts`) | The one writer of a TikTok outcome. Idempotent, checks the account and the open id, fills the public post id later. |
| `partner_settle_platform_post` (`20261116120000…:367`, legacy body `20261117120000…`) | Terminal write, parent roll-up and partner event in one transaction. Answers `already terminal` instead of overwriting. |
| `response_data.tiktok_publish_id` | The key three readers match on: the webhook, `tiktok-check-status` (`index.ts:143`), `tiktok-review` (`statusRefresh.ts:131`). Kept as is. |
| `pendingContinuation` + `pendingPlatformPostId` (`index.ts:5085-5095`, `:5183`) | The YouTube hand-over: the row stays pending, the post stays `processing`, the run does not announce a final result. |
| `close_post_fanout` (`20261119120000…`) | Accepts a pending row in the result scope, closes the fan-out as not ready, and finishes it when the last row settles. The settlement calls it again by itself. |
| `response_data.publish_outcome = 'uncertain'` | Already blocks a retry for any platform: `post_retry_block_reason` (`20261118190000…:54-76`), the retry delete (`:239`), `n8n-api/postActions.ts:1787`, and the TikTok daily-cap release (`20261209100000…:2571`). |
| `tiktok_webhook_events` (`20261002150000…:86-97`) | Stores every signed event with `applied_at`, so an event can be replayed. |
| `reconcile-deferred-publishes` (cron, every minute, `verifyCronAuth`) | Hosts the new recovery pass as one more port. |

One trap to avoid: `claim_deferred_publishes` leases **any** pending row whose `response_data` has a `deferred` key and resumes it through `process-post` as a Meta container (`20261117120000…`, first branch of the claim). The TikTok row must never carry that key. Its state lives under `tiktok_attempt`.

## 4. Design

### 4.1 The attempt row

Recorded right after `video/init` answers, before the first `PUT`:

```jsonc
// platform_posts: status 'pending', platform 'tiktok', platform_post_id = <publish id>
{
  "tiktok_publish_id": "<publish id>",          // existing key, unchanged
  "account_username": "<as today>",             // same legacy keys the pending insert writes today (index.ts:5141-5143)
  "tiktok_attempt": {
    "version": 1,
    "attempt_started_at": "<posts.processing_started_at of this claim>",
    "recorded_at": "<database clock>",
    "next_check_at": "<recorded_at + 3 min>",   // longer than WORKER_LIFETIME_MS (150 s, deferredPublish.ts:273)
    "give_up_at": "<recorded_at + 24 h>",
    "claimed_until": null,
    "lease_token": null,
    "checks": 0,
    "last_check_at": null,
    "last_observation": null                     // 'pending' | 'unavailable:TOKEN_INVALID' | 'unavailable:PROVIDER_UNAVAILABLE'
  }
}
```

`platform_post_id` holds the publish id, as the pending insert does today, so `lacksProviderPostId` (`tiktokPublishOutcome.ts:70`) keeps working. No token, no upload URL and no caption go into the row. `platform_posts` is readable by its owner through RLS, so the row holds nothing the owner may not see.

### 4.2 Recording the row: reuse or migration

| | **Option R: no migration** | **Option M: additive migration (recommended)** |
|---|---|---|
| Insert | `record_deferred_platform_post` (`20261030090000…`): checks that the account belongs to the post's owner. | New `record_tiktok_publish_attempt`: same owner check, plus the checks below, under the parent lock. |
| Attempt fence | None. A worker whose parent was re-claimed still records and uploads. | Refuses unless `posts.status = 'processing'` and `processing_started_at` equals the claim of this worker. |
| One open attempt per destination | A read in the worker before init. Not atomic. | Enforced in the function: an open or uncertain TikTok row for the same post and account refuses the insert. |
| Lost acknowledgement | A blind retry would insert a second row. | Idempotent on the publish id: the same call returns the row that exists. |
| Lease for the recovery pass | Compare-and-set from TypeScript on a JSON field. There is a precedent (`reconcile-deferred-publishes/deps.ts:194-250`). | `FOR UPDATE SKIP LOCKED` claim with a lease token, like `claim_deferred_publishes`. |
| Clock | The worker's. | The database's. |
| Cost | No schema risk. | Three new functions. No existing function, table or policy changes. Heavy migration gates apply. |

**Why M.** The deciding question is whether a second dispatch can be admitted while the row is pending. Both claims refuse a `processing` post (`claim_post_processing` admits only `pending`/`scheduled`, `claim_post_action_processing` only `failed`/`completed`; both in `20261209100000…`). But a parent can leave `processing` without the worker. `process-post` itself expects it: it stops a fan-out when it finds the parent "canceled, superseded, or content changed" (`index.ts:5254`). A browser is refused only while the public guard switch is on (R6), and service-role writers are not refused at all. A worker that is still alive (up to 150 s) would then record and upload for a claim that no longer exists, while a new claim uploads the same video. Only a fence inside the insert closes that. It is also what `AGENTS.md` rule 1 asks for: the service role bypasses RLS, so the ownership and attempt checks belong in the SQL, not in the caller.

Option R remains valid as a fallback if the debate rejects the migration. Its residual risks are the unfenced window above and a second row after a lost acknowledgement. **This is debate item D1.**

**Migration contents (Option M).** One file, additive only. Each function is `SECURITY DEFINER`, `SET search_path = public, pg_temp`, revoked from `PUBLIC`, `anon` and `authenticated`, granted to `service_role` (ARCHITECTURE §23).

1. `record_tiktok_publish_attempt(p_post_id uuid, p_social_account_id uuid, p_expected_processing_started_at timestamptz, p_publish_id text, p_response_data jsonb) RETURNS jsonb`
   - Locks the post `FOR UPDATE` (the parent lock comes first everywhere else too).
   - Refuses with a reason, without writing: post or account missing; account not owned by the post's owner or not `tiktok` (raise `foreign_key_violation`, as `record_deferred_platform_post` does); publish id empty or longer than 256 characters; `attempt_changed` when the status or `processing_started_at` differs.
   - Returns the existing row with `replay: true` when a TikTok row of this post and account already carries this publish id.
   - Returns `recorded: false, reason: 'attempt_open' | 'outcome_protected'` with the row id when another TikTok row of this post and account is `pending`, or carries `publish_outcome = 'uncertain'`.
   - Otherwise inserts the row of §4.1 and stamps every time from the database clock. It strips a `deferred` key from `p_response_data` if one is passed.
2. `claim_tiktok_publish_checks(p_limit integer DEFAULT 5, p_lease interval DEFAULT '2 minutes') RETURNS TABLE (platform_post_id uuid, post_id uuid, social_account_id uuid, publish_id text, lease_token uuid, checks integer, give_up_at timestamptz)`
   - Claims pending TikTok rows that **have** `tiktok_attempt`, are due, are not leased, and whose account still belongs to the post's owner. `FOR UPDATE OF pp SKIP LOCKED`, limit clamped to 10. Sets `claimed_until` and a fresh `lease_token`.
   - Rows without `tiktok_attempt` are never claimed (§7, legacy rows).
3. `reschedule_tiktok_publish_check(p_platform_post_id uuid, p_lease_token uuid, p_next_check_at timestamptz, p_observation text) RETURNS boolean`
   - Compare-and-set on `status = 'pending'` and the lease token. Clamps the next check to between 30 seconds and 1 hour from now, increments `checks`, stores the observation, clears the lease.

No index in this change. The claim filters on `status = 'pending'` and `platform = 'tiktok'`; the implementer runs `EXPLAIN` on the baseline schema and adds a partial index only if the plan needs one. No terminal write needs a new function: every one goes through `partner_settle_platform_post`.

The generated database types are updated in the same change (ARCHITECTURE §23).

### 4.3 The worker (`postToTikTok`)

New order. Steps marked *new* are the change; the rest is today's code.

1. Creator checks, download, chunk plan: unchanged.
2. *New, before init:* read the TikTok rows of this post and account. A failed read refuses the destination before any provider call (a failed read must not look like an empty one, `AGENTS.md` rule 3). No second row is ever written for a destination that already has an attempt:
   - an earlier row that is still `pending` is **adopted**: the worker makes no provider call and returns `pendingContinuation` with that row's id, so the run reports the destination as still pending and the row keeps being reconciled;
   - an earlier row that was closed as `uncertain` stops the destination with an error marked `selfWroteRows: true`, so the catch writes nothing (`index.ts:5408-5410`). The stored row already says what is known. The retry gates refuse this case before the worker starts (§3); this is the second line of defence.

   This read is only an early exit; the function of §4.2 is the authority.
3. `video/init`: unchanged, except that the log line prints the error code and whether a publish id came back, not the whole answer. Today `index.ts:11693` logs the full init answer, which contains the signed upload URL (ARCHITECTURE §17).
4. *New:* record the attempt (§4.2). On a transport error, call once more; the call is idempotent. If it still fails, or answers `recorded: false`, stop before the upload:
   - `attempt_changed`: throw `TIKTOK_ATTEMPT_SUPERSEDED`. Nothing was uploaded.
   - `attempt_open`: adopt the returned row, as in step 2. Nothing was uploaded, and the unused init expires on TikTok's side.
   - `outcome_protected`: stop as in step 2, with no new row.
   - unknown commit state: throw with `selfWroteRows: true` so the catch writes no second row. If the row did commit, the recovery pass drains it; if it did not, the sweep fails the post as safe to retry, which is true.
5. Review posts: `recordReviewPublishId` still runs, first, exactly as today. The attempt row is recorded for review posts too (debate item D3).
6. Upload chunks. A failure is classified by §4.4.
7. Inline poll with `fetchPublishStatus`, bounded as today (at most 30 checks, 2 s apart) and also by the worker deadline:
   - `complete`: return the result with `pendingPlatformPostId` set, so the existing settle branch (`index.ts:5181-5196`) settles **the same row**. A row the webhook settled first answers `already terminal`; that is a success, not an error.
   - `failed`: throw an error that carries `platformPostId`, so the catch settles the same row as failed. The `picture_size_check_failed` message stays.
   - `pending` or `unavailable`: keep polling until the budget ends. `unavailable` is never an exception.
8. *New, before reporting pending:* replay unapplied events (`applyPendingWebhookEvents`) and read the row again. If it is terminal, report what is stored. Otherwise return `pendingContinuation: true` with `pendingPlatformPostId`.

Changes in the fan-out loop of `index.ts`, kept as small as the file allows (ARCHITECTURE §41: shrink, do not grow):

- The catch settles by `error.platformPostId` when the error carries one and did not write its own rows (`index.ts:5510-5511`).
- The TikTok-only pending insert (`index.ts:5120-5122`, `:5159-5174`) and the in-memory poller (`index.ts:1985-2095`, `:5205-5224`) are removed: nothing reaches them any more.
- After `restore_legacy_pending_post` (`index.ts:5757-5762`), if the restore moved a rolled-up parent back to `processing` and a TikTok row of this run is terminal by now, call `close_post_fanout` again. Without this, a webhook that lands between step 8 and the restore leaves the parent in `processing` until the 20-minute sweep (debate item D7).

The new TikTok logic goes into a new module, `process-post/tiktokPublishAttempt.ts`, with the classification of §4.4 as pure functions. `index.ts` keeps the provider calls and gets shorter.

### 4.4 When a failed upload is a proven failure

A pure function, `classifyUploadFailure`, decides. The upload is **provably incomplete**, and the row may be settled as a plain, retryable failure, when:

- TikTok answered a chunk with an explicit 4xx; or
- any chunk before the last one failed, in any way, because the remaining bytes were never sent.

Everything else is **ambiguous** and leaves the row pending: a 5xx or a transport error on the last chunk (which is the only chunk for a video up to 64 MB). The server may have stored the bytes and lost the answer.

This keeps an ordinary upload rejection retryable within the same run instead of parking it for the horizon. **Debate item D4:** drop this rule and leave every post-record failure pending, if the proof is not accepted.

### 4.5 The recovery pass

A new port in `reconcile-deferred-publishes`, in its own file (`tiktokPublishRecovery.ts`, use case with ports, wired in `deps.ts`, called from `run.ts`). Its failure is isolated like the sweep's: it is logged and never stops the other steps. For each claimed row:

1. Replay unapplied webhook events for the publish id. If the row is terminal now, stop.
2. Read the account's token. A missing account or token is an observation, not an outcome.
3. `fetchPublishStatus`.
   - `complete` / `failed`: `applyTikTokPublishOutcome` with the account id as the fence.
   - `pending` / `unavailable`: reschedule with a backoff of 1, 2, 5, 15, then 30 minutes.
4. Past `give_up_at`: one last check, then the uncertain close of §4.6.

It never calls `process-post`, never uploads, and never calls `video/init`. A crashed pass loses nothing: the lease expires and the row is claimed again. The first check is 3 minutes after the record, so the pass cannot meet a worker that is still alive.

### 4.6 The give-up horizon

Polling must end (ARCHITECTURE §13, §26). After 24 hours without authoritative evidence, the row is settled as `failed` through `partner_settle_platform_post`, with the stored response data plus:

```jsonc
{ "publish_outcome": "uncertain",
  "publish_outcome_reason": "TikTok did not confirm whether this video was published" }
```

and a stable message that tells the customer to look at the TikTok account before posting again. This is not the false failure of the incident: it does not claim that the publish failed, it is not retryable, and the row keeps the publish id. The existing gates then refuse a retry for that destination (§3).

**Debate item D2, left open on purpose.** A `post.publish.complete` webhook that arrives after the close finds a `failed` row and is only logged as `tiktok_outcome_conflict` (`tiktokPublishOutcome.ts:194`). The options:

- **(a) Recommended for this change:** keep that, and make the conflict a `system_logs` row an operator can act on.
- (b) Let signed evidence turn an *uncertain* row into `success`. It needs a new terminal-to-terminal transition, a second parent roll-up and a `post.published` event after a `post.failed` one. That is a separate change.
- (c) Never close; keep the row pending and stop polling. It leaves the post in `processing` for ever.

### 4.7 Webhook races and order

| Order | Result |
|---|---|
| Webhook before the worker's poll returns | The webhook settles the row. The worker's settle answers `already terminal`, or step 8 finds the row terminal and reports it. One row. |
| Webhook after the worker left the row pending | The webhook settles it. The settlement closes the fan-out and readies the one final notification. |
| Webhook lost | The recovery pass settles from the status endpoint. |
| Status says complete, webhook arrives later | `already_terminal`; `publicly_available` still fills the public post id and URL (`tiktokPublishOutcome.ts:185`). |
| Webhook event stored but not applied (database error) | TikTok retries on the 500. The recovery pass also replays it. |
| Duplicate events | Deduplicated by `(event, publish_id, create_time)`. |

`tiktok-webhook/handler.ts` needs no change.

## 5. Files

| File | Change |
|---|---|
| `supabase/migrations/<ts>_tiktok_publish_attempts.sql` | New. §4.2. |
| `supabase/tests/tiktok_publish_attempts.sql` | New pgTAP suite, registered in `scripts/db-harness.sh`; baseline per `supabase/tests/README.md`. |
| `supabase/functions/process-post/tiktokPublishAttempt.ts` (+ test) | New. Record call, pre-init read, `classifyUploadFailure`, pending hand-over. |
| `supabase/functions/process-post/index.ts` | `postToTikTok` reordered; catch settles by `error.platformPostId`; pending insert and in-memory poller removed; init log reduced; re-close after restore. |
| `supabase/functions/reconcile-deferred-publishes/tiktokPublishRecovery.ts` (+ test) | New. §4.5, §4.6. |
| `supabase/functions/reconcile-deferred-publishes/run.ts`, `deps.ts` (+ `run.test.ts`) | New port, wired and summarised. |
| `supabase/functions/_shared/tiktokPublishOutcome.ts` | Only if D2(a): the conflict also writes a log row. Otherwise untouched. |
| `src/integrations/supabase/types.ts` | Regenerated function types. |
| `.github/workflows/ci.yml` | Register the new suites, and three existing ones that no step runs today (§6). |
| `docs/runbooks/` | A short section on the recovery pass: how to read `tiktok_attempt`, how to pause it. |

Not touched: `tiktok-webhook`, `tiktok-check-status`, `tiktok-review`, `tiktok-demo-publish`, `n8n-api`, the n8n node, any UI.

## 6. Tests

Every case asserts three things where they apply: the number of TikTok rows for the destination (always one), the parent status, and exactly one final notification.

**CI gap found while planning.** `tiktok-webhook/handler.test.ts`, `_shared/tiktokPublishOutcome.test.ts` and `tiktok-review/statusRefresh.test.ts` are not named in `ci.yml` (the only TikTok entries are `tiktok-review/errors.ts` and its test, `ci.yml:389`, `:396`), and the suites there are enumerated, not globbed. They do not run today: every `deno test` line of `ci.yml` was read, the other workflow (`owner-analytics-local.yml`) has no TikTok entry, and no step passes `_shared/`, `tiktok-webhook/` or `tiktok-review/` as a directory. Register them as follows. Files under `process-post/` are discovered by "Typecheck and test process-post" (`ci.yml:542-548`) already. `handler.test.ts` and `tiktokPublishOutcome.test.ts` import `esm.sh`, so they join that step, which has an import map. The recovery suite joins `run.test.ts` in "Test deferred publishing and Threads carousel recovery" (`ci.yml:337-345`), which runs with `--no-config --no-lock`; the recovery use case therefore takes its collaborators as ports and imports nothing remote, as `run.ts` does. `statusRefresh.test.ts` has only local imports and joins the step at `ci.yml:391-397` beside `tiktok-review/errors.test.ts`.

| # | Case | Suite | CI step |
|---|---|---|---|
| T1 | **Incident replay:** upload ok, status `PROCESSING_UPLOAD`, then `internal_error` until the budget ends. Row pending with the publish id, post `processing`, no failed row. Then `post.publish.complete`: row `success`, post `completed`. | `process-post/tiktokPublishAttempt.test.ts` + handler test | process-post |
| T2 | Webhook settles the row **while the worker polls**. No second row, worker reports success. | same | process-post |
| T3 | Webhook arrives **after** the worker returned pending. One notification. | `tiktok-webhook/handler.test.ts` | process-post (newly registered) |
| T4 | Status complete first, then `complete` and `publicly_available` events: `already_terminal`, URL filled once. | `_shared/tiktokPublishOutcome.test.ts` | process-post (newly registered) |
| T5 | Record fails: **zero `PUT` calls**, no pending row. | `tiktokPublishAttempt.test.ts` | process-post |
| T6 | Record commits, acknowledgement lost: the second call returns the same row. One row. Upload proceeds once. | same + pgTAP | process-post, Postgres |
| T7 | `PUT` 4xx: same row `failed`, retryable, no `uncertain` marker. | same | process-post |
| T8 | Last chunk 5xx, and last chunk transport error: row stays pending. | same | process-post |
| T9 | A chunk before the last fails: same row `failed`. | same | process-post |
| T10 | Status `FAILED`: same row `failed` with TikTok's reason. | same | process-post |
| T11 | Status answers `access_token_invalid`: row stays pending. | same | process-post |
| T12 | Earlier pending row for the destination: **zero init calls, zero new rows**, the earlier row untouched and handed over as the pending row of this run. Earlier uncertain row: zero init calls, zero new rows. `attempt_open` after init: zero `PUT` calls, zero new rows. | same | process-post |
| T13 | Worker dies after the upload (row pending, nothing else): the recovery pass settles from the status endpoint. | `tiktokPublishRecovery.test.ts` | deferred publishing (`ci.yml:337`, registered) |
| T14 | Recovery order: replay events first; a stored `complete` event settles with no status call. | same | same |
| T15 | Recovery backoff, lease expiry and re-claim; a pass that crashes loses nothing. | same + pgTAP | same, Postgres |
| T16 | Horizon: uncertain close; `post_retry_block_reason` answers `publish_outcome_protected`. | same + pgTAP | same, Postgres |
| T17 | `record_tiktok_publish_attempt`: cross-owner pairing refused, non-TikTok account refused, `attempt_changed`, `attempt_open`, `outcome_protected`, replay. No grant to `anon` or `authenticated`. | `supabase/tests/tiktok_publish_attempts.sql` | Postgres harness (`ci.yml:1134`) |
| T18 | `claim_tiktok_publish_checks` skips rows without `tiktok_attempt`, rows with a `deferred` key, leased rows, and rows whose account changed owner. | same | Postgres harness |
| T19 | `claim_deferred_publishes` never returns a TikTok attempt row. | same | Postgres harness |
| T26 | **The path every Deno case fakes, proved in SQL:** a parent restored to `processing` with one pending attempt row and one settled sibling; `partner_settle_platform_post` alone on the attempt row. The parent becomes `completed`, the notification candidate is readied exactly once, and a second settle call answers `already terminal` and readies nothing. Same for a `failed` settle with the uncertain marker. | `supabase/tests/tiktok_publish_attempts.sql` | Postgres harness |
| T20 | Multi-platform post: Facebook succeeds, TikTok pending. Parent stays `processing`, no final notice; after the webhook, `completed` and one notice. | `process-post/claimAndTikTokFanout.test.ts` | process-post |
| T21 | Restore race: the row settles between step 8 and the restore; the parent ends `completed`. | same | process-post |
| T22 | **Review flow unchanged:** `tiktokReview.test.ts` and `tiktok-review/statusRefresh.test.ts` stay green; one added case shows a pending attempt row is refreshed and that reopen is still refused; `supabase/tests/tiktok_review_lifecycle.sql` stays green. | existing | process-post, `ci.yml:391` (`statusRefresh.test.ts` newly registered), Postgres |
| T23 | **Legacy pending row** (publish id, no `tiktok_attempt`): the webhook still settles it; the recovery pass never claims it. | handler test + pgTAP | process-post, Postgres |
| T24 | The init log contains no upload URL. | `tiktokPublishAttempt.test.ts` | process-post |
| T25 | Allowlist-dropped TikTok destinations and the daily cap behave as before. | `claimAndTikTokFanout.test.ts` (existing) | process-post |

Gates before the PR: `deno check` and the suites above, `npm run lint`, `npm run test`, the Postgres harness, then the Heavy guard skills (`clean-code-guard`, `test-guard`, `waleed-security-reviewer`) by the implementer and one review by the manager.

## 7. Rollout

Order matters, and the runbook is explicit: a merge to `main` deploys the edge functions within about two minutes, and migrations are **not** part of that (`docs/runbooks/deploy-edge-function.md:5`, `:125-133`). `ARCHITECTURE.md` §45 step 11 still says a merge deploys nothing; the runbook is the current truth.

1. Database snapshot, receipt kept (Heavy rule).
2. Apply the migration. It is inert: nothing calls the new functions yet, and no existing object changes.
3. Merge **two PRs**, not one. `main` is squash-merged (every recent commit is a single `(#NNN)` commit; the last merge commit is #477), so two commits inside one PR would deploy together and could not be reverted apart.
   - **PR A, settler:** the migration, its pgTAP suite, the recovery pass, its tests and the CI registration. It contains the migration, so it merges on Waleed's card. It is inert: no row carries `tiktok_attempt` until the producer runs. Confirm one clean cron run of `reconcile-deferred-publishes` in `system_logs` before PR B.
   - **PR B, producer:** `process-post` only. Heavy without a migration.
4. Watch for one day: `system_logs` rows of the recovery pass, the count of pending TikTok rows with `tiktok_attempt` older than 30 minutes (expected near zero), unapplied `tiktok_webhook_events` (expected to fall), and any `tiktok_outcome_conflict`.
5. Verify with one real private (`SELF_ONLY`) post on the owner's test account. This is the first provider call of the whole task and it is the manager's step.

**Legacy rows are not adopted.** Pending TikTok rows that exist before the deploy have no `tiktok_attempt` and are never claimed. Adopting them would close every old one as uncertain at once and emit a `post.failed` event and a notification for each. Whether to drain them is a separate, operator-run decision.

## 8. Rollback

- **Producer only — the supported rollback.** Revert PR B. New posts go back to today's behaviour. The settler stays, so the rows the producer already created keep draining through the recovery pass, the fan-out recovery and the webhook. This is the default rollback.
- **While an attempt row exists, keep the attempt-aware settlement, the webhook and the recovery.** They are what turns stored evidence into a terminal row; removing them leaves rows that only authoritative evidence may close and nobody to close them.
- **No generic manual settlement.** An attempt row is NOT closed by hand through `partner_settle_platform_post`: that function does not know the attempt, the frozen identity or the fan-out scope, so a manual call can roll a cancelled parent up, write a second row for a destination whose outcome is unknown, or skip the notification candidate. The recovery is the only supported way to close it.
- **What the design promises.** The recovery readies the notification candidate exactly once and refuses a consumed one. That is ONE NOTIFICATION CLAIM — the existing consumer owns the delivery, and this design does not promise exactly-once delivery.
- **Migration.** Leave it in place. Unused functions do nothing. Dropping them is a later, separate migration, only once no pending row carries `tiktok_attempt`.
- **Pause the recovery pass without a deploy.** Not available in this design. If the debate wants a switch, it is an `app_settings` key read by the port (debate item D8).

## 9. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | The post-level result changes for a TikTok destination that is still processing when the worker returns. Today the run counts it as a success and announces at once; after the change it is pending and the one final notice goes out when TikTok confirms. `source=api` callers see `processing` for longer. | Intended: it is the approved "pending until evidence". T20 pins it. **Debate item D5.** |
| R2 | A provider-side stall keeps a post in `processing` for up to 24 hours. | Horizon and backoff are constants in one place. **D6.** |
| R3 | The uncertain close is a visible failure for a post that may be live, and a late webhook cannot repair it. | D2. The row keeps the publish id, so the operator can settle it. |
| R4 | `process-post/index.ts` is 13,629 lines and legacy-critical. A reordered `postToTikTok` can disturb neighbours. | New logic in its own module; the diff in `index.ts` is mostly removals; T20, T25 and the existing fan-out suite. |
| R5 | Review flow regressions. | Traced: the only triggers on `platform_posts` are two delete guards (`20261003120000…:360-366` for TikTok, `20261118200000…:94-99` for YouTube) and the Instagram story enqueue (`20261108160000…:100`). None reacts to a new pending TikTok row, and a browser can no longer insert or update these rows (`20261209100000…:2922-2924`). The review side reads the row, it is not driven by a trigger. A pending attempt row makes `tiktok_review_post_in_flight` true earlier (before the upload instead of after it), so a review post cannot be deleted during the upload; that is the intended lock. T22. **D3.** |
| R6 | How a parent leaves `processing` while its worker is alive. Traced: with the public guard on, a browser cannot (`posts_guard_public_write`, `20261209100000…:1366-1387`: a status may only move between `pending` and `scheduled`, and a post being published cannot be changed). The guard is a rollout switch (`app_settings.post_quota_rollout`, `post_public_guard_enabled`), and its production value was not read, because no production call was allowed. With the guard off the owner's update policy applies, and `trg_posts_invalidate_rollup` exists for exactly that owner cancellation (`20261117120000…:28-58`). Service-role writers (the stale sweep, `restoreUnpublishedClaim`, the API edit and cancel routes) were not all traced. | The fence in §4.2 covers every writer, whatever the switch says. If the debate accepts the guard as permanent and the service-role writers as safe, Option R is enough (D1). |
| R7 | A recovery pass under a stale lease writes after another pass. | Every write is compare-and-set on the lease token; terminal writes are idempotent. T15. |
| R8 | The token of the account is invalid for the whole horizon. | The webhook needs no token. Otherwise the row closes as uncertain, which is the truthful answer. |
| R9 | Facts about TikTok that this plan could not check, because no external call was allowed: how long a publish id stays readable, how long the upload URL is valid, and the full list of status error codes. | The implementer confirms them in TikTok's documentation before fixing the constants. The design does not depend on any error-code list: every error is `unavailable`. |

## 10. Debate items for Astra

| # | Question | Recommendation |
|---|---|---|
| D1 | Additive migration, or reuse only (§4.2)? | Migration. |
| D2 | End state at the horizon and late contradicting evidence (§4.6). | (a) now, (b) as a follow-up. |
| D3 | Record the attempt row for review posts too? | Yes, with T22. |
| D4 | Fail fast on a provably incomplete upload (§4.4)? | Yes. |
| D5 | Remove the in-memory poller and announce only at the real end (R1)? | Yes. |
| D6 | 24 h horizon, 3 min first check, backoff steps. | As written, pending R9. |
| D7 | Restore race: re-close from TypeScript, or a SQL guard like `restore_youtube_pending_post`? | Re-close from TypeScript; the sweep is the backstop. |
| D8 | A kill switch for the recovery pass? | No, unless the debate asks. |

## 11. Evidence index

- `supabase/functions/process-post/index.ts`: `:402-473` settle wrapper; `:1985-2095` in-memory poller; `:5010-5019` TikTok call site; `:5085-5095` pending continuation; `:5120-5224` pending insert and poller start; `:5235`, `:5406-5581` catch and failure settle; `:5613-5818` parent roll-up; `:11460-11846` `postToTikTok`.
- `supabase/functions/_shared/tiktokContentPostingApi.ts:213-262` status reader; `_shared/tiktokPublishOutcome.ts` outcome writer and event replay.
- `supabase/functions/tiktok-webhook/handler.ts` signature check, event store, apply.
- `supabase/functions/tiktok-review/statusRefresh.ts:116-237` review refresh; `process-post/tiktokReview.ts:98`, `:192` review claim and publish id record.
- `supabase/functions/reconcile-deferred-publishes/run.ts`, `deps.ts:674-861` ports.
- Migrations: `20261002150000_tiktok_review_lifecycle.sql:86-108`; `20261003120000_tiktok_review_post_lock.sql` (`tiktok_review_reopen_allowed`); `20261030090000_record_deferred_platform_post.sql`; `20261116120000_threads_image_durable_completion.sql:367-422`; `20261117120000_threads_image_inline_completion.sql` (`claim_deferred_publishes`, `restore_legacy_pending_post`, settle body); `20261118120000_youtube_resumable_upload_sessions.sql` (sweep, `partner_close_ambiguous_destination`, `claim_post_completion_work`); `20261118190000_post_action_processing_claim.sql:54-76`, `:225-245`; `20261119120000_close_post_fanout_safe_timestamp.sql`; `20261209100000_post_quota_reservation_schema.sql` (both claims, `:2545-2575`).
- `.github/workflows/ci.yml:336-345`, `:542-548`, `:1134`; `docs/runbooks/deploy-edge-function.md:5`, `:125-133`.

Not done, by the brief: no production or provider call, no `mem0` recall, no brainstorming round (the design was already approved), no code change.

## 12. Debate outcome — Codex Astra, one round, 2026-12-16 (binding)

The debate round has run. Every item of §10 is decided, and the decisions below
override the corresponding paragraphs above wherever they differ. Nothing else
in this plan changes.

### D1 — Option M is mandatory, whatever the public guard says

The additive migration of §4.2 is not a fallback: it is the design. The
`posts_guard_public_write` switch (R6) is **not** accepted as the fence,
because service-role writers bypass it entirely. Concretely:

- the SQL takes the **parent lock first**, then validates, under that lock:
  the account is an **active owner** of the post, the destination is **TikTok**,
  the post **content is unchanged** (`md5` of the same content shape
  `close_post_fanout` builds, stored as a hash — no caption is copied into the
  row), and the **current processing attempt** is the caller's
  (`status = 'processing'` and `processing_started_at` equal);
- registration is **durable before the first upload byte**;
- a replay with the **same publish id** is idempotent and returns the existing
  row, and grants **no secondary dispatch authority** (the attempt fence runs
  first, so a superseded worker never gets the row back);
- a target that is **successful, pending, or protected** forbids a re-upload:
  `attempt_open`, `already_published`, `outcome_protected`;
- a changed claim or an unknown acknowledgement allows **no `PUT` and no extra
  failed row**.

### D2 — (c): never close; stop polling and alert

§4.6 is replaced. After 24 h without authoritative evidence the row is **not**
settled as `uncertain`. It stays `pending`, `polling_stopped_at` is recorded in
`tiktok_attempt`, an operational alert is written, and retry stays blocked
(`post_retry_block_reason` already answers `publish_in_flight` for a pending
row). Late authenticated evidence — a signed webhook, a replayed saved event —
must still settle **the same attempt**.

Bounded saved-event replay runs **independently of the provider polling
cutoff**: the pass replays stored events first, even for a row whose horizon has
passed, and only then decides whether to stop polling.

### D3 — review flow: atomic submission id + attempt, guarded orphan

The review submission's provider publish id and the attempt row are recorded
**atomically** (one SQL function, PR B). The orphan settle of
`tiktok-review/statusRefresh.ts` must run **under the same parent lock** and
must refuse when a TikTok row for the post and account already exists, so an
orphan can never create a second row. Reopen behaviour
(`tiktok_review_reopen_allowed`) is preserved.

### D4 — no blanket 4xx proof

§4.4 is narrowed. A `4xx` is **not** by itself proof that nothing was sent: a
`416` on the final chunk, or any ambiguous final-chunk answer, leaves the row
**pending**. Only a **proven non-send** (a chunk before the last one failed, so
the remaining bytes never left) or an **authoritative provider failure** (the
status endpoint answering `FAILED`, or a signed `post.publish.failed`) settles
the row as a plain failure.

### D5 — one exact target everywhere

Cron, status, review and webhook all settle **exactly one account, one publish
id and one attempt**. An ambiguous match (more than one owned candidate row) is
**rejected**, never guessed, and the event stays **unapplied** so it can be
replayed. On an already-terminal row the **actual stored winner** is read back
rather than re-derived; a `complete` event with no public id is enough to
settle, and a later `publicly_available` only **enriches** the stored row.
Webhook authentication, partner events and the single final notification after
all destinations are preserved.

### D6 — polling cadence and a shared budget

First recovery poll **≈ 3 min** after registration, then bounded backoff with
jitter. Status queries are limited to a **shared 30 per minute per token**,
counting the worker's own polls — the budget is durable in the database, so the
worker (PR B) and the recovery pass consume the same counter. The existing
reader `fetchPublishStatus` is reused, and a token that answers invalid is
**not polled again** until the stored account row changes.

### D7 — atomic SQL settlement; no revival

Settlement is one SQL transaction under the parent lock:

- late evidence may settle an **old target** without **reviving a cancelled or
  replaced parent** — the row settles, the parent is not rolled up;
- the **original fan-out scope** is recovered durably (the existing
  `enroll_post_notification_recovery` candidate) when a worker dies before it
  closes; **missing sibling outcomes are never guessed and nothing is
  republished**.

### D8 — isolation, bounds, observability; no new rollout key

The recovery pass is isolated like the sweep: its failure is logged and never
stops the other steps. Batches and the pass deadline are bounded, every write is
a **lease-guarded compare-and-set**, logs are sanitized, and **no new rollout
key** is introduced. Rolling the functions back leaves settlement intact: the
webhook and the status reader keep matching `response_data->>'tiktok_publish_id'`.

### What this changes in the file list and the tests

- `supabase/migrations/20261216120000_tiktok_publish_attempts.sql` carries
  `record_tiktok_publish_attempt`, `claim_tiktok_publish_checks`,
  `reschedule_tiktok_publish_check`, `stop_tiktok_publish_polling`,
  `settle_tiktok_publish_attempt`, `settle_tiktok_orphan_publish`,
  `reserve_tiktok_status_query` and its budget table.
- §4.6's uncertain close and its test T16 are replaced by the stop-polling
  behaviour; the retry block is proven through `post_retry_block_reason`.
- New proofs required by the decisions: changed claim, unknown acknowledgement,
  concurrent registration, cancelled and superseded parent, foreign account,
  expired lease, orphan race, worker crash before fan-out close, delayed
  webhook beyond 24 h, duplicate and conflicting ids, late URL, confirmed
  failure, failed-event replay.

### Implementation note — PR A, 2026-12-16 (no decision changed)

The decisions above were implemented across **two** additive migrations. The
first (`20261216120000`) creates the objects; the second
(`20261216130000_tiktok_publish_attempt_contract.sql`) replaces their bodies and
signatures, because a plpgsql function cannot change its argument list in place
and nothing depends on the first definitions yet:

- **D1:** `record_tiktok_publish_attempt` now requires the snapshot or the
  canonical digest the worker read **before** `video/init`, compares it under
  the parent lock (ordered media, caption, normalised platform settings, target
  scope), and refuses an inactive or re-bound account. `record_tiktok_review_publish_attempt`
  writes the review submission's publish id and the attempt row in one
  transaction.
- **D2c:** `claim_tiktok_publish_event_work` makes the saved-event replay and the
  horizon reachable for the rows the polling claim cannot take, with no provider
  call; `reschedule_tiktok_publish_event_check` keeps that work bounded.
- **D3:** `settle_tiktok_orphan_publish` takes the submission id and verifies the
  submission, its publish id and that it is still the current one.
- **D5:** an ambiguous or contradicting replay is refused instead of falling
  through to polling; an already-terminal row answers with the stored winner.
- **D6:** the budget ceiling is thirty whatever the caller passes, and the review
  refresh of a durable row draws from it.
- **D7:** `recover_tiktok_publish_fanout` closes the fan-out a dead worker never
  closed, under the parent lock, from the original scope, without republishing
  and without guessing a missing sibling's outcome.
- **D8:** every hand-back compares against a **live** lease, and the settlement
  accepts the caller's lease token.

The two-session proof is `supabase/tests/tiktok_publish_attempts_races.sql`.

### Implementation note — PR A, second pass, 2026-12-16 (no decision changed)

Three defects survived the first pass and were reproduced against the real
migrations. A third additive migration
(`20261216140000_tiktok_publish_fanout_recovery.sql`) closes them:

- **an early success and a dead worker left the post to the generic sweep.** A
  signed webhook settles the row while the worker is alive, the worker dies
  before it closes the fan-out, and neither publish claim ever returns the
  terminal row again — so `sweep_stale_processing_posts` wrote "Safe to retry"
  for the unknown sibling and closed the parent without a ready candidate. The
  sweep now hands such a post to the fan-out recovery and writes nothing, and
  `claim_tiktok_publish_fanout_work` makes the recovery claimable on its own
  (terminal and pending rows, past the quiet boundary, no provider call).
  `restore_legacy_pending_post` keeps the notification candidate of a
  same-attempt restore, and the recovery re-closes a frozen scope instead of
  losing the pending notice or resetting a consumed one.
- **the recovery echoed its row argument without verifying it.** It now requires
  a durable TikTok result of the same post, live owner, attempt, content and
  target scope, and refuses an absent, foreign, stale or out-of-scope result
  before anything is written.
- **the admission fell back to the caller's scope.** The intended scope is read
  from the database (the durable attempt scope, otherwise the post's own
  selection), a caller-supplied scope may only agree with it, and the TikTok
  identity is required on both sides.

The same pass also made the digest timezone-stable (`TimeZone=UTC`, honestly
STABLE), kept a hand-back that made no provider call from counting a check,
made a terminal row answer with its stored winner whatever the caller's lease
says, refused to let a failing row starve the claim, and made the review reader
log the reason an orphan was refused and every outcome it could not act on.

### Implementation note — PR A, third pass, 2026-12-16 (owner decision, no debate item changed)

The owner decided the retention question the runbook used to record as open: a
**limited attempt receipt** outlives a social-account deletion and dies with the
post. The fifth additive migration (`20261216160000_tiktok_attempt_receipts.sql`)
implements it. Like the rest of PR A it is inert until the producer deploys,
because only a row carrying `tiktok_attempt` gets a receipt.

- **Strict minimality.** The table is `post_id` (FK to `posts`, `ON DELETE
  CASCADE`), `publish_id`, `account_fingerprint`, `attempt_started_at` and
  `outcome` — nothing else: no surrogate id, no timestamps, and the composite
  key `(post_id, publish_id)`. The fingerprint is
  `encode(sha256(convert_to(platform_user_id || '|' || post_id::text,
  'UTF8')), 'hex')`: post-scoped, one-way, and never described as anonymous. It
  is unkeyed, so it does not hide an identity from a party who already holds it
  together with the post id. No token, caption, media, handle, creator id,
  account metadata, provider payload, reason text or owner data is stored.
- **Isolation.** RLS on with no policy, privileges revoked from `anon` and
  `authenticated`, every function `SECURITY DEFINER` with a pinned
  `search_path` and taking the receipt's own post.
- **Written from the verified frozen identity, never afterwards.** An
  `AFTER INSERT` trigger writes the receipt inside the registration transaction,
  from `tiktok_attempt.account_platform_user_id`, and only for a row whose
  account belongs to the post's owner, is a TikTok account and matches the
  post's current attempt. There is **no `ON CONFLICT DO NOTHING`**: a second row
  for the same post and publish id fails the registration instead of granting a
  second dispatch.
- **Monotonic outcome.** The `AFTER UPDATE` sync writes only while the receipt
  is `pending`; a terminal winner is never rewritten by a generic write, and the
  settlement reads it back instead of re-deriving it.
- **The gate is one identity.** `tiktok_attempt_receipt_blocks` matches the
  fingerprint and nothing else, and `post_retry_block_reason` answers only for a
  TikTok account of the post's own owner: a Facebook sibling and another TikTok
  identity of the same post are never blocked.
- **A late confirmed result closes the parent it would strand.**
  `close_tiktok_attempt_receipt_parent` runs under the parent lock, requires the
  parent to still be processing, the receipt to belong to the CURRENT attempt,
  and the enrolled candidate's attempt identity and content digest to still
  match; it classifies the whole frozen scope before it writes, refuses on a
  foreign pending row or an open provider session, marks an unknown sibling with
  the non-retryable ambiguous marker, refuses when the receipt's destination
  cannot be identified, and counts the receipt's outcome in the roll-up. It
  revives nothing and invents no sibling outcome.
- **The sweep owns nothing.** A post whose CURRENT attempt has receipts belongs
  to the receipt path and is never swept, so no destination of an unknown
  outcome is labelled safe to retry; a receipt of an older attempt never freezes
  the post that superseded it.
- **The cron path after a disconnect.** `claim_tiktok_publish_receipt_events`
  hands out the publish ids of saved, unapplied events whose row is gone and
  whose receipt still answers; the recovery pass replays them with no live row,
  no token and no provider call, and a failed application stays unapplied for
  the next pass.
- **Contradictions stay unapplied.** `settleReceipt` returns `already_terminal`
  only for agreeing proof; a failed event against a successful receipt (or the
  reverse) is a `conflict` with a sanitized log and no `applied_at`, and a
  parent close that a state change can resolve keeps the evidence unapplied.
- **Claim-bound account read (unchanged from the previous pass).**
  `readAccount` refuses with `claim_identity_missing` **before any read** when
  the claim carries no expected owner or no frozen identity, and its single
  statement also requires `auth_provider = 'native'`.

Files: the migration; `supabase/tests/tiktok_publish_attempts.sql` (K1–K18) and
`supabase/tests/tiktok_publish_attempts_races.sql` (case I, two sessions);
`supabase/functions/_shared/tiktokPublishOutcome.ts` and its test;
`supabase/functions/reconcile-deferred-publishes/tiktokPublishRecovery.ts`,
`deps.ts`, their tests and the new `tiktokRecoveryPorts.test.ts`;
`src/integrations/supabase/types.ts`; `.github/workflows/ci.yml`;
`docs/runbooks/tiktok-publish-recovery.md`. The owner's privacy disclosure
files are not touched by this pass.

**Reported, not built:** the receipt stores no account id, so its destination is
only identifiable when exactly one destination of the frozen scope lost its
account or still carries the identity the receipt was taken for; two such
destinations, or an account re-bound to another identity, make the close refuse
instead of guess. A closed parent also has no result row for the receipt's
destination, so its final notification carries no URL. Both would need extra
retention the owner has not approved.

Gates: the full isolated harness (`scripts/db-harness.sh`, including
`supabase/manual-sql`), the exact CI Deno suites, `deno check`, `npm run
typecheck`, the three Heavy guard skills. `npm run lint` still reports the
pre-existing `no-explicit-any` findings inherited from `996d3350` in
`_shared/tiktokPublishOutcome.test.ts` and `tiktok-webhook/handler.test.ts`; they
are not suppressed.

### PR A final receipt and notification checks

The sixth migration, `20261216170000_tiktok_receipt_revalidation.sql`, adds a
bounded pass for current attempts whose terminal receipts could not close the
parent immediately. It preserves the original target scope when the worker
closed the fan-out while waiting for a result. The notification worker passes
its observed status, authorized result IDs and detached results to
`claim_legacy_notification_snapshot`. A mismatch under the parent lock leaves
the notification available for another attempt. A missing RPC stops processing
before the worker can claim a notice.

Use `supabase/tests/tiktok_receipt_revalidation.sql` for the queue and claim
checks and `supabase/functions/process-post/threadsImageResume.test.ts` for
the notification-only handler. Follow the migration and consumer order in
[the recovery runbook](../../runbooks/tiktok-publish-recovery.md).
