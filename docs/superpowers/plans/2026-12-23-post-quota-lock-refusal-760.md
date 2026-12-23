# Retryable post quota lock refusal (#760): specification and plan

## 1. Scope and tier

This is the **Medium** unit for [US3](../../specs/2026-12-23-publish-stabilization-track.md#L99-L101), based on `origin/main` at `25f850cc` on 23 December 2026. A caller retrying a failed post must be able to distinguish a temporary admission conflict from a full quota or an operation whose outcome is unknown. This is a bounded error-mapping fix, not a change to who may publish or how quota is charged. It can run during the US1 approval wait and precedes US2 ([track decisions D2 and D3](2026-12-23-publish-stabilization-track.md#L34-L35)).

The implementation is limited to [enqueue-post-publish/run.ts](../../../supabase/functions/enqueue-post-publish/run.ts#L155-L175), [_shared/postProcessingClaim.ts](../../../supabase/functions/_shared/postProcessingClaim.ts#L443-L461) and [process-post/index.ts](../../../supabase/functions/process-post/index.ts#L4061-L4120), plus the three Deno test files in §6. Paths under `supabase/functions/` are abbreviated below. All line references describe the base revision. The [track plan](2026-12-23-publish-stabilization-track.md#L5) records the missing Spec Kit scripts and templates; §§4, 6 and 7 keep acceptance and ordered tasks together here.

Do not change the enqueue HTTP adapter, browser, n8n API, scheduler, ordinary processing claim, `publish_now`, Story retries, provider code, SQL, migrations, CI, deployment configuration or track documents. This unit changes no production state, settings or `post_quota_rollout` value. **PR 3a and PR 3b remain on HOLD** ([release boundaries](2026-12-23-publish-stabilization-track.md#L167)).

## 2. Root cause, with evidence

The [#731 review record, line 121](2026-12-19-post-quota-races-731-tasks.md#L121) records the injection at issue. A comparison of `d19b58fe` with `25f850cc` shows no changes in the three implementation files, the enqueue adapter or the #731 migration. Both 500 paths still exist. Neither marks the error as permanent explicitly; both discard the information that would distinguish a safe new submission from an unknown outcome.

**Enqueue, with or without replacement media.** [index.ts:73–79](../../../supabase/functions/enqueue-post-publish/index.ts#L73-L79) chooses `request_post_retry_with_media` when replacement IDs are present and `request_post_retry` otherwise. Both execute `if (error) throw error;` before parsing a result. In [run.ts:155–175](../../../supabase/functions/enqueue-post-publish/run.ts#L155-L175), `const retry = await deps.requestPostRetry(body.post_id, callerId, body.account_ids, body.replacement_media_ids);` therefore never produces an `accepted` or `refused` result. Only acceptance reaches `accept` and its kick ([lines 75–89](../../../supabase/functions/enqueue-post-publish/run.ts#L75-L89)). The exception goes to [run.ts:229–232](../../../supabase/functions/enqueue-post-publish/run.ts#L229-L232):

```ts
} catch (error) {
  const message = sanitizeErrorMessage(error);
  await deps.logRefusal(refusalRow("enqueue_failed", input.callerId, { post_id: parsed.data.post_id, error: message }));
  return { status: 500, body: { error: message } };
```

[The adapter, lines 141–142](../../../supabase/functions/enqueue-post-publish/index.ts#L141-L142), returns `restrictedJsonResponse(req, response.body, response.status)`. That explains the 500, one log attempt and zero kicks. The separate `readQuotaRefusal(error)` call is inside `requestImmediatePublish`, not retry ([run.ts:116–127](../../../supabase/functions/enqueue-post-publish/run.ts#L116-L127)).

**Action claim.** [postProcessingClaim.ts:500–539](../../../supabase/functions/_shared/postProcessingClaim.ts#L500-L539) declares `error: { message: string } | null` and calls `supabase.rpc("claim_post_action_processing", …)` with the post, owner, lease and targets. Every returned RPC error enters `if (error)` and yields `claimed: false`, `error: CLAIM_UNAVAILABLE_MESSAGE`, `reason: null` and `quotaRefusal: null`. The wrapper never examines the SQLSTATE. Only a *returned result* can reach `reason === "tiktok_daily_cap"` ([lines 547–561](../../../supabase/functions/_shared/postProcessingClaim.ts#L547-L561)). [process-post/index.ts:4068–4075](../../../supabase/functions/process-post/index.ts#L4068-L4075) writes `metadata: { event: "action_processing_claim_unavailable", post_id },` and executes `return createErrorResponse(CLAIM_UNAVAILABLE_MESSAGE, 500);` before dispatch. A rejected RPC promise instead escapes the wrapper to `return createErrorResponse(message);` in the [outer catch, lines 5950–5953](../../../supabase/functions/process-post/index.ts#L5950-L5953), whose [default status is 500](../../../supabase/functions/process-post/index.ts#L1366-L1370).

The action caller already took a **separate lease**. [n8n-api/postActions.ts:2354–2383](../../../supabase/functions/n8n-api/postActions.ts#L2354-L2383) selects failed targets and [sends the lease](../../../supabase/functions/n8n-api/postActions.ts#L1990-L2016). An unrecognised 5xx means `pending`, not a final refusal ([lines 2049–2066](../../../supabase/functions/n8n-api/postActions.ts#L2049-L2066)). The caller retains the lease and returns 202 `results_pending` ([lines 2383–2393](../../../supabase/functions/n8n-api/postActions.ts#L2383-L2393)). The issue's 500 describes `process-post`, not that outer API.

## 3. What the database guarantees

In reservation mode the retry checks a conservative set of new, owner-bound TikTok targets **before** deciding whether the cap is enabled. It must see a cap change committed while it waits ([#731 migration:1158–1194](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1158-L1194), [1244–1253](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1244-L1253)). The loop allows three attempts, with the shorter of one second and a positive caller limit per lock acquisition. It takes the quota row before the profile share lock, catches `lock_not_available` and tests `v_locked`, not loop completion ([lines 1195–1232](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1195-L1232)). This is not a three-second bound on the RPC ([#731 plan:40–43](2026-12-19-post-quota-races-731.md#L40-L43)). [Lines 1234–1237](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1234-L1237) say:

```sql
IF NOT v_locked THEN
  RAISE EXCEPTION 'POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.'
    USING ERRCODE = '40001';
END IF;
```

A confirmed exception from one of these RPCs aborts **that RPC's transaction**. It does not merely return a negative result. The following boundaries explain what rolls back:

- [request_post_retry:3448–3516](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3448-L3516) and [claim_post_action_processing:3706–3761](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3706-L3761) are the two direct retry-admission callers. Neither catches the exception. Any earlier classification touch rolls back. The former cannot commit failed-result deletion, pending status, retry marker or stamp. The latter cannot commit a processing transition, timestamp or dispatch snapshot. A successful retry may replace eligible failed rows; protected evidence must remain ([lines 3464–3488](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3464-L3488)).
- [request_post_retry_with_media:17–46](../../../supabase/migrations/20261118121000_post_retry_replacement_media.sql#L17-L46) locks the post, checks owned media, calls `request_post_retry` and updates media only on acceptance in the same transaction. No replacement can commit alone. [Case L](../../../supabase/tests/post_quota_reservation_races.sql#L1114-L1119) calls [the raw admission helper](../../../supabase/tests/post_quota_reservation_races.sql#L685-L699), not either Edge endpoint. Its [assertions L1–L6](../../../supabase/tests/post_quota_reservation_races.sql#L1168-L1181) check the holder, typed failures, unchanged timeouts and no new addition.
- The [insert and update statement triggers](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L2964-L2976) also call `posts_admit_reservations`, which raises [the same pair](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L503-L506). The signal proves rollback, not which lock failed. SQLSTATE alone is insufficient: [mode change uses `40001` too](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L541-L547). The [ordinary claim](../../../supabase/functions/_shared/postProcessingClaim.ts#L319-L342) runs on the [non-action branch](../../../supabase/functions/process-post/index.ts#L4121-L4153); do not change it.
- The [ordinary claim's single refusal row](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1668-L1691) and the [action claim's logged lease refusal](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3592-L3609) are **returned** refusals. A [full-cap admission logs once and returns a quota](../../../supabase/migrations/20261219185000_post_quota_reservation_races_731.sql#L1341-L1377); neither caller inserts a second SQL row ([3457–3462](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3457-L3462), [3714–3719](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3714-L3719)). A raised lock exception cannot leave a durable log inside its aborted transaction. The Edge log is essential.

Rollback says nothing about another transaction, the pre-existing action lease, previous publications or the success of the next request. A timeout, connection reset, unreadable response or other `40001` is not this proof. Never infer that a lost answer means that nothing committed ([enqueue kick boundary](../../../supabase/functions/enqueue-post-publish/run.ts#L75-L89), [action uncertainty rule](../../../supabase/functions/n8n-api/postActions.ts#L2058-L2066)).

## 4. Scenarios

Use the [Case L starting state](../../../supabase/tests/post_quota_reservation_races.sql#L1058-L1075) with the [cap disabled](../../../supabase/tests/post_quota_reservation_races.sql#L214-L215): an owned failed post, original media, a new eligible TikTok target, failed evidence and no processing claim. For enqueue there is no live action lease; for action use a matching live lease ([enqueue guard](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3354-L3372), [action guard](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3592-L3613)). **Lock** means the structured exception in §3. **Conflict** means this exact Edge response, with HTTP 409 and no quota, SQL detail, stamp or acceptance:

```json
{"error":"This retry was not accepted. Please try again shortly.","code":"POST_QUOTA_LOCK_UNAVAILABLE","retryable":true}
```

Apply these assertions to **every** scenario: each valid request makes one admission RPC and never replays it. Each refused leg must log once at its Edge boundary before returning, make no kick or provider call, enqueue nothing, leave media and failed evidence intact and create no processing claim. Never restore an unowned claim. For an ambiguous leg, assert no **additional** writes, cleanup, release or dispatch by the handler; do not assert that the database rolled back. Count successful work separately. A second request below is an explicit new caller action after the first response, never an internal retry.

| ID | Starting state and injection | Expected result and additional assertions |
| --- | --- | --- |
| S1 | A plain enqueue receives Lock. The holder then releases and a fresh request is accepted. | The first answer is Conflict. The second is 202 with one committed enqueue and one kick using the exact returned stamp. Only the first request logs a refusal. |
| S2 | An enqueue supplies two owned replacement IDs in order. Inject Lock, then accept a fresh request with the same IDs and targets. | Conflict leaves the original media intact. The second answer is 202. Only the media RPC runs, once per request, with one replacement, one enqueue and one stamped kick in total. |
| S3 | An action receives Lock. After the caller releases its lease, submit a fresh live lease and return a valid claimed snapshot. | Conflict has no claim timestamp or snapshot in the wrapper. The fresh claim alone supplies its exact timestamp and allowlist. Only this request may dispatch once; a successful fixture settles with HTTP 200 and no stranded processing state. |
| S4 | Keep the lock held across two explicit enqueue requests, both without and with replacement media. | Both answers are Conflict. Count two RPCs and two refusal logs per variant, no accepted stamp, no fallback to plain retry and no pending work. |
| S5 | Keep the lock held for two separately leased action requests. | Both answers are Conflict. Count two action refusal logs and one release of each matching outer lease. The caller must not report `results_pending` or clear failed results. |
| S6 | Lose the enqueue reply, including a simulated commit followed by a connection reset. Run both media variants. | Return the existing 500 with `enqueue_failed`, no retry signal or kick. Leave any committed request untouched and do not call the RPC again to discover its outcome. |
| S7 | Return a connection error from the action RPC or reject its promise, with the outcome unknown. | Return a generic 500, not Conflict. Record `action_processing_claim_unavailable` once. The outer caller keeps the protective lease and answers 202 `results_pending`; never claim again or undo a possible commit. |
| S8 | Enable the cap in the fixture and return `refused` with `tiktok_daily_cap` and a valid quota on either enqueue variant. | Preserve 409 `quota_exceeded`, `TIKTOK_DAILY_CAP_EXCEEDED`, the quota and the existing refusal log. Do not mark the result retryable ([run.ts:165–169](../../../supabase/functions/enqueue-post-publish/run.ts#L165-L169)). |
| S9 | Return the same full-cap result to a live action claim. | Preserve 429 `TIKTOK_DAILY_CAP_EXCEEDED`, the parsed quota and `action_processing_claim_quota_refused`. The caller releases its lease ([handler:4082–4099](../../../supabase/functions/process-post/index.ts#L4082-L4099), [caller:2394–2407](../../../supabase/functions/n8n-api/postActions.ts#L2394-L2407)). |
| S10 | At both boundaries inject mode change, bare `40001`, `55P03`, `57014`, a wrong or missing code, a prefixed or extended lookalike token, or lock text only in `details`. | Each is a generic 500 without the transient fields. Keep the respective failure log from S6 or S7. No generic fault authorizes release or resubmission. |
| S11 | After Conflict a new action presents an expired lease or a now-protected destination. Return `claim_not_live` or `targets_not_admissible`. | Keep the ordinary 409 and `action_processing_claim_refused`, without the transient code. Both attempts log, neither dispatches, and the old lease cannot authorize a new claim ([handler:4100–4112](../../../supabase/functions/process-post/index.ts#L4100-L4112)). |
| S12 | An enqueue is accepted but registering its kick throws, even with lock-shaped error fields. | Keep 202, one committed enqueue, one kick attempt and one `publish_kick_failed` log. Never return Conflict or repeat admission after acceptance ([run.ts:75–89](../../../supabase/functions/enqueue-post-publish/run.ts#L75-L89)). |

## 5. Design options and the choice

**Choose (a): return the same typed conflict from both functions, without an internal retry.** The caller can make a new submission; only the exact code together with `retryable: true` invites it. HTTP 409 alone is not that signal. A 409 is a definitive refusal of this attempt for the [existing action caller](../../../supabase/functions/n8n-api/postActions.ts#L1956-L1959). It [releases the matching lease and skips cleanup](../../../supabase/functions/n8n-api/postActions.ts#L2408-L2432), whereas a new 503 would strand a known-refused action behind `results_pending`. The [existing 409 regression](../../../supabase/functions/n8n-api/postActions.test.ts#L3054-L3072) checks release and preservation of failed rows. No new release call belongs in `process-post`.

**(b) One additional admission attempt after proven rollback** could hide short contention. It would have to repeat the whole matching RPC, including media ownership checks or live lease validation, never just the inner SQL helper. The SQL loop already waits three times per §3. Another RPC consumes a variable share of the [worker's 150-second lifetime, possibly already partly used](../../../supabase/functions/process-post/deferredPublish.ts#L267-L278), and the [action caller's 40-second deadline](../../../supabase/functions/n8n-api/postActions.ts#L1757) covers [headers and body](../../../supabase/functions/n8n-api/postActions.ts#L1981-L1986). A lost answer would turn a known refusal into uncertainty. Retry creates a [fresh request stamp](../../../supabase/migrations/20261209100000_post_quota_reservation_schema.sql#L3322-L3332); the [existing stamp reuse](../../../supabase/functions/enqueue-post-publish/run.ts#L176-L192) is for eligible `publish_now` requests, not an idempotency key for retries.

**(c) Retry enqueue internally but return Conflict for actions**, or the reverse, would leave one path with that extra wait and two different recovery rules. The media transaction and the leased claim both need fresh validation. Neither warrants a second RPC. Option (a) keeps a single log boundary and avoids replay by construction, consistent with [constitution II, III and V](../../../.specify/memory/constitution.md#L11-L37) and [architecture §§16–17](../../../ARCHITECTURE.md#L553-L611) and [§26](../../../ARCHITECTURE.md#L827-L841). Never change or bypass a lock, retry an unknown outcome, split media from admission, replay a dispatch or treat a true limit as contention.

## 6. Test plan

The independent test author owns all test changes, including fixes. T001–T003 can be written independently. Run them **before** implementation on `25f850cc` plus tests only. Record the observed 500 instead of 409 on both routes and the missing typed wrapper result. Assert public behavior without importing a not-yet-defined export. The new suite must fail for those reasons, not a fixture or compilation error. Existing negative controls may already pass. Follow the [staffing plan](2026-12-23-publish-stabilization-track.md#L153-L167) and [delivery policy](../../delivery-pipeline.md#L36-L59).

- [ ] T001 [P] [US3] Extend [enqueue-post-publish/run.test.ts:10–29](../../../supabase/functions/enqueue-post-publish/run.test.ts#L10-L29) for S1, S2, S4, S6, S8, S10 and S12. Script `fixture` overrides for `requestPostRetry`, `kick` and `logRefusal`. Use the [real adapter with fake fetch](../../../supabase/functions/enqueue-post-publish/run.test.ts#L353-L397) to check RPC names, owner, ordered IDs, structured error bodies and the log insert. Make unexpected calls fail. Check the first response and counters before submitting the second request.
- [ ] T002 [P] [US3] Extend [\_shared/postProcessingClaim.test.ts:313–355](../../../supabase/functions/_shared/postProcessingClaim.test.ts#L313-L355) for S3, S5, S7, S9–S11. Give `actionStub` a sequence of `{ data, error }` replies and rejected promises. Assert the exact RPC arguments, no stale snapshot, no quota on Lock, no transient result on network faults and exact precision on success. Exercise the ordinary claim as an unchanged control.
- [ ] T003 [P] [US3] Add `process-post/postQuotaLockRefusal.test.ts` for S3, S5, S7 and S9–S11. Use the [registered-handler fixture pattern](../../../supabase/functions/process-post/instagramMirroring.test.ts#L13-L38), [action RPC stub](../../../supabase/functions/process-post/instagramMirroring.test.ts#L125-L151) and [log capture and request setup](../../../supabase/functions/process-post/instagramMirroring.test.ts#L198-L227). Substitute fixture credentials, `Deno.serve` and `fetch`, restoring all globals in `finally`. Return a non-2xx RPC JSON error for Lock, not a successful `refused` body. Count provider requests and capture writes. Exercise recovery with a stubbed successful publish and settlement. For S5 and S7 feed the actual handler response through [retryFailedPost](../../../supabase/functions/n8n-api/postActions.ts#L2251) using its [injected fetcher and fake database](../../../supabase/functions/n8n-api/postActions.ts#L39-L56); model [the lease and failed-result fixture](../../../supabase/functions/n8n-api/postActions.test.ts#L3048-L3068). Assert release by exact lease ID versus retention, and zero deletes. Do not edit n8n files.

Use a write ledger and before/after snapshots of the post, media, failed rows, stamps and leases. Count log *attempts* by source and event, separately from SQL rows. Include a failed log insert and assert no change to the refusal. Deno fakes prove the Edge call sequence, not transactional rollback. Use §3 and the existing SQL checks for [media and protected results](../../../supabase/tests/publish_requests.sql#L304-L334), [lease fences](../../../supabase/tests/publish_requests.sql#L360-L416) and [single SQL refusal rows](../../../supabase/tests/post_quota_reservation.sql#L1907-L1962) as independent evidence.

## 7. Implementation plan

The implementer changes production code only, after the failing tests. Keep [ownership and service-role boundaries](../../../ARCHITECTURE.md#L515-L525), [database and privilege rules](../../../ARCHITECTURE.md#L770-L813) and [publisher fences](../../../ARCHITECTURE.md#L1134-L1151) intact.

- [ ] T004 [US3] In [_shared/postProcessingClaim.ts:443–461](../../../supabase/functions/_shared/postProcessingClaim.ts#L443-L461), define the literal `PostQuotaLockRefusal` body from §4 and one exported pure `readPostQuotaLockRefusal(error: unknown)` returning that fixed value or `null`. Use the [record guard](../../../supabase/functions/_shared/postProcessingClaim.ts#L185-L189). Require string `code === "40001"` and a string `message` equal to `POST_QUOTA_LOCK_UNAVAILABLE` or starting with `POST_QUOTA_LOCK_UNAVAILABLE:`. Never search arbitrary text, match substrings, coerce codes or return SQL fields. Keep this separate from quota-limit parsing. Add a typed `lockRefusal` field to `ActionProcessingClaim`, null on every other path.
- [ ] T005 [US3] In [claimPostForActionProcessing:515–576](../../../supabase/functions/_shared/postProcessingClaim.ts#L515-L576), inspect only the returned action RPC error before generic conversion. Allow an optional string `code` on [the RPC error type](../../../supabase/functions/_shared/postProcessingClaim.ts#L500-L505). For Lock return `claimed: false`, `lockRefusal` set, empty `blocked`, and null `error`, `reason`, `quotaRefusal`, `snapshot` and `processingStartedAt`. Convert a rejected transport promise to the existing generic unavailable result so it reaches the handler log, not the outer catch. Do not infer rollback from thrown transport text.
- [ ] T006 [US3] In [enqueue-post-publish/run.ts:155–175](../../../supabase/functions/enqueue-post-publish/run.ts#L155-L175), catch only the `deps.requestPostRetry` await. Use T004 on the adapter's thrown RPC error. Rethrow nonmatches to `run`. For Lock await the existing [refusalRow and logRefusal](../../../supabase/functions/enqueue-post-publish/run.ts#L59-L72) path once with source `enqueue-post-publish`, reason `post_quota_lock_unavailable`, owner, post ID and stable code. Return the §4 body and 409. Do not catch `accept`, `kick`, other modes or logging as admission failures.
- [ ] T007 [US3] In [process-post/index.ts:4061–4077](../../../supabase/functions/process-post/index.ts#L4061-L4077), handle `actionClaim.lockRefusal` before the existing error and refusal branches. Await one warning via [writeLogRow](../../../supabase/functions/process-post/postSettlement.ts#L371-L377) with source `process-post`, event `action_processing_claim_refused`, reason `post_quota_lock_unavailable`, owner, post ID and stable code. Return `createJsonResponse(actionClaim.lockRefusal, 409)` immediately. Do not continue to [claim restoration](../../../supabase/functions/process-post/index.ts#L4207-L4215) or dispatch. Keep ordinary refusal, cap, fault and accepted paths distinct. On a log failure report a sanitized diagnostic, not a second admission or a different response ([enqueue logger](../../../supabase/functions/enqueue-post-publish/index.ts#L34-L41)).

## 8. Verification

Run from the repository root on the implementation revision. The two Deno blocks are the [quota service step](../../../.github/workflows/ci.yml#L383-L400) and [publishing step](../../../.github/workflows/ci.yml#L545-L551) of `deno-service-suites`. The latter discovers the new handler test by directory. Record any unavailable command as not run and require the matching CI result, not a substitute pass ([track risk](../../specs/2026-12-23-publish-stabilization-track.md#L200-L202)).

```bash
npm run typecheck
npx eslint supabase/functions/enqueue-post-publish/{run,run.test}.ts supabase/functions/_shared/{postProcessingClaim,postProcessingClaim.test}.ts supabase/functions/process-post/{index,postQuotaLockRefusal.test}.ts
git diff --check
git diff --check origin/main...HEAD
```

```bash
set -euo pipefail
fn="supabase/functions"
deno check --no-config --no-lock --node-modules-dir=none \
  "${fn}/_shared/postQuotaContract.ts" \
  "${fn}/_shared/quotaRefusal.ts" \
  "${fn}/_shared/publishTargets.ts" \
  "${fn}/_shared/publishSchedule.ts" \
  "${fn}/tiktok-review/errors.ts" \
  "${fn}/n8n-api/postActions.ts"
deno test --no-config --no-lock --node-modules-dir=none --allow-read=supabase/functions/_shared \
  "${fn}/_shared/postQuotaContract.test.ts" \
  "${fn}/_shared/quotaRefusal.test.ts" \
  "${fn}/_shared/publishTargets.test.ts" \
  "${fn}/_shared/publishSchedule.test.ts" \
  "${fn}/tiktok-review/errors.test.ts" \
  "${fn}/tiktok-review/statusRefresh.test.ts" \
  "${fn}/n8n-api/postActions.test.ts"
```

```bash
set -euo pipefail
map=".github/deno/process-post-import-map.json"
deno check --node-modules-dir=none --import-map="${map}" supabase/functions/process-post/index.ts
deno check --node-modules-dir=none --import-map="${map}" supabase/functions/process-scheduled-posts/index.ts supabase/functions/enqueue-post-publish/index.ts
deno test --allow-env --node-modules-dir=none --import-map="${map}" supabase/functions/process-post/ supabase/functions/_shared/captionFile.test.ts supabase/functions/_shared/youtubeWriteCounters.test.ts supabase/functions/_shared/composioFiles.test.ts supabase/functions/_shared/metaContainerStatus.test.ts supabase/functions/_shared/postProcessingClaim.test.ts supabase/functions/_shared/publishRequest.test.ts supabase/functions/process-scheduled-posts/ supabase/functions/enqueue-post-publish/ supabase/functions/_shared/tiktokPublishOutcome.test.ts supabase/functions/tiktok-webhook/handler.test.ts
```

Require S1–S12 green, the applicable project guards, current base and head checks, green required CI and Neon High and Codex Bot on the same revision. The manager applies the [three-round limit and merge blockers](../../delivery-pipeline.md#L61-L73). No migration version is needed.

## 9. Rollout

Merge triggers the [automatic Edge sync](../../runbooks/deploy-edge-function.md#L11-L32). No manual deployment, migration, production retry or flag change is part of this unit. After sync the manager records the deployed revision and compares SHA-256 for **every changed file under `supabase/functions/`**, including shared and test files, against the fetched merged revision. Use only the [runbook's hash comparison](../../runbooks/deploy-edge-function.md#L184-L200), substituting each relative path for the example `index.ts`: compare `git show "$REF:supabase/functions/$path" | sha256sum` with `sha256sum "$VOL/$path"` on the host. Do not copy, restart or unpark anything. On a missing file, mismatch or automatic rollback, report deployment unverified and stop. Record merge and deployment separately. [US4 requires deployment evidence](../../specs/2026-12-23-publish-stabilization-track.md#L110) and [separate owner decisions](../../specs/2026-12-23-publish-stabilization-track.md#L163-L175).

## 10. Risks and open questions

- **Does the owner want the typed code exposed beyond the two Edge responses?** The [browser allowlist](../../../src/features/publishing/infrastructure/enqueuePostPublish.ts#L61-L67) falls back to [reason `error`](../../../src/features/publishing/infrastructure/enqueuePostPublish.ts#L103-L135). The [n8n allowlist](../../../supabase/functions/n8n-api/postActions.ts#L2104-L2117) does not recognise this code; its [409 path](../../../supabase/functions/n8n-api/postActions.ts#L2079-L2084) carries safe wording but [returns 502 `RETRY_FAILED`](../../../supabase/functions/n8n-api/postActions.ts#L2408-L2420). The Edge contract does not promise automatic resubmission or public propagation. Only a separate owner scope decision would extend these consumers.
- **What if the lease release fails or the answer is lost?** [Release is best effort](../../../supabase/functions/n8n-api/postActions.ts#L1910-L1931); [uncertain dispatch retains the lease](../../../supabase/functions/n8n-api/postActions.ts#L2383-L2393). The no-stale-claim guarantee covers no new processing claim on a confirmed refusal and normal release of the matching outer lease on a delivered conflict. It cannot guarantee cleanup after an unknown commit or a failed release. No owner decision is needed to preserve that safety boundary.
- **What if the error shape changes?** Fail closed as in S10. Do not broaden detection to all serialization failures or weaken SQL. No owner decision is needed for this fallback. Manual intervention or a rollout change still requires separate approval under [constitution V](../../../.specify/memory/constitution.md#L32-L37).
