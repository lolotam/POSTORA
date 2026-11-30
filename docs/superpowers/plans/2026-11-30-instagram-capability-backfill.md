# Instagram capability backfill for Story publishing

**Tier:** HEAVY (writes production data). **Exception:** none.
**Status:** plan only. Nothing here has been run. No production read or write, no migration, and no Graph request was made while writing it.
**Tracking:** issue #538 item 3, following PR #537.
**Required reading for the implementer:** `ARCHITECTURE.md` (all of it, in particular §23–§27, §37 and §45–§46) and `CLAUDE.md`.

Line numbers below were read on `origin/main` at `1919a3f8`. They drift; the function names are the stable reference.

## 0. Summary

An Instagram Story is refused as `story_account_capability_unverified` when the account has no usable row in `instagram_account_capabilities`. About 21 of 25 active Instagram accounts are in that state.

The repository already contains a backfill for this. `supabase/functions/analytics-legacy-bootstrap` verifies a stored Facebook User token with Meta, installs the protected authority, performs a live `/me/permissions` read and writes the result through `write_instagram_account_capability`, the same RPC that connect uses. It is bounded, leased, audited, rate limited and switched by an explicit account allowlist, and it has already produced valid Page-linked rows in production (`docs/superpowers/plans/2026-11-15-instagram-bootstrap-readiness.md`).

The plan is to run that worker for the Page-linked accounts that still hold a Facebook User token, and to report every other affected account for a reconnect notice. It adds no Edge Function, no production code and no migration.

| Accounts | Outcome |
|---|---|
| Page-linked, with a usable stored Facebook User token | Backfilled by the existing `analytics-legacy-bootstrap` worker, for an explicit allowlist |
| Direct login (Instagram Login) | Not backfilled. Reported by count and by id for a reconnect notice |
| Page-linked with only a Page token | Not backfilled. Reported with the direct-login accounts |
| Token invalid, `needs_reauth`, or publish scope not granted | Not backfilled. Reported |

**A separate owner card is required before the first production write.** The approval recorded below covers the approach. It is not the go-ahead for the snapshot, the settings change or the canary.

## Owner decisions 2026-11-30

Waleed answered the open questions of the first revision of this plan on 2026-11-30:

1. **Direct-login accounts reconnect.** The decision of 2026-11-14 stands (`docs/superpowers/specs/2026-11-14-owner-analytics-for-all-customers-design.md` §4.2). There is no backfill lane for direct accounts and no new Edge Function. The plan only reports these accounts, by count and by id, for a reconnect notice.
2. **The bootstrap lane is approved**, including the irreversible move of each backfilled account to protected token refresh, and including the curemedkw accounts. The order is fixed: on-server snapshot, then the dry-run inventory, then one canary account, then at most 5 accounts per run. A separate owner card is required before the first production write.
3. **Page-linked accounts that hold only a Page token reconnect.** No `debug_token` path. They are reported together with the direct-login accounts.
4. The remaining technical questions stay in the plan and are answered in section 7: why the bootstrap has not already handled these accounts, whether a capability row is enough for a Page-linked Story given the `account_type === "BUSINESS"` check, and the recurrence caused by the legacy connect branch, which gets a follow-up issue.

The earlier statement "backfill these rows for all affected accounts" is therefore narrowed: every account that the existing bootstrap can verify is backfilled, and the rest reconnect.

## 1. How capability rows are written today

### 1.1 The row and what "authoritative" means

Table `public.instagram_account_capabilities` (`supabase/migrations/20261026120000_instagram_capability_prerequisites.sql:125-188`), one row per Instagram account, primary key `social_account_id`, composite owner foreign key to `social_accounts (id, user_id, platform)` with `ON DELETE CASCADE`. Columns: `social_account_id`, `user_id`, `platform`, `login_kind` (`direct` or `page_linked`), `permission_read_state` (`unknown`, `ok`, `failed`), `granted_scopes text[]`, `scopes_read_at`, `last_read_failed_at`, `last_read_error_code`, `credential_generation bigint`, `credential_updated_at`, `generation_reason`, `reconnected_at`, `created_at`, `updated_at`.

`scopes_authoritative` is not a column. `instagram_account_capability_projection` computes it as `permission_read_state = 'ok'` (`20261026140000_facebook_user_credential_bindings.sql:808`), and `capability_present` as "a row exists". `read_instagram_account_capability` returns that projection, and `createInstagramAccountCapabilityStore().readCapability` (`_shared/facebookUserCredentialStore.ts:511-529`) validates it. The Story gate in `instagramStoryDeps.ts:62-64` (capability read at `:107`) needs `capabilityPresent`, `scopesAuthoritative`, `permissionReadState === "ok"`, a `loginKind`, and `instagram_business_content_publish` (direct) or `instagram_content_publish` (Page-linked) in `grantedScopes`.

The same condition is enforced a second time in SQL. `checkpoint_instagram_story` refuses the `creating` and `publishing` phases unless the row has `permission_read_state='ok'`, a non-null `scopes_read_at`, the publish scope, and a `credential_generation` equal to the one the Story job captured when it was created (`20261108160000_instagram_story_jobs.sql:136-142`; captured at `:61-64`).

### 1.2 The only writer of permission evidence

`public.write_instagram_account_capability(p_social_account_id, p_user_id, p_payload)` (`20261026140000_facebook_user_credential_bindings.sql:1394-1717`). Payload keys: `login_kind`, `permission_read_state`, `expected_credential_generation`, `granted_scopes`, `scopes_read_at`, `read_failed_at`, `read_error_code`. Relevant rules:

- It locks the owned `social_accounts` row `FOR UPDATE`, then takes the `instagram_capability:<id>` advisory lock.
- On an existing row the expected generation must equal the live one (SQLSTATE `ICG01`). Evidence must be newer than `credential_updated_at` and than the stored read (`ICG02`). A `login_kind` change is refused. An `ok` state is never downgraded by a later `failed` read, and neither `ok` nor `failed` can return to `unknown` (`ICG05`).
- An `ok` write requires `granted_scopes` and a zoned ISO-8601 `scopes_read_at`.

### 1.3 Connect and reconnect, protected branch

Both protected flows commit through `commit_meta_oauth_selection` (`20261027110000_meta_oauth_attempt_lifecycle.sql:2829`, redefined by later migrations), which calls `meta_oauth_attempt_bump_instagram_capability` (`:2759-2815`). The bump inserts the row if it is missing, sets `login_kind`, resets `permission_read_state` to `unknown`, clears the scopes, increments `credential_generation` and stamps `credential_updated_at`, with `generation_reason = 'oauth_lifecycle_commit'`. So a commit alone never leaves an authoritative row. The permission evidence is recorded afterwards, fenced on the generation in the commit receipt:

| Login kind | Entry point | Where the granted scopes come from | Token used | Writer |
|---|---|---|---|---|
| Page-linked (Facebook Login) | `instagram-business-oauth/index.ts:766` calls `refreshPageLinkedInstagramPermissions`; a Facebook Page connect that adopts an Instagram companion calls `refreshCompanionInstagramPermissions` (`facebook-oauth/index.ts:1328`). Both are in `_shared/pageLinkedInstagramPermissions.ts:60-136`. | `GET https://graph.facebook.com/v22.0/me/permissions`, paginated, read by `readPageLinkedPermissions` (`:173-212`). Only rows with `status = "granted"` count. A failed read writes `failed`, never an empty authoritative set. | The **Facebook User** token of the protected credential, read with `read_facebook_user_account_credential`. It is not the Page token stored in `social_accounts.access_token`. | `write_instagram_account_capability` with `login_kind: "page_linked"` and the receipt's generation |
| Direct (Instagram Login) | `instagram-oauth/index.ts:484` calls `recordDirectInstagramPermissions` (`instagram-oauth/directPermissions.ts:68-96`). | The `permissions` field of the code exchange response from `POST https://api.instagram.com/oauth/access_token`, parsed by `parseDirectGrantedPermissions` (`_shared/metaOAuthProtectedBoundary.ts:525`, used at `:788`). There is **no** separate Graph permission request on this path. No evidence leaves the row `unknown`. | None beyond the exchange itself | `write_instagram_account_capability` with `login_kind: "direct"` and the receipt's generation |

Because the direct path takes its evidence from the code exchange, there is no Graph read to replay for an existing direct token. This is one of the reasons direct accounts reconnect.

Token refresh on the protected branch advances the generation and keeps its own fences (`20261027120000_meta_account_refresh_lifecycle.sql`); it refuses an Instagram account that has no capability row (`:672-675`, `MAR03`).

### 1.4 Connect and reconnect, legacy branch

The legacy branch writes **no** capability row.

- Direct: `instagram-oauth/index.ts:232-246` reads `GET https://graph.instagram.com/v22.0/me/permissions` best-effort and stores the result only in `social_accounts.account_metadata.granted_scopes` (`:320-340`).
- Page-linked: `instagram-business-oauth/index.ts:226-240` and `:842-855` read `GET https://graph.facebook.com/<version>/me/permissions` with the long-lived User token and store the result only in `account_metadata.granted_scopes` (`persistOneIgAccount`, `:298-340`). The account's `access_token` is the **Page** token (`:319`, `token_type: "page_token"`). The User token is not kept on the Instagram row.

Which branch runs is decided by `credential_facebook_user_mode` and the pilot list (`_shared/protectedAccountCutover.ts:1-30`). While the mode is `legacy`, a non-pilot user's connect and reconnect stay on the legacy branch. Section 7.3 covers what this means for the reconnect notice and for new accounts.

### 1.5 The existing backfill: `analytics-legacy-bootstrap`

`supabase/functions/analytics-legacy-bootstrap` (`index.ts`, `handler.ts`, `worker.ts`, `provider.ts`) with the RPCs of `20261114160000_analytics_legacy_bootstrap.sql`, amended by `20261114190000_analytics_direct_identity_recovery.sql` and `20261115100000_facebook_analytics_all.sql`.

- Entry: `POST` with the cron secret and the exact body `{"action":"drain"}`. The handler accepts no account, owner, token or evidence input (`handler.ts:24-58`).
- Switches: `app_settings.analytics_legacy_bootstrap_enabled` (default `false`) and `analytics_legacy_bootstrap_policy` = `{"version":1,"account_ids":[...],"max_accounts_per_run":1..5,"max_attempts_per_account_per_day":1..3}`; an empty list admits nobody (`analytics_bootstrap_policy`, `20261114160000:118-141`). Cron job `analytics-legacy-bootstrap-drain` exists and was installed inactive (`20261114160100_analytics_legacy_bootstrap_cron.sql`).
- Per account: `begin_analytics_legacy_bootstrap` picks the token candidate (an active protected credential, else the same-owner Facebook Page row's `account_metadata.user_token`) and captures a fence. `verifyLegacyAuthority` (`provider.ts:113-135`) proves a Page-linked candidate with app-authenticated `debug_token`, `/me`, `/me/accounts` and the Page's `instagram_business_account`. `commit_analytics_legacy_bootstrap` installs the credential, binding, connection fence, receipt and a capability row at generation ≥ 1 with `generation_reason = 'verified_legacy_bootstrap'` and state `unknown`. Then `readPageLinkedPermissions` runs live against `https://graph.facebook.com/v22.0/me/permissions` with the verified User token (`worker.ts:110-112`), and `complete_analytics_legacy_bootstrap` writes the result through `write_instagram_account_capability`.
- `complete_` decides the job state on the *insights* scope, but the capability write happens first and carries the full granted set. A Page-linked account whose User grant includes `instagram_content_publish` becomes Story-eligible even when the job ends `permissions_missing` for analytics.
- Scopes are never marked authoritative without a successful live read: a failed read is written as `failed`, and a verification failure installs nothing.
- Direct accounts end `needs_reconnect / direct_verification_unsupported` (`provider.ts:100-111`), by design.

## 2. Inventory query (read-only, not run)

This query is the dry run of the backfill. It is run by the operator in a private `psql` session as a role that can read these tables. It selects no token column: tokens appear only as booleans. The result lists customer accounts, so it stays off chat and off the PR.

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
         WHEN capability_state = 'authoritative_without_publish_scope' THEN 'reconnect_publish_scope_not_granted'
         WHEN needs_reauth OR NOT operational_token_present
              OR (token_expires_at IS NOT NULL AND token_expires_at <= now())
              OR platform_user_id !~ '^[0-9]+$'                   THEN 'reconnect_token_unusable'
         WHEN login_kind = 'direct'                               THEN 'reconnect_direct_login'
         WHEN NOT (protected_user_token_usable
                   OR (page_row_usable AND page_user_token_present)) THEN 'reconnect_page_token_only'
         WHEN bootstrap_state IN ('needs_reconnect', 'blocked', 'permissions_missing')
                                                                  THEN 'reconnect_bootstrap_already_refused'
         ELSE 'bootstrap'
       END                                                        AS predicted_outcome
  FROM classified
 WHERE capability_state <> 'eligible'
 ORDER BY predicted_outcome, user_id, platform_username;

ROLLBACK;
```

The before and after counts are the same statement with the final `SELECT` replaced by a grouped one (the `WITH` clause is unchanged):

```sql
SELECT capability_state, login_kind, count(*) FROM classified GROUP BY 1, 2 ORDER BY 1, 2;
```

Reading the result:

- `predicted_outcome = 'bootstrap'` is the candidate list for the allowlist. Every `reconnect_*` value belongs in the reconnect report of section 3.3.
- `bootstrap_state` decides whether enabling the worker does anything for an account. `dispatch_analytics_legacy_bootstrap` re-picks only jobs in `pending`, `verifying`, `permission_pending` or `retry`, plus a few terminal reasons whose input fence changed (`20261114190000:7-49`). A job already at `needs_reconnect`, `blocked` or `permissions_missing` is not retried, and this plan does not edit job rows by hand, so those accounts are reported for reconnect.
- `predicted_outcome` is a forecast. The bootstrap makes the real decision from live Graph reads, and an account forecast as `bootstrap` can still end in a refusal.

## 3. Backfill mechanism

The mechanism is the existing `analytics-legacy-bootstrap` worker, unchanged. The order below is the one the owner fixed. Steps 1 and 2 are read-only for the application data; step 3 onwards writes production data.

**Gate: a separate owner card is required before the first production write.** The card is shown after step 2, states the inventory counts (how many accounts will be backfilled, how many reconnect, per class), names the canary account and lists the exact statements of step 3. Nothing in step 3 or later runs before Waleed answers it. Taking the snapshot in step 1 runs a dump on the production server and is covered by the same rule the project applies to any server action: it is requested from Waleed before it is run.

### 3.1 Step 1: on-server snapshot

As described in section 4.1. Keep the receipt.

### 3.2 Step 2: dry-run inventory

1. Run the inventory query and the grouped count of section 2. Record both in the operator's private notes.
2. Confirm the deployed `analytics-legacy-bootstrap` copy in the functions volume matches `origin/main` by SHA256 (`docs/runbooks/deploy-edge-function.md`), and that `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` are set for the functions container.
3. Confirm no lease is live: `analytics_legacy_bootstrap_run.lease_until` and every `analytics_legacy_bootstrap_jobs.lease_until` are null or in the past. Record the current values of the two `app_settings` rows and the cron job's `active` flag.
4. Answer the Story-path question of section 7.2 from data: among accounts that already have an eligible row, has a Page-linked one ever reached `instagram_story_jobs.phase = 'published'`?
5. Choose the canary (section 3.4) and prepare the reconnect report (section 3.3).

The bootstrap itself has no dry-run mode, and even `begin_analytics_legacy_bootstrap` writes a job row and audit rows. The inventory query stands in for it: it applies the same predicates `begin_` uses to choose a token candidate and writes nothing. The canary is the first live proof.

### 3.3 The reconnect report

Accounts that are not backfilled are reported, and nothing is written for them. No scope is ever marked authoritative for these accounts.

| Class (`predicted_outcome`, or the bootstrap's own result) | What the customer must do |
|---|---|
| `reconnect_direct_login` | Reconnect the Instagram account |
| `reconnect_page_token_only` (the bootstrap reports the same accounts as `stored_user_credential_missing`) | Reconnect the Instagram account |
| `reconnect_token_unusable` (bootstrap: `token_invalid`) | Reconnect the Instagram account |
| `reconnect_publish_scope_not_granted`, or a bootstrap result whose row is `ok` without `instagram_content_publish` | Reconnect and grant the publish permission |
| `reconnect_bootstrap_already_refused`, or a bootstrap result of `identity_mismatch` / `app_mismatch` | Reconnect; a mismatch also gets a support look before the notice is sent |

The report has two parts:

- **By count**, per class, in the final report and in the owner card. Counts contain no customer data.
- **By id**: `social_account_id`, `user_id`, `platform_username`, login kind and class. This list is what the reconnect notice is sent from. It is handed to the manager privately and is not written to the PR, an issue or a log line.

The report is produced twice: a forecast from the inventory query, and the final one after the fleet, when the accounts the bootstrap refused are added to it from `analytics_legacy_bootstrap_jobs (state, reason_code)`.

Before a notice is sent, section 7.3 must be settled: a reconnect on the legacy branch does not create a capability row, so a notice sent to a user who still takes the legacy branch would not fix their Stories.

### 3.4 Step 3: one canary account

Requires the owner card.

1. Canary choice: a Page-linked account from the `bootstrap` list. Prefer one that is owner-controlled, so a real Story can be published on it without involving a customer. If none exists, use the account the customer has already asked about, with their agreement to retry a refused Story.
2. In one transaction, with the previous values saved: set `analytics_legacy_bootstrap_policy.account_ids` to the current list **plus** the canary id (preserve every existing id; the list is an allowlist, not a queue), set `max_accounts_per_run` to 1, and set `analytics_legacy_bootstrap_enabled` to `true`.
3. Invoke the worker once by hand with the cron secret and `{"action":"drain"}`. Leave the cron job inactive. The response lists a projection per account (`state`, `reason_code`, `next_action`); it never contains a token.
4. Check the canary's row: `permission_read_state = 'ok'`, non-null `scopes_read_at`, `instagram_content_publish` in `granted_scopes`, `login_kind = 'page_linked'`, `generation_reason = 'verified_legacy_bootstrap'`.
5. Publish one real Story on the canary and follow it to `published` (section 7.2 explains what each failure means).
6. Wait for the next `refresh-tokens` cycle and confirm it succeeds for the canary, which is now on the protected path.
7. Stop here if any of 4 to 6 fails. Set `analytics_legacy_bootstrap_enabled` back to `false` and report.

### 3.5 Step 4: the fleet, at most 5 per run

1. Add the remaining `bootstrap` ids to the allowlist and set `max_accounts_per_run` to 5 (the SQL ceiling; `analytics_bootstrap_policy` refuses a higher value).
2. Invoke by hand, one run at a time, until every listed job is terminal. With about 21 affected accounts, of which only a part is on the list, this is a handful of runs. Wait at least five minutes between runs. Stop if a run returns `rate_limited`, `app_mismatch` or `identity_mismatch` for an account; the worker also stops its own run on those (`worker.ts:141`).
3. Set `analytics_legacy_bootstrap_enabled` back to its previous value. Leave the allowlist as it is: removing an id while its job is in flight makes `analytics_bootstrap_lock_job` refuse the completion.
4. Run the verification of section 4.6 and produce the final reconnect report.

The cron job is not activated. Hand invocation keeps every run observed.

### 3.6 What the bootstrap writes besides the capability row

A `facebook_user_credentials` row or attachment, a `facebook_user_credential_bindings` row, a connection fence, a receipt, a job and audit rows. A binding makes the account run in protected mode from then on (`protectedAccountCutover.ts:14-26`), so `refresh-tokens` takes the protected path for it (`refresh-tokens/index.ts:530`), and nothing moves an account back to legacy. The owner approved this consequence on 2026-11-30 for every backfilled account, curemedkw included.

Other consumers of the row, for a backfilled Page-linked account:

| Consumer | Effect |
|---|---|
| Story: `prepare_instagram_story`, `checkpoint_instagram_story`, `retry_instagram_story` (`20261108160000:61-64, 136-142, 187-193`) | Eligible. A Story job created before the row existed captured a null generation and stays refused; a new Story or a retry adopts the current one. |
| Owner analytics enqueue refusal `reconnect_required` (`20261104150000:106-109`) | No longer refused there. Admission then rests on `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy`, which this plan does not change. |
| Owner readiness report (`20261115140000`, Instagram branch) | Reports a verified connection when the receipt matches. |
| Competitor viewer admission (`20261115120000:41-48`) | May become available (needs `page_linked`, a binding and generation ≥ 1). |
| Token refresh | Protected path, as above. |

These are the effects the accounts backfilled before 2026-11-15 already have.

## 4. Safety

### 4.1 Snapshot first

Before any write, on the Contabo host, dump the affected tables to a root-only directory on the server and record path, size, SHA256 and time as the receipt:

`instagram_account_capabilities`, `facebook_user_credentials`, `facebook_user_credential_bindings`, `facebook_user_credential_connection_fences`, `analytics_legacy_bootstrap_jobs`, `analytics_legacy_bootstrap_receipts`, `analytics_legacy_bootstrap_epochs`, `analytics_legacy_bootstrap_run`, `instagram_story_jobs`, the two `app_settings` rows and the cron job's `active` flag. `social_accounts` is not modified by the bootstrap and is included for the affected ids only as a reference.

The dump contains tokens. It stays on the server with mode `0600`, is never copied to a workstation, a PR or chat, and is deleted after the two-week recheck.

### 4.2 Dry run

The inventory query of section 2 (see section 3.2 for why it stands in for a worker dry-run mode), followed by the single-account canary.

### 4.3 Rate limits against Meta

The bootstrap's own limits apply and are not loosened: one global leased run, at most 5 accounts and 40 s per invocation, at most 50 permitted calls per run, at most 8 calls per verification, 3 attempts per account per day, shared throttle buckets, an automatic pause when Meta reports ≥ 80 % usage or a 429, and a one-day pause after an app mismatch (`permit_analytics_legacy_bootstrap`, `record_analytics_legacy_bootstrap_usage`, `settle_analytics_legacy_bootstrap`). On top of that the operator invokes by hand and waits at least five minutes between runs.

### 4.4 No tokens in logs

- The worker's HTTP response and its console lines carry states and reason codes only (`handler.ts`, `worker.ts`); the secret-bearing executor projection never leaves the service boundary.
- The inventory query returns booleans for every token.
- Operator notes, the owner card, the PR and the final report contain no token and no snapshot content.
- The settings statements are run in a private `psql` session; their output is not pasted anywhere.

### 4.5 Rollback

Stop first: set `analytics_legacy_bootstrap_enabled` to `false`, keep the cron job inactive, and wait for leases to expire (45 s for the run, 40 s per job). Restore the two `app_settings` rows from the values saved in step 3.2 if the allowlist itself must be reverted.

Undoing an installed account is **not** a capability-row delete. The bootstrap installed a credential, a binding, a fence and a receipt together with the row, and it moved the account to protected refresh. Deleting only the capability row would leave a protected account that the refresh path then refuses (`MAR03`, section 1.3).

- The preferred response to a problem is to disable the worker and fix forward. Accounts already installed keep working like the ones installed before 2026-11-15.
- If a true revert of specific accounts is required, it is a restore of the snapshot rows for those accounts. Rows the bootstrap created are identifiable: `facebook_user_credential_bindings` with `evidence_source = 'verified_legacy_bootstrap'` and a `bootstrap_receipt_id` from this run, `facebook_user_credentials` with `provenance_source = 'verified_legacy_bootstrap'`, `instagram_account_capabilities` with `generation_reason = 'verified_legacy_bootstrap'`, and the `analytics_legacy_bootstrap_receipts` and `_jobs` rows of the listed accounts. They are removed in foreign-key order: binding, then the credential when no binding remains, then the capability row, the fence and the job. Receipts are designed to outlive the rest.
- That restore must be rehearsed on the disposable harness first, because of the provenance and linkage triggers on those tables, and it needs its own owner card. It is not improvised.

### 4.6 Verification

1. Grouped counts before and after (section 2). Expected: `missing` falls by the number of accounts the bootstrap completed with an `ok` read; `eligible` rises by the number of those whose grant includes the publish scope; nothing moves for accounts that were already eligible or were not on the allowlist.
2. For every backfilled row: `permission_read_state = 'ok'`, non-null `scopes_read_at`, `login_kind = 'page_linked'`, `generation_reason = 'verified_legacy_bootstrap'`.
3. Every allowlisted account has a terminal job, and each terminal refusal appears in the final reconnect report.
4. One real Story published end to end on the canary (step 3.4), ending `published`.
5. One previously refused customer Story retried with the customer's agreement, as the proof for a real affected account.
6. `refresh-tokens` succeeds on the next cycle for the canary and, after the fleet, for the backfilled accounts.
7. Two weeks later: the after-query again, plus a count of active Instagram accounts connected since the backfill that have no row, which measures the recurrence of section 7.3.

## 5. Migration

**None is needed, and none is proposed.**

The backfill changes two `app_settings` values through operator statements run under the owner card. They must not be a migration file: a migration would put production account ids in the repository and would re-run on every fresh environment. The capability rows are written by RPCs that already exist.

A migration is a likely part of the recurrence follow-up of section 7.3. It is not part of this backfill.

## 6. Tests and files

No production code changes. The PR that follows this plan adds regression tests for the cross-feature behaviour the backfill relies on, and the operator runbook.

| File | Change |
|---|---|
| `supabase/tests/analytics_legacy_bootstrap.sql` | Add a regression: after `commit_analytics_legacy_bootstrap` and `complete_analytics_legacy_bootstrap` with scopes that include `instagram_content_publish` but not `instagram_manage_insights`, the job ends `permissions_missing`, the capability row is `ok` and carries the publish scope, and `checkpoint_instagram_story(..., 'creating', ...)` returns true for a Story job prepared afterwards. Negative controls: without the publish scope the checkpoint returns false; with a `failed` permission read the row is not authoritative and the checkpoint returns false. |
| `supabase/tests/instagram_story_jobs.sql` | Add: a Story job prepared before the row existed (null captured generation) stays refused after the row appears, and `retry_instagram_story` adopts the new generation. |
| `supabase/functions/background-jobs-worker/handlers/instagramStoryDeps.test.ts` | Add, for the Page-linked host: a response without `account_type` yields the `capability_unverified` reason even though the capability row is eligible. This pins the behaviour section 7.2 describes, so the canary result can be read correctly. |
| `docs/runbooks/instagram-capability-backfill.md` (new) | The operator procedure of sections 2, 3 and 4 with placeholders instead of ids, the owner-card gate, and the reconnect report format. Run `docs-guard` on it. |

`analytics-legacy-bootstrap/**`, `_shared/pageLinkedInstagramPermissions.ts`, `_shared/facebookUserCredentialStore.ts`, `instagramStoryDeps.ts` and every migration stay unchanged. No Edge Function is added or redeployed.

Delivery order:

1. This plan, debated for one round (Heavy tier).
2. PR with the tests and the runbook. Gates per `CLAUDE.md`: the implementer runs `test-guard` and `docs-guard` (there is no production code for `clean-code-guard`) and `waleed-security-reviewer`; the manager runs `/code-review` once; CI green on the exact head.
3. Snapshot and dry-run inventory.
4. Owner card. Then the canary, then the fleet.
5. Verification, final report with the reconnect report, and the follow-up issue of section 7.3.

## 7. Technical questions and answers

### 7.1 Why has the bootstrap not already handled these accounts?

From the code, the bootstrap never acts on an account by itself:

- The master switch `analytics_legacy_bootstrap_enabled` defaults to `false`, the allowlist defaults to empty, and "an empty list admits nobody" (`20261114160000:4-7`). Its cron job was installed inactive (`20261114160100`).
- It was built for owner analytics. An account is listed only when someone adds its id for that rollout. Story publishing arrived with `20261108160000_instagram_story_jobs.sql` and reads the same row, but nothing connects "this account publishes Stories" to the allowlist.
- For the accounts it did see, the outcome was often a terminal refusal: direct accounts always end `needs_reconnect / direct_verification_unsupported`, and a Page-linked account with only a Page token ends `needs_reconnect / stored_user_credential_missing`. Terminal jobs are not re-picked (section 2).

So the expected answer per account is one of: never on the allowlist, or on it and refused. This was not confirmed against production, because this plan made no production read. The inventory columns `in_bootstrap_policy`, `bootstrap_state` and `bootstrap_reason` confirm it per account in step 3.2, and the `reconnect_bootstrap_already_refused` class exists so that an account in the second group is reported instead of being re-listed to no effect.

### 7.2 Is a capability row enough for a Page-linked Story?

Not necessarily. After the capability gate, `load` makes one more provider request, `GET <host>/<ig-user-id>?fields=account_type` with the account's operational token, on `graph.facebook.com/v21.0` for a Page-linked account (`instagramStoryDeps.ts:134`), and sets `eligible` only when the answer is exactly `"BUSINESS"` (`:140`). What happens otherwise:

| Meta's answer | Story result |
|---|---|
| `account_type: "BUSINESS"` | Proceeds to create the container |
| A type Meta names as not Business | `story_account_not_business` (`instagramStory.ts:106`) |
| HTTP 200 without the field, or an unrecognised value | `capability_unverified`, which surfaces as `story_account_capability_unverified` (`instagramStory.ts:104`) — **the same error as a missing row** |
| An error body or a non-2xx status | `story_provider_refused` (`instagramStoryDeps.ts:18-20`) |

Nothing in this repository shows that request answering with `account_type` for a Page-linked account on `graph.facebook.com`: the Story tests feed a synthetic `{ account_type: "BUSINESS" }` for both hosts (`instagramStoryDeps.test.ts`), and this plan does not assert Meta's behaviour from memory. If the field is absent there, every Page-linked Story is refused with the same error code after the backfill as before it, and the backfill would look as if it had not worked.

How this is settled, in two places:

1. **Step 3.2, read-only:** whether any Page-linked account that already has an eligible row has ever reached `instagram_story_jobs.phase = 'published'`. One such job proves the request answers for Page-linked accounts.
2. **The canary, step 3.4:** the canary's row is checked first with SQL (item 4), then a real Story is published (item 5). The combination reads unambiguously:
   - row eligible and the Story ends `published`: the row was the only missing piece, and the fleet may proceed;
   - row eligible and the Story still fails with `story_account_capability_unverified` or `story_provider_refused`: the cause is the `account_type` request, not the row. The fleet stops, because backfilling more accounts would not make their Stories work, and a separate fix to the Story path is planned first;
   - row eligible and `story_account_not_business`: that account is a Creator account; pick another canary.

No customer is told the backfill fixed their Stories before the canary Story is `published`.

### 7.3 Recurrence: the legacy connect branch writes no capability row

Section 1.4 shows that a connect or reconnect on the legacy branch writes no row, and section 1.4's last paragraph shows that the legacy branch is what every non-pilot user takes while `credential_facebook_user_mode` is `legacy`. Two consequences:

- **New accounts keep arriving without a row**, so the affected population grows again after the backfill.
- **The reconnect notice only helps a user whose reconnect takes the protected branch.** For a user on the legacy branch, reconnecting changes the token and still leaves no row. Before the notice of section 3.3 is sent, the operator must read the current `credential_facebook_user_mode` and pilot list (step 3.2) and the owner must decide how those users reach the protected branch: adding them to `credential_facebook_user_protected_pilot_user_ids`, or the global switch.

Follow-up issue to open when this plan is accepted (text ready to file):

> **Title:** New and reconnected Instagram accounts get no capability row on the legacy connect branch
>
> **Problem.** Instagram Story publishing, owner analytics enqueue and competitor viewer admission all require a row in `instagram_account_capabilities`. Only the protected OAuth branch writes one (`commit_meta_oauth_selection`, then `refreshPageLinkedInstagramPermissions` / `recordDirectInstagramPermissions`). The legacy branch stores granted scopes in `social_accounts.account_metadata.granted_scopes` and writes no row: `instagram-oauth/index.ts` (direct, legacy `accountData`), `instagram-business-oauth/index.ts` (`persistOneIgAccount`), and the Instagram-via-Facebook path of `facebook-oauth/index.ts`. While `credential_facebook_user_mode` is `legacy`, every non-pilot user connects and reconnects on that branch. The 2026-11-30 backfill (plan `docs/superpowers/plans/2026-11-30-instagram-capability-backfill.md`) repairs existing Page-linked accounts once; it does not stop new ones from arriving without a row, and a legacy reconnect does not repair a direct account.
>
> **Wanted outcome.** Every Instagram account gets an authoritative capability row at connect and at reconnect, from the evidence of that same exchange, or the user is told plainly that Stories are unavailable until they reconnect through a flow that records it.
>
> **Options to decide between.**
> 1. Move all users to the protected branch (`credential_facebook_user_mode = 'protected'`), after the remaining legacy accounts are bootstrapped or reconnected. This is the direction of the 2026-11-14 design and needs no new writer.
> 2. Widen the pilot list as an interim step, starting with the users in the reconnect report.
> 3. Make the legacy branch record a capability row. This needs a design for the legacy direct path, which has no commit receipt and no generation to fence on, and must not invent authority (owner clarification 2026-11-14). Likely a migration; Heavy tier.
>
> **Also in scope.** The `account_type` request in the Story path returns the same error code as a missing row when the field is absent (plan section 7.2); give it its own reason code so the two causes can be told apart. Issue #538 item 1 (Retry offered when it cannot help) touches the same functions.
>
> **Acceptance.** A newly connected Page-linked account and a newly connected direct account can each publish a Story without any operator action; the two-week recheck of the backfill plan counts zero new active Instagram accounts without a row.
>
> **Tier:** Heavy (auth, and probably a migration).

### 7.4 Prior history

The `mem0` recall required by `CLAUDE.md` could not be performed in the planning session because no `mem0` tool was available. The manager should run it before implementation starts.
