# WhatsApp account operation claim (#527 item 3)

Date: 2026-11-30. Tier: HEAVY (owner approved 2026-11-30). Status: plan only, nothing implemented.
Sources: issue #527 item 3, issue #531, PR #534 (merged, `930fc596`) and its review, PR #526 review, `ARCHITECTURE.md`, `AGENTS.md`.
Line numbers refer to `origin/main` at `930fc596`.

Required reading for the implementer: `ARCHITECTURE.md` (sections 12 to 17, 23, 24, 36), `AGENTS.md` "What a reviewer should hold this repo to" (rules 1 to 4), `docs/runbooks/deploy-edge-function.md`.

## 0. Summary of the decisions

1. One exclusive, expiring claim per WhatsApp `social_accounts` row, in a new service-only table, taken through `SECURITY DEFINER` functions. It copies the YouTube refresh lease **as fixed** by `20261120130000_youtube_refresh_lease_fixes.sql`.
2. The claim is request-scoped: an operation holds it from before its first provider call until its last database write. It is not held while a QR code waits on screen.
3. The two final writes that matter are fenced by the claim token inside SQL: the permanent delete and the QR save.
4. The permanent delete also removes the Evolution instance before it removes the row. This is what makes a request-scoped claim enough (section 4, row 4).
5. Disconnect never takes the claim and is never blocked by it.
6. A browser-JWT `DELETE` of a WhatsApp row is refused by a new, separate trigger while a claim is live. The two live triggers are not edited.
7. Three PRs: migration, edge code, UI messages. The migration lands and is applied first and is inert on its own.

## 1. Facts verified in the code

### 1.1 The operations

| # | Operation | Entry | Provider calls | Final database write |
|---|---|---|---|---|
| R | QR reconnect start | bridge action `reconnect_qr` (`whatsapp-evolution-bridge/index.ts:415`) -> `reconnectQr` (`reconnect.ts:39`) | `fetchInstance`, `createInstance` or `connectionState` + `logout`, `setWebhook`, `connect` (`reconnect.ts:71-89`) | `clearMismatch`, then `saveQr` -> RPC `save_owned_evolution_qr` (`reconnect.ts:92-93`, `reconnectDeps.ts:36-45`) |
| Q | QR refresh | bridge `get_qr_status` with `refresh_qr: true` (`qrStatus.ts:103-106`); the scanner sends it on expiry and on the manual button (`src/components/messaging/WhatsAppQrScanner.tsx:111,140`) | `connect` | `saveQr` |
| P | Pairing poll | bridge `get_qr_status` every 2 s (`WhatsAppQrScanner.tsx:93-96`); partner `pairingStatus` (`_shared/whatsappPairingOps.ts:252`) | `connectionState`, `fetchInstance`; `logout` on a number mismatch | activation: `syncEvolutionAccountConnection` sets `is_active = true` (`_shared/evolutionQrAccount.ts:268,329-334`) or calls `activate_evolution_qr_account` (`:351`) |
| S | Partner pairing start | `startPairing` (`whatsappPairingOps.ts:159`), route `startPairingRoute`, `partner-api/v1/whatsappNumbers.ts:201` | `createInstance`, `connect`, recreate + `connect` on 404 (`:178,190-199`) | insert of the pairing row (`:171`), `savePairing` (`:204`) |
| N | New QR connection | bridge `create_and_get_qr` (`index.ts:195-279`) | `createInstance`, `connect` | inserts of the account and pairing rows (`:227,241`), QR update (`:266`) |
| D | Permanent delete | `whatsapp-oauth` action `delete_disconnected` (`whatsapp-oauth/index.ts:202-256`) -> `deleteDisconnectedWhatsAppAccount` (`_shared/whatsappDeleteDisconnected.ts:219`) | `logout`, `connectionState`, up to 2 attempts (`:138-184`) | PostgREST `DELETE` under the service role with filters (`:292-306`) |
| X | Disconnect | `whatsapp-oauth` action `disconnect` (`index.ts:157`), bridge `logout_instance` (`index.ts:377`), partner `endSession` (`whatsappPairingOps.ts:361`) -> `disconnectWhatsAppAccount` (`_shared/whatsappDisconnect.ts:255`) | QR: `logout`, `deleteInstance` (`:108-117`). Meta: Graph `DELETE subscribed_apps` (`:145`) | QR: RPC `deactivate_whatsapp_deliberately` first (`:262`). Meta: `is_active = false` (`:279-284`) |
| M | Meta reconnect | `whatsapp-oauth` action `reconnect` (`index.ts:175-196`) -> `reconnectWhatsAppAccount` (`whatsappDisconnect.ts:169`) | Graph `POST subscribed_apps` (`:184`), no timeout on the `fetch` | `is_active = true` (`:207-214`); the row count is not checked |

Other writers on the same row, and what they do:

- `whatsapp-evolution-webhook` only handles rows with `is_active = true` (`whatsapp-evolution-webhook/index.ts:81`). It never activates an inactive row and never calls `connect` or `createInstance`. It deactivates on `close`.
- `whatsapp-disconnect-watch` restores a flagged row through `restore_whatsapp_disconnect_account`, which sets `is_active = true` (`20261113200000_whatsapp_disconnect_alerts.sql:693-728`).
- `discard_pending_qr` and `sweep-pending-whatsapp-qr` delete never-paired `pending_` rows under the service role and then delete the Evolution instance (`_shared/pendingQrCleanup.ts:46-72`).
- `exchange_signup` updates an existing row matched by `platform_user_id = phone_number_id` and sets `connection_mode` to the Meta mode (`whatsapp-oauth/index.ts:321-326,454-468`). `phone_number_id` comes from the request body (`:290`).
- `activate_evolution_qr_account` retires a duplicate row by renaming it to `retired_<uuid>`; it does not delete it (`20261004111000_activate_evolution_qr_moves_setup.sql:152-161`).

### 1.2 The gaps

- **G1.** `reconnectQr` reads the account (`reconnect.ts:40`), changes the provider (`:71-89`) and only then writes (`:92-93`). A delete between those points removes the row after the provider was changed. `saveQr` then throws, which the function reports as `reconnect_failed` 502 (`:95-99`).
- **G2.** The delete reads `is_active` (`whatsappDeleteDisconnected.ts:270-281`), confirms the logout (`:282`) and deletes (`:292-306`). `reconnect_qr`, a `refresh_qr` poll or partner `startPairing` can call `connect` or `createInstance` after the confirmation and before the delete commits.
- **G3.** The delete calls only `logout` and `connectionState` (`whatsappDeleteDisconnected.ts:58`). It never removes the Evolution instance. After a reconnect recreated the instance, a delete leaves it behind with its webhook credential.
- **G4.** A poll that sees `open` can activate the row between the delete's `is_active` read and its `DELETE`. The delete then refuses with `not_deleted` after it already logged the session out.
- **G5.** Meta reconnect can resubscribe the WABA and then update zero rows without noticing (`whatsappDisconnect.ts:207-214`), and answers `success: true` for a deleted row.
- **G6.** `exchange_signup` can convert a Direct QR row to a Meta mode in place. A QR row stores the phone's digits (`ownerNumberFromJid`, `evolutionQrAccount.ts:61-64`) and `phone_number_id` is a caller-supplied digit string, so the match at `whatsapp-oauth/index.ts:325` is possible for an admin who sends their own number. Nothing removes the Evolution pairing row. A later delete of that row skips the logout confirmation, because the confirmation runs only when the mode is `evolution_qr` (`whatsappDeleteDisconnected.ts:266`).
- **G7.** A signed-in connector with workspace role admin can still `DELETE` the row directly through PostgREST. The live trigger allows exactly that caller (`20261129120000_whatsapp_delete_requires_connector_admin.sql:79-82`). Bundles older than PR #530 do this. The same migration states that `is_active` stays client-writable (`:22-27`).
- **G8.** PR #526 only stops the two icons of one row in one tab: `reconnectPending` and `reconnectLocked` in `src/components/messaging/WhatsAppSetup.tsx:485-486`, and the `disabled` props in `src/components/messaging/DisconnectedAccountActions.tsx:49,65`.

### 1.3 Timing

- Every Evolution call has a 10 s timeout, applied once to the fetch and once to the body read (`_shared/evolutionApi.ts:166-197`). One call can therefore take up to 20 s.
- Worst case per path: delete 5 calls and two 600 ms waits, about 101 s; `reconnect_qr` 5 calls, 100 s; partner `startPairing` 4 calls, 80 s; QR refresh 1 call, 20 s.
- Edge functions reach Postgres only through `supabase-js` and PostgREST (`createClient`, `whatsapp-evolution-bridge/index.ts:86-95`). Each call is one transaction.

### 1.4 Not verified

- The wall-clock limit of the self-hosted edge runtime. No value was found in the repo.
- Whether Evolution invalidates a QR code that is already on screen when `logout` is called, and what `deleteInstance` does to a linked session. The repo holds no evidence either way.
- **Which state Evolution reports after `logout` on an instance that is waiting for a scan.** The delete accepts `close`, `timeout`, `unpaired`, `logged_out`, `qr`, `qrcode` and a 404 as logged out; `connecting` and anything else refuse it (`whatsappDeleteDisconnected.ts:20,123-126`). If the answer is still `connecting`, the delete of matrix row 4 is refused with `remote_logout_unconfirmed` instead of completing. A spare-number check of this is a gate for PR-B (section 7).
- Which HTTP status PostgREST returns for SQLSTATE `55P03`.
- Any production state. No SQL was run and no server was touched for this plan.

## 2. The claim primitive

### 2.1 Options compared

| Option | Verdict | Reason |
|---|---|---|
| (a) Dedicated table, claimed in a `SECURITY DEFINER` function | **Chosen** | Survives across the several HTTP calls one operation makes, has a token to fence the final write, and expires on its own after a crash. |
| (a') Claim columns on `social_accounts` | Rejected | Browser roles can update that table under RLS, so a connector could clear the claim. `20261120110000_youtube_refresh_lease.sql:10-15` rejects it for the same reason. |
| (b) Postgres advisory locks | Rejected | A transaction-level lock ends with the single PostgREST call that took it, while an operation spans many calls with provider requests in between. A session-level lock would stay on a pooled PostgREST connection and be held by whichever request reuses it. |
| (c1) YouTube refresh lease (`20261120110000`, fixed by `20261120130000`) | **Reused as the pattern** | Same shape: per-account, token, expiry, takeover, fenced final write, service-only. |
| (c2) `claim_whatsapp_history_sync` (`20260821130000_whatsapp_sync_claim.sql:7-29`) | Does not fit | A timestamp column on `whatsapp_evolution_instances`, with no token and no fencing. Meta rows have no pairing row. |
| (c3) `cron_run_leases` (`20261031100000_cron_run_lease.sql:24-70`, used by `whatsapp-disconnect-watch/lease.ts`) | Does not fit | Keyed by job name, one holder per job, no account and no fenced write. |
| (c4) Agent handoff claim (`20261113210000_agent_handoff_claim_lease.sql`) and post processing claim (`_shared/postProcessingClaim.ts:1-26`) | Does not fit | Both are state transitions of a domain row (a reply, a post). An account has no such status column to move. |
| (c5) PR #526 tab lock | Does not fit | React state in one tab (G8). |

### 2.2 Shape

Table `public.whatsapp_account_operation_claims`, one row per account at most:

| Column | Meaning |
|---|---|
| `social_account_id` | Primary key, foreign key to `social_accounts(id) ON DELETE CASCADE` |
| `operation` | `pairing`, `delete` or `meta_reconnect` |
| `claim_token` | Random UUID, returned only to the acquirer |
| `holder_user_id` | The acting user; NULL on the partner path, which has no user. Diagnostic only |
| `holder_source` | The edge function name. Diagnostic only |
| `acquired_at`, `expires_at` | Stamped from `clock_timestamp()` after the lock waits |

Rules:

- **Exclusive.** Any live claim refuses every other acquire, whatever the two operations are. Two tabs starting a reconnect are serialised too.
- **Scope is structural.** The acquire function requires a user id or a workspace id and matches it against the row, with `platform = 'whatsapp'`. A guessed account id answers `account_not_found` and creates nothing (`AGENTS.md` rule 1).
- **Takeover.** A claim whose `expires_at` has passed is overwritten by the next acquire. No sweeper is needed: at most one stale row per account exists, and it goes with the account.
- **Lock order.** Every function locks the account row first and the claim row second. The account delete cascades in that order, and the YouTube fix G (`20261120130000`, header) exists because the opposite order deadlocked.
- **No reads.** `service_role` gets no privilege on the table, only `EXECUTE` on the functions (YouTube fix M4).
- **TTL.** `delete`, `pairing` from R, S and N: 180 s. `pairing` from Q and from the activation step of P: 60 s. `meta_reconnect`: 60 s. Each is above the path's worst case in 1.3.
- **Holder deadline.** Provider calls cannot be fenced by SQL. The holder measures elapsed time from just before its acquire call and starts no provider call later than `ttl - 30 s`. 30 s is above the 20 s one call can take, so no provider call is still running when the claim expires. The deadline uses local elapsed time, not the database timestamp, so clock skew does not matter.

### 2.3 Functions

All `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `EXECUTE` for `service_role` only.

| Function | Returns |
|---|---|
| `acquire_whatsapp_account_operation_claim(p_account_id, p_operation, p_holder_source, p_ttl_seconds, p_user_id, p_workspace_id, p_holder_user_id)` | `{ok:true, claim_token, expires_at}`, or `{ok:false, reason}` with `claim_held` (plus the held `operation` and `expires_at`, never the token), `account_not_found` or `invalid_request` |
| `release_whatsapp_account_operation_claim(p_account_id, p_claim_token)` | `true` when a row with that token was removed |
| `save_whatsapp_pairing_with_claim(p_account_id, p_claim_token, p_qr, p_state)` | `{ok:true}` after saving the QR and state and releasing the claim in one transaction; else `claim_lost`, `account_not_found` or `instance_not_found` |
| `delete_whatsapp_account_with_claim(p_account_id, p_claim_token, p_user_id, p_workspace_id, p_connection_mode, p_require_inactive)` | `{ok:true}` after deleting the row; else `claim_lost`, `not_authorised` or `not_deleted`. A foreign-key violation (23503) is raised, not caught |

`delete_whatsapp_account_with_claim` repeats the whole delete rule in SQL: the row's `user_id` is `p_user_id`, its `workspace_id` is `p_workspace_id`, and `workspace_role(p_workspace_id, p_user_id)` is `owner` or `admin`. Today that rule is checked in the edge function (`whatsappDeleteDisconnected.ts:234-239`) and only the id filters are repeated in the statement (`:292-298`). The function is stricter than the current code, not looser.

## 3. Where each operation takes and releases the claim

A shared module `supabase/functions/_shared/whatsappAccountOperationClaim.ts` wraps the four RPCs: `acquire` returns a handle (token plus local deadline) or a typed refusal, `release` is best effort and logs a failure, `beforeProviderCall(handle)` throws once the deadline has passed. An RPC that errors is thrown, never read as "free" or as "held" (`AGENTS.md` rule 3). The handle records that a fenced save or a fenced delete consumed the claim, and `release` is then skipped; otherwise every success would log a failed release.

Refusal logging (`AGENTS.md` rule 4). Every refusal that returns an error to its caller writes one `system_logs` row with the account id, the operation, the reason and the held operation, and no token: the delete (3.1), QR reconnect (through the existing `logRefusal`, 3.2), partner pairing start and the new QR connection (3.4) and Meta reconnect (3.5). The two silent skips, QR refresh and poll activation (3.3), write no row on purpose: a scanner polls every 2 s and a second tab would write a row per poll. They log one `console.log` line with the account id and the reason.

One new stable code for every loser: **`account_operation_in_progress`**, HTTP 409. It also covers a holder that lost its claim or passed its own deadline, because the user's next step is the same: wait a minute and retry. The log row carries the precise reason: `claim_held`, `claim_lost` or `claim_deadline`.

### 3.1 Permanent delete (D): `deleteDisconnectedWhatsAppAccount`

| Step | Outcome | Claim |
|---|---|---|
| 1. Validate ids (`:224-229`) | 400 `invalid_request` | not taken |
| 2. `requireWhatsAppWorkspaceAccess` and the connector check (`:234-247`) | 403 `requires_admin` or `requires_connector`, 404 `not_found` | not taken |
| 3. Acquire `delete`, scope user and workspace, 180 s | `claim_held` -> 409 `account_operation_in_progress`; `account_not_found` -> 404 `not_deleted` | taken on success |
| 4. Direct QR or unknown mode: the row must be inactive (`:270-281`) | 404 `not_deleted` | released |
| 5. Read the pairing row for **every** mode, not only `evolution_qr` (closes G6) | unreadable -> 409 `remote_logout_unconfirmed`; absent -> go to step 8 | released on refusal |
| 6. Confirm the logout as today (`:168-184`), with the deadline check before each provider call | 409 `remote_logout_unconfirmed`; deadline -> 409 `account_operation_in_progress` | released |
| 7. **New:** `deleteInstance`. Success or 404 continues | any other failure -> 409 `remote_logout_unconfirmed` | released |
| 8. `delete_whatsapp_account_with_claim` | `ok` -> 200. `not_deleted` -> 404. `not_authorised` -> 403 `requires_admin`. `claim_lost` -> 409 `account_operation_in_progress`. SQLSTATE 23503 -> 409 `blocked_by_records`. Any other error is thrown | on `ok` the cascade removed the claim; otherwise released |

Everything from step 4 on runs inside `try { } finally { release }`. `WhatsAppDeleteDeps.evolution` grows to `logout`, `connectionState` and `deleteInstance`; `WhatsAppDeleteAdmin` gains `rpc`. `whatsapp-oauth/index.ts:240` persists the new code to `system_logs` next to `remote_logout_unconfirmed`, because it is an authorised refusal (`AGENTS.md` rule 4). An unknown account id still writes no row.

If step 7 succeeded and step 8 refused, the row stays with a pairing row and no remote instance. `reconnectQr` already recreates a missing instance (`reconnect.ts:69-80`), so the account is recoverable.

### 3.2 QR reconnect start (R): `reconnectQr`

1. Acquire `pairing`, scope user, 180 s, **before** `findAccount`, so the checks below read the row under the claim. `claim_held` -> log the refusal with the new reason `operation_in_progress`, then `ReconnectError("account_operation_in_progress", 409)`. `account_not_found` -> the existing `not_found` refusal and 404.
2. Inside `try { } finally { release }`: the four existing refusals (`reconnect.ts:41-64`) stay as they are and release through the `finally`.
3. Provider calls as today, with the deadline check before `createInstance`, `logout`, `setWebhook` and `connect`. Deadline -> `ReconnectError("account_operation_in_progress", 409)`.
4. `clearMismatch`, then `save_whatsapp_pairing_with_claim` in place of `save_owned_evolution_qr`. It saves and releases together.
5. If the save answers `account_not_found`, the row was deleted during the request: best-effort `deleteInstance` for the instance name (nothing else manages it any more), then 404. If it answers `claim_lost`, another operation owns the account: no provider call, 409.

The compensating `deleteInstance` needs the provider types widened: `ReconnectDeps.api` (`reconnect.ts:20`), `QrStatusDeps.api` (`qrStatus.ts:21-24`) and `PairingApi` (`whatsappPairingOps.ts:106`) each gain `deleteInstance`.

The bridge maps `ReconnectError` to `BridgeError` as today (`index.ts:428`), so the client sees `{ error: "account_operation_in_progress" }` with 409, the same convention as `reconnect_unavailable` and `reconnect_failed`.

### 3.3 QR refresh (Q) and pairing poll (P): `getQrStatusResult`

- A poll without `refresh_qr` that does not activate takes no claim. It only reads.
- **Refresh:** acquire `pairing`, 60 s, before `connect` (`qrStatus.ts:104`). `claim_held` -> the refresh is skipped silently: no `connect`, the stored `last_qr` is returned, and the response adds `qr_refresh_skipped: true`. The 2 s poller never sees an error for losing. On success: `connect`, then `save_whatsapp_pairing_with_claim`. `account_not_found` at the save -> best-effort `deleteInstance`, then 404.
- **Activation:** `reconcileAccountConnection` acquires `pairing`, 60 s, on the branch that is about to call `syncEvolutionAccountConnection` for `open` (`reconcile.ts:54-63`), and releases in a `finally`. `claim_held` -> the activation is skipped, the status is reported as `connecting`, and no state is saved and no history import starts. The next poll two seconds later either activates or finds the row gone. This closes G4.
- The `close` branch (`reconcile.ts:75-77`) takes no claim. Deactivating is always safe.

Partner `pairingStatus` gets the same activation gate in its own `reconcileAccountConnection` (`whatsappPairingOps.ts:309-327`), scoped by workspace.

### 3.4 Partner pairing start (S) and new QR connection (N)

- `startPairing`: acquire `pairing`, scope workspace, 180 s, after `pairingAccount` and before `pairingInstance`. `claim_held` -> `WhatsAppOpError("Another operation is in progress on this number", "account_operation_in_progress", 409)`, not indeterminate. `account_not_found` -> the existing 404 `resource_not_found`. The pairing row insert, `createProviderInstance`, `connect` and the save run inside `try { } finally { release }`; `savePairing` (`:204`) becomes `save_whatsapp_pairing_with_claim`. Add `account_operation_in_progress` to `partner-api/v1/errors.ts` as `{ status: 409, retryable: true }`, next to `sync_already_running` (`errors.ts:214`), which is the existing retryable domain lease. `numberWrite` stores every non-indeterminate response under the idempotency key (`whatsappNumbers.ts:162-166`), and `sync_already_running` is stored the same way (`startHistorySyncRoute`, `:252-262`). A partner therefore retries with a new `Idempotency-Key`; the same key replays the 409.
- `createAndGetQr`: acquire `pairing`, scope user, 180 s, right after the account row insert (`index.ts:227`); the QR update (`:266`) becomes `save_whatsapp_pairing_with_claim`. The existing `catch` (`:272-278`) deletes the row, and the cascade removes the claim. The "Previously connected" lists hide `pending_` and `retired_` rows (`src/hooks/useReconnectableWhatsApp.ts:39-40`, `src/hooks/useReconnectableQrAccounts.ts:28-29`), so no UI offers a delete of a row this young. The claim here covers direct API callers and costs one RPC.

### 3.5 Meta reconnect (M): `reconnectWhatsAppAccount`

1. `requireWhatsAppWorkspaceAccess` and the Direct QR refusal stay first (`whatsapp-oauth/index.ts:176-181`).
2. Acquire `meta_reconnect`, scope workspace, 60 s. `claim_held` -> 409 `{ error, code: "account_operation_in_progress" }`.
3. Graph `POST subscribed_apps` with a 10 s `AbortSignal` timeout (`ARCHITECTURE.md` section 13 forbids network calls without one).
4. The reactivation (`whatsappDisconnect.ts:207-214`) adds `.select("id")` and requires one row. Zero rows -> a best-effort Graph `DELETE subscribed_apps`, then an error (closes G5).
5. Release in a `finally`.

The claim calls go into `reconnectWhatsAppAccount`'s deps, so they are covered by `whatsappDisconnect.test.ts`. `whatsapp-oauth/index.ts` has no test file and only maps the result.

### 3.6 Operations that do not take the claim

| Operation | Why |
|---|---|
| Disconnect (X), all three entries | Disconnect is the safety action and must work even when Evolution is down (`whatsappDisconnect.ts:106-107`). It only moves the account toward "logged out, inactive", the same direction as the delete. |
| `exchange_signup` | Instead of a claim it refuses to convert a Direct QR row: when the matched row's mode is `evolution_qr` it returns 409 before the token exchange, and the final update pins the mode it read. This closes G6 at the source. Open question 3. |
| Webhook `connection.update` | Never activates an inactive row and never calls `connect` (1.1). |
| `restore_whatsapp_disconnect_account` | Section 4, unclosed race U3. |
| `discard_pending_qr`, `sweep-pending-whatsapp-qr` | Service-role deletes of never-paired rows that end by deleting the instance. An in-flight holder finds `account_not_found` at its fenced save and deletes the instance itself (3.2 step 5). |
| `move_setup`, `activate_evolution_qr_account` | Database-only. They do not delete the row and do not call the provider. |

### 3.7 What the loser sees

| Caller | Response | UI message (English default; Arabic string added in PR-C) |
|---|---|---|
| Delete, both dialogs | 409 `{ error, code: "account_operation_in_progress" }` | "This number is busy with another action right now. Wait a minute and try again." |
| QR reconnect, setup page | 409 `{ error: "account_operation_in_progress" }` | Same sentence. The page already shows a generic "try again in a minute" toast for any failure (`WhatsAppSetup.tsx:189-191`). |
| QR reconnect, scanner "scan the right phone" | same | Same sentence, instead of the raw error text the scanner shows today (`WhatsAppQrScanner.tsx:168-171`). |
| QR refresh | 200 with `qr_refresh_skipped: true` | No message. The scanner keeps the countdown at zero and retries once after 3 s. |
| Pairing poll | 200 with state `connecting` | None. |
| Meta reconnect | 409 `{ error, code: "account_operation_in_progress" }` | Same sentence. |
| Partner `startPairing` | 409, code `account_operation_in_progress`, retryable | Partner's own. |
| Browser direct delete (old bundle) | PostgREST error, SQLSTATE `55P03` | The old bundle's generic failure message. |

## 4. Race matrix

D = permanent delete, R = QR reconnect start, Q = QR refresh, P = pairing poll activation, X = disconnect, M = Meta reconnect. "First" is the operation whose acquire commits first.

| # | Pair | Expected outcome |
|---|---|---|
| 1 | R first, D second | D gets 409 before any provider call. R finishes and shows its QR. A retry of D follows row 4. |
| 2 | D first, R second | R gets 409 before any provider call. D finishes. A later R gets 404. |
| 3 | R and D, R's claim expired (holder crashed) | D takes over after the TTL. A surviving R cannot start a provider call past its deadline, and its fenced save answers `account_not_found`, so it deletes the instance it may have created. |
| 4 | R finished and its QR is on screen, then D | Intended: D logs out, removes the instance and deletes the row; the scanner's next poll gets 404. The instance removal is what stops the on-screen QR from linking a session nobody can manage. **Conditional on 1.4:** if Evolution still reports `connecting` after the logout, D is refused with `remote_logout_unconfirmed` and nothing is deleted. That is safe, but the user must close the QR popup and wait for the code to expire. See U1. |
| 5 | Q first, D second | D gets 409. Q finishes in at most 20 s. D retried: row 4. |
| 6 | D first, Q second | Q is skipped silently and returns the stored QR. No `connect` runs after D's logout confirmation. The next poll gets 404. |
| 7 | P first, D second | P activates the row. D gets 409; retried, it finds an active Direct QR row and refuses with `not_deleted` before any provider call. A working session is not logged out. |
| 8 | D first, P second | P skips the activation and reports `connecting`. D logs out and deletes. The row is never active with a dead session. |
| 9 | D and D (two tabs) | The second gets 409. Retried after the first finished, it gets 404 `not_found`. |
| 10 | R and R, or R and S | The second gets 409. One QR is issued. |
| 11 | R and Q | Q is skipped when R holds the claim. R gets 409 when Q holds it; the user retries within 20 s. |
| 12 | R and P | P skips the activation when R holds the claim; that `open` belonged to the session R is replacing. R gets 409 when P holds it; retried, it is refused as `already_connected` (`reconnect.ts:55-58`). |
| 13 | Q and Q, Q and P, P and P (two tabs) | One proceeds. The other is skipped silently and catches up on the next poll. |
| 14 | X and D | Not serialised (U2). Both end with the session logged out. D then finds the row inactive and the instance missing (404 counts as logged out, `whatsappDeleteDisconnected.ts:128`). |
| 15 | X and R, Q or P | Not serialised (U2). X can remove the instance R just created; the QR then never completes and the user reconnects again. If P activates after X stamped its marker, the account ends connected. No session is left without a row. |
| 16 | X and X, X and M | Not serialised. Last writer wins on `is_active`, as today. |
| 17 | M first, D second | D gets 409. Retried, the Meta row is active: `not_deleted` from the "Previously connected" delete; the Profiles delete (`allow_active`) deletes it. |
| 18 | D first, M second | M gets 409. Retried after D, it gets 404. The WABA is not resubscribed for a deleted row. |
| 19 | M and M | The second gets 409. Retried, it resubscribes again, which is idempotent at Meta. |
| 20 | M and R, Q or P | Cannot target the same row: M refuses Direct QR rows (`whatsapp-oauth/index.ts:179`) and R, Q and P refuse every other mode (`reconnect.ts:47`, `index.ts:155`). The claim would serialise them anyway. |
| 21 | Browser direct `DELETE` and any holder | Refused with `55P03` while a claim is live. With no live claim it behaves as today (U6). |

### Races the claim does not close

| # | Race | Why it is acceptable |
|---|---|---|
| U1 | A QR is on screen (no request in flight) and another tab deletes the number | The delete is a confirmed, deliberate action by the connector, and both possible outcomes are consistent: no instance and no row, or a refused delete with everything left in place (row 4, 1.4). Holding a claim for the life of a QR would block deletes for minutes after any abandoned popup and would need a heartbeat. Open question 1. |
| U2 | Disconnect against everything | Section 3.6. Disconnect only moves toward "logged out", it must never be refused, and every interleaving ends in a state the user can repair by reconnecting. |
| U3 | The watcher restores a flagged row (`is_active = true`) between the delete's inactive check and its fenced delete | Needs a 5 minute cron tick to land inside one request. The delete then refuses with `not_deleted` after logging out; the `close` webhook deactivates the row again because it is active now; a retry deletes it. No session is left without a row. Closing it means rewriting a live SQL function for a narrow window. |
| U4 | `exchange_signup` on an existing Meta row against a delete | Converges without a claim. Delete first: the update finds no row and the signup fails with 500 after Meta-side work, which leaves the number onboarded at Meta, the same state as any deleted Meta number (#527 item 4). Signup first: the row is active and the delete answers `not_deleted`. |
| U5 | A connector flips `is_active` from the browser | Client-writable by design (G7). The fenced delete re-checks `is_active` at commit, so the result is at worst U3. |
| U6 | A browser direct `DELETE` when no claim is live | It still skips the logout confirmation of PR #534. This is not a concurrency gap and existed before this plan. Open question 4. |
| U7 | Pending-row cleanup against an in-flight pairing request | Section 3.6. Both sides end by deleting the instance. |
| U8 | The runtime kills a holder (wall-clock limit unverified, 1.4) | The `finally` does not run and the account refuses reconnect and delete until the TTL passes, at most 180 s. The provider can be left half-changed, exactly as today. |

## 5. The migration

File: `supabase/migrations/20261130120000_whatsapp_account_operation_claims.sql`. One transaction, `SET LOCAL lock_timeout = '5s'`, applied as `supabase_admin` with `ON_ERROR_STOP=1`. It only adds objects. No existing function, trigger, policy or row is changed.

### 5.1 DDL

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.whatsapp_account_operation_claims (
  social_account_id uuid PRIMARY KEY
                      REFERENCES public.social_accounts (id) ON DELETE CASCADE,
  operation         text NOT NULL,
  claim_token       uuid NOT NULL,
  holder_user_id    uuid,
  holder_source     text NOT NULL,
  acquired_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at        timestamptz NOT NULL,
  CONSTRAINT whatsapp_account_operation_claims_operation_check
    CHECK (operation IN ('pairing', 'delete', 'meta_reconnect')),
  CONSTRAINT whatsapp_account_operation_claims_source_check
    CHECK (char_length(holder_source) BETWEEN 1 AND 64),
  CONSTRAINT whatsapp_account_operation_claims_deadline_check
    CHECK (expires_at > acquired_at)
);

CREATE OR REPLACE FUNCTION public.acquire_whatsapp_account_operation_claim(
  p_account_id     uuid,
  p_operation      text,
  p_holder_source  text,
  p_ttl_seconds    integer,
  p_user_id        uuid DEFAULT NULL,
  p_workspace_id   uuid DEFAULT NULL,
  p_holder_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_held    public.whatsapp_account_operation_claims%ROWTYPE;
  v_token   uuid;
  v_now     timestamptz;
  v_expires timestamptz;
BEGIN
  IF p_account_id IS NULL
     OR p_operation IS NULL
     OR p_operation NOT IN ('pairing', 'delete', 'meta_reconnect')
     OR p_holder_source IS NULL
     OR char_length(p_holder_source) NOT BETWEEN 1 AND 64
     OR p_ttl_seconds IS NULL OR p_ttl_seconds < 5 OR p_ttl_seconds > 300
     OR (p_user_id IS NULL AND p_workspace_id IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  -- Account row first, claim row second: the order the account delete cascades in.
  PERFORM 1
     FROM public.social_accounts AS sa
    WHERE sa.id = p_account_id
      AND sa.platform = 'whatsapp'
      AND (p_user_id IS NULL OR sa.user_id = p_user_id)
      AND (p_workspace_id IS NULL OR sa.workspace_id = p_workspace_id)
      FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_not_found');
  END IF;

  SELECT c.* INTO v_held
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF FOUND AND v_held.expires_at > clock_timestamp() THEN
    -- Never return the live holder's claim_token.
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_held',
      'operation', v_held.operation, 'expires_at', v_held.expires_at);
  END IF;

  -- Stamped after both lock waits, so a claim is never born partly expired.
  v_token   := gen_random_uuid();
  v_now     := clock_timestamp();
  v_expires := v_now + make_interval(secs => p_ttl_seconds);

  INSERT INTO public.whatsapp_account_operation_claims (
    social_account_id, operation, claim_token, holder_user_id, holder_source,
    acquired_at, expires_at
  )
  VALUES (p_account_id, p_operation, v_token, p_holder_user_id, p_holder_source,
          v_now, v_expires)
  ON CONFLICT (social_account_id) DO UPDATE
     SET operation      = EXCLUDED.operation,
         claim_token    = EXCLUDED.claim_token,
         holder_user_id = EXCLUDED.holder_user_id,
         holder_source  = EXCLUDED.holder_source,
         acquired_at    = EXCLUDED.acquired_at,
         expires_at     = EXCLUDED.expires_at;

  RETURN jsonb_build_object('ok', true, 'claim_token', v_token, 'expires_at', v_expires);
END
$function$;

CREATE OR REPLACE FUNCTION public.release_whatsapp_account_operation_claim(
  p_account_id  uuid,
  p_claim_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.whatsapp_account_operation_claims
   WHERE social_account_id = p_account_id
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END
$function$;

CREATE OR REPLACE FUNCTION public.save_whatsapp_pairing_with_claim(
  p_account_id  uuid,
  p_claim_token uuid,
  p_qr          text,
  p_state       text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_claim public.whatsapp_account_operation_claims%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  PERFORM 1 FROM public.social_accounts AS sa
    WHERE sa.id = p_account_id AND sa.platform = 'whatsapp'
      FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_not_found');
  END IF;

  SELECT c.* INTO v_claim
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF NOT FOUND
     OR v_claim.claim_token <> p_claim_token
     OR v_claim.operation <> 'pairing'
     OR v_claim.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost');
  END IF;

  UPDATE public.whatsapp_evolution_instances AS i
     SET last_qr = p_qr,
         last_connection_state = COALESCE(p_state, i.last_connection_state)
   WHERE i.social_account_id = p_account_id;
  IF NOT FOUND THEN
    -- The claim stays; the caller releases it.
    RETURN jsonb_build_object('ok', false, 'reason', 'instance_not_found');
  END IF;

  DELETE FROM public.whatsapp_account_operation_claims
   WHERE social_account_id = p_account_id
     AND claim_token = p_claim_token;
  RETURN jsonb_build_object('ok', true);
END
$function$;

CREATE OR REPLACE FUNCTION public.delete_whatsapp_account_with_claim(
  p_account_id       uuid,
  p_claim_token      uuid,
  p_user_id          uuid,
  p_workspace_id     uuid,
  p_connection_mode  text,
  p_require_inactive boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_account RECORD;
  v_claim   public.whatsapp_account_operation_claims%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL OR p_user_id IS NULL
     OR p_workspace_id IS NULL OR p_require_inactive IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  SELECT sa.user_id, sa.workspace_id, sa.connection_mode, sa.is_active
    INTO v_account
    FROM public.social_accounts AS sa
   WHERE sa.id = p_account_id AND sa.platform = 'whatsapp'
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_deleted');
  END IF;

  SELECT c.* INTO v_claim
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF NOT FOUND
     OR v_claim.claim_token <> p_claim_token
     OR v_claim.operation <> 'delete'
     OR v_claim.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost');
  END IF;

  -- The delete rule of 20261129120000, repeated here: the connector, holding
  -- owner or admin in the row's workspace.
  IF v_account.user_id IS DISTINCT FROM p_user_id
     OR v_account.workspace_id IS DISTINCT FROM p_workspace_id
     OR COALESCE(public.workspace_role(p_workspace_id, p_user_id)::text, '')
          NOT IN ('owner', 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorised');
  END IF;

  -- The mode read at authorisation is pinned, NULL included.
  IF v_account.connection_mode IS DISTINCT FROM p_connection_mode
     OR (p_require_inactive AND v_account.is_active) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_deleted');
  END IF;

  -- The cascade removes the claim row with the account.
  DELETE FROM public.social_accounts WHERE id = p_account_id;
  RETURN jsonb_build_object('ok', true);
END
$function$;

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.platform IS DISTINCT FROM 'whatsapp' THEN
    RETURN OLD;
  END IF;
  -- Same test as social_accounts_whatsapp_delete_requires_connector_admin: only
  -- a browser JWT is judged. Service-role code deletes through
  -- delete_whatsapp_account_with_claim, which checks the claim itself.
  IF coalesce(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;
  -- Wait for an acquire that is committing, then look with a fresh snapshot.
  PERFORM 1 FROM public.social_accounts AS sa WHERE sa.id = OLD.id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_account_operation_claims AS c
     WHERE c.social_account_id = OLD.id
       AND c.expires_at > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'social_accounts: another operation is in progress on this WhatsApp account'
      USING ERRCODE = '55P03';
  END IF;
  RETURN OLD;
END
$function$;

CREATE TRIGGER social_accounts_whatsapp_delete_respects_operation_claim
  BEFORE DELETE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim();
```

### 5.2 Grants and RLS

```sql
ALTER TABLE public.whatsapp_account_operation_claims ENABLE ROW LEVEL SECURITY;
-- No policy, and no table privilege for anyone: access is through the functions.
REVOKE ALL ON public.whatsapp_account_operation_claims
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_whatsapp_account_operation_claim(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim()
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_whatsapp_account_operation_claim(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean) TO service_role;
```

The stack has `ALTER DEFAULT PRIVILEGES` toward browser roles, so every `REVOKE` is load-bearing (`20261120110000_youtube_refresh_lease.sql:345-346`). The migration ends with an `ASSERT` block in the style of `20261120110000:375-410`, followed by `COMMIT`:

- RLS is on and the table has no policy;
- `anon`, `authenticated` and `service_role` hold no privilege on the table;
- PUBLIC holds no `EXECUTE` on the five functions;
- all five are `SECURITY DEFINER` with the pinned `search_path`;
- the trigger function's owner reads the claims table without RLS (superuser, `BYPASSRLS`, or the table owner with RLS not forced), the same owner check as `20261129120000:113-131`. Without it the trigger would see no claim and let every delete through;
- both triggers of `20261129120000` still exist and are enabled.

### 5.3 The two live triggers

- `social_accounts_whatsapp_delete_requires_connector_admin` (BEFORE DELETE). Not edited. Postgres fires BEFORE triggers of one event in name order, and `..._requires_connector_admin` sorts before `..._respects_operation_claim`, so the permission rule is still judged first and its refusal is unchanged. The new trigger can only refuse more, never allow more.
- `delete_whatsapp_account_with_claim` deletes as a service-role request. The live trigger exempts requests whose JWT role is not `authenticated` or `anon` (`20261129120000:63-65`). Today's PostgREST delete from `whatsapp-oauth` relies on the same exemption, so no new bypass appears. The function is `SECURITY DEFINER`, but the trigger reads the JWT role, not `current_user`; if `EXECUTE` were ever granted to a browser role by mistake, the trigger would still judge that caller. The SQL suite proves this (case D8).
- `social_accounts_whatsapp_scope_client_guard` (BEFORE UPDATE). None of the new functions updates `social_accounts`. `SELECT ... FOR UPDATE` fires no trigger. The guard is untouched and unaffected.
- A browser-initiated cascade (deleting a workspace or a `social_profiles` row) carries the `authenticated` role, so it is refused while a claim on one of its WhatsApp rows is live. That lasts at most the TTL and a retry succeeds. The existing trigger's exemption for a deleted workspace is deliberately not copied: an in-flight operation on the row is exactly what the claim protects.

### 5.4 Rollback

File: `docs/runbooks/sql/20261130120000_whatsapp_account_operation_claims_rollback.sql`. Run it only after the edge code of PR-B is reverted and synced; otherwise every reconnect and delete fails with 500.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_respects_operation_claim ON public.social_accounts;
DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_respects_operation_claim();
DROP FUNCTION IF EXISTS public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean);
DROP FUNCTION IF EXISTS public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.release_whatsapp_account_operation_claim(uuid, uuid);
DROP FUNCTION IF EXISTS public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid);
DROP TABLE IF EXISTS public.whatsapp_account_operation_claims;
COMMIT;
```

The table holds only claims of at most 300 s, so the rollback loses no data.

### 5.5 Pre-flight for the apply runbook

Runbook: `docs/runbooks/whatsapp-account-operation-claims-migration.md`, modelled on `docs/runbooks/youtube-stage4-pr2-migration.md`. All checks are read-only. Any answer other than the expected one stops the release.

```sql
-- 1. Nothing this migration creates exists yet: expected NULL, 0 rows, 0 rows.
select to_regclass('public.whatsapp_account_operation_claims');
select proname from pg_proc
 where pronamespace = 'public'::regnamespace
   and proname in ('acquire_whatsapp_account_operation_claim',
                   'release_whatsapp_account_operation_claim',
                   'save_whatsapp_pairing_with_claim',
                   'delete_whatsapp_account_with_claim',
                   'social_accounts_whatsapp_delete_respects_operation_claim');
select tgname from pg_trigger
 where tgname = 'social_accounts_whatsapp_delete_respects_operation_claim';

-- 2. The two live triggers: expected 2 rows, tgenabled = 'O'. Record both md5 values;
--    the post-apply check must return the same two.
select t.tgname, t.tgenabled, md5(p.prosrc) as body_md5
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
 where t.tgrelid = 'public.social_accounts'::regclass
   and t.tgname in ('social_accounts_whatsapp_delete_requires_connector_admin',
                    'social_accounts_whatsapp_scope_client_guard');

-- 3. Every BEFORE DELETE row trigger on social_accounts, in firing order. Record the
--    list; the new trigger must land after the connector-admin one.
select tgname from pg_trigger
 where tgrelid = 'public.social_accounts'::regclass
   and not tgisinternal and (tgtype & 2) = 2 and (tgtype & 8) = 8
 order by tgname;

-- 4. The helpers the functions call: expected one row each. workspace_role must take
--    (workspace uuid, user uuid) in that order and return text, as in
--    supabase/tests/baseline_schema.sql:4285.
select p.oid::regprocedure, pg_get_function_result(p.oid)
  from pg_proc p
 where p.oid in (to_regprocedure('public.workspace_role(uuid, uuid)'),
                 to_regprocedure('auth.role()'));

-- 5. The apply role is a superuser: expected true.
select rolsuper from pg_roles where rolname = 'supabase_admin';

-- 6. The pairing table exists with the columns the save writes: expected 3 rows.
select column_name from information_schema.columns
 where table_schema = 'public' and table_name = 'whatsapp_evolution_instances'
   and column_name in ('social_account_id', 'last_qr', 'last_connection_state');

-- 7. Baseline counts, recorded for the post-apply comparison.
select connection_mode, is_active, count(*) from public.social_accounts
 where platform = 'whatsapp' group by 1, 2 order by 1, 2;

-- 8. Pairing rows on an account that is not a Direct QR account (G6 leftovers):
--    expected 0. A non-zero answer does not block the apply; record the ids, because
--    the new delete path will confirm a logout for them.
select count(*) from public.whatsapp_evolution_instances i
  join public.social_accounts a on a.id = i.social_account_id
 where a.connection_mode is distinct from 'evolution_qr';

-- 9. No long transaction holds social_accounts (CREATE TRIGGER needs a table lock and
--    the apply waits at most 5 s): expected 0 rows.
select a.pid, a.state, a.xact_start
  from pg_locks l join pg_stat_activity a on a.pid = l.pid
 where l.relation = 'public.social_accounts'::regclass
   and a.xact_start < now() - interval '30 seconds';

-- 10. Postgres major equals the CI image.
show server_version;
```

Release order (the runbook's section 2):

1. Every gate green on the final head. Record the SHA-256 of the migration file; a later change voids the approval.
2. Pre-flight above.
3. Database snapshot on the Contabo host; record path, size and SHA-256.
4. Owner approval by card, naming the file, its SHA-256, the snapshot receipt and the pre-flight answers.
5. Apply from the PR head with `git show <sha>:supabase/migrations/20261130120000_whatsapp_account_operation_claims.sql`.
6. Post-apply: check 1 now returns the table, five functions and the trigger; check 2 returns the same two md5 values; check 3 shows the new trigger after the connector-admin one; `select count(*) from public.whatsapp_account_operation_claims` is 0 (run as `supabase_admin`); check 7 is unchanged.
7. Merge PR-A.

## 6. Test plan

### 6.1 SQL harness

New suite `supabase/tests/whatsapp_account_operation_claims.sql`, added to `SUITES` in `scripts/db-harness.sh` (next to `whatsapp_delete_requires_connector_admin.sql`, line 158) and to the table in `supabase/tests/README.md`. The harness fails on an unlisted suite (`scripts/db-harness.sh:802-815`). Synthetic fixtures, rolled back, except the race block, which commits and cleans up like block L9 of `supabase/tests/youtube_refresh_lease.sql`.

| Case | Asserts |
|---|---|
| B1-B4 | Boundary: RLS on with no policy; `anon`, `authenticated` and `service_role` cannot read or write the table (42501); the browser roles cannot execute any of the four RPCs; `service_role` can. |
| A1 | Acquire returns a token and an expiry on a WhatsApp row scoped by user, and scoped by workspace. |
| A2 | `account_not_found` for another user's row, another workspace's row, a non-WhatsApp row and an unknown id; no claim row is created. |
| A3 | `invalid_request` with no scope, an unknown operation, a TTL of 4 and a TTL of 301. |
| A4 | A second acquire while the first is live answers `claim_held` with the held operation and no token, for each pair of operations. |
| A5 | An expired claim is taken over; the new token differs; the old token no longer releases or saves. |
| R1-R2 | Release with the right token returns true and removes the row; a wrong token returns false and leaves it. |
| S1-S5 | Fenced save: success writes `last_qr` and state, keeps the state when `p_state` is NULL, and removes the claim. Refused with `claim_lost` for a wrong token, an expired claim and a `delete` claim. `instance_not_found` keeps the claim. `account_not_found` after the row is deleted. |
| D1 | Fenced delete: success removes the account, its pairing row, its account-scoped connector and the claim. |
| D2-D4 | `claim_lost` for a wrong token, an expired claim and a `pairing` claim; the row stays. |
| D5 | `not_deleted` for an active row with `p_require_inactive`, and for a row whose mode differs from `p_connection_mode`, including NULL against a value. |
| D6 | `not_authorised` when `p_user_id` is not the connector, when the workspace differs, and when the connector was demoted to member. |
| D7 | A row that a kept record references raises 23503; the account and the claim both remain. |
| D8 | With `request.jwt.claims` set to an authenticated non-connector and the function run as its owner, the connector-admin trigger still refuses the delete (42501). The function does not launder a browser caller. |
| T1 | Browser JWT, connector with admin role, live claim: the direct `DELETE` is refused with 55P03 and the row stays. |
| T2 | Same caller, expired claim or no claim: the delete succeeds, as before this migration. |
| T3 | Browser JWT, the connector after a demotion to member, live claim: refused with 42501, not 55P03, proving the permission trigger fires first. |
| T4 | A service-role delete and a delete with no JWT are not judged by the new trigger. |
| T5 | A browser delete of a `social_profiles` row that cascades onto a claimed WhatsApp row is refused with 55P03. |
| T6 | The bodies of the two `20261129120000` trigger functions are unchanged, and `whatsapp_delete_requires_connector_admin.sql` still passes in the same run. |
| X1 (dblink) | Two sessions acquire at once: exactly one succeeds. |
| X2 (dblink) | An acquire waits behind an uncommitted fenced delete and then answers `account_not_found`. |
| X3 (dblink) | A browser `DELETE` waits behind an uncommitted acquire and is then refused with 55P03. This proves the lock-then-look step of the trigger. |
| X4 (dblink) | An acquire that waited behind another session gets an expiry of a full TTL from the moment it was granted. |

### 6.2 Deno

| File | Cases |
|---|---|
| `supabase/functions/_shared/whatsappAccountOperationClaim.test.ts` (new) | Each acquire answer maps to its typed result; an RPC error throws and is never read as held or free; the deadline helper throws past `ttl - 30 s` with an injected clock; release swallows and logs a failure. |
| `supabase/functions/_shared/whatsappDeleteDisconnected.test.ts` | `claim_held` -> 409 with zero provider calls and zero delete calls; no acquire on a 400, 403 or 404 from the access check; release on every refusal after the acquire (inactive check, unreadable pairing row, unconfirmed logout, failed `deleteInstance`, `not_deleted`, `claim_lost`, 23503); `deleteInstance` runs after the confirmation and before the RPC; a 404 from it continues; a Meta-mode row with a pairing row confirms the logout (G6); the RPC receives the mode and `p_require_inactive` for each combination of mode and `allow_active`; the deadline stops the second logout attempt. The delete filters now live in SQL, so the fake asserts the RPC arguments. That removes the filter-less fake of #531 item 2 for this path; the rest of #531 stays open. |
| `supabase/functions/whatsapp-evolution-bridge/reconnect.test.ts` | `claim_held` -> 409 with the refusal logged and zero provider calls; the claim is taken before `findAccount`; each of the four existing refusals releases; a provider failure releases; the fenced save replaces `saveQr`; `account_not_found` at the save deletes the instance and returns 404; `claim_lost` makes no provider call; the deadline stops before `connect`. |
| `supabase/functions/whatsapp-evolution-bridge/reconnectDeps.test.ts` | The deps call the three RPCs with the caller's user id as scope and the source name. |
| `supabase/functions/whatsapp-evolution-bridge/qrStatus.test.ts` | A refresh that loses skips `connect`, returns the stored QR and sets `qr_refresh_skipped`; a plain poll takes no claim; a skipped activation reports `connecting`, saves no state and starts no import. |
| `supabase/functions/whatsapp-evolution-bridge/reconcile.test.ts` | The claim is taken only on the activating `open` branch and released when the sync throws, including on a number mismatch; the `close` branch takes none. |
| `supabase/functions/_shared/whatsappPairingOps.test.ts` | `startPairing`: `claim_held` -> `account_operation_in_progress` 409, not indeterminate, with zero provider calls and no pairing row inserted; release on a provider rejection and on an indeterminate failure; the fenced save. `pairingStatus`: the activation gate. `endSession`: takes no claim. |
| `supabase/functions/_shared/whatsappDisconnect.test.ts` | Meta reconnect: `claim_held` -> refusal with no Graph call; zero rows on the reactivation -> unsubscribe and error; the Graph call carries an abort signal; release on every path. Disconnect: makes no claim call in any mode. |

### 6.3 Vitest (PR-C)

| File | Cases |
|---|---|
| `src/lib/__tests__/whatsappAccountDelete.test.ts` | `account_operation_in_progress` maps to a new `DELETE_ACCOUNT_BUSY` failure; an unknown code still maps to `DELETE_FAILED`. |
| `src/components/profiles/__tests__/DeleteWhatsAppAccountDialog.test.tsx` | The busy message is shown and the dialog stays open for a retry. |
| `src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx` | The busy toast on a 409 from `reconnect_qr`; the busy toast on a delete refused with the new code. |
| `src/components/messaging/__tests__/WhatsAppQrScanner.autoRefresh.test.tsx` | `qr_refresh_skipped` does not restart the countdown, shows no error and schedules one retry; a 409 from "scan the right phone" shows the busy message, not the raw string. |
| `useWhatsAppConnect.test.tsx` (existing) | The Meta reconnect mutation shows the busy message on the new code. |
| i18n | Arabic strings in `src/i18n/locales/ar/whatsapp.json` and `src/i18n/locales/ar/accounts.json`; the existing locale tests under `src/i18n` cover the keys. |

## 7. PR split and rollout

| PR | Content | Tier and merge gate |
|---|---|---|
| **PR-A** | The migration, the SQL suite, the `SUITES` and README entries, the runbook and the rollback file. No edge or frontend code. | Heavy. Owner card and production snapshot before the apply; applied, then merged. |
| **PR-B** | `_shared/whatsappAccountOperationClaim.ts`, the edge changes of section 3 with their Deno tests, and the `partner-api/v1/errors.ts` entry. | Heavy. It moves the place where the delete permission rule is enforced, so it merges on the owner's card. It opens only after PR-A is applied in production. |
| **PR-C** | The UI messages of 3.7, the scanner's handling of `qr_refresh_skipped`, Arabic strings and Vitest. | Medium. After PR-B is live. |

Rollout against live traffic:

- **After PR-A, before PR-B.** No code calls the new functions and no claim row ever exists, so the new trigger never refuses anything. Old edge code and every tab behave exactly as today.
- **PR-B sync.** A merge to `main` syncs the edge functions within about two minutes (`docs/runbooks/deploy-edge-function.md`). While functions are on mixed versions, an old function ignores a claim a new one took. That is today's behaviour and not a regression. Edge code without the migration would answer 500 on every reconnect and delete, because a failed acquire is thrown. PR-A must therefore be applied first.
- **Tabs on the current bundle, after PR-B.** The delete code is unknown to the bundle and becomes its generic `delete_failed` message (`src/lib/whatsappAccountDelete.ts:46`). A refused reconnect shows the existing generic toast (`WhatsAppSetup.tsx:189-191`). A skipped refresh is ignored: the scanner restarts its countdown with the stored QR and refreshes again at the next expiry. Each case degrades to "try again".
- **Tabs older than PR #530.** They delete through PostgREST. The new trigger refuses that while a claim is live; otherwise nothing changes for them (U6).
- **Partner API.** `account_operation_in_progress` is a new, additive error code on `POST` pairing. Check the partner documentation and any OpenAPI file for the error list during PR-B.
- **Rollback order.** Revert PR-C if needed, revert PR-B and wait for the sync, then run the SQL rollback. Never the SQL first.
- `src/integrations/supabase/types.ts` has no entry for the YouTube lease table or its functions, so service-only objects are not in the generated types today. PR-A follows that precedent and does not hand-edit the file.

Gate for PR-B, before it merges: on a spare number, start a QR reconnect, leave the code unscanned, call `logout` and read the connection state. Record the state Evolution reports (1.4). If it is not one the delete accepts, matrix row 4 ends in a refusal, and the owner decides whether the list of accepted states may grow (open question 1).

After PR-B is live: verify one delete and one QR reconnect on a spare number, and check `system_logs` for unexpected `account_operation_in_progress` rows during the first day.

## 8. Open questions for the owner

1. **Should a QR code that is on screen block a permanent delete from another tab?** The plan says no (U1): the delete is meant to win and remove the instance, provided Evolution reports the unscanned instance as logged out after the logout (unverified, 1.4; checked on a spare number before PR-B merges). Blocking needs a claim that lives for minutes with a heartbeat, and makes "delete refused" a normal answer after any abandoned popup.
2. **The delete will also remove the Evolution instance and refuse when the removal fails** (409 `remote_logout_unconfirmed`, the same code as today). This changes PR #534's behaviour: a delete that passes today with a logged-out but still existing instance would wait until Evolution can remove it. Accept?
3. **`exchange_signup` will refuse to convert a Direct QR row into a Meta number in place** (409) (G6). No UI offers this path. Confirm that it is not a wanted product path.
4. **Should the database refuse every browser-JWT `DELETE` of a WhatsApp row**, so that `whatsapp-oauth` is the only delete path (U6)? It is a permission change and a separate migration. It is safe only once no bundle older than PR #530 is in use.
5. **A new public Partner API error code**, `account_operation_in_progress` (409, retryable), on pairing start. Approve the name, or name an existing code to reuse.
6. **After a crashed request the account refuses reconnect and delete for up to 180 s.** Accept this window, or ask for a shorter TTL together with shorter Evolution timeouts.

## 9. Debate round 1 outcome and owner decisions (2026-11-30)

The one-round debate (OpenCode `opencode-go/glm-5.3-flash`; the Codex lane is suspended and the first debater lane ran out of balance) found no P0 and no factual error against `origin/main`. Its three P1 findings change this plan as follows. PR-A, PR-B and PR-C are written against this section where it differs from sections 3 and 7.

### 9.1 Changes to the plan

1. **Activation skip must short-circuit the whole tail (section 3.3).** `reconcileAccountConnection` must return a `skipped: "claim_held"` outcome, and the two callers (`getQrStatusResult` in `qrStatus.ts` and `pairingStatus` in `whatsappPairingOps.ts`) must, on that outcome, return state `connecting` and skip `saveConnectionState`, `autoImport` and `savePairing`. The existing assertion "saves no state and starts no import" stays as the proof, and each caller gets its own test.
2. **Meta-mode rows with a leftover pairing row (section 3.1 step 5 and pre-flight check 8).** The logout confirmation keeps its current scope: it runs for `evolution_qr` rows only. For any other mode the delete proceeds without Evolution, and removes the instance on a best-effort basis (a failure is logged, never a refusal). A Deno case covers "Meta-mode row with a pairing row and no Evolution client". Pre-flight check 8 stays informational.
3. **PR-C ships in the same release window as PR-B (section 7).** A 200 answer with `qr_refresh_skipped: true` makes the old scanner restart its countdown over a dead code, so PR-C merges the same day and the runbook says so.
4. P2 items taken into the plan: document the deliberate exception that `release` locks only the claim row and forbid writes after it; the activation wrapper requires a scope and maps `invalid_request` to a logged internal error; section 5.3 names the two other live BEFORE DELETE triggers (`whatsapp_scheduled_drop_resting_on_account_delete`, `youtube_upload_terminalize_account_sessions`) and keeps pre-flight check 3 as the proof; the runbook says a workspace cascade delete can fail with 55P03 while any row claim is live and is retried after at most 180 s; add the Deno test for the QR refresh success path (connect, save with the token, release); add a test asserting WhatsApp rows always have a workspace; check that admin-log consumers accept the new `ReconnectRefusalReason`; capture the real HTTP status and message of 55P03 on the spare number during the PR-B gate.

### 9.2 Owner questions (section 8): decisions

The owner asked on 2026-11-30 for the recommended answers on every open question, because they were away. These were taken, and the owner can reverse any of them:

1. A QR on screen does not block a delete from another tab: **no** (keep U1).
2. The delete also removes the Evolution instance for Direct QR rows and refuses when it fails: **accepted**, with the narrowed scope of 9.1 item 2.
3. `exchange_signup` refuses to convert a Direct QR row into a Meta number in place: **accepted**.
4. Database refusal of every browser-JWT delete of a WhatsApp row: **deferred** to its own migration and its own owner card.
5. New public Partner API code `account_operation_in_progress`: **approved**.
6. The 180 s lockout after a crashed request: **accepted**.

Nothing in these decisions touches production. Applying the PR-A migration and merging PR-A and PR-B stay behind the owner's card, a snapshot and the pre-flight in section 5.
