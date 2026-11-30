# Instagram capability backfill for Story publishing

**Tier:** HEAVY (writes production data). **Exception:** none.
**Status:** plan only. Nothing here has been run. No production read or write, no migration, and no Graph request was made while writing it.
**Tracking:** issue #538 item 3, following PR #537.
**Required reading for the implementer:** `ARCHITECTURE.md` (all of it, in particular §23–§27, §37 and §45–§46) and `CLAUDE.md`.

Line numbers below were read on `origin/main` at `1919a3f8`. They drift; the function names are the stable reference.

## 0. Summary

An Instagram Story is refused as `story_account_capability_unverified` when the account has no usable row in `instagram_account_capabilities`. About 21 of 25 active Instagram accounts are in that state.

The repository already contains a backfill for this. `supabase/functions/analytics-legacy-bootstrap` verifies a stored Facebook User token with Meta, installs the protected authority, performs a live `/me/permissions` read and writes the result through `write_instagram_account_capability`, the same RPC that connect uses. It is bounded, leased, audited, rate limited and switched by an explicit account allowlist, and it has already produced valid Page-linked rows in production (`docs/superpowers/plans/2026-11-15-instagram-bootstrap-readiness.md`).

The plan is to run that worker for the Page-linked accounts that still hold a Facebook User token, and to report every other affected account for a reconnect notice. It adds no Edge Function and no migration. The only new code is a revert script with its SQL test, and regression tests.

| Accounts | Outcome |
|---|---|
| Page-linked, with a usable stored Facebook User token, expected to gain Stories | Backfilled by the existing `analytics-legacy-bootstrap` worker, for an explicit allowlist |
| Page-linked, with a usable User token, but the stored scope hint lacks the publish permission | Not backfilled unless the owner wants analytics for them. Reported as "will not gain Stories" |
| Direct login (Instagram Login) | Not backfilled. Reported by count and by id for a reconnect notice |
| Page-linked with only a Page token, or whose Facebook Page row is missing or unusable | Not backfilled. Reported with the direct-login accounts |
| Token invalid, `needs_reauth`, or publish scope not granted | Not backfilled. Reported |

Three gates stand before the first production write, in this order:

1. **The `account_type` probe (section 3.3).** If Meta does not serve `account_type` for a Page-linked account on `graph.facebook.com`, a capability row cannot make a Page-linked Story work. The plan then stops, the Story path is fixed first, and there is no backfill.
2. **The revert rehearsal (section 3.5)** has passed on the disposable harness.
3. **A separate owner card (section 3.6).** The approval recorded below covers the approach. It is not the go-ahead for the settings change or the canary.

## Owner decisions 2026-11-30

Waleed answered the open questions of the first revision of this plan on 2026-11-30:

1. **Direct-login accounts reconnect.** The decision of 2026-11-14 stands (`docs/superpowers/specs/2026-11-14-owner-analytics-for-all-customers-design.md` §4.2). There is no backfill lane for direct accounts and no new Edge Function. The plan only reports these accounts, by count and by id, for a reconnect notice.
2. **The bootstrap lane is approved**, including the irreversible move of each backfilled account to protected token refresh, and including the curemedkw accounts. The order is fixed: on-server snapshot, then the dry-run inventory, then one canary account, then at most 5 accounts per run. A separate owner card is required before the first production write.
3. **Page-linked accounts that hold only a Page token reconnect.** No `debug_token` path. They are reported together with the direct-login accounts.
4. The remaining technical questions stay in the plan and are answered in section 7: why the bootstrap has not already handled these accounts, whether a capability row is enough for a Page-linked Story given the `account_type === "BUSINESS"` check, and the recurrence caused by the legacy connect branch, which gets a follow-up issue.

The earlier statement "backfill these rows for all affected accounts" is therefore narrowed: every account that the existing bootstrap can verify, and that gains something from it, is backfilled, and the rest reconnect.

### Changes accepted from the debate round, 2026-11-30

The independent debate round ended APPROVE_WITH_CHANGES, and every required change and every P2 item was accepted. They are built into the sections below: the read-only `account_type` probe before the owner card (3.3); canary and fleet isolation by an exact allowlist (3.7, 3.8); a rehearsed revert as a hard gate, and a stated point of no return (3.5, 4.5); the curemedkw accounts last, with their own health check, supervised refresh and recovery path (3.9); verification by a supervised force refresh (3.7); the monitoring consequences of protected refresh and a follow-up check (3.10, 7.4); a low-activity window and the mapping of transient reasons (3.4, 3.8); an inactive cron, in-database invocation and a deployed-version check as preconditions (3.2); the analytics collection settings on the card (3.6); the statement that the canary publishes a real public Reel (3.7); and the scope hint with its "will not gain Stories" class (section 2).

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
         -- Scope names only. What the legacy connect recorded; a hint, not evidence.
         a.account_metadata -> 'granted_scopes'                   AS metadata_granted_scopes,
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
),
hinted AS (
  SELECT classified.*,
         -- true: the stored hint lists the publish scope. false: it lists scopes but not that one.
         -- null: no usable hint.
         CASE WHEN jsonb_typeof(metadata_granted_scopes) = 'array'
                   AND jsonb_array_length(metadata_granted_scopes) > 0
              THEN metadata_granted_scopes @> to_jsonb(required_scope) END
                                                                  AS publish_scope_hint
    FROM classified
)
SELECT id AS social_account_id, user_id, platform_username, connected_at,
       login_kind, login_kind_trusted, required_scope, capability_state,
       permission_read_state, credential_generation, generation_reason, last_read_error_code,
       operational_token_present, needs_reauth,
       (token_expires_at IS NOT NULL AND token_expires_at <= now()) AS token_expired,
       platform_user_id ~ '^[0-9]+$'                              AS platform_user_id_numeric,
       metadata_token_type, metadata_flow, metadata_granted_scopes, publish_scope_hint,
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
         WHEN NOT protected_user_token_usable AND NOT page_row_usable
                                                                  THEN 'reconnect_linked_page_unavailable'
         WHEN NOT protected_user_token_usable AND NOT page_user_token_present
                                                                  THEN 'reconnect_page_token_only'
         WHEN bootstrap_state IN ('needs_reconnect', 'blocked')   THEN 'reconnect_bootstrap_already_refused'
         WHEN publish_scope_hint IS FALSE                         THEN 'bootstrap_no_story_gain'
         ELSE 'bootstrap'
       END                                                        AS predicted_outcome
  FROM hinted
 WHERE capability_state <> 'eligible'
 ORDER BY predicted_outcome, user_id, platform_username;

ROLLBACK;
```

The before and after counts are the same statement with the final `SELECT` replaced by a grouped one (the `WITH` clause is unchanged):

```sql
SELECT capability_state, login_kind, count(*) FROM hinted GROUP BY 1, 2 ORDER BY 1, 2;
```

Reading the result:

- `predicted_outcome = 'bootstrap'` is the candidate list for the allowlist.
- `bootstrap_no_story_gain` is the "will not gain Stories" class. The bootstrap could verify these accounts, but the scopes recorded at connect do not include `instagram_content_publish`, so the live read is expected to confirm that the publish permission was never granted. Installing them would move the account to protected refresh for no Story benefit. They are **not** backfilled unless the owner asks for it on the card because he wants owner analytics for them. They also need the customer to reconnect and grant the permission before Stories can work.
- `publish_scope_hint` is null when the legacy connect recorded nothing. Those accounts stay in `bootstrap`: the live read decides.
- Every `reconnect_*` value belongs in the reconnect report of section 3.4. `reconnect_linked_page_unavailable` is the case the bootstrap itself reports as `linked_page_unavailable` (the same-owner Facebook Page row is missing, inactive or needs re-authentication); `reconnect_page_token_only` is the case it reports as `stored_user_credential_missing`.
- `bootstrap_state` decides whether enabling the worker does anything for an account. `dispatch_analytics_legacy_bootstrap` re-picks only jobs in `pending`, `verifying`, `permission_pending` or `retry`, plus a few terminal reasons whose input fence changed (`20261114190000:7-49`). A job already at `needs_reconnect` or `blocked` is not retried, and this plan does not edit job rows by hand, so those accounts are reported for reconnect.
- `has_binding = true` on an affected account marks a pre-existing, unverified binding. The install replaces it, which the revert script cannot undo (section 4.5), so the card lists these accounts separately.
- `predicted_outcome` is a forecast. The bootstrap makes the real decision from live Graph reads, and an account forecast as `bootstrap` can still end in a refusal.

## 3. Backfill mechanism

The mechanism is the existing `analytics-legacy-bootstrap` worker, unchanged. The order is the one the owner fixed: snapshot, dry-run inventory, one canary, then at most 5 per run. The debate round added the probe, the revert rehearsal and the handling of the curemedkw accounts.

| Step | Section | Touches production? |
|---|---|---|
| On-server snapshot | 3.1 | Reads only; runs on the server, so it is requested from Waleed first |
| Dry-run inventory and preconditions | 3.2 | Reads only |
| `account_type` probe | 3.3 | One read-only Graph request; requested from Waleed first |
| Reconnect report (forecast) | 3.4 | No |
| Revert rehearsal | 3.5 | No. Disposable harness and CI only |
| **Owner card** | 3.6 | — |
| Canary | 3.7 | **First production write** |
| Fleet, at most 5 per run | 3.8 | Writes |
| curemedkw accounts, last | 3.9 | Writes |

### 3.1 Step 1: on-server snapshot

As described in section 4.1. Keep the receipt.

### 3.2 Step 2: dry-run inventory and preconditions

Every item is read-only. Any item that fails stops the plan before the owner card.

1. **Inventory.** Run the inventory query and the grouped count of section 2. Record both in the operator's private notes.
2. **Deployed code is the reviewed code.**
   - The `analytics-legacy-bootstrap` copy in the functions volume matches `origin/main` by SHA256 (`docs/runbooks/deploy-edge-function.md`), and `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` are set for the functions container.
   - The five migrations that define the bootstrap are recorded in `supabase_migrations.schema_migrations`: `20261114160000_analytics_legacy_bootstrap`, `20261114160100_analytics_legacy_bootstrap_cron`, `20261114160200_analytics_bootstrap_authority_readers`, `20261114190000_analytics_direct_identity_recovery` and `20261115100000_facebook_analytics_all`. Check the name as well as the version: `20261114160000` is shared with `ai_agent_auth_tools`.
   - The live bodies of `dispatch_analytics_legacy_bootstrap`, `begin_analytics_legacy_bootstrap`, `commit_analytics_legacy_bootstrap` and `complete_analytics_legacy_bootstrap` equal the ones `origin/main` produces. Compare `md5(pg_get_functiondef(oid))` on production with the same expression on a harness database built from `origin/main`. A difference means production runs something this plan did not read.
3. **Nothing is running, and nothing can start by itself.**
   - `cron.job.active` is `false` for `analytics-legacy-bootstrap-drain`. This is a hard precondition, and it stays inactive for the whole backfill. An active cron would dispatch on its own schedule and break the isolation of section 3.7.
   - `analytics_legacy_bootstrap_run.lease_until` and every `analytics_legacy_bootstrap_jobs.lease_until` are null or in the past.
   - Record the current values of `analytics_legacy_bootstrap_enabled` and `analytics_legacy_bootstrap_policy`. List the ids the allowlist holds today with their platform, job state and reason. Any Facebook Page id or Instagram id on it that nobody approved for this backfill is named on the card; none of them will be dispatched (section 3.7).
4. **Page-linked Story history.** Among accounts that already have an eligible row: has a Page-linked one ever reached `instagram_story_jobs.phase = 'published'`? One such job proves the Story path works for Page-linked accounts. **If none exists, this item is inconclusive, not a pass.** In both cases the probe of section 3.3 still runs.
5. **Analytics collection settings.** Read `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy` and put their values on the card. A backfilled account stops being refused at owner-analytics enqueue (section 3.10), so the owner must see whether collection would then admit it.
6. **Connect branch.** Read `credential_facebook_user_mode` and `credential_facebook_user_protected_pilot_user_ids` (needed for sections 3.9 and 7.3).
7. **Choose the canary** (section 3.7) and a low-activity window (section 3.8), and prepare the reconnect report (section 3.4).

The bootstrap itself has no dry-run mode, and even `begin_analytics_legacy_bootstrap` writes a job row and audit rows. The inventory query stands in for it: it applies the same predicates `begin_` uses to choose a token candidate and writes nothing. The canary is the first live proof.

### 3.3 Step 3: the `account_type` probe (read-only, before the owner card)

Section 7.2 explains why a capability row may not be enough for a Page-linked Story. The probe settles that before anything is written.

- **Account:** one Page-linked Instagram account that is owner-controlled and **already has an eligible capability row**. If no such account exists, the probe cannot be run as specified; stop and ask the owner which account to use.
- **Request:** exactly one `GET https://graph.facebook.com/v21.0/<ig-user-id>?fields=account_type`, with that account's stored operational token (the Page token) in the `Authorization` header. This is the request `load` makes (`instagramStoryDeps.ts:134`).
- **How:** from inside the database, so the token never appears on a command line or in a shell history. One statement selects the token and passes it straight to `net.http_get`; the operator then reads the status and body from pg_net's response table. The statement and its output contain no token.
- **It is read-only**, but it is an outbound request with a stored credential, so it is requested from Waleed before it is run, like the snapshot.

The result goes on the owner card:

| Result | Meaning | Next |
|---|---|---|
| HTTP 200 with `account_type: "BUSINESS"` | The Story path can work for Page-linked accounts | Continue |
| HTTP 200 with another named type | That account is not a Business account | Repeat once on another owner-controlled eligible account, with Waleed's agreement |
| HTTP 200 without the field, or an error body | Meta does not serve the field on this host. A capability row cannot make a Page-linked Story work | **Stop. No backfill.** Fix the Story path first (separate plan), then return to this one |

### 3.4 The reconnect report

Accounts that are not backfilled are reported, and nothing is written for them. No scope is ever marked authoritative for these accounts.

| Class (`predicted_outcome`, or the bootstrap's own result) | What happens |
|---|---|
| `reconnect_direct_login` (bootstrap: `direct_verification_unsupported`) | Customer reconnects the Instagram account |
| `reconnect_page_token_only` (bootstrap: `stored_user_credential_missing`) | Customer reconnects the Instagram account |
| `reconnect_linked_page_unavailable` (bootstrap: `linked_page_unavailable`; `linked_page_missing` when the account has no Page id at all) | Customer reconnects the Facebook Page and the Instagram account |
| `reconnect_token_unusable` (bootstrap: `token_invalid`) | Customer reconnects the Instagram account |
| `reconnect_publish_scope_not_granted`, `bootstrap_no_story_gain`, or a bootstrap result whose row is `ok` without `instagram_content_publish` (job state `permissions_missing` covers the insights scope only; read the row) | Customer reconnects and grants the publish permission |
| `reconnect_bootstrap_already_refused`, or a bootstrap result of `identity_mismatch`, `app_mismatch` or `account_identity_invalid` | Support looks at the account first; then the customer reconnects |
| Bootstrap result `stale_capture`, `provider_error`, `provider_malformed`, `budget_exhausted` or `rate_limited` | **Not a reconnect.** Transient. The job is in `retry` (or `permission_pending`) with a `retry_at`; it is run again later, within three attempts per account per day. It moves to a reconnect class only if it is still failing when the backfill closes |

`stale_capture` means something else changed the account, its Page or its credential between the capture and the commit (a publish-time token write, a refresh, a reconnect). It says nothing is wrong with the account. The answer is to retry, in a quieter window.

The report has two parts:

- **By count**, per class, in the final report and on the owner card. Counts contain no customer data.
- **By id**: `social_account_id`, `user_id`, `platform_username`, login kind and class. This list is what the reconnect notice is sent from. It is handed to the manager privately and is not written to the PR, an issue or a log line.

The report is produced twice: a forecast from the inventory query, and the final one after the fleet, when the accounts the bootstrap refused are added from `analytics_legacy_bootstrap_jobs (state, reason_code)`.

Before a notice is sent, section 7.3 must be settled: a reconnect on the legacy branch does not create a capability row, so a notice sent to a user who still takes the legacy branch would not fix their Stories.

### 3.5 Step 4: revert rehearsal on the disposable harness (hard gate)

The canary does not run until this has passed in CI on the exact head of the follow-up PR.

- `scripts/ops/revert-instagram-capability-bootstrap.sql` (new). Input: one `social_account_id`. It refuses unless the account's binding has `evidence_source = 'verified_legacy_bootstrap'`, its credential has `provenance_source = 'verified_legacy_bootstrap'` and is bound to no other account, the capability row has `generation_reason = 'verified_legacy_bootstrap'`, and no protected refresh has happened since the install (the credential revision and the capability generation still equal the ones on the install receipt). It then removes, in one transaction and in foreign-key order, the binding, the credential, the capability row, the connection fence and the job. The receipt and the audit rows are kept as the record of what happened.
- `supabase/tests/instagram_capability_bootstrap_revert.sql` (new), registered in `scripts/db-harness.sh`. On the harness it installs an account through the real `begin_`, `commit_` and `complete_` RPCs, runs the revert script, and asserts: the account is back to "no binding, no capability row"; `read_instagram_account_capability` reports `capability_present = false`; the legacy `social_accounts` row is byte-for-byte unchanged; the provenance and linkage triggers on the credential tables did not block the deletes; a second bootstrap of the same account succeeds afterwards. Negative controls: the script refuses an account installed through OAuth, an account whose credential is shared, and an account whose generation moved after the install.

**Point of no return.** The revert is supported only until the first protected refresh of an installed account. That refresh rewrites the credential and the account's operational token and advances the generation, and the script refuses from then on. After it, the only way back to a legacy account is a reconnect. For the canary the refresh is triggered deliberately, as the last step (section 3.7), so every earlier check happens while the revert is still available.

Two limits of the revert, stated on the card:

- An account that already had an unverified binding before the install (`has_binding` in the inventory) cannot be reverted: the install replaces that binding and may delete its old credential (`20261114160000:510-511`), and the snapshot holds no tokens to restore it from.
- The revert does not restore the allowlist; that is the settings restore of section 4.5.

### 3.6 The owner card (required before the first production write)

Nothing in section 3.7 or later runs before Waleed answers a card that states:

- the inventory counts per class: how many accounts will be backfilled, how many are "will not gain Stories" (and whether he wants them installed for analytics), how many reconnect;
- the result of the `account_type` probe, and whether item 4 of section 3.2 was conclusive;
- the canary account, and the fact that the canary **publishes one real, public Reel and its Story** on that account;
- the exact settings statements of section 3.7, and the saved previous values;
- any unapproved id found on the current allowlist;
- the values of `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy`;
- the accounts that cannot be reverted, and the point of no return;
- that the curemedkw accounts go last, in their own run, with a second, shorter card before it (section 3.9).

### 3.7 Step 5: one canary account

1. **Canary choice.** A Page-linked account from the `bootstrap` list, owner-controlled, with `has_binding = false`. It is never a curemedkw account. If the affected set holds no owner-controlled Page-linked account, stop and ask the owner; a customer account is a canary only with his decision and the customer's agreement to the public Reel.
2. **Isolation.** In one transaction, with the previous values saved:
   - set `analytics_legacy_bootstrap_policy.account_ids` to **exactly `[canary id]`** and `max_accounts_per_run` to 1. The ids that were on the list are parked, not lost; the saved value is restored at the end (section 3.8). Dispatch requires allowlist membership, so no other account, and no unapproved Facebook Page, can be picked.
   - Before committing, confirm that none of the parked ids has a job in `verifying` or `permission_pending`; parking such a job would strand it mid-install. If one does, stop and report.
   - set `analytics_legacy_bootstrap_enabled` to `true`.
3. **Invoke once, from inside the database.** The statement is the cron job's own command (`20261114160100:9-11`): `net.http_post` to the function URL with the header built from `public.get_cron_secret()` and the body `{"action":"drain"}`. The secret is never typed, echoed or placed on a command line. Read the status and body from pg_net's response table.
4. **Check the response before anything else.** `status` is `dispatched` and `accounts` lists exactly one entry whose `account_id` is the canary. Any other id, an entry without an id, or more than one entry: set `analytics_legacy_bootstrap_enabled` to `false` and stop.
5. **Check the row.** `permission_read_state = 'ok'`, non-null `scopes_read_at`, `instagram_content_publish` in `granted_scopes`, `login_kind = 'page_linked'`, `generation_reason = 'verified_legacy_bootstrap'`.
6. **Publish one real Reel with a Story** on the canary. A Story job starts as `awaiting_reel` and is queued only after the Reel of the same post succeeds (`enqueue_instagram_story_after_reel`, `20261108160000:77-99`), so this is a real public Reel followed by a real public Story. Follow the Story job to `published`. Section 7.2 lists what each failure means.
7. **Check the logs.** Search the functions container log since step 3 for strings shaped like Meta tokens, `access_token=` and `Bearer ` followed by a long value, printing only the match count. The expected count is zero. A non-zero count stops the plan and is reported without the matched text.
8. **Supervised force refresh. This is itself a production write and the point of no return for the canary.** Invoke `refresh-tokens` from inside the database, the same way as step 3, with the body `{"accountId":"<canary id>","force":true}` (single-account mode, `refresh-tokens/index.ts:1158-1200`, which reaches `runProtectedRefresh` first). Expect a refreshed result, `needs_reauth = false`, and a later `token_expires_at`. Waiting for the scheduled sweep instead would prove less and take longer.
9. **Publish a second ordinary post** (not a Story) on the canary after the refresh, to prove ordinary publishing still works on the protected path.
10. Stop if any of 4 to 9 fails. Set `analytics_legacy_bootstrap_enabled` back to `false` and report. Before step 8 the canary can be reverted (section 3.5).

### 3.8 Step 6: the fleet, at most 5 per run

- **Window.** Run in a low-activity window: no scheduled posts for the run's users in the next two hours (`posts.scheduled_at`), and outside the hours the scheduled token sweep is busy. A publish or refresh that touches an account mid-run makes its job end `stale_capture`, which is harmless but wastes one of three daily attempts.
- **Per run:** set the allowlist to exactly the run's ids (at most 5, Instagram ids only, never a curemedkw account) with `max_accounts_per_run` 5, the SQL ceiling. Invoke once from inside the database. Require that the response's `accounts` list contains exactly the run's ids, no other id and no entry without an id; otherwise disable the worker and stop. Wait at least five minutes before the next run.
- Stop the fleet if a run returns `rate_limited`, `app_mismatch` or `identity_mismatch`. The worker stops its own run on those (`worker.ts:143`), and an app mismatch pauses the worker for a day.
- An account left in `retry` or `permission_pending` is included in a later run, after its `retry_at`.
- After each run, publish nothing on customer accounts. For each installed account, run the supervised force refresh of step 3.7.8 and confirm it; this is a production write per account and is listed on the card.
- When every job is terminal: set `analytics_legacy_bootstrap_enabled` to `false`, and restore `analytics_legacy_bootstrap_policy` to the value saved in step 3.2. The installed accounts do not need to stay on the allowlist: their authority rests on the binding and its receipt, not on the policy.

### 3.9 The curemedkw accounts, last

The customer named in issue #538 has five Instagram accounts without a row. They are never the canary and never in the first fleet run. They go last, in a run of their own, after the canary and the rest of the fleet have succeeded and after a second, shorter owner card that shows the results so far.

1. **Pre-write health check (read-only).** For each of their Instagram rows and each linked Facebook Page row: `is_active`, `needs_reauth`, `token_expires_at`, `failure_count`, `last_refresh_error`, `last_refresh_attempt_at`, and the inventory's `page_row_usable`, `page_user_token_present` and `publish_scope_hint`. Any row that is not healthy takes its account out of the run and into the reconnect report.
2. **Posting window.** Read their scheduled posts and the hours of their recent posts. The run starts when no post is scheduled for at least two hours before and after it.
3. **Run** as in section 3.8, with only their accounts on the allowlist.
4. **Supervised force refresh** of each installed account immediately afterwards, one at a time, checking the result before the next.
5. **Recovery path if a refresh fails or the account ends `needs_reauth`.** The account is then protected and cannot refresh, and a reconnect on the legacy branch would not repair it. The recovery is a reconnect on the protected branch: add the customer's user id to `credential_facebook_user_protected_pilot_user_ids` (a settings write, pre-approved on the second card), then the customer reconnects the Facebook Page and the Instagram accounts from `/profiles`. Ordinary publishing uses the account's operational token and keeps working until that token expires, so the recovery is urgent but not immediate; the date is read from `token_expires_at` and stated in the report.
6. One previously refused Story of theirs is retried with their agreement, as the proof for the account the issue was opened for.

### 3.10 What the bootstrap changes besides the capability row

It writes a `facebook_user_credentials` row or attachment, a `facebook_user_credential_bindings` row, a connection fence, a receipt, a job and audit rows. A binding makes the account run in protected mode from then on (`protectedAccountCutover.ts:14-26`). The owner approved this on 2026-11-30 for every backfilled account, curemedkw included. What it means in operation:

- **Refresh.** `refresh-tokens` reaches `runProtectedRefresh` for the account before any legacy handling (`refresh-tokens/index.ts:985`, called from the single-account path at `:1158-1200`). The legacy refresh, its failure counter and its attempt marker no longer apply to the account. Nothing moves an account back to legacy.
- **Monitoring goes silent.** Protected Facebook and Instagram accounts are left out of the health population that the sweep alerts on (`refresh-tokens/index.ts:1793-1803`). A backfilled account whose grant later expires does not raise the alert a legacy account would. Section 7.4 holds the follow-up for a recurring check.
- **Story jobs that straddle a refresh.** A protected refresh advances `credential_generation`. A Story job that captured the earlier generation then fails its next checkpoint (`20261108160000:136-142`) and needs a retry. This is why the canary publishes its Story before the forced refresh, and why the fleet runs in a window without scheduled posts.

Other consumers of the row, for a backfilled Page-linked account:

| Consumer | Effect |
|---|---|
| Story: `prepare_instagram_story`, `checkpoint_instagram_story`, `retry_instagram_story` (`20261108160000:61-64, 136-142, 187-193`) | Eligible. A Story job created before the row existed captured a null generation and stays refused; a new Story or a retry adopts the current one. |
| Owner analytics enqueue refusal `reconnect_required` (`20261104150000:106-109`) | No longer refused there. Admission then rests on `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy`, which this plan does not change and which are shown on the card. |
| Owner readiness report (`20261115140000`, Instagram branch) | Reports a verified connection when the receipt matches. |
| Competitor viewer admission (`20261115120000:41-48`) | May become available (needs `page_linked`, a binding and generation ≥ 1). |

## 4. Safety

### 4.1 Snapshot first

Before any write, on the Contabo host, export the affected tables **without their token columns** to a root-only directory on the server, and record path, size, SHA256 and time as the receipt.

- **Consistent:** all exports run inside one `REPEATABLE READ, READ ONLY` transaction, so they describe one instant.
- **Tables:** `instagram_account_capabilities`, `facebook_user_credential_bindings`, `facebook_user_credential_connection_fences`, `analytics_legacy_bootstrap_jobs`, `analytics_legacy_bootstrap_receipts`, `analytics_legacy_bootstrap_epochs`, `analytics_legacy_bootstrap_run`, `instagram_story_jobs`, the `app_settings` rows this plan reads, and the cron job's `active` flag.
- **Without tokens:** `facebook_user_credentials` is exported without `token`. `social_accounts` is exported for the affected ids only, without `access_token`, `refresh_token` and `account_metadata` (which holds Page and User tokens).
- **What it is for:** proving what the state was, and driving the revert of section 3.5, which deletes what the install created and needs no token. It cannot restore a deleted credential; section 3.5 names the accounts where that matters.
- **Retention:** the files stay on the server with mode `0600` and are never copied to a workstation, a PR or chat. Waleed owns the retention decision. The default is deletion after the two-week recheck, on his confirmation, and the deletion is recorded with the receipt.

### 4.2 Dry run

The inventory query of section 2 (section 3.2 explains why it stands in for a worker dry-run mode), the `account_type` probe, and then the single-account canary.

### 4.3 Rate limits against Meta

The bootstrap's own limits apply and are not loosened: one global leased run, at most 5 accounts and 40 s per invocation, at most 50 permitted calls per run, at most 8 calls per verification, 3 attempts per account per day, an automatic pause when Meta reports ≥ 80 % usage or a 429, and a one-day pause after an app mismatch (`permit_analytics_legacy_bootstrap`, `record_analytics_legacy_bootstrap_usage`, `settle_analytics_legacy_bootstrap`). On top of that the operator invokes by hand and waits at least five minutes between runs.

The throttle bucket is shared. The bootstrap reads and writes the same `owned_analytics:app:facebook:<app id>` bucket as owned-analytics collection (`20261114160000:637, 660`). A busy collection run can therefore make the bootstrap refuse a permit (`rate_limited`), and a pause recorded by the bootstrap also pauses collection. This is another reason for the low-activity window, and a `rate_limited` result is a reason to wait, not to retry at once.

### 4.4 No tokens in logs

- The worker's HTTP response and its console lines carry states and reason codes only (`handler.ts`, `worker.ts`); the secret-bearing executor projection never leaves the service boundary.
- The inventory query returns booleans for every token, and scope names only from the metadata.
- The probe, the worker invocation and the force refresh are sent from inside the database, so neither a token nor the cron secret appears on a command line, in a shell history or in a process list.
- The snapshot holds no token columns.
- After the canary the functions log is searched for token-shaped strings, by count only (section 3.7, item 7).
- Operator notes, the owner card, the PR and the final report contain no token and no snapshot content.

### 4.5 Rollback

Stop first: set `analytics_legacy_bootstrap_enabled` to `false`, confirm the cron job is still inactive, and wait for leases to expire (45 s for the run, 40 s per job). Restore `analytics_legacy_bootstrap_policy` from the value saved in step 3.2.

Undoing an installed account is **not** a capability-row delete. The bootstrap installed a credential, a binding, a fence and a receipt together with the row, and it moved the account to protected refresh. Deleting only the capability row would leave a protected account that the refresh path then refuses (`MAR03`, section 1.3).

- **Before the account's first protected refresh:** run the rehearsed script of section 3.5 for that account, under its own owner card. It deletes the binding, the credential, the capability row, the fence and the job, and keeps the receipt and the audit rows.
- **After the first protected refresh (the point of no return):** the script refuses. The account stays protected. If it is unhealthy, the way forward is the recovery path of section 3.9, item 5: a reconnect on the protected branch.
- **Accounts with a pre-existing unverified binding** cannot be reverted at any time (section 3.5).
- The preferred response to a problem that does not affect an account's health is to disable the worker and fix forward. Accounts already installed keep working like the ones installed before 2026-11-15.

### 4.6 Verification

1. Grouped counts before and after (section 2). Expected: `missing` falls by the number of accounts the bootstrap completed with an `ok` read; `eligible` rises by the number of those whose grant includes the publish scope; nothing moves for accounts that were already eligible or were never on a run's allowlist.
2. For every backfilled row: `permission_read_state = 'ok'`, non-null `scopes_read_at`, `login_kind = 'page_linked'`, `generation_reason = 'verified_legacy_bootstrap'`.
3. Every run's response listed exactly that run's ids. Every account that was in a run has a terminal job, and each terminal refusal appears in the final reconnect report. No job exists for an account that was never in a run and had none before.
4. The canary's Reel and Story are `published`, and its second ordinary post succeeded after the forced refresh.
5. The supervised force refresh succeeded for every installed account (`needs_reauth = false`, later `token_expires_at`). Each of these was a production write and is listed in the report.
6. The log search of section 3.7 found zero token-shaped strings.
7. One previously refused curemedkw Story retried with their agreement and `published`.
8. The allowlist and the master switch are back at their saved values, and the cron job is inactive.
9. Two weeks later: the after-query again; the backfilled accounts are still `needs_reauth = false` with an unexpired token (they are outside the health population, section 3.10); and a count of active Instagram accounts connected since the backfill that have no row, which measures the recurrence of section 7.3.

## 5. Migration

**None is needed, and none is proposed.**

The backfill changes `app_settings` values through operator statements run under the owner card. They must not be a migration file: a migration would put production account ids in the repository and would re-run on every fresh environment. The capability rows are written by RPCs that already exist. The revert script is an operator script under `scripts/ops/`, not a migration: it is run for a named account only when a revert is decided.

A migration is a likely part of the follow-ups of sections 7.3 and 7.4. It is not part of this backfill.

## 6. Tests and files

No Edge Function and no migration changes. The PR that follows this plan adds the revert script and its test, regression tests for the cross-feature behaviour the backfill relies on, and the operator runbook.

| File | Change |
|---|---|
| `scripts/ops/revert-instagram-capability-bootstrap.sql` (new) | The revert of section 3.5, with its refusal conditions. |
| `supabase/tests/instagram_capability_bootstrap_revert.sql` (new), registered in `scripts/db-harness.sh` | The rehearsal of section 3.5: install through the real RPCs, revert, assert the legacy state, re-bootstrap; negative controls for an OAuth install, a shared credential and a moved generation. **Hard gate before the canary.** |
| `supabase/tests/analytics_legacy_bootstrap.sql` | Add: after `commit_analytics_legacy_bootstrap` and `complete_analytics_legacy_bootstrap` with scopes that include `instagram_content_publish` but not `instagram_manage_insights`, the job ends `permissions_missing`, the capability row is `ok` and carries the publish scope, and `checkpoint_instagram_story(..., 'creating', ...)` returns true for a Story job prepared afterwards. Negative controls: without the publish scope the checkpoint returns false; with a `failed` permission read the row is not authoritative and the checkpoint returns false. Add: with an allowlist of exactly one id, `dispatch_analytics_legacy_bootstrap` returns only that id even when other accounts, including a Facebook Page, have dispatchable jobs. |
| `supabase/tests/instagram_story_jobs.sql` | Add: a Story job prepared before the row existed (null captured generation) stays refused after the row appears, and `retry_instagram_story` adopts the new generation. Add: a Story job whose captured generation is behind the live one (a refresh in between) fails its checkpoint and succeeds after a retry. |
| `supabase/functions/background-jobs-worker/handlers/instagramStoryDeps.test.ts` | Add, for the Page-linked host: a response without `account_type` yields the `capability_unverified` reason even though the capability row is eligible. This pins the behaviour section 7.2 describes. |
| `docs/runbooks/instagram-capability-backfill.md` (new) | The operator procedure of sections 2, 3 and 4 with placeholders instead of ids: the in-database statements for the probe, the invocation and the force refresh, the two owner cards, the exact-allowlist rule, the response check, the log search and the reconnect report format. Run `docs-guard` on it. |

`analytics-legacy-bootstrap/**`, `refresh-tokens/**`, `_shared/pageLinkedInstagramPermissions.ts`, `_shared/facebookUserCredentialStore.ts`, `instagramStoryDeps.ts` and every migration stay unchanged. No Edge Function is added or redeployed.

Delivery order:

1. This plan, debated for one round (done; Heavy tier).
2. PR with the revert script, the tests and the runbook. Gates per `CLAUDE.md`: the implementer runs `clean-code-guard` on the revert script, `test-guard`, `docs-guard` and `waleed-security-reviewer`; the manager runs `/code-review` once; CI green on the exact head, including the revert rehearsal.
3. Snapshot, dry-run inventory and preconditions, `account_type` probe.
4. Owner card. Then the canary, then the fleet.
5. Second owner card. Then the curemedkw accounts.
6. Verification, final report with the reconnect report, and the follow-up issues of sections 7.3 and 7.4.

## 7. Technical questions and answers

### 7.1 Why has the bootstrap not already handled these accounts?

From the code, the bootstrap never acts on an account by itself:

- The master switch `analytics_legacy_bootstrap_enabled` defaults to `false`, the allowlist defaults to empty, and "an empty list admits nobody" (`20261114160000:4-7`). Its cron job was installed inactive (`20261114160100`).
- It was built for owner analytics. An account is listed only when someone adds its id for that rollout. Story publishing arrived with `20261108160000_instagram_story_jobs.sql` and reads the same row, but nothing connects "this account publishes Stories" to the allowlist.
- For the accounts it did see, the outcome was often a terminal refusal: direct accounts always end `needs_reconnect / direct_verification_unsupported`, a Page-linked account with only a Page token ends `needs_reconnect / stored_user_credential_missing`, and one whose Page row is unusable ends `blocked / linked_page_unavailable`. Terminal jobs are not re-picked (section 2).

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

It is settled in three places, each stronger than the one before:

1. **Step 3.2, item 4, read-only:** whether a Page-linked account with an eligible row has ever reached `instagram_story_jobs.phase = 'published'`. One such job is proof. None is inconclusive.
2. **The probe, section 3.3, before the owner card:** the same request `load` makes, once, on an account whose row is already eligible. A result without the field stops the plan before anything is written, and the Story path is fixed first.
3. **The canary, section 3.7:** the row is checked with SQL (item 5), then a real Reel and Story are published (item 6). Row eligible and Story `published`: the row was the only missing piece. Row eligible and Story still failing with `story_account_capability_unverified` or `story_provider_refused`: the cause is in the Story path, the fleet stops, and the canary can still be reverted. Row eligible and `story_account_not_business`: that account is a Creator account and another canary is chosen.

No customer is told the backfill fixed their Stories before the canary Story is `published`.

### 7.3 Recurrence: the legacy connect branch writes no capability row

Section 1.4 shows that a connect or reconnect on the legacy branch writes no row, and that the legacy branch is what every non-pilot user takes while `credential_facebook_user_mode` is `legacy`. Two consequences:

- **New accounts keep arriving without a row**, so the affected population grows again after the backfill.
- **The reconnect notice only helps a user whose reconnect takes the protected branch.** For a user on the legacy branch, reconnecting changes the token and still leaves no row. Before the notice of section 3.4 is sent, the owner must decide how those users reach the protected branch: adding them to `credential_facebook_user_protected_pilot_user_ids`, or the global switch. Step 3.2, item 6 reads the current values for that decision.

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

### 7.4 Protected accounts are outside the health monitoring

Section 3.10 shows that a protected Facebook or Instagram account is left out of the health population `refresh-tokens` alerts on. Every backfilled account joins that blind spot. The two-week recheck covers the backfilled accounts once; a standing check is a separate change.

Follow-up issue to open when this plan is accepted (text ready to file):

> **Title:** Recurring check for protected Meta accounts whose grant has expired or stopped refreshing
>
> **Problem.** `refresh-tokens` excludes protected Facebook and Instagram accounts from the health population it alerts on (`refresh-tokens/index.ts`, the filter that calls `protectedContext.accountMode`), because their lifecycle is owned by the protected refresh. Nothing else watches them. A protected account whose Facebook User grant expires, whose data access expires, or whose protected refresh keeps being refused goes quiet: no alert, and the customer finds out when a post fails. The 2026-11-30 capability backfill moves more customer accounts, including curemedkw's, onto the protected path.
>
> **Wanted outcome.** A scheduled, read-only check that lists protected Facebook and Instagram accounts that are `needs_reauth`, whose operational token or bound credential expires within a set number of days, or whose last successful protected refresh is older than the refresh window, and that raises the same kind of alert the legacy health check raises. It reads no token and calls no provider.
>
> **Notes.** Decide the thresholds from the protected refresh window. Include the credential's own expiry (`facebook_user_credentials.token_expires_at`) as well as `social_accounts.token_expires_at`. Report by account id; never log a token. Add a test with one healthy and one expiring protected account.
>
> **Acceptance.** An expiring protected account produces an alert before its token expires; a healthy one produces none; legacy accounts are still covered by the existing check and are not double counted.
>
> **Tier:** Medium if it is a read-only cron with an alert; Heavy if it needs a migration for a new RPC.

### 7.5 Prior history

The `mem0` recall required by `CLAUDE.md` could not be performed in the planning session because no `mem0` tool was available. The manager should run it before implementation starts.
