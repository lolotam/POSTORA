# Instagram capability backfill for Story publishing

**Tier:** HEAVY (writes production data). **Exception:** none.
**Status:** plan only. Nothing here has been run. No production read or write, no migration, and no Graph request was made while writing it.
**Tracking:** issue #538 item 3, following PR #537.
**Required reading for the implementer:** `ARCHITECTURE.md` (all of it, in particular §23–§27, §37 and §45–§46) and `CLAUDE.md`.

Line numbers below were read on `origin/main` at `1919a3f8`. They drift; the function names are the stable reference.

## Changes since `1bea9c4d` (review round 1)

For the implementer already building the revert script, its SQL test, the inventory and the runbook on `feat/ig-capability-backfill-tooling`. Each item names what it changes.

1. **Revert script: refuse on a pre-existing row (section 3.5).** The install updates an existing capability row in place, so the script must refuse when the capability row, the binding or the credential existed before the run (`created_at` earlier than the run start passed as a parameter). A pre-existing connection fence or job is kept, not deleted. New refusal test on a pre-existing capability row.
2. **Revert script: lifecycle locks (section 3.5).** Take `meta_account_refresh_lock_scope` first and re-check every guard under the lock. New concurrent-refresh refusal test.
3. **Revert script: what "refreshed" means (sections 3.5, 3.10).** A Page-linked protected refresh does not touch the credential. It rewrites the account's operational token, sets `token_expires_at` to NULL and advances the capability generation with reason `credential_refreshed`. The "no refresh since install" guard is therefore the capability generation and its reason only, not the credential revision.
4. **Inventory query (section 2).** The scope hint uses a nested `CASE` and returns only a boolean (the raw metadata value is no longer returned). The linked Page's own protected User grant is now considered, as the worker does. Two new output columns: `page_protected_user_token_usable` and `attaches_shared_grant`.
5. **Runbook: dispatch preflight before every run (section 3.8).** Eligibility and current dispatchability are separate; a read-only preflight mirrors the dispatch checks.
6. **Runbook: reconcile against database rows after every run (sections 3.7, 3.8).** The response is not a transaction receipt.
7. **Runbook: the supervised refresh is gated on Story readiness (sections 3.7, 3.8, 3.9)**, and its accepted outcomes changed: `token_expires_at` becomes NULL on success, and a deferral is not a failure.
8. **Runbook: guarded settings updates and a disabled final state (sections 3.2, 3.7, 3.8, 4.5).**
9. **Runbook: the probe and the in-database calls enqueue in pg_net (sections 3.2, 3.3, 4.4)**, with a preflight; the probe result table distinguishes "unsupported" from "inconclusive".
10. **Runbook: pinned commit and a deploy freeze (section 3.2)**; the owner card lists both canary publications (section 3.6); verification counts are per-account transitions (section 4.6).

## Changes since `77e6f603` (review round 2)

1. **Fleet blocker: no automatic refresh after the first protected refresh (sections 3.8, 3.10, 7.4).** The canary is not blocked. The fleet and the curemedkw run are, until the owner lifts it.
2. **Revert script: the job is always deleted (section 3.5).** Round 1 said a pre-existing job is kept. That left it in its post-install state, which the dispatcher would not pick again. The script now deletes the job whether or not it predates the run; a pre-existing fence is still kept. New rehearsal: a pre-existing `pending` job that reached a terminal state, reverted, then picked again by the real dispatcher.
3. **Runbook: order of a run (sections 3.7, 3.8).** Preflight first, including the worker's global lease and pause; then settings; then one invocation whose pg_net request id is tracked. A cleanup path covers every failure after the settings commit.
4. **Runbook: shutdown is guarded on the policy and the switch together (sections 3.7, 3.8, 4.5).**
5. **Runbook: isolation is judged by bootstrap provenance, not by timestamps alone (sections 3.7, 3.8, 4.6).**
6. **Runbook: reconciliation table has rows for a terminal failure after install, and the stop rule also reads persisted reasons (section 3.8).**
7. **Runbook: an expiry buffer applies to fleet accounts too (section 3.8).**
8. **Runbook: refresh deferrals are classified by reason (section 3.7).** `page_user_grant_expired` is not retried.
9. **Runbook: the dispatch preflight mirrors the SQL predicates exactly (section 3.8).**
10. **Runbook: the deploy pause marker replaces the path-scoped freeze (section 3.2); a bare Graph code 100 is inconclusive in the probe (section 3.3).**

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

One more gate stands between the canary and the fleet: **the fleet is blocked** until the owner decides how backfilled accounts are refreshed afterwards, because the code gives them no automatic refresh once their first protected refresh has committed (section 3.10).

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
         -- Used only to compute a boolean hint below. Never returned.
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
         -- The worker also accepts a protected User grant bound to the linked Page
         -- (begin_analytics_legacy_bootstrap: b.social_account_id IN (a.id, source.id)).
         COALESCE(p.page_protected_user_token_usable, false)      AS page_protected_user_token_usable,
         j.state AS bootstrap_state, j.reason_code AS bootstrap_reason, j.installed AS bootstrap_installed,
         j.attempts AS bootstrap_attempts, j.retry_at AS bootstrap_retry_at, j.updated_at AS bootstrap_updated_at,
         (SELECT account_ids FROM policy) @> jsonb_build_array(ig.id::text) AS in_bootstrap_policy,
         c.granted_scopes
    FROM ig
    LEFT JOIN public.instagram_account_capabilities c
           ON c.social_account_id = ig.id AND c.user_id = ig.user_id
    LEFT JOIN LATERAL (
           SELECT s.id, s.is_active, s.needs_reauth, s.account_metadata,
                  EXISTS (SELECT 1
                            FROM public.facebook_user_credential_bindings pb
                            JOIN public.facebook_user_credentials pg
                              ON pg.id = pb.credential_id AND pg.user_id = pb.user_id
                           WHERE pb.social_account_id = s.id AND pb.user_id = s.user_id
                             AND pg.lifecycle = 'active'
                             AND NULLIF(btrim(pg.token), '') IS NOT NULL
                             AND (pg.token_expires_at IS NULL OR pg.token_expires_at > now()))
                                                                  AS page_protected_user_token_usable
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
         -- null: no usable hint (absent, JSON null, object, scalar or empty array).
         -- Nested CASE: AND does not guarantee that the type check runs before the length.
         CASE WHEN jsonb_typeof(metadata_granted_scopes) = 'array' THEN
           CASE WHEN jsonb_array_length(metadata_granted_scopes) > 0
                THEN metadata_granted_scopes @> to_jsonb(required_scope) END
         END                                                      AS publish_scope_hint,
         -- An existing protected grant is reused, so the install attaches this account
         -- to a credential that other accounts may already share.
         (protected_user_token_usable OR page_protected_user_token_usable)
                                                                  AS attaches_shared_grant
    FROM classified
)
SELECT id AS social_account_id, user_id, platform_username, connected_at,
       login_kind, login_kind_trusted, required_scope, capability_state,
       permission_read_state, credential_generation, generation_reason, last_read_error_code,
       operational_token_present, needs_reauth,
       (token_expires_at IS NOT NULL AND token_expires_at <= now()) AS token_expired,
       platform_user_id ~ '^[0-9]+$'                              AS platform_user_id_numeric,
       metadata_token_type, metadata_flow, publish_scope_hint,
       has_binding, binding_evidence_source, protected_user_token_usable,
       page_protected_user_token_usable, attaches_shared_grant,
       page_id IS NOT NULL AS page_id_known, page_row_present, page_row_usable, page_user_token_present,
       in_bootstrap_policy, bootstrap_state, bootstrap_reason, bootstrap_installed,
       bootstrap_attempts, bootstrap_retry_at, bootstrap_updated_at,
       CASE
         WHEN capability_state = 'authoritative_without_publish_scope' THEN 'reconnect_publish_scope_not_granted'
         WHEN needs_reauth OR NOT operational_token_present
              OR (token_expires_at IS NOT NULL AND token_expires_at <= now())
              OR platform_user_id !~ '^[0-9]+$'                   THEN 'reconnect_token_unusable'
         WHEN login_kind = 'direct'                               THEN 'reconnect_direct_login'
         WHEN NOT page_row_usable                                 THEN 'reconnect_linked_page_unavailable'
         WHEN NOT attaches_shared_grant AND NOT page_user_token_present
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
  **What this exclusion is based on:** the scope list the legacy connect stored in `social_accounts.account_metadata.granted_scopes` at connect time (section 1.4), not a live read. It is a stored hint and can be stale in either direction. No live check is made for these accounts, on purpose: the only live read available is the bootstrap's own `/me/permissions`, which runs after the install, and installing is the step the exclusion avoids. The card states the count and this basis, and the owner can move any of them to the `bootstrap` list, where the live read decides.
- `publish_scope_hint` is null when the legacy connect recorded nothing. Those accounts stay in `bootstrap`: the live read decides.
- Every `reconnect_*` value belongs in the reconnect report of section 3.4. `reconnect_linked_page_unavailable` is the case the bootstrap itself reports as `linked_page_unavailable` (the same-owner Facebook Page row is missing, inactive or needs re-authentication). **An account whose linked Facebook Page is missing or unusable (`NOT page_row_usable`, or `page_id IS NULL` for a `page_linked` account) MUST be classified as `reconnect_linked_page_unavailable` whether `attaches_shared_grant` is `true` or `false`** (note: `scripts/ops/instagram-capability-backfill-inventory.sql` on `main` still gates that branch on `NOT attaches_shared_grant`, so until that script is updated in a separate ops/code PR, the operator MUST reclassify any row with `page_row_usable = false` or `login_kind = 'page_linked' AND NOT page_id_known` into `reconnect_linked_page_unavailable` regardless of `attaches_shared_grant` and never place it on a bootstrap allowlist). `reconnect_page_token_only` is the case it reports as `stored_user_credential_missing`.
- **Eligibility is not dispatchability.** This query says whether an account is a sensible candidate. Whether the worker will pick it in a given run is a separate question, answered by the preflight of section 3.8 immediately before that run. `dispatch_analytics_legacy_bootstrap` picks an account with no job; a job in `pending`, `verifying`, `permission_pending` or `retry`; and a terminal job whose fence, capability generation or connection version has moved since its capture. It also requires `retry_at` to have passed, no live lease, and fewer attempts in the last 24 hours than the policy allows (`20261114190000:7-49`). So a `reconnect_bootstrap_already_refused` account can become dispatchable again after its inputs change, and a `bootstrap` account can be skipped because of `retry_at` or the attempt budget. The preflight decides; this plan does not edit job rows by hand.
- `publish_scope_hint` and every token column are reduced to booleans. No stored scope list or metadata value is returned.
- **Accounts the revert cannot undo** (section 3.5), listed separately on the card: `has_binding = true` (a pre-existing binding is replaced), `capability_state = 'not_authoritative'` (a pre-existing capability row is updated in place, `20261114160000:479-488`), and `attaches_shared_grant = true` (the account joins an existing credential that other accounts use).
- `predicted_outcome` is a forecast. The bootstrap makes the real decision from live Graph reads, and an account forecast as `bootstrap` can still end in a refusal.

## 3. Backfill mechanism

The mechanism is the existing `analytics-legacy-bootstrap` worker, unchanged. The order is the one the owner fixed: snapshot, dry-run inventory, one canary, then at most 5 per run. The debate round added the probe, the revert rehearsal and the handling of the curemedkw accounts.

| Step | Section | Touches production? |
|---|---|---|
| On-server snapshot | 3.1 | Reads only; runs on the server, so it is requested from Waleed first |
| Dry-run inventory and preconditions | 3.2 | Reads only |
| `account_type` probe | 3.3 | One read-only Graph request. It changes no application data, but it enqueues a credential-bearing request in pg_net; authorised by Waleed first |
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
   - **Pin a commit.** Record the `origin/main` commit SHA that the checks below are made against. Every later comparison uses that SHA, not a moving branch.
   - The functions volume matches that commit by SHA256 (`docs/runbooks/deploy-edge-function.md`) for every path the backfill executes: `analytics-legacy-bootstrap/` (install), `background-jobs-worker/` (the Story path the canary exercises), `refresh-tokens/` (the supervised refresh, which that runbook records as having drifted on the server before) and the `_shared/` modules they import. `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` are set for the functions container.
   - **Deploy pause.** The `Edge Functions Sync (POSTORA)` schedule deploys `origin/main` every two minutes (`docs/runbooks/deploy-edge-function.md:13`). It mirrors the whole functions tree and restarts the shared functions container on any content change (`scripts/deploy/postora-edge-deploy.sh:108, 227`), so a merge that touches an unrelated function can restart the container in the middle of a drain or a refresh. A freeze limited to the backfill's paths does not prevent that. For each operating window (the canary, each fleet run with its refreshes), the operator uses the documented pause: create `/etc/dokploy/postora-edge-deploy.paused` and remove it when the window ends (`docs/runbooks/deploy-edge-function.md:39-53`). The pause is a server action, is announced because it holds back everyone's merges, is kept short, and is listed on the card. The hash comparison is made after the pause is in place, before the canary, before each fleet run and before each batch of refreshes; a difference stops the run.
   - **The pause marker is created and removed under the scheduler's own lock.** The scheduler takes `flock` on `/tmp/postora-deploy.lock` (`scripts/deploy/postora-edge-deploy.sh:33, 148-152`) and only after it holds that lock does it test for the pause marker (`:158-162`). Confirming that no sync is in flight and then writing the marker are two separate steps, and a sync can start in between, so the marker is created while that same lock is held: the operator opens the lock file in the scheduler's own environment (the Dokploy container), takes the lock, checks whether `/etc/dokploy/postora-edge-deploy.paused` already exists, and only if it does not exist writes a backfill-owned marker stamp (for example `owner=ig-capability-backfill window=<window-id> created_at=<utc>`, which is safe because `postora-edge-deploy.sh:158` checks only `[ -f "$PAUSE_MARKER" ]`), records that stamp and the marker's inode in the run notes, and releases the lock. A sync that is already running holds the lock, so the operator waits for it and then takes the lock before writing the marker; a sync that starts afterwards finds the marker and exits without touching the volume. A marker written from a different filesystem is a different lock and does not make the pause atomic, and in that case the operator does not run the window. **Before removing any pause marker that the backfill itself created**, the operator MUST again acquire the scheduler lock (`flock` on `/tmp/postora-deploy.lock` in the Dokploy container) and verify under that lock that `/etc/dokploy/postora-edge-deploy.paused` is still the backfill's own marker (matching the recorded stamp and inode) before deleting it; if another owner replaced or modified the marker, the operator does NOT delete it, releases the lock, and coordinates with that owner.
   - **Borrowed deploy pause (a marker that already exists is not this plan's to remove).** If `/etc/dokploy/postora-edge-deploy.paused` is already there when a window opens (discovered before or under the scheduler lock), it belongs to another owner or process ("borrowed pause"). The operator MUST NOT overwrite or delete it. Before the run proceeds, that marker's owner MUST explicitly agree to hold the marker in place through backfill/window close, and the operator records the owner and that commitment on the owner card (and in run notes). If the existing owner cannot agree to hold the marker through close, the run MUST NOT proceed until that owner finishes and removes their marker so the backfill can create its own marker under the scheduler lock. Only a marker this plan created—and verified under the scheduler lock as still belonging to the backfill—is removed when its window ends.
   - The five migrations that define the bootstrap are recorded in `supabase_migrations.schema_migrations`: `20261114160000_analytics_legacy_bootstrap`, `20261114160100_analytics_legacy_bootstrap_cron`, `20261114160200_analytics_bootstrap_authority_readers`, `20261114190000_analytics_direct_identity_recovery` and `20261115100000_facebook_analytics_all`. Check the name as well as the version: `20261114160000` is shared with `ai_agent_auth_tools`.
   - The live bodies of `dispatch_analytics_legacy_bootstrap`, `begin_analytics_legacy_bootstrap`, `commit_analytics_legacy_bootstrap` and `complete_analytics_legacy_bootstrap` equal the ones `origin/main` produces. Compare `md5(pg_get_functiondef(oid))` on production with the same expression on a harness database built from `origin/main`. A difference means production runs something this plan did not read.
3. **Nothing is running, and nothing can start by itself.**
   - `cron.job.active` is `false` for `analytics-legacy-bootstrap-drain`. This is a hard precondition, and it stays inactive for the whole backfill. An active cron would dispatch on its own schedule and break the isolation of section 3.7.
   - `analytics_legacy_bootstrap_run.lease_until` and every `analytics_legacy_bootstrap_jobs.lease_until` are null or in the past.
   - Record the current values of `analytics_legacy_bootstrap_enabled` and `analytics_legacy_bootstrap_policy` as the **baseline**. The baseline master switch must be `false`. If it is `true`, another rollout is using the worker: stop and put that on the card instead of proceeding. List the ids the allowlist holds today with their platform, job state and reason. Any Facebook Page id or Instagram id on it that nobody approved for this backfill is named on the card; none of them will be dispatched (section 3.7).
   - **pg_net preflight.** The probe, the per-account Business check, the worker invocation and the supervised refresh are sent with pg_net from inside the database. pg_net stores each request, headers included, in its queue until its background worker sends it. Before using it: record the installed pg_net version; confirm that `anon`, `authenticated` and `service_role` cannot read the `net` schema's queue and response tables; and confirm that statement logging would not capture a header (the statements below never contain a token or the secret as text; they read them from a column or from `get_cron_secret()` inside the statement). The cron secret already travels this way every time an existing cron job fires. A Page token in that queue is new, which is why the probe is authorised separately (section 3.3). The installed version's delivery and timeout behaviour is not established by this plan, so no request in this plan is treated as cancelled or finished on the strength of a transport result alone; section 3.7, item 5 states the rule.
4. **Page-linked Story history.** Among accounts that already have an eligible row: has a Page-linked one ever reached `instagram_story_jobs.phase = 'published'`? One such job proves the Story path works for Page-linked accounts. **If none exists, this item is inconclusive, not a pass.** In both cases the probe of section 3.3 still runs.
5. **Analytics collection settings.** Read `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy` and put their values on the card. A backfilled account stops being refused at owner-analytics enqueue (section 3.10), so the owner must see whether collection would then admit it.
6. **Connect branch.** Read `credential_facebook_user_mode` and `credential_facebook_user_protected_pilot_user_ids` (needed for sections 3.9 and 7.3).
7. **Choose the canary** (section 3.7) and a low-activity window (section 3.8), and prepare the reconnect report (section 3.4).

The bootstrap itself has no dry-run mode, and even `begin_analytics_legacy_bootstrap` writes a job row and audit rows. The inventory query stands in for it: it applies the same predicates `begin_` uses to choose a token candidate and writes nothing. The canary is the first live proof.

### 3.3 Step 3: the `account_type` probe (read-only, before the owner card)

Section 7.2 explains why a capability row may not be enough for a Page-linked Story. The probe settles that before anything is written.

- **Account:** one Page-linked Instagram account that is owner-controlled and **already has an eligible capability row**. If no such account exists, the probe cannot be run as specified; stop and ask the owner which account to use.
- **Request:** exactly one `GET https://graph.facebook.com/v21.0/<ig-user-id>?fields=account_type`, with that account's stored operational token (the Page token) in the `Authorization` header. This is the request `load` makes (`instagramStoryDeps.ts:134`).
- **How:** from inside the database, so the token never appears on a command line or in a shell history. One statement selects the token and passes it straight to `net.http_get`. The operator then reads only four things from pg_net's response row, each computed inside the database: the HTTP status, the value of `account_type` if the body has one, the numeric `error.code` if the body has one, and one boolean, whether the error message names `account_type` as a field that does not exist on the node. The raw body and the raw message are not copied anywhere.
- **What it writes.** The Graph request reads and changes nothing at Meta, and no application table is written. It is not free of local writes: `net.http_get` cannot run in a read-only transaction, and it places the request, with the Page token in its `Authorization` header, in pg_net's queue until the request is sent, then stores the response. The preflight of section 3.2 covers who can read those tables. Waleed authorises the probe with that stated, before it is run. It is the one credential-bearing action before the owner card; the first write to application data is still the canary.

The result goes on the owner card. Only the exact value `BUSINESS` lets the plan continue, which is the rule the runtime applies (`instagramStoryDeps.ts:140`):

| Result | Meaning | Next |
|---|---|---|
| HTTP 200 with `account_type` exactly `"BUSINESS"` | The Story path can work for Page-linked accounts | Continue |
| HTTP 200 with a type Meta names as not Business | That account is not a Business account. Nothing is learned about the field | Repeat once on another owner-controlled eligible account, with Waleed's agreement |
| HTTP 200 without the field, or an error that names `account_type` as a nonexistent field (the boolean above is true) | Meta does not serve the field on this host. A capability row cannot make a Page-linked Story work | **Stop. No backfill.** Fix the Story path first (separate plan), then return to this one |
| Error code 100 without that diagnostic | **Inconclusive.** Code 100 is Graph's general invalid-parameter code and also covers a bad object id or a malformed request | Stop writes. Check the request and the account, then repeat with Waleed's agreement |
| HTTP 200 with a value the runtime does not recognise | **Inconclusive.** The runtime treats it as unknown, not as a refusal (`instagramStoryDeps.ts:144-146`) | Stop writes. Report the value on the card; the owner decides |
| Token invalid (code 190), rate limit (HTTP 429 or codes 4, 17, 32, 613), a transport failure or any other error | **Inconclusive.** It says nothing about the field | Stop writes. Repeat later, or on another eligible account, with Waleed's agreement. Do not open a Story-path fix on this result |

### 3.4 The reconnect report

Accounts that are not backfilled are reported, and nothing is written for them. No scope is ever marked authoritative for these accounts.

| Class (`predicted_outcome`, or the bootstrap's own result) | What happens |
|---|---|
| `reconnect_direct_login` (bootstrap: `direct_verification_unsupported`) | Customer reconnects the Instagram account |
| `reconnect_page_token_only` (bootstrap: `stored_user_credential_missing`) | Customer reconnects the Instagram account |
| `reconnect_linked_page_unavailable` (bootstrap: `linked_page_unavailable`; `linked_page_missing` when the account has no Page id at all; applies whenever the linked Page is missing or unusable **whether `attaches_shared_grant` is `true` or `false`**) | Customer reconnects the Facebook Page and the Instagram account |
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

- `scripts/ops/revert-instagram-capability-bootstrap.sql` (new). Inputs: one `social_account_id`, the **owner-approved install receipt id** of the install that is to be undone, which the run recorded on the owner card (section 3.6), and the start time of the run that committed the settings (section 3.7, item 3). The two inputs answer two different questions and neither replaces the other. The receipt id says **which** install this is: a run start time does not, because a second install of the same account produces the same timestamps and the same capability generation. The run start time says **whether a row pre-dated the run**, because the install writes its rows with the transaction timestamp of the commit (`created_at` defaults to `now()` on the credential table, `20261026140000_facebook_user_credential_bindings.sql:307`, on the binding table, `:407`, and on the capability table, `20261026120000_instagram_capability_prerequisites.sql:142`), and that is not the same clock reading as the receipt's `installed_at`, which is a `clock_timestamp()` taken when the receipt row is inserted (`20261114160000:41`), which is after the transaction started. A row the install created therefore carries an earlier `created_at` than the receipt's `installed_at`, so the receipt's `installed_at` is not usable as that anchor and the run start time is. In one transaction it:
  1. **Takes the lifecycle locks first**, with `meta_account_refresh_lock_scope` for the account, its bound set and its credential, the same order the bootstrap and the refresh use (`20261114190000:99`). Every guard below is evaluated after the locks are held, so a refresh cannot slip between the checks and the deletes; a refresh that is already running makes the script wait and then refuse.
  2. **Proves the rows are this install's, by receipt id.** The receipt named in the input exists, and its `social_account_id` and `user_id` are the account's. The binding's `bootstrap_receipt_id` is exactly that receipt id and the credential's `bootstrap_receipt_id` is exactly that receipt id (both columns are `20261114160000:355-356`), the binding has `evidence_source = 'verified_legacy_bootstrap'`, the credential has `provenance_source = 'verified_legacy_bootstrap'` and is bound to no other account, and the capability row has `generation_reason = 'verified_legacy_bootstrap'` with a `credential_generation` equal to the receipt's `capability_generation` (the receipt records that generation at `20261114160000:490-493`). Every one of those must match the named receipt. A mismatch refuses the script and changes nothing.
  3. **Proves nothing predates the run.** The capability row, the binding and the credential each have `created_at` at or after the run start. A row that existed before the run was updated in place by the install (the capability upsert of `commit_analytics_legacy_bootstrap`, `20261114160000:479-488`), and the script cannot restore its earlier content, so it **refuses** instead of deleting it.
  4. **Proves no protected refresh has happened.** A Page-linked protected refresh does not change the credential: it rewrites the account's operational token, sets `token_expires_at` to NULL and advances the capability generation with reason `credential_refreshed` (`write_meta_page_reconciliation_success`, `20261028110000:662-682`). The generation and reason checks of item 2 therefore fail after a refresh, and the script refuses.
  5. **Records the discarded attempt budget before it deletes the job.** The job's `attempt_times` array is the rolling budget that dispatch counts (`20261114190000:27-28`) and that `begin_` prunes to the last 24 hours (`20261114190000:138-140, 158`). The script reads the timestamps inside that window, writes the latest of them and the moment that last one ages out (the latest timestamp plus 24 hours) into the operator's run notes, and writes an audit row with the event `revert` whose reason carries that moment (`public.analytics_bootstrap_audit` takes a free-text reason, `20261114160000:143-146`; the function is `SECURITY INVOKER`, so the script runs as the same role that deletes the credential rows, which is the privilege the audit insert needs). It refuses when it cannot read the array. The account is excluded from every allowlist until that moment; section 3.8 states the rule and section 4.6 verifies it.
  6. Deletes, in foreign-key order, the binding, the credential, the capability row and **the job**. The job is deleted whether or not it existed before the run: the install updates an existing job in place (`20261114160000:514, 580-584`), its earlier content cannot be restored, and leaving it would keep a terminal `installed = true` job that the dispatcher skips, so the account could never be bootstrapped again. With no job, the dispatcher treats the account as never attempted (`j.id IS NULL`, `20261114190000:27-29`). What is lost is the job's attempt counters, which item 5 records before they are lost; the audit rows keep the history. The connection fence is deleted only when it was created at or after the run start; a fence that existed before is left as it is, because it is a monotonic counter and an advanced value is safe. The receipt and the audit rows are always kept as the record of what happened.
- `supabase/tests/instagram_capability_bootstrap_revert.sql` (new), registered in `scripts/db-harness.sh`. On the harness it installs an account through the real `begin_`, `commit_` and `complete_` RPCs, runs the revert script with the install receipt id, and asserts: the account is back to "no binding, no capability row"; `read_instagram_account_capability` reports `capability_present = false`; the legacy `social_accounts` row is byte-for-byte unchanged; the provenance and linkage triggers on the credential tables did not block the deletes; a second bootstrap of the same account succeeds afterwards. Negative controls, each asserting that the script refuses and changes nothing: an account installed through OAuth; an account whose credential is shared; **an account that had a non-authoritative capability row before the install**; an account that had a binding before the install; an account whose generation moved after the install through the real reconciliation writer; and **a concurrent refresh** (a second session holding the lifecycle lock commits a refresh while the script waits). A pre-existing fence survives a successful revert unchanged. **A pre-existing `pending` job** is installed to a terminal state, reverted, and the test then calls the real `dispatch_analytics_legacy_bootstrap` and asserts that it returns the account again.
- **The receipt binding is rehearsed.** The test installs an account, reverts it with the receipt id of that install, bootstraps it a second time, and then replays the first revert with the first receipt id. The replay must refuse and change nothing: the second install wrote its own receipt id into the binding and the credential, so item 2 fails even though the capability generation is the same value in both installs. Without this rehearsal the script would delete the second install and its job, which is the exact sequence the first round of this plan already exercises.
- **The discarded attempt budget is rehearsed.** The test installs a job whose `attempt_times` carries a timestamp inside the last 24 hours, reverts it, and asserts that the run notes and the audit row carry the ageing-out moment, and that the account is not admitted to a new allowlist before that moment.

**Point of no return.** The revert is supported only until the first protected refresh of an installed account. After it the script refuses, and the only way back to a legacy account is a reconnect.

**That window is not fully under the operator's control.** The binding puts the account on the protected refresh path the moment the install commits (section 3.10). The inactive cron of section 3.2 is the bootstrap's, not the hourly token sweep, which keeps running and can refresh the account whenever its token is inside the refresh window; an administrator can also press refresh. So the plan does three things: the canary is an account whose `token_expires_at` is outside the sweep's refresh window for the whole canary (section 3.7); nobody triggers a manual refresh for the run's accounts until the supervised step; and the script's locks and guards make a revert that lost the race refuse cleanly instead of deleting a refreshed account. If a refresh does happen first, the account is simply past the point of no return earlier than planned, and that is reported.

Limits of the revert, stated on the card with the accounts they apply to (the inventory names them, section 2):

- An account that already had a binding before the install cannot be reverted: the install replaces that binding and may delete its old credential (`20261114160000:510-511`), and the snapshot holds no tokens to restore it from.
- An account that already had a capability row before the install (the `not_authoritative` class) cannot be reverted: the row is updated in place.
- An account that attaches to an existing protected grant cannot be reverted: its credential is shared.
- The revert does not restore the allowlist; that is the settings restore of section 4.5.

### 3.6 The owner card (required before the first production write)

Nothing in section 3.7 or later runs before Waleed answers a card that states:

- the inventory counts per class: how many accounts will be backfilled, how many reconnect, and how many are "will not gain Stories". For that last class the card asks two separate questions: whether a stored, possibly stale scope hint should keep them out of the Story backfill (the alternative is to move them to the `bootstrap` list, where the live read decides), and whether he wants them installed for analytics (noting that analytics-only approval waives only the `instagram_content_publish` scope requirement and does **not** waive the `account_type = 'BUSINESS'` requirement before supervised refresh);
- the result of the `account_type` probe, and whether item 4 of section 3.2 was conclusive;
- the canary account with its `token_expires_at`, the explicit **canary rollback-window close deadline** (strictly before the earliest scheduled `refresh-tokens` sweep that can refresh/rotate the canary), and **every publication the canary makes on it: one real, public Reel, its Story, and a second ordinary post after the supervised refresh.** If the canary is a customer account, the customer's agreement must cover all three;
- the exact settings statements of section 3.7, and the baseline values;
- any unapproved id found on the current allowlist;
- the values of `collection_instagram_insights_enabled` and `collection_instagram_rollout_policy`;
- the accounts that cannot be reverted, by reason (pre-existing binding, pre-existing capability row, shared grant), and the point of no return, including that a scheduled refresh can reach it earlier than planned;
- that a revert names the **owner-approved install receipt id** of the install it undoes, and that the receipt id is recorded for every install of the run (section 3.7, item 5);
- for every account that attaches to an existing protected grant, the other accounts bound to that grant, and confirmation that any grant with `token_expires_at IS NULL` is excluded from the manual-coverage exception until reconnected/verified with a known expiry (section 3.10);
- the deploy pause for each operating window (section 3.2), which holds back every merge while it is in place, the owner of any borrowed pause marker that already exists **and that owner's explicit agreement to hold it in place through backfill/window close**, and the requirement to verify marker ownership under the scheduler lock before removing a backfill-created marker;
- that the fleet is blocked on the refresh decision of section 3.10, which is asked on a separate fleet card after the canary;
- that the in-database calls place the cron secret, and for the probe a Page token, in pg_net's queue until they are sent;
- that the curemedkw accounts go last, in their own run, with a second, shorter card before it (section 3.9).

### 3.7 Step 5: one canary account

1. **Canary choice.** A Page-linked account from the `bootstrap` list that is owner-controlled and revertible: `has_binding = false`, no capability row at all (`capability_state = 'missing'`), and `attaches_shared_grant = false`. Its `token_expires_at` is non-null, is recorded on the card, and is more than 8 days away: the hourly sweep (`refresh-social-tokens-hourly`, `0 * * * *`) refreshes an Instagram account only inside the 7 days before expiry (`_shared/tokenExpiryConstants.ts:83-84, 143-152`), so the sweep cannot reach it before step 9 and close the revert window. If no candidate satisfies this, choose another or have the owner explicitly approve on the card a shorter-expiry canary run immediately after a top-of-the-hour sweep whose rollback window MUST still be verified and closed before the next scheduled sweep tick. It has no scheduled post in the next two hours. It is never a curemedkw account. If the affected set holds no such owner-controlled account, stop and ask the owner; a customer account is a canary only with his decision and the customer's agreement to all three publications.
   - **Canary rollback window close requirement.** The canary's rollback (revert) window MUST be verified and explicitly closed **before the scheduled `refresh-tokens` sweep can refresh or rotate the canary account's token** (strictly before `token_expires_at - 7 days`, and before the next `0 * * * *` sweep tick if the >8-day buffer was waived on the card). Within that window, the operator closes the rollback window by either: (a) confirming the Story `published`, confirming `credential_generation` has not moved (`generation_reason = 'verified_legacy_bootstrap'`), and running the supervised force refresh (item 9) and second ordinary post (item 10) to pass the point of no return intentionally; or (b) reverting the canary via `scripts/ops/revert-instagram-capability-bootstrap.sql` (under its owner card, naming the install receipt id) before the sweep can touch it. An un-refreshed canary is never left open across a scheduled sweep boundary that could rotate its token.
2. **Preflight before any setting changes (read-only).** Run the dispatch preflight of section 3.8 for the canary id against the policy about to be written. It includes the worker's global state: `analytics_legacy_bootstrap_run.lease_until` is null or past and `pause_until` is null or past. If the canary is not dispatchable now, or the worker is paused, nothing is changed and the canary waits.
3. **Isolation, with guarded updates.** Record the run start time. In one transaction, locking both `app_settings` rows:
   - update `analytics_legacy_bootstrap_policy` to `account_ids` = **exactly `[canary id]`** and `max_accounts_per_run` = 1, **only where the stored value still equals the baseline** recorded in section 3.2; update `analytics_legacy_bootstrap_enabled` to `true` only where it is still `false`. If either update matches no row, someone else changed the settings: roll back and stop. The ids that were on the list are parked, not lost. Dispatch requires allowlist membership, so no other account, and no unapproved Facebook Page, can be picked.
   - Before committing, confirm that none of the parked ids has a job in `verifying` or `permission_pending`; parking such a job would strand it mid-install. If one does, roll back and report.
   - **Cleanup path.** From this commit on, every exit goes through the shutdown of step 5, including a failed enqueue, an operator error and a decision to stop. The worker is never left enabled with a temporary allowlist.
4. **Invoke once, from inside the database, and keep the request id.** The invocation is the cron job's own command (`20261114160100:9-11`): `net.http_post` to the function URL with the header built from `public.get_cron_secret()` and the body `{"action":"drain"}`. The secret is never typed, echoed or placed on a command line. `net.http_post` returns a request id; record it.
5. **Wait for the drain, then shut down, then reconcile against the database.** The response is a report, not a transaction receipt: the worker commits account by account, can stop early, and can answer `503` after a commit. The order matters, because the worker's own gates read the settings this run wrote: `dispatch_analytics_legacy_bootstrap` returns `disabled` when the policy is null (`20261114190000:15-17`), and `begin_analytics_legacy_bootstrap` refuses with `not_authorized` when the account is not on the allowlist (`20261114190000:61-66`). A shutdown that runs before the request has been delivered therefore cancels the drain instead of ending it, and a canary or a fleet run would make no progress on a healthy worker. So:
   - **Normal path (clock offset and enqueue-to-response deadline).** Leave the run's policy enabled and wait for the drain's response for the recorded request id. **Clock offset:** the operator's wait begins at **enqueue** (when `net.http_post` commits), whereas the handler's 40 s budget (`supabase/functions/analytics-legacy-bootstrap/handler.ts:29`, `supabase/functions/analytics-legacy-bootstrap/worker.ts:134`) begins only when the handler actually starts executing after `pg_net` dequeues and delivers the request. Define an end-to-end **enqueue-to-response deadline of 75 s** from enqueue: this covers up to **30 s** of `pg_net` queue/delivery delay plus the full **45 s** transport timeout (`timeout_milliseconds := 45000` in `supabase/migrations/20261114160100_analytics_legacy_bootstrap_cron.sql:11`), which bounds the handler's 40 s execution budget from start of execution. Only when the response arrives (or after the 75 s enqueue-to-response deadline elapses and enters the aborted path) do you shut down and reconcile. A response arriving is the signal that the worker read the settings this run wrote.
   - **Aborted path.** On a cancellation, a failed enqueue or exceeding the 75 s enqueue-to-response deadline without a response row, shut down immediately, exactly as the guarded shutdown below describes, and keep the no-reenable gate in place until the earlier request is resolved. The request is not reissued, and the worker is never left enabled with a temporary allowlist.
   - **Guarded shutdown.** In one transaction, locking both rows: set `analytics_legacy_bootstrap_enabled` to `false` only where the switch is `true` **and** the stored policy is exactly the value this run wrote. If the policy is not ours, another rollout has taken the worker: do not disable it, do not restore anything, and escalate to the owner.
   - **Prove the request has finished, and read a transport failure as unknown delivery.** A pg_net timeout proves that the client stopped waiting; it does not prove that the gateway discarded the request or that the Edge handler finished, and a request that has not reached dispatch yet holds no lease at all. The request has finished only when the handler itself says so: a response row for the recorded request id exists in pg_net and carries a response the handler itself wrote: a 2xx with the handler's JSON body, or the handler's own error body, such as the 503 with `{"error":"audit_or_store_unavailable"}` (`supabase/functions/analytics-legacy-bootstrap/handler.ts:56`). A handler-authored error proves only that the request ended. Whether its writes committed is a separate reconciliation question (section 3.8). A functions-log line counts only where a documented correlation ties that log line uniquely to the recorded pg_net request id. Today the invocation does not send the request id and the handlers do not log it (`20261114160100_analytics_legacy_bootstrap_cron.sql:10`, `refresh-tokens/index.ts:1205`), so until such a mapping is verified before the canary, logs cannot clear the gate. Nothing else counts as completion. A job that moved or an audit row for the run proves only that the drain reached the database, not that it exited: the worker processes its dispatched accounts in sequence (`supabase/functions/analytics-legacy-bootstrap/worker.ts:140`), so the first account's writes can appear while later accounts are still running. Those writes are used to reconcile outcomes (section 3.8), never to clear a gate. A gateway-generated status (a 502, 503 or 504 without the handler's body) does not show that the handler stopped and is unknown delivery. A response row that carries only an error or a timeout is **unknown delivery**, not completion, and so is a transport error or a timeout with no response row at all. In that case the worker stays disabled, no new request is issued, and nothing is re-enabled until server-side completion or cancellation is established for that request id. Expired leases alone are not enough, because a request that is still queued holds no lease yet.
   - **No further invocation, and no re-enabling, until the previous request is known to have finished.** If that cannot be established, stop. While the switch is `false` a late drain dispatches nothing (`dispatch_` returns `disabled`, `20261114190000:15-17`), so this gate is what keeps a late request from dispatching under a later policy.
   - Then wait for the leases to expire (45 s for the run, 40 s per job).
   - For the canary id, read its job (`state`, `reason_code`, `installed`), its receipt, its binding and its capability row, and classify it with the table of section 3.8. **Record the install receipt id** of that receipt. It is the receipt that any revert of this install must name (section 3.5), it goes on the card, and it is what distinguishes this install from a later one for the same account.
   - **Isolation, judged by bootstrap provenance.** Look for writes the bootstrap made outside the run: a receipt with `installed_at` at or after the run start, a job whose `updated_at` moved, or an audit row for an account, where the account is not the canary. Any of those is an isolation failure and stops the plan. A capability or binding change on another account that carries no such receipt, job or audit row is ordinary production traffic (a reconnect, a scheduled refresh): note it and look at it separately, but it is not an isolation failure.
   - Then read the response: `status` is `dispatched` and `accounts` lists exactly one entry whose `account_id` is the canary. `busy_or_paused` with no row changed is a deferred dispatch, not a failure: repeat later. A missing or lost response is an unknown outcome and is resolved by the database rows above, never by invoking again blindly. An unexpected id is an isolation failure.
6. **Check the row.** `permission_read_state = 'ok'`, non-null `scopes_read_at`, `instagram_content_publish` in `granted_scopes`, `login_kind = 'page_linked'`, `generation_reason = 'verified_legacy_bootstrap'`. If the job is `permission_pending` (the permission read failed), run the worker again after its `retry_at`, with the same isolation, before going further. If the read succeeded without the publish scope, the canary cannot prove the Story path: revert it and choose another.
7. **Publish one real Reel with a Story** on the canary. A Story job starts as `awaiting_reel` and is queued only after the Reel of the same post succeeds (`enqueue_instagram_story_after_reel`, `20261108160000:77-99`), so this is a real public Reel followed by a real public Story. Follow the Story job to `published`. Section 7.2 lists what each failure means.
8. **Check the logs.** Search the functions container log since step 4 for strings shaped like Meta tokens, `access_token=` and `Bearer ` followed by a long value, printing only the match count. The expected count is zero. A non-zero count stops the plan and is reported without the matched text.
9. **Supervised force refresh. This is itself a production write and the planned point of no return for the canary.** First confirm with the generation check of step 6 that no refresh has happened already. For the canary the per-account Business check of section 3.8 is the published Story of step 7: a `published` Story proves this account is a Business account, and a Story that failed as `story_account_not_business` never reaches this step. Then invoke `refresh-tokens` from inside the database, the same way as step 4, with the body `{"accountId":"<canary id>","force":true}` (single-account mode, `supabase/functions/refresh-tokens/index.ts:1158-1200`, which reaches `runProtectedRefresh` first). What it does and whom it touches: for a Page-linked account the protected path is the Page reconciliation. It captures the shared User grant with exactly one explicit target, leaves that grant unchanged, and writes only the selected account's operational token (`supabase/functions/refresh-tokens/protectedPageReconciliation.ts:500-508`, `protectedMetaRefresh.ts:15-22`, `20261028110000:662-668`). Other accounts bound to the same grant are not written. The 24-hour minimum age of the direct path does not apply to this branch, and `force` bypasses the cooldown (`supabase/functions/refresh-tokens/protectedPageReconciliation.ts:487-489`).
   - **The request id of the force refresh is recorded, with the account.** The invocation goes through pg_net like the drain, so it returns a request id. That id goes into the operator's run notes next to the account id.
   - **An unresolved force refresh blocks revert, retry and progression.** A refresh whose response was lost may still be queued, and a queued request that starts after a revert would write to the account. The force endpoint reaches the protected path first, but when the account is not in protected mode it returns nothing and the endpoint falls through to the legacy refresh (`supabase/functions/refresh-tokens/index.ts:986-988`, then `:1212` and `:1215`), which does write. The capability generation does not close this: an unchanged generation cannot tell an unsuccessful refresh from a request that has not started yet. The generation check verifies a commit, never the end of a request. So the account's revert, its retry and the run's progression are blocked until the recorded request id is known to have finished, by the same handler-side evidence as the drain: a pg_net response row for that id that carries a response the endpoint itself wrote (its success body or its own error body), or a functions-log line tied to that request id by the same documented correlation as the drain. The current completion log names the account, not the invocation, so another refresh of the same account could be mistaken for it. The refresh's own writes do not count, because the endpoint marks the attempt before it refreshes (`supabase/functions/refresh-tokens/index.ts:1212`, then `:1215`); they reconcile the outcome only. A gateway-generated status is unknown delivery. A response row that carries only an error or a timeout is unknown delivery, and so is a transport error with no response row, so the account stays blocked in that case too. Until then the account stays as it is and the operator reports it.
   Read the result:

   | Result `status` | Meaning | Next |
   |---|---|---|
   | `refreshed` | Committed. Past the point of no return | Verify as below |
   | `skipped` or `cooldown`, with a transient `error_code`: `refresh_cooldown`, `page_budget_exhausted`, `page_capture_expired` | Deferred. Nothing was written. Not a failure and not a reason to reconnect | Invoke again later; the account is still revertible |
   | `skipped` with `error_code` `page_user_grant_expired` | The bound Facebook User grant has passed its known expiry (`supabase/functions/refresh-tokens/protectedPageReconciliation.ts:455-468`). Waiting will not help | Do not retry. Confirm the bound credential's `token_expires_at`, then revert the account if it is still revertible, or take the recovery path of section 3.9, item 5 |
   | `skipped` with any other `error_code` (for example `page_user_material_missing`, `page_binding_missing`, `page_authority_unknown`) | The protected authority is not usable as stored | Stop and report; do not retry blindly |
   | `error` | Indeterminate: the outcome is unknown | Read the capability generation and reason to learn whether it committed; that proves a commit and nothing else. Keep the account blocked until the recorded request id is known to have finished, then do not repeat blindly |
   | `failed` | A committed failure that did not latch re-authentication | Stop and report |
   | `needs_reauth` | The account is latched | Stop; recovery path of section 3.9, item 5 |

   A committed refresh is verified by: `needs_reauth = false`; `failure_count` and `last_refresh_error` cleared; the capability generation one higher than the install receipt's, with `generation_reason = 'credential_refreshed'`; and `permission_read_state` still `ok` with the publish scope. **`social_accounts.token_expires_at` is NULL after a successful reconciliation** (the writer stores an explicit unknown expiry), so a later expiry is not a success criterion. The grant's own expiry is read from the bound `facebook_user_credentials.token_expires_at`.
10. **Publish a second ordinary post** (not a Story) on the canary after the refresh, to prove ordinary publishing still works on the protected path. This is the third publication named on the card.
11. Stop if any of 5 to 10 fails. In every case, verify and close the canary's rollback window (either via step 9's supervised refresh after passing checks, or via revert under section 3.5) **before the scheduled `refresh-tokens` sweep can refresh/rotate the canary account's token**, close the canary with the close transaction of section 3.8, and report (recording the rollback-window closure timestamp and outcome). Before a refresh has committed, the canary can be reverted (section 3.5), naming the install receipt id that step 5 recorded.

### 3.8 Step 6: the fleet, at most 5 per run

- **Blocked until the owner lifts the refresh blocker of section 3.10.** The canary may run; the fleet and the curemedkw run may not, until then.
- **Expiry buffer, as for the canary.** An account goes into a fleet run only if its `token_expires_at` is more than 8 days away, so the hourly sweep cannot refresh it (and close its revert window) while its permission read is still pending or its Story readiness is unknown. An account inside that window is held back, or installed only with the owner's explicit acceptance on the card that it may become irreversible before its readiness is known. Every installed account must reach a verified terminal outcome (Story-ready and refreshed, analytics-only approved with `BUSINESS` confirmed and refreshed, or reverted/escalated) before its resolution deadline: **the earlier of `T + 14 days` from install and `token_expires_at - 8 days`** (when `token_expires_at` is known); both dates are recorded per account at install.
- **Cutoff action for every unresolved install at the cutoff.** The resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`) applies to **every unresolved install** (`installed = true` without a verified terminal outcome), **regardless of its `analytics_legacy_bootstrap_jobs.state`** (`permission_pending`, `ready`, `permissions_missing`, `needs_reconnect`, `blocked`, or any other job state — never limited to `permission_pending`). When any unresolved install reaches that cutoff, the action is fixed in advance:
  1. **Stop the retries.** The account leaves every allowlist. No further run touches it, and the retry budget is not spent on it again.
  2. **Revert it if it is revertible.** The revert of section 3.5 runs under its own card and names the install receipt id of that install. A revert that refuses because a protected refresh already happened means the account is past the point of no return, and the cutoff escalates it to step 3.
  3. **Escalate an account that cannot be reverted.** An account with a pre-existing binding, a pre-existing capability row or a shared grant is named on the card in advance (section 3.5), so this case is known before the install. It goes to the owner as one of exactly two named outcomes: an owner-approved protected reconnect, which is the recovery path of section 3.9, item 5, or an explicit exception that records that the account stays installed, not Story-ready and unrefreshed, with the owner accepting that it has no automatic refresh (section 3.10). The owner chooses on a card; the operator does not pick one on their own.
  4. **Report it.** The account is listed in the final report under the cutoff outcome, with its job state and reason at cutoff, the date it reached the cutoff, what was done about it, and the owner decision where there was one.
- **Window.** Run in a low-activity window: no scheduled posts for the run's users in the next two hours (`posts.scheduled_at`), and outside the minutes around the top of the hour, when the token sweep runs. A publish or refresh that touches an account mid-run makes its job end `stale_capture`, which is harmless but wastes one of three daily attempts.
- **Dispatch preflight (read-only, before any setting is changed for the run).** It mirrors `dispatch_analytics_legacy_bootstrap` as it is in the pinned commit (`20261114190000:7-49`); the runbook copies the predicates from that SQL and does not paraphrase them.
  - *Worker-wide:* `analytics_legacy_bootstrap_run.lease_until` is null or past, and `pause_until` is null or past (`:19`). A future `pause_until` (from a provider throttle or an app mismatch) means no account can be dispatched: the run is postponed and no setting is touched.
  - *Per account, as the SQL has it:* attempts in the last 24 hours are below `max_attempts_per_account_per_day`; `retry_at` is null or past; no job lease is live; and one of: no job; job state in `pending`, `verifying`, `permission_pending`, `retry`; job reason in `stored_user_credential_missing`, `linked_page_missing`, `linked_page_unavailable` **and** its input fence differs from the current one; job reason in `linked_page_missing`, `linked_page_unavailable` **and** its source Page row differs from the one found now; the capability generation is above the job's captured generation; or the connection version is above the job's captured one. A terminal job with any other reason is not made dispatchable by a fence change.
  - *Backfill policy, on top of the SQL:* the id is an active Instagram account from the `bootstrap` list. The SQL itself would also accept a Facebook Page; this plan does not list one.
  - *Discarded attempt budget, on top of the SQL:* the SQL counts attempts on the job row (`20261114190000:27-28`), and a revert deletes that job. An account whose job was deleted therefore has no attempt history in the database, and the retained audit rows do not enforce the limit, so without a rule of its own it would be admitted for another attempt straight after the revert. The operator keeps an exclusion list of every account whose deleted job carried an attempt inside the last 24 hours, together with the moment that attempt ages out, which the revert recorded before it deleted the job (section 3.5, item 5). An id on that list is not put on an allowlist before that moment, whatever the SQL says. The list is read before the settings are written, and an entry leaves it only when its moment has passed.

  Only ids that pass go on the run's allowlist. An id that fails is not a failed run: it waits for its `retry_at` or its attempt budget, or, if its job is terminal and nothing has moved, it goes to the reconnect report. This is what makes the response check below meaningful.
- **Per run:** the order is the canary's (section 3.7, items 2 to 5): preflight, then record the run start time and, with guarded updates in one transaction (the stored policy still equals the baseline; the switch is still `false`), set the allowlist to exactly the run's ids (at most 5, Instagram ids only, never a curemedkw account) with `max_accounts_per_run` 5, the SQL ceiling, and enable the worker; then invoke once from inside the database and keep the request id. Every exit after the settings commit goes through the guarded shutdown. The drain is waited for while the run's policy is still enabled up to the **75 s enqueue-to-response deadline** (covering up to 30 s of `pg_net` queue delay plus the 45 s transport timeout of `20261114160100:11`, recognizing that the handler's 40 s budget starts only when execution begins), and only then is the worker shut down; a cancellation, a failed enqueue or exceeding the 75 s enqueue-to-response deadline shuts the worker down immediately and keeps the no-reenable gate in place until the earlier request is resolved (section 3.7, item 5). The request id of every force refresh in the run is recorded with its account, and an account whose force refresh request is unresolved is blocked from revert, retry and progression (section 3.7, item 9).
- **Reconcile every run against the database.** Shut down with the guarded update on the policy and the switch together, prove the recorded request has finished, and wait for the leases to expire (section 3.7, item 5). The next run's settings are not written before that. Then classify **every id of the run** from its rows, not from the response:

  | Database state of the id | Meaning | Next |
  |---|---|---|
  | No job change since the run start | Not visited (the worker stopped early or ran out of time) | Include in a later run |
  | Job `retry` with `retry_at`, `installed = false` | Transient refusal before install | Later run, after `retry_at` |
  | Job `needs_reconnect` or `blocked`, `installed = false` | Terminal refusal, nothing installed | Reconnect report |
  | `installed = true`, job `permission_pending` | **Installed, permission read not completed (inconclusive capability read).** The account is already protected | Retry after `retry_at` only until the resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`). No refresh yet; if still unresolved at the deadline, follow the inconclusive-read terminal path below |
  | `installed = true`, capability `ok` with the publish scope | Installed, and the publish permission is granted. This is not yet Story readiness | Not eligible for the supervised refresh until the per-account Business check below returns `BUSINESS`. If non-Business or inconclusive, follow the terminal path below |
  | `installed = true`, capability `ok` without the publish scope | Installed, will not gain Stories | No refresh unless the owner approved it for analytics on the card **and** the per-account Business check below returns `BUSINESS`. Otherwise revert if revertible, or report/escalate under the terminal path below |
  | `installed = true`, job `needs_reconnect` (`token_invalid`) or `permissions_missing`, capability still `unknown` or `failed` | **Installed, then the permission read ended in a failure or inconclusive capability state** (`worker.ts:117-119`; `settle_` keeps `installed`). The account is protected and has no authoritative scopes | No refresh. Follow the inconclusive-read terminal path below (revert if revertible under its own card; otherwise owner-approved protected reconnect or documented exception by the resolution deadline). Reported as a separate outcome, "installed, not verified" |
  | `installed = true`, job `blocked` | Installed, then refused for identity or app reasons | No refresh. Stop the fleet; support looks at it before anything else |

  Then check isolation by bootstrap provenance, as in section 3.7, item 5: a receipt, a moved job or an audit row for an account outside the run is an isolation failure; other changes to other accounts are ordinary traffic and are looked at separately. Finally compare with the response: every entry's `account_id` is in the run. Ids of the run that are missing from the response are unknown outcomes resolved by the table above; an id outside the run, or an entry without an id, is an isolation failure that stops the fleet. `busy_or_paused` with no row changed is a deferred dispatch.
- **Stop rule, from the response or from the database.** Stop the fleet if `rate_limited`, `app_mismatch` or `identity_mismatch` appears in the response, **or** as the `reason_code` of any of the run's jobs or audit rows since the run start, **or** if `analytics_legacy_bootstrap_run.pause_until` is now in the future or `app_mismatches` increased. A lost response therefore cannot hide a stop signal. The worker stops its own run on those reasons (`worker.ts:143`), and an app mismatch pauses the worker for a day.
- **The per-account Business check runs before the irreversible refresh (no waiver for analytics-only).** The capability row says the publish permission was granted; it does not say the account may publish a Story. The runtime checks the account itself: it reads `GET <host>/<ig-user-id>?fields=account_type` with the account's operational token, and only the exact value `BUSINESS` makes the account eligible (`supabase/functions/background-jobs-worker/handlers/instagramStoryDeps.ts:134`, `:140`). A type Meta names as not Business (`CREATOR`, `MEDIA_CREATOR`, `PERSONAL`; `NON_BUSINESS_ACCOUNT_TYPES` at `:43`) is a refusal, and a missing or unrecognised value leaves the account unknown (`:144-146`). The probe of section 3.3 establishes that the field is served at all, and the canary's published Story establishes it for the canary's own account; neither establishes it for any other account, so a Creator account can pass the fleet gate above and lose its revert window without gaining Stories. Before each fleet refresh, the operator therefore makes that one read for that account, from inside the database so the token never reaches a command line. **Only an exact `BUSINESS` admits the refresh, for every account, including one the owner approved for analytics-only on the card.** Analytics-only approval waives the `instagram_content_publish` scope requirement only; it does **not** waive the `BUSINESS` account-type requirement, so every refreshed account (including analytics-only) satisfies section 4.6, item 5 with zero contradiction.
- **Terminal outcomes, deadline, and owner-approved recovery/exception paths for confirmed non-Business accounts and inconclusive reads.** Neither a confirmed non-Business account nor an inconclusive read is ever admitted to the irreversible supervised refresh:
  - **(a) Confirmed non-Business account (`CREATOR`, `MEDIA_CREATOR`, `PERSONAL`):** Never refreshed. Resolution deadline is immediate (or no later than `min(T + 14 days, token_expires_at - 8 days)`). If revertible, **revert** via `scripts/ops/revert-instagram-capability-bootstrap.sql` under its own owner card (naming the install receipt id) → terminal outcome **`reverted_non_business`** (customer/support informed that Stories require a Business account). If not revertible (pre-existing binding, pre-existing capability row, shared grant, or already refreshed), escalate on an owner card for one of two explicit terminal choices: (1) **owner-approved recovery (`reconnect_protected_non_business`)** — customer switches to Business if Stories are wanted and reconnects on the protected branch (`credential_facebook_user_protected_pilot_user_ids` + `/profiles`, section 3.9, item 5); or (2) **owner-approved exception (`installed_non_business_exception`)** — documented on the owner card that the account stays installed in protected mode, not Story-ready and unrefreshed (with no automatic refresh until covered).
  - **(b) Inconclusive reads (inconclusive capability/permission reads where `installed = true` and `permission_read_state` remains `unknown` or `failed`, and inconclusive `account_type` reads such as HTTP 200 without `account_type`, unrecognised value, bare code 100 without field-invalidity diagnostic, 190, 429, or transport failure):** Never refreshed while inconclusive. Bounded retry / re-read is allowed only up to the **resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`)** (and an HTTP 200 without `account_type` or unrecognised value stops fleet refreshes and is reported to the owner immediately). If still inconclusive at or before the deadline: stop retries and remove from allowlists; if revertible, **revert** under an owner card → terminal outcome **`reverted_inconclusive_read`**; if not revertible, escalate on an owner card for one of two explicit terminal choices: (1) **owner-approved recovery (`reconnect_protected_inconclusive`)** — add the owner to `credential_facebook_user_protected_pilot_user_ids` under owner-card approval and reconnect Page + Instagram on the protected branch from `/profiles`; or (2) **owner-approved exception (`installed_inconclusive_exception`)** — explicitly documented on the card that the account stays installed, unverified/not Story-ready and unrefreshed, with monitoring owner and next review date recorded.
- **Supervised refresh, only for Business-verified accounts.** The refresh is the point of no return, so it is not triggered on installation alone. An account is refreshed only when: (1) the reconciliation table shows capability `ok` with `instagram_content_publish` (or the owner approved the account for analytics-only on the card), (2) the per-account Business check returned exact `BUSINESS`, and (3) the owner did not withhold approval. An account in `permission_pending`, without the publish scope and not approved, confirmed non-Business, or with an inconclusive read is resolved, reverted, or escalated via the terminal paths above — never refreshed. The refresh and its result table are those of section 3.7, item 9; each one is a production write per account and is listed on the card. Nothing is published on customer accounts.
- **Close of each run and of the fleet.** The close is one transaction that locks both settings rows and does two things at once: it restores `analytics_legacy_bootstrap_policy` to the baseline value, and it leaves `analytics_legacy_bootstrap_enabled` at `false`. Both are guarded by the same condition, so neither row can be restored under a worker that another rollout has switched back on. The restore happens only where the stored policy is exactly the value this run wrote **and** the switch is still `false`. If the policy is not the value this run wrote, or the switch is not `false`, someone else has taken the worker: the transaction changes neither row, the run stops, and the owner is told. A policy restore on its own is not enough, because the switch can be re-enabled between the shutdown and the restore, and a restore under an enabled switch would park the parked allowlist under a live worker that a manual drain could pick from. Restoring the baseline after every run is what lets the next run's guard compare against one known value. The installed accounts do not need to stay on the allowlist: their authority rests on the binding and its receipt, not on the policy.

### 3.9 The curemedkw accounts, last

The customer named in issue #538 has five Instagram accounts without a row. They are never the canary and never in the first fleet run. They go last, in a run of their own, after the canary and the rest of the fleet have succeeded and after a second, shorter owner card that shows the results so far.

1. **Pre-write health check (read-only).** For each of their Instagram rows and each linked Facebook Page row: `is_active`, `needs_reauth`, `token_expires_at`, `failure_count`, `last_refresh_error`, `last_refresh_attempt_at`, and the inventory's `page_row_usable`, `page_user_token_present`, `publish_scope_hint`, `attaches_shared_grant` and revertibility. Any row that is not healthy takes its account out of the run and into the reconnect report.
2. **Posting window.** Read their scheduled posts and the hours of their recent posts. The run starts when no post is scheduled for at least two hours before and after it.
3. **Run** as in section 3.8, with only their accounts on the allowlist, including the preflight and the reconciliation. The fleet's close left the worker disabled and the policy at the baseline, so this run starts with the same guarded updates as any other: set the allowlist to exactly their ids **and set `analytics_legacy_bootstrap_enabled` back to `true`** (guarded on `false`), then shut down with the guarded update on the policy and the switch together when the run is reconciled, and close with the one transaction of section 3.8, which restores the baseline policy and checks the master switch in the same transaction.
4. **Supervised force refresh**, one account at a time, only for accounts that are installed and Story-ready (section 3.8), checking the result before the next. Every result is handled by the reason-specific table of section 3.7, item 9, and not by a blanket rule for `skipped` and `cooldown`. A `skipped` or `cooldown` result with a transient reason (`refresh_cooldown`, `page_budget_exhausted`, `page_capture_expired`) is a deferral: the refresh is tried again later, and the customer is not asked to reconnect because of it. A `skipped` with `error_code` `page_user_grant_expired` is not a deferral and is not retried: the bound grant has expired, so the account is reverted if it is still revertible, and otherwise it goes to the recovery path of item 5. Any other `error_code`, an `error`, a `failed` and a `needs_reauth` each follow the table of section 3.7, item 9.
5. **Recovery path if a refresh ends `needs_reauth`, or `failed` twice.** The account is then protected and cannot refresh, and a reconnect on the legacy branch would not repair it. The recovery is a reconnect on the protected branch: add the customer's user id to `credential_facebook_user_protected_pilot_user_ids` (a settings write, pre-approved on the second card), then the customer reconnects the Facebook Page and the Instagram accounts from `/profiles`. Ordinary publishing uses the account's operational token (`process-post` does not read the protected credential), so it keeps working while that token is valid; the recovery is urgent but not immediate.
6. One previously refused Story of theirs is retried with their agreement, as the proof for the account the issue was opened for.

### 3.10 What the bootstrap changes besides the capability row

It writes a `facebook_user_credentials` row or attachment, a `facebook_user_credential_bindings` row, a connection fence, a receipt, a job and audit rows. A binding makes the account run in protected mode from then on (`protectedAccountCutover.ts:14-26`). The owner approved this on 2026-11-30 for every backfilled account, curemedkw included. What it means in operation:

- **Refresh.** `refresh-tokens` reaches `runProtectedRefresh` for the account before any legacy handling (`refresh-tokens/index.ts:985`, called from the single-account path at `:1158-1200`), from the moment the install commits, on the hourly sweep as well as on a manual trigger. The legacy refresh, its failure counter and its attempt marker no longer apply to the account. Nothing moves an account back to legacy.
- **What a protected refresh writes for a Page-linked account.** It is the Page reconciliation: the shared User grant is captured with one explicit target and is not renewed; only the selected account's operational token is rewritten, `token_expires_at` is set to NULL, the failure evidence is cleared, and the capability generation advances with reason `credential_refreshed` (`protectedPageReconciliation.ts:483-493`, `20261028110000:662-682`). Sibling accounts on the same grant are not written. Renewing the grant itself stays a reconnect.
- **Monitoring goes silent.** Protected Facebook and Instagram accounts are left out of the health population that the sweep alerts on (`refresh-tokens/index.ts:1793-1803`). A backfilled account whose grant later expires does not raise the alert a legacy account would. Section 7.4 holds the follow-up for a recurring check.
- **No automatic refresh after the first protected refresh. This blocks the fleet.** What the code does:
  - `refresh-tokens` is the only caller of the protected refresh (`runProtectedRefresh` is referenced from `refresh-tokens/index.ts` only). It has two triggers: the hourly sweep and a manual or force request.
  - The sweep selects accounts with a non-null `token_expires_at` (`refresh-tokens/index.ts:1310-1314`) and then asks `tokenNeedsRefresh`, which returns false for a null expiry (`_shared/tokenExpiryConstants.ts:143-144`).
  - A successful Page reconciliation stores NULL in `token_expires_at` (`20261028110000:662-668`).
  - So a backfilled account gets at most one scheduled refresh, when its legacy expiry comes within 7 days, or the supervised one. After that the sweep never selects it again. Only an administrator's manual refresh reaches it.
  - The reconciliation never renews the Facebook User grant (`protectedMetaRefresh.ts:19-22`). Once that grant's known expiry passes, even a manual refresh defers with `page_user_grant_expired`, and the only remedy is a reconnect.

  What that means for the token. Meta documents that a Page token obtained with a long-lived User token has no expiration date, and that it can still be invalidated early without notice: "Long-lived Page access token do not have an expiration date and only expire or are invalidated under certain conditions" (developers.facebook.com, *Get a Long-Lived Page Access Token*; read 2026-11-30). The repository deliberately does not rely on that: "an unknown expiry is not infinite validity" (`20261028110000:48-50`). So the working token is not expected to lapse on a timer, but if Meta invalidates it, nothing re-derives it automatically, and nothing raises an alert, because protected accounts are also outside the health population. On the legacy path the same account was re-exchanged by the sweep on a schedule. The customer would find out when a post fails.

  This was read from the code and from Meta's documentation. It was not observed in production. The Page-linked accounts that were protected before 2026-11-15 are already in this state and are the available evidence.

  **Decision required before the fleet.** The canary is not blocked: it is owner-controlled, supervised, and refreshed by hand. The fleet and the curemedkw run are blocked until one of these is true:
  1. the fix of the follow-up in section 7.4 is merged and deployed, so the scheduled sweep covers protected Page-linked accounts with an unknown expiry and the health check sees them; or
  2. the owner accepts the gap on the fleet card, having seen read-only evidence from the accounts protected before 2026-11-15 (for each: `token_expires_at`, last refresh attempt, bound grant expiry, and whether its recent posts published) and the canary's result, and names who runs a manual refresh of the backfilled accounts and how often until the fix lands. The card also names **who monitors the bound Facebook User grant's expiry** for the backfilled accounts and **when that person starts a protected reconnect**, with a deadline per account that falls before the bound grant's `token_expires_at`. A manual refresh schedule alone does not cover this: the reconciliation never renews the User grant, so once the grant's known expiry passes even a faithfully executed manual refresh defers with `page_user_grant_expired` and only a reconnect repairs the account. The card therefore states the monitoring owner, the monitoring cadence, the reconnect deadline and the path that starts it, which is the protected reconnect of section 3.9, item 5. **Unknown grant expiry (`token_expires_at IS NULL`):** shared or bound Facebook User grants whose `facebook_user_credentials.token_expires_at` is `NULL` are **excluded from the manual-coverage exception until reconnected/verified with a known expiry** (a `NULL` expiry is not infinite validity, `20261028110000:48-50`, and cannot anchor a `before token_expires_at` deadline). Any candidate attached to an existing `NULL`-expiry grant is held out of the fleet run under this exception; if a newly installed grant records `token_expires_at IS NULL` during a manual-coverage run, it is not covered by the exception and must be reverted (if revertible, under its card) or escalated to the owner on a card for an immediate protected reconnect or a fixed, owner-approved calendar reconnect deadline.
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
- The probe, the worker invocation, the per-account Business check and the force refresh are sent from inside the database, so neither a token nor the cron secret appears on a command line, in a shell history or in a process list. They do appear in pg_net's queue until the request is sent: the cron secret for the invocation and the refresh (as for every existing cron job), and a Page token for the probe and for the Business check. The pg_net preflight of section 3.2 checks who can read that queue and the response table, and the operator copies only the status, `account_type` and a numeric error code out of a response.
- The snapshot holds no token columns.
- After the canary the functions log is searched for token-shaped strings, by count only (section 3.7, item 8).
- Operator notes, the owner card, the PR and the final report contain no token and no snapshot content.

### 4.5 Rollback

Stop first: shut down with the guarded update of section 3.7, item 5 (the switch is set to `false` only where it is `true` and the stored policy is the one this run wrote; a policy that is not ours is escalated, not overwritten), confirm the cron job is still inactive, prove the last pg_net request has finished, and wait for leases to expire (45 s for the run, 40 s per job). A pg_net transport error or a timeout is unknown delivery, not proof that the request finished, so the worker stays disabled and nothing is re-enabled until server-side completion or cancellation is established for that request id. Reconcile every id of the interrupted run against its database rows (section 3.8) before deciding anything else. Restore the settings with the one close transaction of section 3.8: it locks both settings rows, restores `analytics_legacy_bootstrap_policy` to the baseline only where the stored value is the one this backfill last wrote **and** the master switch is still `false`, and changes neither row when either condition fails. If the policy is not ours, or the switch has been re-enabled, another operator changed the settings; report instead of overwriting.

Undoing an installed account is **not** a capability-row delete. The bootstrap installed a credential, a binding, a fence and a receipt together with the row, and it moved the account to protected refresh. Deleting only the capability row would leave a protected account that the refresh path then refuses (`MAR03`, section 1.3).

- **Before the account's first protected refresh:** run the rehearsed script of section 3.5 for that account, under its own owner card, naming the owner-approved install receipt id of that install. It takes the lifecycle locks, re-checks its guards under them, deletes the binding, the credential, the capability row and the job (and the fence only if that install created it), and keeps the receipt and the audit rows. A revert is blocked while any force refresh request recorded for that account is unresolved, because a request that starts after the revert can write to the account (section 3.7, item 9).
- **After the first protected refresh (the point of no return):** the script refuses. That refresh may be the supervised one or an earlier scheduled one (section 3.5). The account stays protected. If it is unhealthy, the way forward is the recovery path of section 3.9, item 5: a reconnect on the protected branch.
- **Accounts with a pre-existing binding, a pre-existing capability row, or a shared grant** cannot be reverted at any time (section 3.5). They are named on the card before they are installed.
- The preferred response to a problem that does not affect an account's health is to disable the worker and fix forward. Accounts already installed keep working like the ones installed before 2026-11-15.

### 4.6 Verification

1. **Per-account transitions, from the snapshot to the after-query.** The grouped counts are a summary, not the proof, because one install moves two things at different moments. `missing` falls by the number of accounts that had no row and were installed, whether or not their permission read then succeeded (the install inserts the row as `unknown`). `not_authoritative` changes by the accounts whose read completed. `eligible` rises by the number of accounts, from either starting state, that now have an `ok` read with the publish scope. Each account that was in a run is listed with its state before and after; nothing moves for an account that was never in a run.
2. For every backfilled row: `permission_read_state = 'ok'`, non-null `scopes_read_at` and `login_kind = 'page_linked'`. Provenance is established by the retained install receipt (`analytics_legacy_bootstrap_receipts` for the account and its `capability_generation`), not by `generation_reason`: that column reads `verified_legacy_bootstrap` only between the install and the first refresh, where it is checked (section 3.7, item 6), and `credential_refreshed` afterwards, with a generation higher than the receipt's.
3. Every id of every run was reconciled against its database rows (section 3.8) and has a terminal outcome; each terminal refusal appears in the final reconnect report; every response entry belonged to its run. No bootstrap receipt, job change or audit row exists for an account that was never in a run; changes to other accounts without that provenance are ordinary traffic and are not counted against the backfill. Accounts that ended "installed, not verified" (inconclusive capability/permission read), confirmed non-Business (`CREATOR` / `MEDIA_CREATOR` / `PERSONAL`), or with an inconclusive `account_type` Business check are reconciled by the resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`) to one of the explicit terminal outcomes of section 3.8 (`reverted_non_business`, `reverted_inconclusive_read`, `reconnect_protected_non_business`, `reconnect_protected_inconclusive`, `installed_non_business_exception`, or `installed_inconclusive_exception`), with zero unresolved installs left open past the cutoff regardless of job state. **A successful revert is itself a terminal outcome, and the account is not expected to have a job afterwards.** The revert deletes the job, so an account that was reverted cannot satisfy a "has a terminal job" rule, and recreating a job to satisfy it would undo the dispatcher reset the revert was for. A reverted account is verified instead by the retained record: the install receipt of the reverted install still exists with its `capability_generation`, the audit rows for that account and its correlation id still exist, the receipt id that the revert named is the same one the card approved, and the rows the revert deleted are absent, which means no binding row, no credential row and no capability row for that account. Every reverted account is listed in the report with the receipt id, the date, and the reason it was reverted.
4. The canary's Reel and Story are `published`, its second ordinary post succeeded after the forced refresh, and the canary's rollback window was verified and closed (either via step 9's supervised refresh or via revert under section 3.5) **before** the scheduled `refresh-tokens` sweep could refresh or rotate its token (closure timestamp and method recorded).
5. The supervised force refresh committed for every account that was refreshed (section 3.7, item 9): `needs_reauth = false`, failure evidence cleared, generation advanced with reason `credential_refreshed`, permission state still `ok`. `social_accounts.token_expires_at` is NULL after a successful reconciliation and is not a criterion; the bound credential's `token_expires_at` is read instead. Accounts installed but deliberately not refreshed (confirmed non-Business, inconclusive read, not Story-ready, or deferred) are listed with their explicit terminal outcome or deadline and reason. Each refresh was a production write and is listed in the report. **Every refreshed account — including any account refreshed under an analytics-only approval — has the per-account Business check on record showing `account_type` returned exact `BUSINESS` before the refresh was invoked (section 3.8)**, and any analytics-only approved account is listed with that approval (analytics-only approval waives only the publish scope, never `BUSINESS`).
6. The log search of section 3.7, item 8 found zero token-shaped strings.
7. One previously refused curemedkw Story retried with their agreement and `published`.
8. `analytics_legacy_bootstrap_policy` equals the baseline, `analytics_legacy_bootstrap_enabled` is `false` (the required baseline and the final state), and the cron job is inactive. The operator's attempt-budget exclusion list is empty of the accounts whose moment has passed, and every account still on it is listed in the report with the moment it clears. Any backfill-created `/etc/dokploy/postora-edge-deploy.paused` marker was removed only after verifying under the scheduler lock that it still belonged to the backfill, and any borrowed marker was left untouched.
9. Two weeks later: the after-query again; the backfilled accounts are still `needs_reauth = false`, their bound credential has not expired (with zero `NULL`-expiry grants left under an unapproved manual-coverage exception), and a refresh attempt has been recorded for them since the backfill (they are outside the health population and may be outside the sweep, section 3.10); and a count of active Instagram accounts connected since the backfill that have no row, which measures the recurrence of section 7.3.

## 5. Migration

**None is needed, and none is proposed.**

The backfill changes `app_settings` values through operator statements run under the owner card. They must not be a migration file: a migration would put production account ids in the repository and would re-run on every fresh environment. The capability rows are written by RPCs that already exist. The revert script is an operator script under `scripts/ops/`, not a migration: it is run for a named account only when a revert is decided.

A migration is a likely part of the follow-ups of sections 7.3 and 7.4. It is not part of this backfill.

## 6. Tests and files

No Edge Function and no migration changes. The PR that follows this plan adds the revert script and its test, regression tests for the cross-feature behaviour the backfill relies on, and the operator runbook.

| File | Change |
|---|---|
| `scripts/ops/revert-instagram-capability-bootstrap.sql` (new) | The revert of section 3.5: lifecycle locks first, guards re-checked under the locks, the owner-approved install receipt id as the binding to one install, refusal on any pre-existing capability row, binding or credential, the discarded attempt budget recorded before the job is deleted, the job always deleted, a pre-existing fence kept. |
| `supabase/tests/instagram_capability_bootstrap_revert.sql` (new), registered in `scripts/db-harness.sh` | The rehearsal of section 3.5: install through the real RPCs, revert with the install receipt id, assert the legacy state, re-bootstrap; negative controls for an OAuth install, a shared credential, a pre-existing capability row, a pre-existing binding, a generation moved by the real reconciliation writer, and a concurrent refresh; a pre-existing fence survives; a pre-existing `pending` job is deleted and the real dispatcher picks the account again; **replaying the first receipt id after the second install refuses and changes nothing**; the discarded attempt budget is recorded and the account is excluded from new allowlists until it ages out. **Hard gate before the canary.** |
| `supabase/tests/analytics_legacy_bootstrap.sql` | Add: after `commit_analytics_legacy_bootstrap` and `complete_analytics_legacy_bootstrap` with scopes that include `instagram_content_publish` but not `instagram_manage_insights`, the job ends `permissions_missing`, the capability row is `ok` and carries the publish scope, and `checkpoint_instagram_story(..., 'creating', ...)` returns true for a Story job prepared afterwards. Negative controls: without the publish scope the checkpoint returns false; with a `failed` permission read the row is not authoritative and the checkpoint returns false. Add: with an allowlist of exactly one id, `dispatch_analytics_legacy_bootstrap` returns only that id even when other accounts, including a Facebook Page, have dispatchable jobs. |
| `supabase/tests/instagram_story_jobs.sql` | Add: a Story job prepared before the row existed (null captured generation) stays refused after the row appears, and `retry_instagram_story` adopts the new generation. Add: a Story job whose captured generation is behind the live one (a refresh in between) fails its checkpoint and succeeds after a retry. |
| `supabase/functions/background-jobs-worker/handlers/instagramStoryDeps.test.ts` | Add, for the Page-linked host: a response without `account_type` yields the `capability_unverified` reason even though the capability row is eligible. This pins the behaviour section 7.2 describes. |
| `docs/runbooks/instagram-capability-backfill.md` (new) | The operator procedure of sections 2, 3 and 4 with placeholders instead of ids: the pinned commit and the deploy pause taken under the scheduler's own lock, the pg_net preflight and request-id tracking for the drain and for every force refresh, the in-database statements for the probe, the invocation, the per-account Business check and the force refresh, the two owner cards, guarded settings updates, the wait-then-shut-down order and the unknown-delivery rule, the one close transaction that guards the policy and the master switch together, the dispatch preflight copied from the pinned SQL, the expiry buffer and its cutoff action, the attempt-budget exclusion list, the exact-allowlist rule, the per-id database reconciliation table, the refresh gate and its reason-specific result table, the log search and the reconnect report format. Run `docs-guard` on it. |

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
3. **The canary, section 3.7:** the row is checked with SQL (item 6), then a real Reel and Story are published (item 7). Row eligible and Story `published`: the row was the only missing piece. Row eligible and Story still failing with `story_account_capability_unverified` or `story_provider_refused`: the cause is in the Story path, the fleet stops, and the canary can still be reverted. Row eligible and `story_account_not_business`: that account is a Creator account and another canary is chosen.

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
> **Second gap, same accounts: no scheduled refresh.** A successful Page reconciliation stores a NULL `social_accounts.token_expires_at` (`write_meta_page_reconciliation_success`). The sweep in `refresh-tokens/index.ts` selects only accounts with a non-null expiry, and `tokenNeedsRefresh` returns false for null (`_shared/tokenExpiryConstants.ts`). So a protected Page-linked account is never selected by the scheduled sweep after its first reconciliation; only a manual refresh reaches it. Meta documents the derived Page token as having no expiration date but as open to early invalidation without notice, and the reconciliation never renews the User grant. Wanted: the scheduled sweep also reconciles protected Page-linked accounts on a fixed interval measured from their last successful reconciliation (not from an expiry), within the existing sweep budget and cooldown, and reports a grant that is close to its expiry before a refresh starts deferring with `page_user_grant_expired`. Add tests: a protected account with a null expiry and an old reconciliation is selected; a recent one is not; a legacy account is unaffected. **This item blocks the fleet of the 2026-11-30 backfill plan (its section 3.10) unless the owner accepts the gap.**
>
> **Notes.** Decide the thresholds from the protected refresh window. Include the credential's own expiry (`facebook_user_credentials.token_expires_at`) as well as `social_accounts.token_expires_at`. Report by account id; never log a token. Add a test with one healthy and one expiring protected account.
>
> **Acceptance.** An expiring protected account produces an alert before its token expires; a healthy one produces none; legacy accounts are still covered by the existing check and are not double counted.
>
> **Tier:** Heavy. It changes token refresh for protected accounts (auth), whether or not it needs a migration.

### 7.5 Prior history

The `mem0` recall required by `CLAUDE.md` could not be performed in the planning session because no `mem0` tool was available. The manager should run it before implementation starts.

## Changes since `84ceff09` (review round 3)

For the implementer of the revert script, its SQL test, the inventory and the runbook. Each item names the section it changes.

1. **Revert script: the input is the owner-approved install receipt id (sections 3.5, 3.6, 4.5).** The script takes one `social_account_id`, the receipt id of the install it undoes, and the run start time. Under the lifecycle locks it requires the binding's `bootstrap_receipt_id`, the credential's `bootstrap_receipt_id` and the capability generation to match that receipt. The receipt id binds the script to one install, which the run start time cannot do: a second install of the same account produces the same timestamps and the same generation. The run start time stays as the separate pre-existence anchor. New rehearsal: replay the first receipt id after the second install and assert that the script refuses and changes nothing.
2. **Revert script: the discarded attempt budget is recorded before the job is deleted (section 3.5).** The job's `attempt_times` is read, the moment the last attempt inside the 24-hour window ages out is written to the operator's run notes and to an audit row, and the account is excluded from new allowlists until then (section 3.8). New rehearsal: a job with recent attempts.
3. **Runbook: the drain is waited for before the shutdown (sections 3.7, 3.8).** The normal path waits for the drain's response while the run's policy is still enabled, then shuts down and reconciles. A cancellation, a failed enqueue or a timeout shuts down immediately and keeps the no-reenable gate until the earlier request is resolved.
4. **Runbook: a transport failure is unknown delivery (sections 3.2, 3.7, 4.5).** A pg_net error or timeout does not prove that the request finished. The worker stays disabled until server-side completion or cancellation is established for that request id.
5. **Runbook: every force refresh request id is recorded (sections 3.7, 3.8, 4.5).** Revert, retry and progression are blocked for an account while its recorded refresh request can still execute. The capability generation verifies a commit, never the end of a request.
6. **Runbook: the deploy pause is taken under the scheduler's own lock (section 3.2).** The marker is created while holding the lock the sync script takes, and a marker that already exists belongs to its owner and is not removed by this backfill.
7. **Runbook: the close is one transaction that guards the master switch (sections 3.8, 4.5).** The baseline policy is restored only where the stored policy is the one this run wrote and the switch is still `false`. Otherwise neither row changes and the owner is told.
8. **Runbook: the fleet refresh is gated on a per-account Business check (section 3.8).** The publish scope alone is not Story readiness. The `account_type` read the Story path makes runs for each account before the irreversible refresh, and only an exact `BUSINESS` admits it.
9. **Runbook: the cutoff action for a pending install is fixed in advance (section 3.8).** Stop the retries, revert where possible, and escalate an account that cannot be reverted to an owner-approved protected reconnect or an explicit exception.
10. **Runbook: the fleet exception names the grant-expiry monitoring (section 3.10).** The card names who watches the bound User grant's expiry and when a protected reconnect starts before it.
11. **Runbook: a successful revert is a terminal outcome (section 4.6).** It is verified by the retained receipt and audit rows and by the absence of the reverted rows, not by a terminal job, which the revert deletes.
12. **Runbook: the curemedkw refresh follows the reason-specific table (section 3.9).** The blanket "retry every `skipped` or `cooldown`" instruction is gone; `page_user_grant_expired` goes to the reconnect path.
13. **Runbook: completion means the handler's own final response (sections 3.7, 3.8).** A pg_net response the handler itself wrote (success or its own error body, never a gateway status), or a functions-log finish tied to the request id by a verified correlation, is the only completion proof for a drain or a force refresh. Job moves, audit rows, attempt markers and gateway-generated statuses reconcile outcomes and never clear the no-reenable or no-revert gate.

## Changes for #550 (post-cap review follow-ups)

1. **Borrowed deploy pause (sections 3.2, 3.6, 4.6).** A pre-existing `/etc/dokploy/postora-edge-deploy.paused` marker requires its owner's explicit agreement to hold it through backfill/window close before the run proceeds, and a backfill-created marker is verified under `/tmp/postora-deploy.lock` as still belonging to the backfill before deletion.
2. **Drain wait budget (sections 3.7, 3.8).** Explicitly separates enqueue time (operator's wait start) from execution start (handler's 40 s budget), setting a 75 s end-to-end enqueue-to-response deadline (up to 30 s queue delay + 45 s `timeout_milliseconds` from `20261114160100_analytics_legacy_bootstrap_cron.sql:11`).
3. **Cutoff scope beyond `permission_pending` (section 3.8).** Applies the `min(T + 14 days, token_expires_at - 8 days)` revert-or-escalate cutoff to every unresolved install regardless of job state.
4. **Business check and analytics-only approval (sections 3.6, 3.8, 4.6).** Analytics-only approval waives only the publish scope and never waives `account_type = 'BUSINESS'`; pre-refresh checks and final verification agree with zero contradiction.
5. **Terminal outcomes for confirmed non-Business and inconclusive reads (sections 3.8, 4.6).** Defines `reverted_non_business`, `reverted_inconclusive_read`, owner-approved protected reconnects, and owner-approved documented exceptions with the `min(T + 14 days, token_expires_at - 8 days)` deadline.
6. **Unknown grant expiry (sections 3.6, 3.10, 4.6).** Excludes `facebook_user_credentials.token_expires_at IS NULL` grants from the manual-coverage exception until reconnected/verified with a known expiry (or reverted/fixed-deadline escalated if created at install).
7. **Unusable linked Page (sections 2, 3.4).** Classifies `NOT page_row_usable` as `reconnect_linked_page_unavailable` whether `attaches_shared_grant` is `true` or `false` (noting that `scripts/ops/instagram-capability-backfill-inventory.sql` still needs the matching SQL update in a separate ops/code PR).
8. **Canary rollback window (sections 3.6, 3.7, 4.6).** Requires verifying and closing the canary's rollback window (via supervised refresh or revert) before the scheduled `refresh-tokens` sweep can refresh/rotate the canary token.
