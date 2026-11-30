# Instagram capability backfill for Story publishing

**Tier:** HEAVY (writes production data). **Exception:** none.
**Status:** plan only. Nothing here has been run. No production read or write, no migration, and no Graph request was made while writing it.
**Tracking:** issue #538 item 3, following PR #537.
**Required reading for the implementer:** `ARCHITECTURE.md` (all of it, in particular §12–§17, §23–§27, §37 and the Zero Dead Modules rule) and `CLAUDE.md`.

Line numbers below were read on `origin/main` at `1919a3f8`. They drift; the function names are the stable reference.

## 0. Summary

An Instagram Story is refused as `story_account_capability_unverified` when the account has no usable row in `instagram_account_capabilities`. About 21 of 25 active Instagram accounts are in that state. The owner decided to backfill the rows instead of asking customers to reconnect.

Three findings shape the plan:

1. **The repository already contains a backfill.** `supabase/functions/analytics-legacy-bootstrap` verifies a stored Facebook User token with Meta, installs the protected authority, performs a live `/me/permissions` read and writes the result through `write_instagram_account_capability`. It is bounded, leased, audited, rate limited and switched by an explicit account allowlist. It has already produced valid Page-linked rows in production (`docs/superpowers/plans/2026-11-15-instagram-bootstrap-readiness.md`). For Page-linked accounts that still hold a User token, the right mechanism is to run it, not to write a second one.
2. **That bootstrap refuses direct-login accounts on purpose.** `verifyLegacyDirectAuthority` always ends in `direct_verification_unsupported` (`analytics-legacy-bootstrap/provider.ts:100-111`), following the owner clarification of 2026-11-14 in `docs/superpowers/specs/2026-11-14-owner-analytics-for-all-customers-design.md` §4.2: "These seven legacy customers need one supported lifecycle reconnect." The decision of 2026-11-30 to backfill every account conflicts with that clarification for direct accounts. This plan does not design around the conflict silently: it specifies a narrow second lane and makes its `apply` step conditional on an owner answer (open question 1).
3. **The gap recurs.** Only the protected OAuth branch and the bootstrap write capability rows. The legacy connect branch writes none, and it is the branch every non-pilot user takes while `credential_facebook_user_mode` is `legacy`. A one-time backfill does not stop new accounts from arriving without a row (section 1.4 and open question 7).

The chosen mechanism is therefore two lanes behind one read-only inventory:

| Lane | Accounts | Mechanism | New code | Migration |
|---|---|---|---|---|
| A | Page-linked, with a usable stored Facebook User token | Existing `analytics-legacy-bootstrap`, enabled for an explicit allowlist | None | None |
| B | Direct login | New cron-secret Edge Function `instagram-capability-backfill`, `report` and `apply` actions, writing through the same `write_instagram_account_capability` RPC that connect uses | Yes | None |
| none | Token invalid, `needs_reauth`, publish scope not granted, Page-linked with only a Page token | Not backfillable. Reported, left without an eligible row | — | — |

## 1. How capability rows are written today

### 1.1 The row and what "authoritative" means

Table `public.instagram_account_capabilities` (`supabase/migrations/20261026120000_instagram_capability_prerequisites.sql:125-188`), one row per Instagram account, primary key `social_account_id`, composite owner foreign key to `social_accounts (id, user_id, platform)` with `ON DELETE CASCADE`. Columns: `social_account_id`, `user_id`, `platform`, `login_kind` (`direct` or `page_linked`), `permission_read_state` (`unknown`, `ok`, `failed`), `granted_scopes text[]`, `scopes_read_at`, `last_read_failed_at`, `last_read_error_code`, `credential_generation bigint`, `credential_updated_at`, `generation_reason`, `reconnected_at`, `created_at`, `updated_at`.

`scopes_authoritative` is not a column. `instagram_account_capability_projection` computes it as `permission_read_state = 'ok'` (`20261026140000_facebook_user_credential_bindings.sql:808`), and `capability_present` as "a row exists". `read_instagram_account_capability` returns that projection, and `createInstagramAccountCapabilityStore().readCapability` (`_shared/facebookUserCredentialStore.ts:511-529`) validates it. The Story gate in `instagramStoryDeps.ts:62-64` (capability read at `:107`) needs `capabilityPresent`, `scopesAuthoritative`, `permissionReadState === "ok"`, a `loginKind`, and `instagram_business_content_publish` (direct) or `instagram_content_publish` (Page-linked) in `grantedScopes`.

The same condition is enforced a second time in SQL. `checkpoint_instagram_story` refuses the `creating` and `publishing` phases unless the row has `permission_read_state='ok'`, a non-null `scopes_read_at`, the publish scope, and a `credential_generation` equal to the one the Story job captured when it was created (`20261108160000_instagram_story_jobs.sql:136-142`; captured at `:61-64`).

### 1.2 The only writer of permission evidence

`public.write_instagram_account_capability(p_social_account_id, p_user_id, p_payload)` (`20261026140000_facebook_user_credential_bindings.sql:1394-1717`). Payload keys: `login_kind`, `permission_read_state`, `expected_credential_generation`, `granted_scopes`, `scopes_read_at`, `read_failed_at`, `read_error_code`. Relevant rules:

- It locks the owned `social_accounts` row `FOR UPDATE`, then takes the `instagram_capability:<id>` advisory lock.
- It creates the row when none exists. Creation requires `login_kind` and `expected_credential_generation = 0` (SQLSTATE `ICG03` otherwise). A created row has `credential_generation = 0`, `credential_updated_at` null and `generation_reason` null.
- On an existing row the expected generation must equal the live one (`ICG01`). Evidence must be newer than `credential_updated_at` and than the stored read (`ICG02`). A `login_kind` change is refused. An `ok` state is never downgraded by a later `failed` read, and neither `ok` nor `failed` can return to `unknown` (`ICG05`).
- An `ok` write requires `granted_scopes` and a zoned ISO-8601 `scopes_read_at`.

### 1.3 Connect and reconnect, protected branch

Both protected flows commit through `commit_meta_oauth_selection` (`20261027110000_meta_oauth_attempt_lifecycle.sql:2829`, redefined by later migrations), which calls `meta_oauth_attempt_bump_instagram_capability` (`:2759-2815`). The bump inserts the row if it is missing, sets `login_kind`, resets `permission_read_state` to `unknown`, clears the scopes, increments `credential_generation` and stamps `credential_updated_at`, with `generation_reason = 'oauth_lifecycle_commit'`. So a commit alone never leaves an authoritative row. The permission evidence is recorded afterwards, fenced on the generation in the commit receipt:

| Login kind | Entry point | Where the granted scopes come from | Token used | Writer |
|---|---|---|---|---|
| Page-linked (Facebook Login) | `instagram-business-oauth/index.ts:766` calls `refreshPageLinkedInstagramPermissions`; a Facebook Page connect that adopts an Instagram companion calls `refreshCompanionInstagramPermissions` (`facebook-oauth/index.ts:1328`). Both are in `_shared/pageLinkedInstagramPermissions.ts:60-136`. | `GET https://graph.facebook.com/v22.0/me/permissions`, paginated, read by `readPageLinkedPermissions` (`:173-212`). Only rows with `status = "granted"` count. A failed read writes `failed`, never an empty authoritative set. | The **Facebook User** token of the protected credential, read with `read_facebook_user_account_credential`. It is not the Page token stored in `social_accounts.access_token`. | `write_instagram_account_capability` with `login_kind: "page_linked"` and the receipt's generation |
| Direct (Instagram Login) | `instagram-oauth/index.ts:484` calls `recordDirectInstagramPermissions` (`instagram-oauth/directPermissions.ts:68-96`). | The `permissions` field of the code exchange response from `POST https://api.instagram.com/oauth/access_token`, parsed by `parseDirectGrantedPermissions` (`_shared/metaOAuthProtectedBoundary.ts:525`, used at `:788`). There is **no** separate Graph permission request on this path. No evidence leaves the row `unknown`. | None beyond the exchange itself | `write_instagram_account_capability` with `login_kind: "direct"` and the receipt's generation |

Token refresh on the protected branch advances the generation and keeps its own fences (`20261027120000_meta_account_refresh_lifecycle.sql`); it refuses an Instagram account that has no capability row (`:672-675`, `MAR03`).

### 1.4 Connect and reconnect, legacy branch

The legacy branch writes **no** capability row.

- Direct: `instagram-oauth/index.ts:232-246` reads `GET https://graph.instagram.com/v22.0/me/permissions` best-effort and stores the result only in `social_accounts.account_metadata.granted_scopes` (`:320-340`).
- Page-linked: `instagram-business-oauth/index.ts:226-240` and `:842-855` read `GET https://graph.facebook.com/<version>/me/permissions` with the long-lived User token and store the result only in `account_metadata.granted_scopes` (`persistOneIgAccount`, `:298-340`). The account's `access_token` is the **Page** token (`:319`, `token_type: "page_token"`). The User token is not kept on the Instagram row.

Which branch runs is decided by `credential_facebook_user_mode` and the pilot list (`_shared/protectedAccountCutover.ts:1-30`). While the mode is `legacy`, a non-pilot user's connect and reconnect stay on the legacy branch. This means "connected before the row existed" is only part of the cause: an affected account that reconnects today on the legacy branch still gets no row.

### 1.5 The existing backfill: `analytics-legacy-bootstrap`

`supabase/functions/analytics-legacy-bootstrap` (`index.ts`, `handler.ts`, `worker.ts`, `provider.ts`) with the RPCs of `20261114160000_analytics_legacy_bootstrap.sql`, amended by `20261114190000_analytics_direct_identity_recovery.sql` and `20261115100000_facebook_analytics_all.sql`.

- Entry: `POST` with the cron secret and the exact body `{"action":"drain"}`. The handler accepts no account, owner, token or evidence input (`handler.ts:24-58`).
- Switches: `app_settings.analytics_legacy_bootstrap_enabled` (default `false`) and `analytics_legacy_bootstrap_policy` = `{"version":1,"account_ids":[...],"max_accounts_per_run":1..5,"max_attempts_per_account_per_day":1..3}`; an empty list admits nobody (`analytics_bootstrap_policy`, `20261114160000:118-141`). Cron job `analytics-legacy-bootstrap-drain` exists and was installed inactive (`20261114160100_analytics_legacy_bootstrap_cron.sql`).
- Per account: `begin_analytics_legacy_bootstrap` picks the token candidate (an active protected credential, else the same-owner Facebook Page row's `account_metadata.user_token`, else for a direct account the operational token) and captures a fence. `verifyLegacyAuthority` (`provider.ts:113-135`) proves a Page-linked candidate with app-authenticated `debug_token`, `/me`, `/me/accounts` and the Page's `instagram_business_account`. `commit_analytics_legacy_bootstrap` installs the credential, binding, connection fence, receipt and a capability row at generation ≥ 1 with `generation_reason = 'verified_legacy_bootstrap'` and state `unknown`. Then `readPageLinkedPermissions` runs live and `complete_analytics_legacy_bootstrap` writes the result through `write_instagram_account_capability`.
- `complete_` decides the job state on the *insights* scope, but the capability write happens first and carries the full granted set. A Page-linked account whose User grant includes `instagram_content_publish` becomes Story-eligible even when the job ends `permissions_missing` for analytics.
- Direct accounts end `needs_reconnect / direct_verification_unsupported` (section 0, finding 2).

## 2. Inventory query (read-only, not run)

Run by the operator in a private `psql` session as a role that can read these tables. It selects no token column: tokens appear only as booleans. Keep the output off chat and off the PR because it lists customer accounts.

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';

WITH policy AS (
  SELECT COALESCE((SELECT value -> 'account_ids' FROM public.app_settings
                    WHERE key = 'analytics_legacy_bootstrap_policy'), '[]'::jsonb) AS account_ids
),
ig AS (
  SELECT a.id, a.user_id, a.platform_username, a.platform_user_id, a.ig_auth_type,
         a.connected_at, a.token_expires_at,
         COALESCE(a.needs_reauth, false)                          AS needs_reauth,
         NULLIF(btrim(a.access_token), '') IS NOT NULL            AS operational_token_present,
         a.account_metadata ->> 'token_type'                      AS metadata_token_type,
         a.account_metadata ->> 'flow'                            AS metadata_flow,
         COALESCE(b.verified_facebook_page_id,
                  a.account_metadata ->> 'facebook_page_id')      AS page_id,
         b.social_account_id IS NOT NULL                          AS has_binding,
         b.evidence_source                                        AS binding_evidence_source,
         COALESCE(g.lifecycle = 'active'
                  AND NULLIF(btrim(g.token), '') IS NOT NULL
                  AND (g.token_expires_at IS NULL OR g.token_expires_at > now()), false)
                                                                  AS protected_user_token_usable
    FROM public.social_accounts a
    LEFT JOIN public.facebook_user_credential_bindings b
           ON b.social_account_id = a.id AND b.user_id = a.user_id
    LEFT JOIN public.facebook_user_credentials g
           ON g.id = b.credential_id AND g.user_id = b.user_id
   WHERE a.platform = 'instagram' AND a.is_active
),
joined AS (
  SELECT ig.*,
         c.social_account_id IS NOT NULL                          AS capability_present,
         c.permission_read_state, c.scopes_read_at, c.credential_generation,
         c.generation_reason, c.last_read_error_code,
         -- Same hint begin_analytics_legacy_bootstrap uses. A hint, not authority.
         COALESCE(c.login_kind,
                  CASE WHEN ig.ig_auth_type = 'business_login' OR ig.page_id IS NULL
                       THEN 'direct' ELSE 'page_linked' END)      AS login_kind,
         c.login_kind IS NOT NULL                                 AS login_kind_trusted,
         p.id IS NOT NULL                                         AS page_row_present,
         COALESCE(p.is_active AND NOT COALESCE(p.needs_reauth, false), false)
                                                                  AS page_row_usable,
         NULLIF(btrim(p.account_metadata ->> 'user_token'), '') IS NOT NULL
                                                                  AS page_user_token_present,
         j.state AS bootstrap_state, j.reason_code AS bootstrap_reason, j.installed AS bootstrap_installed,
         j.attempts AS bootstrap_attempts, j.retry_at AS bootstrap_retry_at, j.updated_at AS bootstrap_updated_at,
         (SELECT account_ids FROM policy) @> jsonb_build_array(ig.id::text) AS in_bootstrap_policy,
         c.granted_scopes
    FROM ig
    LEFT JOIN public.instagram_account_capabilities c
           ON c.social_account_id = ig.id AND c.user_id = ig.user_id
    LEFT JOIN LATERAL (
           SELECT s.id, s.is_active, s.needs_reauth, s.account_metadata
             FROM public.social_accounts s
            WHERE s.user_id = ig.user_id AND s.platform = 'facebook'
              AND s.platform_user_id = ig.page_id
            ORDER BY s.id LIMIT 1) p ON true
    LEFT JOIN public.analytics_legacy_bootstrap_jobs j ON j.social_account_id = ig.id
),
classified AS (
  SELECT joined.*,
         CASE login_kind WHEN 'direct' THEN 'instagram_business_content_publish'
                         ELSE 'instagram_content_publish' END     AS required_scope,
         CASE
           WHEN NOT capability_present                            THEN 'missing'
           WHEN permission_read_state <> 'ok' OR scopes_read_at IS NULL THEN 'not_authoritative'
           WHEN NOT (CASE login_kind WHEN 'direct' THEN 'instagram_business_content_publish'
                                     ELSE 'instagram_content_publish' END = ANY (granted_scopes))
                                                                  THEN 'authoritative_without_publish_scope'
           ELSE 'eligible'
         END                                                      AS capability_state
    FROM joined
)
SELECT id AS social_account_id, user_id, platform_username, connected_at,
       login_kind, login_kind_trusted, required_scope, capability_state,
       permission_read_state, credential_generation, generation_reason, last_read_error_code,
       operational_token_present, needs_reauth,
       (token_expires_at IS NOT NULL AND token_expires_at <= now()) AS token_expired,
       platform_user_id ~ '^[0-9]+$'                              AS platform_user_id_numeric,
       metadata_token_type, metadata_flow,
       has_binding, binding_evidence_source, protected_user_token_usable,
       page_id IS NOT NULL AS page_id_known, page_row_present, page_row_usable, page_user_token_present,
       in_bootstrap_policy, bootstrap_state, bootstrap_reason, bootstrap_installed,
       bootstrap_attempts, bootstrap_retry_at, bootstrap_updated_at,
       CASE
         WHEN capability_state = 'authoritative_without_publish_scope' THEN 'none_publish_scope_not_granted'
         WHEN needs_reauth OR NOT operational_token_present
              OR (token_expires_at IS NOT NULL AND token_expires_at <= now())
              OR platform_user_id !~ '^[0-9]+$'                   THEN 'none_reconnect_required'
         WHEN login_kind = 'direct'                               THEN 'lane_b_direct'
         WHEN protected_user_token_usable
              OR (page_row_usable AND page_user_token_present)    THEN 'lane_a_bootstrap'
         ELSE 'none_page_linked_user_token_missing'
       END                                                        AS predicted_lane
  FROM classified
 WHERE capability_state <> 'eligible'
 ORDER BY user_id, platform_username;

ROLLBACK;
```

The before and after counts use the same `classified` expression, grouped:

```sql
SELECT capability_state, login_kind, count(*) FROM classified GROUP BY 1, 2 ORDER BY 1, 2;
```

Reading the result:

- `bootstrap_state` decides whether Lane A does anything. `dispatch_analytics_legacy_bootstrap` re-picks only jobs in `pending`, `verifying`, `permission_pending` or `retry`, plus a few terminal reasons whose input fence changed (`20261114190000:7-49`). A job already at `needs_reconnect` or `blocked` is not retried by enabling the worker.
- `predicted_lane` is a forecast. The bootstrap and the Lane B function make the real decision from live Graph reads.
- `none_page_linked_user_token_missing` is the class `persistOneIgAccount` produces: a Page token only. It has no token that can answer `/me/permissions` (open question 2).

## 3. Backfill mechanism

### 3.0 Stage 0: inventory and one manual Story

1. Take the snapshot of section 4.1.
2. Run the inventory query and the grouped count. Record the counts in the operator's private notes.
3. Check whether any account among the four that already have a row is Page-linked and has ever published a Story (`instagram_story_jobs.phase = 'published'`, read-only). `load` also requires `account_type === "BUSINESS"` from `GET <host>/<ig-user-id>?fields=account_type` on both hosts (`instagramStoryDeps.ts:134-140`). No evidence in the repository shows that field answering on `graph.facebook.com` for a Page-linked account. If no Page-linked Story has ever succeeded, a capability row alone may not make one succeed (open question 6).
4. Before the fleet, publish one real Story per login kind on an owner-controlled test account that already has an eligible row. This proves the rest of the Story path independently of the backfill. Do not claim the backfill fixes any customer until this passes.

### 3.1 Lane A: Page-linked accounts through the existing bootstrap

No code change. This is the same reader and the same writer RPC that protected connect uses, with stronger identity proof in front.

Operator steps (production writes; each one needs Waleed's approval, and none is executed as part of this plan):

1. Confirm the deployed `analytics-legacy-bootstrap` volume copy matches `origin/main` by SHA256 (`docs/runbooks/deploy-edge-function.md`), and that `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` are set for the functions container.
2. Confirm no lease is live: `analytics_legacy_bootstrap_run.lease_until` and every `analytics_legacy_bootstrap_jobs.lease_until` are null or in the past.
3. Canary. Set `analytics_legacy_bootstrap_policy.account_ids` to the current list **plus one** `lane_a_bootstrap` account (preserve every existing id; the list is an allowlist, not a queue), keep `max_accounts_per_run` at 1 for the canary, and set `analytics_legacy_bootstrap_enabled` to `true`. These are `UPDATE`s on two `app_settings` rows in one transaction, with the previous values saved first.
4. Invoke the worker once by hand with the cron secret and `{"action":"drain"}`. Do not activate the cron job for the canary. The response lists a projection per account (`state`, `reason_code`, `next_action`); it never contains a token.
5. Verify the canary: capability row `ok` with `instagram_content_publish`; one real Story on that account if it is owner-controlled, otherwise `retry_instagram_story` on a previously refused Story with the customer's agreement.
6. Fleet. Add the remaining `lane_a_bootstrap` ids, raise `max_accounts_per_run` to at most 5, and invoke by hand until every job is terminal (about five invocations for 21 accounts), or activate `analytics-legacy-bootstrap-drain` and deactivate it again when the jobs are terminal.
7. Set `analytics_legacy_bootstrap_enabled` back to its previous value. Leave the allowlist as it is: removing an id mid-flight makes `analytics_bootstrap_lock_job` refuse the completion.

What Lane A writes besides the capability row, and why that matters: a `facebook_user_credentials` row or attachment, a `facebook_user_credential_bindings` row, a connection fence, a receipt, a job and audit rows. A binding makes the account run in protected mode from then on (`protectedAccountCutover.ts:14-26`), so `refresh-tokens` takes the protected path for it (`refresh-tokens/index.ts:530`), and nothing moves an account back to legacy. This is the direction already approved in the 2026-11-14 design and already live for the accounts described in the 2026-11-15 plan, but it is a larger change to a customer account than "insert a capability row", and the owner should confirm it for the fleet (open question 5).

Dry run for Lane A: the bootstrap has none, and even `begin_` writes a job and audit rows. The stand-in is the inventory query (it forecasts the `begin_` outcome with the same predicates) plus the single-account canary. The worker fails closed on every mismatch, so a canary that ends in a terminal refusal has changed only its own job and audit rows.

### 3.2 Lane B: direct-login accounts (conditional on open question 1)

No existing path writes a row for a legacy direct account, so this lane is new code. It deliberately does less than the bootstrap: it installs no credential, no binding and no receipt, and it claims no app-bound authority. It records permission evidence for the operational token that Story publishing already uses.

**New Edge Function `instagram-capability-backfill`** (cron-secret only, no browser caller):

- `index.ts` — boring adapter: service-role client, `Deno.serve`, dependency construction (`ARCHITECTURE.md` §12).
- `handler.ts` — `verifyCronAuth`, restricted CORS, `POST` only, body size cap, strict Zod schema `{ action: "report" | "apply", account_ids: uuid[1..5] }`. No owner, token or evidence input is accepted. Unauthorized callers are refused before any database access. Responses are `Cache-Control: no-store` and carry stable reason codes only.
- `backfill.ts` — the use case, with ports for the account read, the capability read, the Graph reads, the capability write and the audit insert. No Supabase or `fetch` import in this file.
- `deps.ts` — adapters. Graph calls go through `protectedFetchJson` (fixed origin, `redirect: "error"`, 8 s timeout, 64 KiB body cap) and the existing `readPageLinkedPermissions` with `origin: "https://graph.instagram.com"` and `version: "v22.0"`, the same parameters the bootstrap worker passes for a direct capture (`analytics-legacy-bootstrap/worker.ts:110-112`).

The operator supplies the account ids explicitly, at most five per call. The function never discovers its own population, which is what keeps it bounded.

Per account, in order, stopping at the first refusal:

1. Read the owned account with the service role: `platform = 'instagram'`, `is_active`, not `needs_reauth`, token not expired, numeric `platform_user_id`, `ig_auth_type = 'business_login'`, non-empty `access_token`. Otherwise `account_not_usable` or `not_direct_login`, with no Graph request.
2. Read the capability with `createInstagramAccountCapabilityStore().readCapability`. Already eligible → `already_eligible` (this is what makes a rerun a no-op). `credentialGeneration >= 1` or `hasProtectedCredential` → `owned_by_lifecycle`: the row belongs to connect, refresh or the bootstrap, and this function never touches it. An existing row whose `loginKind` is not `direct` → `login_kind_conflict`.
3. `GET https://graph.instagram.com/v22.0/me?fields=id,user_id,account_type` with the token in the `Authorization` header. `id` must equal `platform_user_id`; `user_id` is a messaging alias and is never used as identity (same rule as `provider.ts:104-109`). Mismatch → `identity_mismatch`. The token answering on `graph.instagram.com` with the stored canonical id is what turns the `ig_auth_type` hint into a verified login kind. `account_type` is reported only.
4. `readPageLinkedPermissions` against `https://graph.instagram.com/v22.0/me/permissions`. Classify `MetaPermissionReadFailure`: `rate_limited` stops the whole invocation; `token_invalid`, `permission_missing`, `unsupported` and `provider_error` are reported for that account. Any failure writes nothing.
5. A successful read without `instagram_business_content_publish` → `publish_scope_missing`, nothing written. Writing an authoritative row that cannot enable a Story would add side effects and no benefit.
6. `report` stops here and returns `would_write`.
7. `apply` calls `write_instagram_account_capability` with `{ login_kind: "direct", permission_read_state: "ok", granted_scopes, scopes_read_at: <time taken before the read>, expected_credential_generation: 0 }`, then checks the returned projection the way `provesEvidenceLanded` does (`instagram-oauth/directPermissions.ts:46-57`): same account, `direct`, generation 0, `ok`, authoritative, same timestamp, same sorted scopes. `ICG01`/`ICG02`/`ICG03` mean something else wrote first → `stale`, no retry. An unverifiable result → `unconfirmed`, never reported as success.
8. `apply` inserts one `system_logs` row per account (`category: "auth"`, `source: "instagram-capability-backfill"`, metadata `{ social_account_id, outcome }`), following `auditPermissionOutcome` (`_shared/pageLinkedInstagramPermissions.ts:152-171`). If the audit cannot be written, the outcome is reported as `unconfirmed`.

Rows created by Lane B are recognisable: `credential_generation = 0`, `credential_updated_at IS NULL`, `generation_reason IS NULL`. The lifecycle and the bootstrap never leave a row in that state (both set a generation ≥ 1 and a reason), so the rollback predicate in section 4.5 cannot match one of theirs. Stage 0 must confirm that zero such rows exist before the first `apply`.

A later protected reconnect handles a Lane B row correctly: `meta_oauth_attempt_bump_instagram_capability` finds generation 0, moves it to 1, resets the state to `unknown`, and the callback records fresh evidence.

Zero Dead Modules: the function's production consumer is the operator invocation in the runbook. It is a one-shot tool. The plan includes its removal (function directory, CI lines, runbook) in a follow-up PR once the fleet is done and open question 7 is settled, so it does not linger as an unreferenced endpoint.

### 3.3 Accounts that stay without an eligible row, and how they are reported

| Class | Detected by | Outcome |
|---|---|---|
| Token invalid, expired, or `needs_reauth` | Inventory; bootstrap `token_invalid`; Lane B `account_not_usable` / `token_invalid` | No row. Customer must reconnect. |
| Publish scope not granted | Bootstrap writes an `ok` row without the scope; Lane B `publish_scope_missing` | Story stays refused. Customer must grant the permission. |
| Page-linked with only a Page token | Inventory `none_page_linked_user_token_missing`; bootstrap `stored_user_credential_missing` | No row. Open question 2. |
| Identity or app mismatch | Bootstrap `identity_mismatch` / `app_mismatch` (also pauses the run for a day); Lane B `identity_mismatch` | No row. Support investigation, not a retry. |
| `/me/permissions` unsupported for the token | Lane B `unsupported`; bootstrap `direct_verification_unsupported` | No row. Open question 3. |
| Read failed transiently | Bootstrap `permission_pending` with `retry_at`; Lane B `provider_error` / `rate_limited` | No row yet. Retry later, within the daily attempt limit. |

The report is one table kept in the operator's private notes and summarised in the final report by **count per class**, without usernames. Sources: bootstrap responses and `analytics_legacy_bootstrap_jobs (state, reason_code)` for Lane A; the function's `report`/`apply` responses and its `system_logs` rows for Lane B; the after-run inventory query for the total. No scope is ever marked authoritative for these accounts.

### 3.4 What a new row changes for other consumers

A capability row is shared state. The implementer must confirm each line with a test or a direct read before `apply` is used.

| Consumer | Lane A row (generation ≥ 1, binding) | Lane B row (generation 0, no binding) |
|---|---|---|
| Story: `prepare_instagram_story`, `checkpoint_instagram_story`, `retry_instagram_story` (`20261108160000:61-64, 136-142, 187-193`) | Eligible. Story jobs created earlier captured a null generation and stay refused; a new Story or a retry adopts the current one. | Same. |
| Owner analytics enqueue refusal `reconnect_required` (`20261104150000:106-109`) | No longer refused here; rollout policy still applies. Intended. | **No longer refused here.** Admission then rests on `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy` only. |
| Direct collection credential reader (`20261029160000:150-166`) | Not applicable | **Trusts the row's `login_kind` and hands out the operational token.** This is the app-authority concern of the 2026-11-14 clarification. Lane B must not be applied to an account that the rollout policy admits, and the function's `report` must show the account's rollout admission so the operator can see it. |
| Context-missing settlement (`20261105200000:113-115`) | Row present, normal path | Row present: a job claimed for the account now carries a context. Verify it settles instead of looping. |
| Owner readiness report (`20261115140000`, Instagram branch) | `verified` when the receipt matches | Unchanged: generation < 1 still reports `bootstrap_required`. |
| Competitor viewer admission (`20261115120000:41-48`) | May become available (needs `page_linked`, binding, generation ≥ 1). Intended. | Unchanged. |
| `begin_analytics_legacy_bootstrap` (`20261114190000:80-81`) | — | Trusts the row's `login_kind` afterwards, so it must be right (step 3 of 3.2 verifies it). The capability row is part of the bootstrap input fence, so an in-flight job goes stale: run Lane B only while the bootstrap is disabled and no lease is live. |
| Protected cutover (`protectedAccountCutover.ts:77-79`) | Account becomes protected | Unchanged: a capability row is not one of the two authority tables. |
| Legacy reconnect of the same account | Not applicable once protected | The legacy branch replaces the token and does not touch the row, so the evidence can go stale. Meta still refuses a publish that lacks the scope, so the failure is closed, but the row is no longer true. Part of open question 7. |

## 4. Safety

### 4.1 Snapshot first

Before any write, on the Contabo host, dump the affected tables to a root-only directory on the server and record path, size, SHA256 and time as the receipt:

`instagram_account_capabilities`, `facebook_user_credentials`, `facebook_user_credential_bindings`, `facebook_user_credential_connection_fences`, `analytics_legacy_bootstrap_jobs`, `analytics_legacy_bootstrap_receipts`, `analytics_legacy_bootstrap_epochs`, `analytics_legacy_bootstrap_run`, `instagram_story_jobs`, the two `app_settings` rows and the cron job's `active` flag. `social_accounts` is not modified by either lane and is included for the affected ids only as a reference.

The dump contains tokens. It stays on the server with mode `0600`, is never copied to a workstation, a PR or chat, and is deleted after the two-week recheck.

### 4.2 Dry run

- Lane B: `action: "report"` performs every read and no write, including no audit row.
- Lane A: inventory query plus single-account canary (section 3.1).

### 4.3 Rate limits against Meta

- Lane A inherits the bootstrap's limits: one global leased run, at most 5 accounts and 40 s per invocation, at most 50 permitted calls per run, at most 8 calls per verification, 3 attempts per account per day, shared throttle buckets, an automatic pause when Meta reports ≥ 80 % usage or a 429, and a one-day pause after an app mismatch.
- Lane B: at most 5 accounts per invocation, sequential, at most 3 Graph requests per account in the normal case (`/me`, then one page of `/me/permissions`; the reader allows 4 pages), 8 s per request, one 40 s invocation deadline, no retry inside an invocation, and a full stop on the first `rate_limited`. The operator waits at least five minutes between invocations. For about 21 accounts this is under 100 requests in total.
- Neither lane runs while the other holds a lease.

### 4.4 No tokens in logs

- Tokens travel only in the `Authorization` header or, inside `readPageLinkedPermissions`, in a query parameter of a URL that is never logged. Lane B must not log URLs, response bodies or thrown provider errors; it logs `event`, `social_account_id`, `outcome` and `reason_code` (`ARCHITECTURE.md` §17).
- HTTP responses carry reason codes, counts and account ids. No token, scope list from a failed read, provider message or SQL text.
- The inventory query returns booleans for every token.
- The implementer runs `waleed-security-reviewer` (Heavy tier), and the diff is checked for any `console.*` that receives an object holding a token.

### 4.5 Rollback

Stop first: set `analytics_legacy_bootstrap_enabled` to `false`, keep the cron job inactive, wait for leases to expire, and stop invoking the Lane B function.

**Lane B** is a row delete, because Lane B writes only capability rows:

```sql
DELETE FROM public.instagram_account_capabilities c
 WHERE c.social_account_id = ANY (:'lane_b_ids'::uuid[])
   AND c.credential_generation = 0
   AND c.credential_updated_at IS NULL
   AND c.generation_reason IS NULL;
```

`lane_b_ids` comes from the function's `system_logs` rows with a written outcome. The three extra predicates stop the delete from touching a row that a reconnect has since taken over. Story jobs that captured generation 0 then fail their next checkpoint, which is the closed state they were in before.

**Lane A** is not a row delete. It installed a credential, a binding, a fence and a receipt, and it moved the account to protected refresh. The preferred response to a Lane A problem is to disable the worker and fix forward; accounts already installed keep working exactly like the ones installed before 2026-11-15. If a true revert is required, it is a restore of the snapshot rows for the affected accounts in foreign-key order (binding, then credential when no binding remains, then capability, fence, job; receipts are designed to outlive the rest), and it must be rehearsed on the disposable harness first because of the provenance and linkage triggers on those tables. It needs Waleed's explicit approval and is not improvised.

### 4.6 Verification

1. Grouped counts before and after (section 2). Expected: `missing` falls by the number of accounts that ended written; `eligible` rises by the same number; nothing moves in the already-eligible accounts.
2. For every written row: `permission_read_state = 'ok'`, non-null `scopes_read_at`, the publish scope present, `login_kind` equal to the inventory forecast.
3. Zero rows exist that neither lane accounts for.
4. One real Story on an owner-controlled test account per login kind that was backfilled, published end to end, and the Story job ends `published`.
5. One previously refused customer Story retried with the customer's agreement, as the proof for a real affected account.
6. `refresh-tokens` succeeds on the next cycle for the Lane A canary (it is now on the protected path).
7. Two weeks later: the after-query again, and a count of new active Instagram accounts without a row, which measures the recurrence of section 1.4.

## 5. Migration

**None is needed, and none is proposed.**

- Lane A changes two `app_settings` values and, optionally, a cron job's `active` flag. These are operator statements run under Waleed's approval. They must not be a migration file: a migration would put production account ids in the repository and would re-run on every fresh environment.
- Lane B calls an RPC that already exists and writes a table that already exists. Its audit uses `system_logs`.

If the debate concludes that Lane B rows must be told apart by an explicit label instead of the generation-0 signature, that would need a migration to let `write_instagram_account_capability` accept a `generation_reason`. This plan recommends against it: it changes the contract of the function that every connect path depends on, for a one-shot tool.

A migration is a likely part of the *recurrence* follow-up (open question 7), not of this backfill.

## 6. Tests and files

### 6.1 Lane A (no production code change)

| File | Change |
|---|---|
| `supabase/tests/analytics_legacy_bootstrap.sql` | Add a regression: after `commit_` and `complete_` with scopes that include `instagram_content_publish` but not `instagram_manage_insights`, the job ends `permissions_missing`, the capability row is `ok`, and `checkpoint_instagram_story(..., 'creating', ...)` returns true for a Story job prepared afterwards. Negative control: without the publish scope the checkpoint returns false. |
| `supabase/tests/instagram_story_jobs.sql` | Add: a Story job prepared before the row existed (null captured generation) stays refused after the row appears, and `retry_instagram_story` adopts the new generation. |
| `docs/runbooks/instagram-capability-backfill.md` (new) | The operator procedure of sections 2, 3.0, 3.1 and 4, with placeholders instead of ids. Run `docs-guard` on it. |

### 6.2 Lane B

| File | Change |
|---|---|
| `supabase/functions/instagram-capability-backfill/index.ts` (new) | Adapter only. |
| `supabase/functions/instagram-capability-backfill/handler.ts` (new) | Auth, method, body validation, deadline, response mapping. |
| `supabase/functions/instagram-capability-backfill/backfill.ts` (new) | Use case and ports. |
| `supabase/functions/instagram-capability-backfill/deps.ts` (new) | Supabase and Graph adapters. |
| `supabase/functions/instagram-capability-backfill/backfill.test.ts` (new) | Fake ports. One test per outcome: `would_write` (report writes nothing, asserted by a write port that throws), `written`, `already_eligible` with no Graph call, `owned_by_lifecycle`, `not_direct_login`, `account_not_usable`, `identity_mismatch` when `id` differs even though `user_id` matches, `publish_scope_missing`, `token_invalid`, `unsupported`, `rate_limited` stopping the remaining accounts, `stale` on `ICG01`, `unconfirmed` when the returned projection differs or the audit insert fails. Assert the write payload exactly, including `expected_credential_generation: 0`. Assert that a failed read never produces a write. |
| `supabase/functions/instagram-capability-backfill/handler.test.ts` (new) | Unauthorized is refused before any port is called; wrong method; unknown key; more than five ids; a duplicate id; an oversized body; the response never contains a token even when a fake provider echoes one. |
| `supabase/tests/instagram_capabilities.sql` | Add: creation at generation 0 with an `ok` direct payload makes `checkpoint_instagram_story` pass; a second identical write is refused as stale and changes nothing; `meta_oauth_attempt_bump_instagram_capability` afterwards yields generation 1 and `unknown`; the section 4.5 delete removes a Lane B row and leaves lifecycle and bootstrap rows; an owner analytics enqueue for the account is still refused by the rollout policy when the account is not admitted. |
| `.github/workflows/ci.yml`, `scripts/ci/deno-analytics.import-map.json`, `scripts/ci/deno-analytics.lock` | Register `deno check` and `deno test` for the new function next to the bootstrap lines (`ci.yml:284-285`). Keep the outcome in the merge gate. |
| `docs/runbooks/instagram-capability-backfill.md` | Lane B section. |
| `CLAUDE.md` Edge Functions table | One row for the new function, removed again with the function. |

`_shared/pageLinkedInstagramPermissions.ts`, `_shared/facebookUserCredentialStore.ts`, `instagramStoryDeps.ts` and every migration stay unchanged.

### 6.3 Delivery order

1. This plan, debated for one round (Heavy tier).
2. Stage 0 on production, read-only, with Waleed's approval for the snapshot.
3. PR 1: Lane A tests and runbook. Then the Lane A canary and fleet, each under approval.
4. Owner answers to open questions 1 and 2, informed by the inventory counts.
5. PR 2: Lane B function and tests. Deploy, `report` on the direct accounts, then `apply` under approval.
6. Verification of section 4.6, final report, and the follow-up issue for the recurrence.

Gates per PR, as required by `CLAUDE.md`: implementer runs `clean-code-guard`, `test-guard` and `waleed-security-reviewer`; the manager runs `/code-review` once; CI green on the exact head; the function is deployed by the documented procedure, never with `npx supabase functions deploy`.

## 7. Open questions

1. **Direct accounts.** The 2026-11-14 clarification says legacy direct accounts get no invented authority and need one lifecycle reconnect. Lane B writes evidence-only rows at generation 0, which also changes the owner-analytics admission described in section 3.4. Does the 2026-11-30 decision override the earlier one for direct accounts, with Lane B limited to accounts the Instagram rollout policy does not admit? If not, direct accounts are reported and reconnect.
2. **Page-linked accounts with only a Page token.** `/me/permissions` cannot be read with a Page token. The only live read available is app-authenticated `debug_token` on the Page token, which returns its scopes. The 2026-11-14 design rejected a Page token as proof for installing authority. Accept `debug_token` as evidence for a Story-only row, or report these accounts for reconnect? The inventory count decides how much this matters.
3. **Does `GET https://graph.instagram.com/v22.0/me/permissions` answer for an Instagram Login token?** The repository calls it, but `docs/runbooks/instagram-direct-analytics-capability-probe.md` states that no direct production account was probed, and the Threads host answers the same path with code 100. Lane B `report` settles this on the first account without writing anything. If the answer is no, Lane B cannot produce authoritative scopes and direct accounts need a reconnect regardless of question 1.
4. **Why has the bootstrap not already fixed these accounts?** Either they were never on the allowlist or their jobs are terminal. The inventory answers this; it was not checked here because the brief excluded production reads.
5. **Lane A moves customer accounts to protected refresh, irreversibly.** Confirm this for the whole Page-linked fleet, including the customer named in issue #538.
6. **`account_type` on `graph.facebook.com`.** If a Page-linked Story has never succeeded, the Story path may fail after the capability gate, and that is a separate bug.
7. **Recurrence.** Should the legacy connect branch start writing capability rows, or should `credential_facebook_user_mode` move to `protected`? Until one of them happens, new accounts keep arriving without a row, and a legacy reconnect can leave a Lane B row stale.
8. **Prior history.** The `mem0` recall required by `CLAUDE.md` could not be performed in the planning session because no `mem0` tool was available. The manager should run it before implementation starts.
