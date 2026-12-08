# User-level AI subscriptions and OAuth sign-in for every user, waitlist removed — spec and implementation plan (v2)

Date: 2026-12-08. Tier: HEAVY (migrations, auth, token custody). Exception: none.
Branch `feat/user-ai-oauth-subscriptions`, rebased on `origin/main` at `6a117084a`.
Stage 1b debate resolutions folded in (`v2`).

Required reading for the implementer: `ARCHITECTURE.md` (all of it, in particular §1 Zero Dead Modules, §13 and §17),
`AGENTS.md` Reviewer Rules 1 to 5, and `docs/runbooks/deploy-edge-function.md`.

## 0. Owner decision (fixed)

Waleed, verbatim: "نفتح اشتراكات Codex/Claude للمستخدمين برغم المخاطرة — codex , claude , kimi code"kimi.ai" endpoint , GLM ,
minimax coding plane auth " https://api.minimax.io/v1 , and open router login OAuth (PKCE) and remove this white list waitig for all users".

What this fixes:

- Every authenticated user can connect their own Codex (ChatGPT), Claude, Kimi Code, GLM (Z.ai coding plan), MiniMax coding plan
  and OpenRouter account, by sign-in where the provider offers one and by API key where it offers one.
- The Codex waitlist card and the per-user allow-list are removed. The `public.ai_provider_waitlist` table stays in Postgres.
- The owner accepted the risk that a provider may object to subscription sign-in from a hosted product. The plan therefore
  carries a global kill switch and a per-provider switch (section 3.4), so one provider can be closed without a deploy.
- The final merge, the Contabo snapshot and the migration apply need Waleed's card approval.

## 1. Corrections to the brief, from the code

1. **There is no English locale file.** Only `src/i18n/locales/ar/` exists. English is the inline default in
   `t("key", "English text")`. "Bilingual" therefore means an inline English default plus an Arabic entry in
   `src/i18n/locales/ar/accounts.json`.
2. **The i18n lint lives at `scripts/ci/lint-i18n-regression.mjs`**, not at the repository root. It compares the head
   against a base commit, so it needs `--base` and `--head` (section 13).
3. **`feature_byok_providers` is stored as `false` in `app_settings`** (seeded by `20260906120000`). A stored value beats
   `DEFAULT_FLAGS`, and `byokProviders` is a visibility flag, so the panel is hidden from admins as well. Opening the feature is
   a database change, not a code default.
4. **`ai_providers` rows are the wrong shape for user credentials.** `zai` points at `https://api.z.ai/api/paas/v4` (the
   general API, not the coding plan), and `moonshot` points at `https://api.moonshot.ai/v1` and is inactive. User tiers must
   not read their endpoint from that table (section 5.2).
5. **`oauth_states.provider_code` holds the OAuth provider id** (`anthropic`, `openai-codex`, ...), not the `ai_providers`
   code. `loginFlow.ts:176` and `:1507` insert `provider_code: provider`. The new SQL matches on that.
6. **The Higgsfield callback consumes a state by `state` alone** (`_shared/higgsfield-oauth.ts:693-713`), without a
   `provider_code` filter. A user could hand their own AI sign-in state to the Higgsfield callback and destroy it. The damage
   is limited to the caller's own pending login, but the filter is one line and is added here (section 4.6).
7. **The pi bearer transport for Kimi, MiniMax and Z.ai is text only.** `piCall.ts:138-166` flattens every message to text
   and sends no `tools`; `preflightPiRequest` returns `tools_unsupported` for them. Only `anthropic` and `openai-codex`
   have a tool transport (`supportsOAuthToolTransport`).
8. **The `user-ai-providers` rate limiter is 10 calls per 10 minutes per user and action, per isolate.** Device polling
   would exhaust it in under a minute, so polling needs its own budget (section 6.3).
9. **`ci.yml` does not name `loginFlow.test.ts`, `credentials.test.ts`, the `user-ai-providers` suites,
   `ai-user-routing.test.ts` or `ai-fallback-chain.test.ts`** in the steps inspected (a grep for those names finds
   nothing). The implementer confirms this and the plan adds a named CI step for every suite it touches (section 12).

## 2. Vocabulary

- **provider code**: the `ai_providers.provider_code` value a routing preference names: `openai`, `claude`, `gemini`,
  `openrouter`, `moonshot`, `zai`, `minimax`.
- **OAuth provider**: the sign-in client id in `_shared/aiOAuth/clients.ts`: `openai-codex`, `anthropic`, `openrouter`,
  `kimi-coding`, `zai-coding`, `minimax-code`. `OAUTH_PROVIDER_CODE` maps each to exactly one provider code.
- **credential kind**: `api_key` (row in `user_ai_provider_keys`) or `oauth` (row in the new `user_ai_oauth_connections`).
- **scope**: `platform` (the admin connection, `ai_provider_oauth_connections`) or `user` (one row per user and OAuth
  provider). The two never share a table row, a Vault secret, an advisory lock key, an RPC or an Edge Function.
- **revision**: a counter on a user OAuth connection that increases on every save and every refresh.

## 3. Product behaviour

### 3.1 Provider matrix

| provider code | OAuth provider | sign-in flow | sign-in endpoint for inference | API key | API key endpoint |
|---|---|---|---|---|---|
| `openai` | `openai-codex` | device code, PKCE paste as fallback | `https://chatgpt.com/backend-api/codex` through `callPiOAuth` | yes (exists) | built in, unchanged |
| `claude` | `anthropic` | PKCE paste | Anthropic through `callPiOAuth` | yes (exists) | built in, unchanged |
| `openrouter` | `openrouter` | PKCE callback | `https://openrouter.ai/api/v1/chat/completions` | yes (exists) | built in, unchanged |
| `moonshot` | `kimi-coding` | device code at `https://auth.kimi.ai` | `https://api.kimi.ai/coding/v1/chat/completions` | UNVERIFIED | same coding endpoint |
| `zai` | `zai-coding` | device code at `https://zcode.z.ai/api/v1` and `https://api.z.ai` | `https://api.z.ai/api/coding/paas/v4/chat/completions` | yes, coding plan key | same coding endpoint |
| `minimax` | `minimax-code` | device code at `https://account.minimax.io` | `https://api.minimax.io/v1/chat/completions`, `reasoning_split: true` | yes, coding plan key | same endpoint, same body |
| `gemini` | none | none | none | yes (exists) | built in, unchanged |

UNVERIFIED items, each settled by a live probe before the cell is enabled, owner of the probe in brackets:

- Whether Kimi Code issues a standalone API key that the coding endpoint accepts with a plain `Authorization: Bearer`
  header [implementer, with a key Waleed supplies through `request_secret`]. If the probe fails, the `moonshot` API key cell
  is left out of `PROVIDERS` for key entry and `moonshot` is sign-in only. The migration still admits the code.
- Whether a pay-as-you-go Z.ai key (not a coding plan key) is accepted by the coding endpoint [implementer]. The UI text
  says "GLM Coding Plan key" either way; `save_key` validates against the coding endpoint, so a wrong key type is refused
  at save time with a clear message.
- Whether the three coding endpoints accept OpenAI-style `tools` [implementer, follow-up issue]. v1 does not depend on it
  (section 3.2).

### 3.2 Capability by credential (what happens, never silently)

`chat` covers `generate-caption` and `generate-hashtags`. `agent` covers `ai-agent-reply` and
`ai-knowledge-excel-worker/websiteSetup.ts`. A preference with capability `*` applies to both.

| credential | `chat` | `agent` without tools in the request | `agent` with tools in the request |
|---|---|---|---|
| any API key for `openai`, `claude`, `gemini`, `openrouter` | supported (today) | supported (today) | supported (today) |
| `openrouter` sign-in | supported | supported | supported: the credential is an OpenRouter key and rides the same OpenAI-compatible transport as an API key |
| `anthropic` sign-in | supported | supported | **off / skipped in v1** with a log row (`agentRecoveryReadiness.ts:9` & `agentRecovery.ts:4` exclude non-platform/OAuth tiers from tool recovery) |
| `openai-codex` sign-in | supported (`max_tokens` is dropped as today) | supported | **off / skipped in v1** with a log row (`agentRecoveryReadiness.ts:9` & `agentRecovery.ts:4` exclude non-platform/OAuth tiers from tool recovery) |
| `moonshot`, `zai`, `minimax`, sign-in or API key | supported, text only | supported, text only | **not supported in v1**: skipped with a log row |

"Skipped with a log row" means: the user tier is not attempted, `system_logs` receives a structured row
(`event: "user_ai_tier_skipped"`, `reason: "tools_unsupported" | "tools_flag_off" | "tool_safety_unmet"`, user id, provider
code, capability; no prompt, no credential), and then:

- mode `user_first`: the chain continues with the Postora tiers, exactly as it does today when a user key fails;
- mode `user_only`: the call fails with the new error code `AI_USER_PROVIDER_TOOLS_UNSUPPORTED`, which the callers surface
  the same way they surface `AI_USER_KEY_INVALID` / `AI_USER_OAUTH_REAUTH_REQUIRED`. Postora tiers are never used,
  because the user did not consent to them.

The browser writes `user_ai_routing_preferences` directly under owner RLS, so the server cannot rely on the UI having
prevented the combination. The runtime rule above is the authority. The UI additionally disables the three text-only
providers in the `agent` row and labels them "Text only" in the `*` row. No CHECK constraint encodes this, because tool
support for these providers is expected to change and Rule 5 forbids a constraint that would later have to be loosened in a
hurry.

Both credential kinds of `moonshot`, `zai` and `minimax` use the same text-only bearer transport, so a user's result does not
depend on how they connected.

### 3.3 Which credential is used when a user has both

The routing preference names one credential kind. A new column `preferred_auth_method` (`api_key` or `oauth`, default
`api_key`) is added to `user_ai_routing_preferences`. Rules:

1. The preference row is the only input. Nothing is inferred from which credentials happen to exist.
2. There is no cross-kind fallback. If the preferred kind is missing, invalid or needs re-authorisation, the other kind
   is not tried. A subscription that stopped working must not start spending the user's paid API key, and the reverse.
3. After that, the existing mode rule applies: `user_first` continues with Postora tiers, `user_only` fails.
4. The default `api_key` means every row written by the frontend deployed today keeps today's behaviour.

In the routing card each connected credential is its own entry, for example "OpenAI, API key" and "OpenAI, ChatGPT
subscription". Choosing one writes `preferred_provider_code` and `preferred_auth_method` together.

### 3.4 Flags

| key (in `app_settings`) | seeded | meaning |
|---|---|---|
| `feature_byok_providers` | `false` today, set to `true` by the opening migration | global switch for the whole "Your AI providers" panel and for user routing. Explicit `false` remains the admin kill switch. |
| `feature_user_ai_oauth` | `false` (new) | switch for user sign-in: admission of new logins, and use of sign-in credentials in routing. |
| `user_ai_oauth_providers` | all six OAuth provider ids (new, jsonb array) | per-provider allow-list. Removing an id closes that provider for new logins and for routing. |

Resolution for a user is unchanged in shape: an unexpired `user_feature_overrides` row wins, else the global value, and only
jsonb `true` or the string `"true"` counts as on. `feature_user_ai_oauth` uses the same resolution, so a pilot user can be
enabled before the global flip. Existing `user_feature_overrides` rows are left alone: `enabled = false` rows keep working
as per-user kill switches and `enabled = true` rows become redundant. Nothing is deleted.

A flag or allow-list read that fails is an error, never "off" and never "on". Admission refuses with `503 flag_read_failed`
and a log row; routing throws, as `resolveUserAiRoute` already does for its flag reads.

Disconnect is allowed regardless of every flag.

## 4. Database

Migrations A1 and A2 land before any code that uses them; Migration B lands in the same PR as the activation point,
guarded by a deployment attestation GUC (`SET postora.user_ai_oauth_code_deployed = true`) so it cannot run before the
new Edge code is deployed. All are applied as `supabase_admin`. Every function is `plpgsql` (a `sql` body that names
`vault.*` cannot be created where the extension is absent), `SECURITY DEFINER`, `SET search_path = public, pg_temp`
(the setting `20261206120000` uses), with `REVOKE ALL ... FROM PUBLIC, anon, authenticated` and
`GRANT EXECUTE ... TO service_role`. Each migration ends with `NOTIFY pgrst, 'reload schema';`.

### 4.1 Migration A1 — `supabase/migrations/20261208120000_user_ai_oauth_connections.sql`

```sql
CREATE TABLE public.user_ai_oauth_connections (
  user_id               uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  oauth_provider        text        NOT NULL,
  provider_code         text        NOT NULL,
  credentials_secret_id uuid        NOT NULL,
  status                text        NOT NULL DEFAULT 'connected',
  account_label         text,
  expires_at            timestamptz,
  revision              bigint      NOT NULL DEFAULT 1,
  refresh_lock_until    timestamptz,
  refresh_lease_token   uuid,
  last_refresh_error    text,
  connected_at          timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_ai_oauth_connections_pkey PRIMARY KEY (user_id, oauth_provider),
  CONSTRAINT user_ai_oauth_connections_secret_key UNIQUE (credentials_secret_id),
  CONSTRAINT user_ai_oauth_connections_status_check
    CHECK (status IN ('connected', 'reauth_required')),
  CONSTRAINT user_ai_oauth_connections_provider_pair_check
    CHECK ((oauth_provider, provider_code) IN (
      ('openai-codex', 'openai'), ('anthropic', 'claude'), ('openrouter', 'openrouter'),
      ('kimi-coding', 'moonshot'), ('zai-coding', 'zai'), ('minimax-code', 'minimax'))),
  CONSTRAINT user_ai_oauth_connections_label_len CHECK (account_label IS NULL OR length(account_label) <= 200),
  CONSTRAINT user_ai_oauth_connections_error_len CHECK (last_refresh_error IS NULL OR length(last_refresh_error) <= 500)
);
ALTER TABLE public.user_ai_oauth_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY user_ai_oauth_connections_deny ON public.user_ai_oauth_connections
  FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON public.user_ai_oauth_connections FROM PUBLIC, anon, authenticated;
```

Notes on the table:

- The primary key `(user_id, oauth_provider)` is the tenancy boundary. No statement in any function below touches this
  table without `user_id = p_user_id` in its `WHERE` (Rule 1).
- `xai` is deliberately not admitted: it is not one of the six requested providers.
- The browser has no grant at all. Status reaches the browser only through the Edge Function, so the secret id never
  leaves the server. This is stricter than `user_ai_provider_keys`, which exposes a column-limited view.
- One Vault secret per row, named `'user_ai_oauth:' || user_id || ':' || oauth_provider || ':' || gen_random_uuid()::text`.
  `consume_state_and_save_user_ai_oauth_credentials` repairs dangling Vault secret IDs after a public-only restore by
  checking `IF v_secret IS NULL OR NOT EXISTS (SELECT 1 FROM vault.secrets WHERE vault.secrets.id = v_secret)` before
  creating a fresh secret, so re-creating a secret never collides on `vault.secrets`'s unique name index. The `UNIQUE` on
  `credentials_secret_id` makes sharing a secret between two rows impossible. The platform secrets are named
  `ai_oauth_<provider>`, so the names cannot collide.
- Advisory lock for every write to one pair:
  `pg_advisory_xact_lock(hashtext('user_ai_oauth_conn'), hashtext(p_user_id::text || ':' || p_oauth_provider))`.
  The first key differs from the platform lock's `hashtext('ai_oauth_conn')`, so the two scopes never contend. A hash
  collision between two pairs only serialises them; every statement still filters on the real `user_id`.
- `AFTER DELETE` trigger `reclaim_user_ai_oauth_secret` deletes `vault.secrets` by `OLD.credentials_secret_id`. It covers
  the `auth.users` cascade, where no RPC runs. Same pattern as `reclaim_user_ai_provider_key_secret`.
- `BEFORE UPDATE` trigger sets `updated_at = now()`.

State rows. `oauth_states` already admits `scope_kind = 'user'`. Add one constraint so a user-scope state can never be
ownerless (validated, because the only existing user-scope writer, Higgsfield, already sets `user_id`; the implementer
checks production for violating rows first and stops if any exist):

```sql
ALTER TABLE public.oauth_states
  ADD CONSTRAINT oauth_states_user_scope_has_owner CHECK (scope_kind <> 'user' OR user_id IS NOT NULL);
```

Functions (signatures are the contract; bodies follow the platform functions in `20261112120000`, `20261112150000`,
`20261113180000` and `20261206120000`, with `user_id` added to every predicate):

```sql
-- Starts a login. Under the pair lock: deletes this user's earlier pending states for this provider, refuses when the
-- user already holds 6 pending user-scope AI states, then inserts the new state with scope_kind = 'user'.
begin_user_ai_oauth_state(p_user_id uuid, p_oauth_provider text, p_state text, p_code_verifier text,
                          p_redirect_uri text, p_return_to text, p_expires_at timestamptz) RETURNS boolean

-- Atomic consume and save. Under the pair lock: SELECT the state FOR UPDATE WHERE state = p_state AND provider_code =
-- p_oauth_provider AND scope_kind = 'user' AND user_id = p_user_id; verify expiry against p_now and the same
-- return_to / code_verifier expectations as the platform function (PKCE: p_expected_return_to = the exchanging marker;
-- device: p_expected_code_verifier = the CAS nonce; passing neither raises invalid_parameter_value); delete the state;
-- create or update the Vault secret; upsert the row with status = 'connected', revision = revision + 1,
-- refresh_lease_token = NULL, last_refresh_error = NULL. Returns false and changes nothing on any mismatch.
consume_state_and_save_user_ai_oauth_credentials(p_state text, p_oauth_provider text, p_provider_code text,
    p_user_id uuid, p_expected_return_to text, p_expected_code_verifier text, p_credentials jsonb,
    p_account_label text, p_expires_at timestamptz, p_now timestamptz) RETURNS boolean

-- Decrypted secret merged with status, revision and expires_at. NULL when the row does not exist.
get_user_ai_oauth_credentials(p_user_id uuid, p_oauth_provider text) RETURNS jsonb

-- Refresh single-flight, same semantics as the platform lease with the caller-supplied token.
claim_user_ai_oauth_refresh(p_user_id uuid, p_oauth_provider text, p_lease_seconds int, p_lease_token uuid) RETURNS boolean
complete_user_ai_oauth_refresh(p_user_id uuid, p_oauth_provider text, p_lease_token uuid,
                               p_credentials jsonb, p_expires_at timestamptz) RETURNS boolean
fail_user_ai_oauth_refresh(p_user_id uuid, p_oauth_provider text, p_lease_token uuid,
                           p_error text, p_reauth boolean) RETURNS boolean
release_user_ai_oauth_refresh(p_user_id uuid, p_oauth_provider text, p_lease_token uuid) RETURNS boolean

-- Marks exactly one credential revision as needing re-authorisation. No-op unless status = 'connected' AND
-- revision = p_expected_revision. Clears the refresh lease.
mark_user_ai_oauth_reauth(p_user_id uuid, p_oauth_provider text, p_expected_revision bigint, p_error text) RETURNS boolean

-- Atomic disconnect. Under the pair lock: deletes oauth_states WHERE scope_kind = 'user' AND user_id = p_user_id AND
-- provider_code = p_oauth_provider, then the row (the trigger reclaims the Vault secret). Returns whether a row existed.
delete_user_ai_oauth_connection(p_user_id uuid, p_oauth_provider text) RETURNS boolean

-- Status list for one user. No secret id, no credential.
get_user_ai_oauth_statuses(p_user_id uuid)
  RETURNS TABLE(oauth_provider text, provider_code text, status text, account_label text,
                expires_at timestamptz, revision bigint, connected_at timestamptz, updated_at timestamptz)

-- Global expired-state sweep, replacing direct PostgREST `from("oauth_states").delete()`.
-- Cutoff is greatest(coalesce(p_now, clock_timestamp()), clock_timestamp()) so a past p_now cannot purge live states.
purge_expired_oauth_states(p_now timestamptz DEFAULT clock_timestamp()) RETURNS integer
```

`consume_state_and_save_user_ai_oauth_credentials` enforces `SELECT ... FOR UPDATE` on the matching `oauth_states` row
first and checks `leaseUntilMs > v_cutoff_ms` on JSON `return_to` payloads, mirroring the platform atomic consume RPC.

Rules every body obeys:

- `p_user_id IS NULL` raises `invalid_parameter_value`. There is no default and no "all users" form.
- `complete_user_ai_oauth_refresh` requires `status = 'connected'` and a matching lease token, writes the new secret,
  sets `revision = revision + 1`, and returns false otherwise. It cannot bring a `reauth_required` row back.
- The only transition from `reauth_required` to `connected` is `consume_state_and_save_user_ai_oauth_credentials`, that is,
  a fresh login by the same user (Rule 5).
- `fail_user_ai_oauth_refresh` and `mark_user_ai_oauth_reauth` truncate `p_error` to 500 characters; the Edge side passes
  only redacted text.

The migration also seeds, with `ON CONFLICT (key) DO NOTHING`:
`feature_user_ai_oauth = 'false'` and
`user_ai_oauth_providers = '["anthropic","openai-codex","openrouter","kimi-coding","minimax-code","zai-coding"]'`.

Rule 2 check: A1 only adds objects. Nothing deployed today reads or writes them, and the new `oauth_states` constraint
admits every row today's code writes.

### 4.2 Migration A2 — `supabase/migrations/20261208121000_user_ai_provider_codes_widen.sql`

1. Insert the three missing catalog FK rows (`moonshot`, `zai`, `minimax`, `is_active = false`) into `public.ai_providers`
   with `ON CONFLICT (provider_code) DO NOTHING` so `user_ai_provider_keys.provider_code` FK is satisfied.
2. `user_ai_provider_keys.provider_code`: drops `user_ai_provider_keys_provider_code_check` if exists and re-adds
   `user_ai_provider_keys_provider_code_check CHECK (provider_code IN ('openai','claude','gemini','openrouter','moonshot','zai','minimax'))`.
3. `user_ai_routing_preferences.preferred_provider_code` is **NOT** widened in A2 — that widening lives in Migration B
   alongside the flag flip so a half-applied rollout cannot let a routing row name a provider the deployed resolver rejects.
4. `ALTER TABLE public.user_ai_routing_preferences ADD COLUMN IF NOT EXISTS preferred_auth_method text NOT NULL DEFAULT 'api_key'`
   plus `user_ai_routing_preferences_auth_method_check CHECK (preferred_auth_method IN ('api_key','oauth'))`
   and `user_ai_routing_preferences_oauth_provider_check CHECK (preferred_auth_method <> 'oauth' OR
   preferred_provider_code IN ('openai','claude','openrouter','moonshot','zai','minimax'))` (Gemini has no sign-in).
5. `CREATE OR REPLACE FUNCTION public.save_user_ai_provider_key(...)` with the hard-coded list widened to the seven
   codes, keeping the signature, grants, dangling Vault secret repair, and lock expression
   `pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || p_provider_code))` byte-identical, because
   `supabase/tests/byok_provider_keys.sql` asserts that the save and delete functions use the same expression.

Rule 2 check: widening `user_ai_provider_keys` and adding a defaulted column cannot break a deployed reader or writer.
The deployed `save_key` validator still refuses the three new codes until the new Edge code ships.

`ai_provider_waitlist` is not touched.

### 4.3 Migration B — `supabase/migrations/20261208130000_user_ai_providers_open_to_all.sql` (single PR, GUC-guarded)

```sql
-- Guarded by:
--   SET postora.user_ai_oauth_code_deployed = true;
-- plus precondition checks:
--   to_regclass('public.user_ai_routing_preferences') IS NOT NULL
--   conname = 'user_ai_routing_preferences_auth_method_check' (proving A2 ran first)
ALTER TABLE public.user_ai_routing_preferences
  DROP CONSTRAINT IF EXISTS user_ai_routing_preferences_preferred_provider_code_check;
ALTER TABLE public.user_ai_routing_preferences
  ADD CONSTRAINT user_ai_routing_preferences_preferred_provider_code_check
  CHECK (preferred_provider_code IN ('openai','claude','gemini','openrouter','moonshot','zai','minimax'));

INSERT INTO public.app_settings (key, value, description) ... -- feature_byok_providers = 'true'::jsonb
INSERT INTO public.app_settings (key, value, description) ... -- feature_user_ai_oauth = 'true'::jsonb
```

Migration B ships in the same HEAVY PR as the activation point, guarded by the `postora.user_ai_oauth_code_deployed` GUC
so no ordinary migration runner can open the feature before the new Edge code is deployed. `scripts/db-harness.sh` proves
both the refusal without the GUC (and that `feature_user_ai_oauth` remains `'false'`) and the success with the GUC.
`supabase/tests/byok_provider_keys.sql` verifies the `ai_providers` FK rows, the widened codes, `preferred_auth_method`,
and `feature_byok_providers = true` after B runs.

### 4.4 Regenerated types

`src/integrations/supabase/types.ts` gains `preferred_auth_method` and the new RPC signatures. Regenerate, do not hand edit.

### 4.5 SQL test suites (registered in the `SUITES` array of `scripts/db-harness.sh`, documented in `supabase/tests/README.md`)

`supabase/tests/user_ai_oauth_connections.sql` (new; rolls itself back; Vault is present in the harness since step 4b):

1. Privileges: every new function is executable by `service_role` only; `anon` and `authenticated` cannot select, insert,
   update or delete the table (run under `SET ROLE`, from a superuser session, so the checks are not vacuous).
2. Tenancy: user A's state cannot be consumed with `p_user_id = B`; returns false; A's state row and B's (absent)
   connection are unchanged; no Vault secret was created.
3. Cross-scope, both directions: the user consume function returns false for a `scope_kind = 'platform'` state and leaves
   it in place; the platform function `consume_state_and_save_ai_oauth_credentials` returns false for a user-scope state
   and leaves it in place.
4. Two users, same OAuth provider: two rows, two distinct secret ids, two distinct secret names; reading A never returns
   B's credential; the platform row for the same provider is byte-for-byte unchanged throughout.
5. Replay: a second consume of the same state returns false and does not bump `revision`.
6. Refresh fence: a stale lease token cannot complete or fail; complete bumps `revision`; complete on a
   `reauth_required` row returns false.
7. `mark_user_ai_oauth_reauth` with a stale `p_expected_revision` is a no-op; with the current one it flips the status
   and clears the lease; a later refresh completion cannot undo it; a fresh consume can.
8. Disconnect removes the user's pending states, the row and the Vault secret, and removes nothing belonging to another
   user, to the platform scope, or to Higgsfield (a `provider_code = 'higgsfield'` user-scope state survives).
9. `auth.users` delete cascades to the row and the trigger removes the secret.
10. `begin_user_ai_oauth_state` replaces the earlier pending state of the pair and refuses the seventh pending state.
11. NULL `p_user_id` raises on every function.

`supabase/tests/user_ai_oauth_connections_race.sql` (new; `dblink`, commits its fixtures, guarded by the
`current_database()` check the existing `ai_oauth_atomic_state_consume.sql` uses, owns and removes only rows it created):
disconnect versus consume in both commit orders ends with zero rows and zero secrets for the pair, and a real `Lock` wait
is observed.

`supabase/tests/byok_provider_keys.sql` (edited): the three `ai_providers` FK rows (`moonshot`, `zai`, `minimax`), the three new codes accepted by `user_ai_provider_keys` and `save_user_ai_provider_key` (and `user_ai_routing_preferences` once B runs), an unknown code still refused, `preferred_auth_method` defaults to `api_key`, `oauth` with `gemini` refused, the lock-expression assertion still passes, and `feature_byok_providers` is `true` after Migration B.

### 4.6 Higgsfield state hardening

`_shared/higgsfield-oauth.ts` `consumeOAuthState` adds `.eq("provider_code", HIGGSFIELD_PROVIDER_CODE)` to its `.delete()`
chain and `.eq("scope_kind", expectedScope)` whenever `expectedScope` is provided (so `higgsfield-oauth/index.ts`'s
single callback route can continue passing `undefined` when handling either scope, while scoped callers isolate scopes
at delete time). One Deno test proves non-Higgsfield and wrong-scope state rows are untouched.

## 5. Edge: shared modules

### 5.1 Scope parameter, not a fork

`_shared/aiOAuth/clients.ts`

- `export type OAuthScope = { kind: "platform" } | { kind: "user"; userId: string };`
- `USER_OPENROUTER_CALLBACK_PATH = "/settings/ai/oauth/openrouter/callback"`. `OAUTH_CLIENTS.openrouter.redirectUri` takes
  optional `scope` (defaulting to `{ kind: "platform" }`) and returns the admin path for `platform` and the user path for
  `user`. Both are built from `appOrigin()`.
- `USER_OAUTH_PROVIDERS`: `["anthropic", "openai-codex", "openrouter", "kimi-coding", "minimax-code", "zai-coding"] as const`, without `xai`.

`_shared/aiOAuth/loginFlow.ts`

- `LoginDeps` gains `scope?: OAuthScope` (default `{ kind: "platform" }`, so all existing platform callers and tests keep
  working without edits to their assertions).
- All `oauth_states` PostgREST table operations go through `scopedStates(deps, { userId?: string })`, which always filters
  `scope_kind` and filters `user_id` from `deps.scope.userId` (user scope) or explicit `userId` (platform scope). A source
  test asserts `from("oauth_states")` appears nowhere in `loginFlow.ts` outside `scopedStates`.
- `deleteExpiredStateRows` replaces direct PostgREST `from("oauth_states").delete()` with
  `admin.rpc("purge_expired_oauth_states", { p_now: new Date(now).toISOString() })`.
- Starts: platform keeps direct insert; user-scope `startLogin` and `startDeviceLogin` call
  `admin.rpc("begin_user_ai_oauth_state", ...)` (mapping `false` return to `AiOAuthError("too_many_pending", ...)`).
- Consume calls select the RPC by scope: platform keeps `consume_state_and_save_ai_oauth_credentials`, user-scope
  `finishLogin` and `pollDeviceLogin` call `consume_state_and_save_user_ai_oauth_credentials` with `p_user_id: scope.userId`.
- `cancelPendingProviderLogins` is NOT reused for user scope.

`_shared/aiOAuth/credentials.ts`

- `CredentialDeps` gains `scope?: OAuthScope` (default `{ kind: "platform" }`). An internal table maps each of the five
  operations (`get_*_credentials`, `claim_*_refresh`, `complete_*_refresh`, `fail_*_refresh`, `release_*_refresh`) to its
  platform or user RPC name and adds `p_user_id` for the user scope.
- `getFreshOAuthCredential` returns `{ apiKey, revision }` (`revision: number | null`; `null` for the platform scope).
- New `forceRefreshOAuthCredential(deps, provider, staleRevision, signal)`: under the lease, refreshes only if the stored
  revision still equals `staleRevision`; otherwise returns the newer credential. Providers without a refresh grant
  (`openrouter`) return `{ reauthRequired: true }` / non-refreshable.

### 5.2 User tiers in the fallback chain

`_shared/ai-fallback.ts`

- `AiTier` gains a third member:
  `{ provider; model; credentialSource: "user"; authMethod: "oauth"; oauthProvider: OAuthProviderId; userId: string }`.
  It carries no credential. `callAiChain` keeps requiring `apiKey` for a user tier whose `authMethod` is not `oauth`.
- One endpoint source for user credentials (both `api_key` and `oauth`): for `credentialSource === "user"`, **NEVER**
  call `loadOpenAiCompatibleBase` (`ai_providers.api_endpoint`) in either `ai-fallback.ts` (guard BEFORE line 534) or
  `ai-agent-reply/index.ts` (`dispatchChatCompletion`). Resolve user endpoints strictly from a code-level fixed map
  extended with `https://api.kimi.ai/coding/v1/chat/completions`, `https://api.z.ai/api/coding/paas/v4/chat/completions`,
  and `https://api.minimax.io/v1/chat/completions`, throwing if absent. Canary-host tests are required for both sites
  (`ai-fallback-chain.test.ts` and `ai-agent-reply`) proving an admin edit to `ai_providers.api_endpoint` cannot
  redirect a user credential.
- In `ai-fallback.ts:499`, set `attempt.authMethod = tier.authMethod` for user OAuth tiers as well as platform tiers.
- Dispatch of a user tier:

  | tier | transport |
  |---|---|
  | API key, `openai` / `claude` / `gemini` / `openrouter` | unchanged |
  | sign-in, `openrouter` | fetch the credential, then the unchanged OpenAI-compatible path for `openrouter` |
  | sign-in, `anthropic` / `openai-codex` | `callOAuthTier` with the user scope |
  | sign-in or API key, `moonshot` / `zai` / `minimax` | the text-only bearer transport in `piCall.ts` (MiniMax adds `reasoning_split: true` and strips the leading think block) |

- A request that carries `tools` for a text-only provider is skipped before any network call (section 3.2).
- `ProviderHttpError` gains `authMethod` and `credentialRevision`, filled from the credential actually used for the call.
- How a sign-in rejection surfaces: `callPiOAuth` returns a synthetic response whose `x-oauth-upstream-status` header
  carries the provider's status (`chainTier.ts:157` already reads it). For the user scope, `callOAuthTier` turns an
  upstream 401 or 403 that survived the retry below into the outcome `{ error: "oauth_credential_rejected", status,
  revision }`, and the chain raises `ProviderHttpError` with `credentialSource: "user"`, `authMethod: "oauth"` and that
  revision. The `openrouter` sign-in tier uses the plain transport, so its 401 is already a `ProviderHttpError`; the
  dispatch attaches the revision it fetched.
- Refresh and retry happen inside the tier, not after the chain. In `callOAuthTier` (user scope), on an upstream 401 or
  403: if the provider is refreshable, call `forceRefreshOAuthCredential` with the revision that was sent, then retry
  the same request once with the new credential, all inside the tier's existing deadline. A request that already
  produced tool calls or side effects is not retried; the existing auth-action safety rules decide that, as they do for
  the platform tier. If the provider is not refreshable, or the refresh reports re-authorisation, or the retry is
  rejected again, the tier ends with the outcome above. Under `user_first` the chain then moves on to the Postora
  tiers as usual.

`_shared/aiOAuth/chainTier.ts`

- `callOAuthTier` takes the scope. For the user scope it does not consult `feature_ai_provider_oauth`,
  `ai_providers.is_active` or the synced `ai_models auth_method = 'oauth'` catalogue: those describe the platform
  connection. It consults `feature_user_ai_oauth` (with the user's override), the `user_ai_oauth_providers` allow-list
  and the connection status instead.
- The tool gates (`feature_ai_oauth_tools_claude`, `feature_ai_oauth_tools_codex`, `feature_ai_text_auth_lists`) apply
  to both scopes. They are properties of the transport, not of who owns the credential. The user scope replaces only
  the `feature_ai_provider_oauth` term of that conjunction with `feature_user_ai_oauth`.
- Tool-safety state and its keying. `OAuthContinuation` and `AuthActionLedger` are created once per request in memory
  (`ai-agent-reply/index.ts:1903-1905`), so they cannot cross users. `OAuthContinuation` is keyed by
  `(provider, model, canonical message)` (`toolTranscript.ts:102-115`), not by credential. Within one request a native
  turn produced under one credential could otherwise collide with the other scope's credential of the same provider and
  model when a `user_first` chain falls through. The plan adds credential scope (`"platform" | "user"`, defaulting to
  `"platform"`) to `remember`, `lookup`, **and** `hasCodexCall` in `toolTranscript.ts`, so a native turn or Codex tool
  call ID is only ever matched against the scope that produced it.
- Tool recovery & user OAuth tiers in v1 (P0-2 / §15.9): `agentRecoveryReadiness.ts:9` and `agentRecovery.ts:4` exclude
  non-platform/OAuth tiers from tool recovery. Therefore v1 ships with native OAuth function-tools **off/skipped** for
  user-scope `anthropic` and `openai-codex` OAuth tiers (`user_ai_tier_skipped` log row; `user_first` falls back to
  Postora tiers; `user_only` fails with `AI_USER_PROVIDER_TOOLS_UNSUPPORTED`; `openrouter` PKCE sign-in yields an
  OpenRouter API key and supports full tools). `authConfigured` (`ai-agent-reply/index.ts:1902`) stays gated to tiers
  permitted to run tools; text-only user OAuth turns do not activate tool recovery.

`_shared/ai-user-routing.ts`

- Provider allow-list becomes the seven codes. The select adds `preferred_auth_method`.
- `api_key` path: unchanged (snapshot RPC, `updated_at` equality).
- `oauth` path: resolve `feature_user_ai_oauth` and the allow-list (a failed read throws), then
  `get_user_ai_oauth_statuses(p_user_id)`. Outcomes:
  - no row: `reason: "user_oauth_missing"`;
  - `reauth_required`: `reason: "user_oauth_reauth_required"`;
  - flag or allow-list off: `reason: "user_oauth_disabled"`;
  - connected: `userTier` is the OAuth variant and `oauthRevision` is recorded on the route.
  In the three non-connected cases `userTier` is absent and `allowPlatformFallback` follows the mode, as for
  `user_key_missing` today. A failed read throws; it is never one of these reasons (Rule 3).
- The model id is passed through after a shape check (`^[A-Za-z0-9._:/@-]{1,200}$`); a provider rejecting an unknown model
  is an ordinary provider error and never invalidates the credential.
- `invalidateRejectedUserTier` and the 4 inline invalidation sites (`generate-caption/handler.ts` :234/:898/:1284,
  `generate-hashtags/handler.ts` :224): branch on `tier.authMethod === "oauth"`. For `oauth` on status 401 or 403, map
  provider code -> `oauthProviderForCode(provider)` and call `mark_user_ai_oauth_reauth(p_user_id, p_oauth_provider,
  p_expected_revision := error.credentialRevision, ...)`, throwing if `oauthRevision` is missing. It never refreshes and
  never retries (that already happened inside the tier). A refresh that reported re-authorisation has already set the
  status through `fail_user_ai_oauth_refresh`, and the mark is then a no-op. A concurrent call that already refreshed
  bumped the revision, so a stale revision's rejection marks nothing. The API key path keeps `markUserKeyInvalid` with
  its `updated_at` equality. The two paths never touch each other's row.
- Add `AI_USER_OAUTH_REAUTH_REQUIRED` in `_shared/ai-routing-errors.ts` and extend `ai-agent-reply/index.ts` (:1999-2008
  for failure logging / `auth_method` classification and :2028-2032 for `user_only` 401/403 refusal mapping to
  `AI_USER_KEY_INVALID` / `AI_USER_OAUTH_REAUTH_REQUIRED` / `AI_USER_PROVIDER_TOOLS_UNSUPPORTED`).

Callers: `ai-agent-reply/index.ts` (`dispatchChatCompletion` must route `credentialSource === "user" && authMethod === "oauth"`
with the fixed user endpoint map and without ever calling `loadOpenAiCompatibleBase`),
`generate-caption/handler.ts` (three call sites), `generate-hashtags/handler.ts`,
`ai-knowledge-excel-worker/websiteSetup.ts`, `ai-config/userOverrideActions.ts`. Each already goes through
`resolveUserAiRoute` and `composeAiTiers`; the change per caller is to pass the user id into the chain and to map
`AI_USER_PROVIDER_TOOLS_UNSUPPORTED`, `AI_USER_OAUTH_REAUTH_REQUIRED`, and the three new reasons to a user-facing message.

### 5.3 Model lists for user credentials

The shared `ai_models` catalogue with `auth_method = 'oauth'` is written by the admin sync from the platform connection.
It is never written, and never read as an authority, with a user's credential.

- `_shared/aiOAuth/models.ts` gains `listUserProviderModels(provider, credential, fetch, signal)`, a thin wrapper over the
  existing `listLiveOAuthModels` and `fallbackOAuthModels`. It returns `{ models, source: "live" | "fallback" }` to the
  calling user only.
- Results are memoised per isolate by `(user_id, oauth_provider or provider_code, revision or key updated_at)` for
  15 minutes (`OAUTH_MODEL_CACHE_TTL_MS`). Nothing is stored in the database.
- The four existing API key providers keep their list from `ai_models auth_method = 'api_key'`.
- `moonshot`, `zai` and `minimax` API keys use the live list from their coding endpoint, because the catalogue rows for
  those codes describe different endpoints.

## 6. Edge: functions

### 6.1 New function `supabase/functions/user-ai-provider-auth/` (`index.ts`, `handler.ts`, `validation.ts`, tests)

The admin function `ai-provider-auth` is not widened: its first check stays `isAdmin`, and no code path lets a non-admin
reach a platform row. The new function follows `ARCHITECTURE.md`'s Edge Function shape and the `user-ai-providers`
pattern: the caller's JWT is verified with an anon client, a service-role token is rejected, the user id comes from the
verified token only and a `user_id` in the body is ignored. Every database call passes that id as `p_user_id`.

Actions (`POST`, JSON body `{ action, ... }`):

| action | body | result |
|---|---|---|
| `capabilities` | none | `{ enabled, providers: [{ oauth_provider, provider_code, flow, fallback_flow, enabled, supports_tools, connection: { status, account_label, expires_at, connected_at } or null }] }` |
| `start` | `oauth_provider` | `{ authorize_url, flow }` (PKCE paste and PKCE callback) |
| `finish` | `oauth_provider`, `pasted` | `{ connection }` |
| `start_device` | `oauth_provider` | `{ attempt, verification_uri, user_code, interval, expires_at }` |
| `poll` | `oauth_provider`, `attempt` | `{ status: "pending" or "slow_down" or "connected" or "expired" or "denied", connection? }` |
| `cancel_device` | `oauth_provider`, `attempt` | `{ cancelled }` |
| `disconnect` | `oauth_provider` | `{ disconnected }` |
| `test` | `oauth_provider` | `{ ok, model? }` |
| `list_models` | `oauth_provider` | `{ models, source }` |

- `enabled` in `capabilities` is the resolved `feature_user_ai_oauth`; per provider it is that and membership of the
  allow-list. A read failure fails the whole action with 503; the response never says "not connected" because a read
  failed.
- `start`, `finish`, `start_device` and `poll` require the flag and the allow-list. `disconnect`, `cancel_device` and
  `capabilities` do not. `test` and `list_models` require a connected row.
- `account_label` is whatever the login flow already derives (an email or account name). No token, code, verifier, state
  value or secret id appears in any response or log line.
- Validation refuses `xai` and any id outside `USER_OAUTH_PROVIDERS` before any database call.

### 6.2 Refusals and logging (Rule 4, §13, §17)

Every early return that refuses work writes one `system_logs` row through the same `refusal()` helper shape as
`ai-provider-auth/handler.ts`: function name, action, user id, OAuth provider (only if it passed the allow-list of ids),
a reason from a closed enum (`unauthenticated`, `service_role_token`, `invalid_body`, `unknown_provider`, `flag_off`,
`provider_disabled`, `flag_read_failed`, `rate_limited`, `state_mismatch`, `state_expired`, `exchange_failed`,
`not_connected`, `status_read_failed`, `too_many_pending`), and the HTTP status. Upstream error text passes through
`redactProviderError` with the known secrets. Tests assert that a canary token, code, verifier and state placed in the
inputs appear in no log row and no response body.

### 6.3 Rate limiting

- Structural, in SQL: at most one pending state per `(user, OAuth provider)` and at most six pending user-scope AI states
  per user (`begin_user_ai_oauth_state`).
- Per isolate, best effort: `start`, `start_device`, `finish`, `test` at 10 per 10 minutes per user and action (the
  existing limiter); `list_models` at 20; `disconnect` and `capabilities` unlimited.
- `poll` has its own rule: the server refuses a poll that arrives sooner than the provider's `interval` after the last
  one for the same attempt (stored on the state row, as the admin flow already does for its lease) and answers
  `slow_down` without calling the provider. The attempt ends at its `expires_at`.

### 6.4 Changes to `supabase/functions/user-ai-providers/`

- `PROVIDERS` becomes the seven codes in `validation.ts`, `handler.ts` and their tests.
- `save_key` and `test_key` for `moonshot`, `zai`, `minimax` probe the coding endpoint of section 3.1.
- `list_models` takes an optional `auth_method`; for the three new codes it returns the live list (section 5.3).
- `routing_list_policy` returns, per provider and credential kind, `supports_tools`.
- The `join_waitlist` action is removed, with its validation and tests (section 8).

### 6.5 Registration

`supabase/config.toml` gets a `[functions.user-ai-provider-auth]` entry mirroring `[functions.ai-provider-auth]`. The
implementer also confirms how `user-ai-providers`, which has no entry, is served on the self-hosted stack, and states the
result in the pull request.

## 7. Frontend (`src/features/ai-providers/`)

Layering stays `ui -> application -> domain`; only `ui/AiProvidersPanel.tsx` imports `infrastructure/`;
`tests/architecture.test.ts` is not relaxed.

| file | change |
|---|---|
| `application/ports.ts` | `PROVIDERS` becomes seven codes. New `UserAiOAuthGateway` port and the types `UserOAuthProviderId`, `UserOAuthFlow`, `UserOAuthConnection`, `UserOAuthCapabilities`, `DeviceAttempt`, `DevicePollResult`. `AiRoutingPreference` gains `preferredAuthMethod`. `listModels(provider, authMethod)`. `joinWaitlist` and `isOnWaitlist` are removed. |
| `infrastructure/userAiOAuthGateway.ts` (+ test) | new; invokes `user-ai-provider-auth`; parses every response with zod; maps a failed call to a typed error, never to an empty list. |
| `infrastructure/supabaseAiProvidersGateway.ts` (+ test) | reads and writes `preferred_auth_method`; `listModels` passes `auth_method`; waitlist methods removed. |
| `ui/useUserAiOAuth.ts` (+ test) | new; React Query hooks for capabilities, start, finish, device start, poll, cancel, disconnect, test. Polling uses the server's `interval`, stops on unmount, on cancel, on a terminal status and at `expires_at`. |
| `ui/AiProviderSignInList.tsx` (+ test) | new; replaces the "Coming soon" list in sign-in mode. One row per OAuth provider: status badge (Connected, Needs sign-in again, Not connected, Unavailable), account label, Connect, Test, Disconnect with a confirmation dialog. |
| `ui/DeviceCodeDialog.tsx` (+ test) | new; verification link (opens in a new tab), user code with a Copy button, countdown to expiry, live polling state, Cancel. For Codex it offers "Use a pasted code instead", which starts the PKCE paste flow. |
| `ui/PkcePasteDialog.tsx` (+ test) | new; "Open the sign-in page" link, a field for the pasted code or URL, Finish. |
| `ui/AiProviderKeysCard.tsx` (+ test) | sign-in mode renders `AiProviderSignInList`; key mode lists seven providers (Kimi only if the probe in 3.1 passed). The keys `aiProviders.keys.comingSoon` and `aiProviders.keys.signInButton` are removed. |
| `ui/AiRoutingCard.tsx` (+ test) | the provider picker lists `(provider, credential kind)` pairs built from active keys and connected sign-ins; the model picker loads models for the chosen pair; text-only providers are disabled in the `agent` row and labelled in the `*` row; a connection in `reauth_required` shows as such and is not selectable. |
| `ui/useAiProviderModels.ts`, `ui/useAiRoutingPreferences.ts` (+ tests) | carry the credential kind. |
| `ui/AiProvidersPanel.tsx` (+ test) | composition root: builds both gateways and passes them down; no longer renders the waitlist card; also exports `UserOpenRouterCallbackScreen` (below). |
| `ui/CodexWaitlistCard.tsx`, `ui/CodexWaitlistCard.test.tsx` | deleted. |
| `tests/fixtures.tsx`, `tests/featureFlag.test.tsx` | waitlist methods removed from `fakeGateway`; a fake OAuth gateway added. The flag test keeps asserting that a stored `false` hides the panel (that is the kill switch). |
| `index.ts` | exports `UserOpenRouterCallbackScreen`. |

OpenRouter return route:

- `src/lib/higgsfieldOAuthReturn.ts`: new `USER_OPENROUTER_CALLBACK_PATH = "/settings/ai/oauth/openrouter/callback"`,
  added to `DEDICATED_OAUTH_CALLBACK_PATHS`. Without that entry `shouldForwardSocialOAuthToProfiles` sends any
  `?code=&state=` URL to `/profiles`.
- `src/pages/UserAiOpenRouterCallback.tsx`: a thin page that renders `UserOpenRouterCallbackScreen` inside the normal
  authenticated layout (not `AdminLayout`). The screen mirrors `AiOpenRouterCallbackPanel`: it reads the address bar once
  (guarded against the development double effect, because the code is single use), calls `finish` with the whole address,
  and returns to `/settings` on success.
- `src/components/AnimatedRoutes.tsx`: the route, behind the ordinary authenticated guard. The admin route at line 227 is
  untouched, and the two paths differ, so neither flow can land on the other's page.

Feature flags: `src/hooks/useFeatureFlags.tsx` gains `feature_user_ai_oauth` → `userAiOAuth` (in `FLAG_KEYS`,
`FLAG_KEY_MAP`, labels, `DEFAULT_FLAGS` as `false`, `baseFromDb`, and `VISIBILITY_FLAG_KEYS`, for the same reason
`byokProviders` is there). `src/pages/admin/AdminFeatureFlags.tsx` lists it. The panel itself takes sign-in
availability from the `capabilities` action, which is the server's answer, not from the browser's flag read.

i18n: every new string is `t("aiProviders.signIn.<key>", "English default")` with an Arabic entry under `aiProviders` in
`src/i18n/locales/ar/accounts.json`. Removed keys (`aiProviders.waitlist.*`, `comingSoon`, `signInButton`) are deleted
from that file. The hard-coded English toasts in `ui/useAiProviderKeys.ts` are converted on the lines this change touches.

## 8. Waitlist removal (Zero Dead Modules)

Removed: `ui/CodexWaitlistCard.tsx` and its test; `joinWaitlist` and `isOnWaitlist` from the port, the gateway, its test
and the fixtures; the `join_waitlist` action from `user-ai-providers` (`handler.ts`, `validation.ts`, tests); the waitlist
i18n keys. Kept: the table `public.ai_provider_waitlist`, its policies and its rows.

Consequence, stated for the debate: a browser tab still running the old bundle after the deploy can click "Join waitlist"
and gets an "unknown action" error. The panel is hidden for everyone without an override until migration B, so the
affected population is the handful of pilot users with an override, for the minutes until they reload.

## 9. Security invariants (each has a test named in section 12)

1. **No cross-tenant read or write.** Every user-scope statement carries `user_id = p_user_id`; the primary key, the lock
   key and the Vault secret name all include the user id.
2. **No collision with the platform scope.** Different table, different secret names, different lock namespace, different
   RPC names, different Edge Function, `scope_kind` filtered on both sides, cross-scope consume proven false both ways.
3. **Login binding.** A state row is bound to the user who started it; the PKCE verifier and the device nonce live only
   on that row. Another user's code or state cannot be finished into this account, which also closes login CSRF (an
   attacker cannot attach their own provider account to a victim and then read the victim's prompts there).
4. **The user id comes from the verified JWT only.** Body `user_id` is ignored; a service-role bearer is refused.
5. **Credentials exist only in Vault and in memory for one call.** They are never returned, never logged, never put in a
   tier object, an error message or a `system_logs` row.
6. **A user credential is only ever sent to the fixed endpoint for its provider** (the bearer transport's own map and
   the `getAiEndpoint` built-ins), with `redirect: "error"`. No admin-editable or user-supplied URL is involved.
7. **A failed read is an error.** Flag, allow-list, status, credential and preference reads each have a distinct failure
   path; none of them collapses into "off", "not connected" or "no preference".
8. **Monotonic status.** `reauth_required` leaves only through a fresh login. A late refresh completion, a flag flip or a
   retry cannot restore `connected`.
9. **Exact-revision invalidation.** A 401 marks only the credential revision that was actually sent.
10. **No silent paid fallback.** No cross-kind fallback; `user_only` never reaches Postora tiers; every skip writes a log
    row.
11. **Kill switches fail closed for admission and never block disconnect.**
12. **`SUPABASE_SERVICE_ROLE_KEY` stays server-side**; the browser has no grant on the new table.

## 10. Known risks the owner accepted, and what limits them

- A provider may block or object to subscription sign-in from a hosted product, or ban the accounts involved. Limits: the
  per-provider allow-list, the global flag, and a UI notice at connect time that the user is linking their own
  subscription under that provider's terms. The exact wording is Waleed's; the plan reserves the i18n key
  `aiProviders.signIn.riskNotice`.
- All user subscriptions call the providers from one server address. A provider-side rate limit or block on that address
  affects every user of that provider at once. The kill switch is the response; there is no technical mitigation in v1.
- Postora holds users' refresh tokens. Limits: Vault only, service-role only, deleted on disconnect and on account
  deletion.
- Z.ai sign-in mints a project key in the user's Z.ai account (`mintZaiProjectToken`). v1 mirrors the admin flow and does
  not revoke that key at the provider on disconnect; the user is told to remove it in their Z.ai console. Follow-up issue.

## 11. Rollout order (Rule 2)

1. Waleed's card: approve the snapshot and the apply of A1 and A2.
2. Follow the four-step protocol documented in `20261206120000_ai_oauth_atomic_state_consume.sql`: pause the edge
   deploy, snapshot the database and keep the receipt, apply A1 then A2 as `supabase_admin`, run the post-apply checks
   below, unpause.
3. Post-apply checks (read only): `user_ai_oauth_connections` exists with RLS on; the eleven functions exist with
   `service_role`-only execute; `user_ai_provider_keys` CHECK lists seven codes; `preferred_auth_method` exists with
   default `api_key`; `feature_user_ai_oauth` is `false`; today's "Your AI providers" flow still saves and tests a key
   (the deployed code against the new schema).
4. Merge the single HEAVY pull request after all gates and Waleed's merge card. The merge deploys the frontend and syncs
   the edge functions; confirm the new function directory is on the functions volume with matching SHA256 per
   `docs/runbooks/deploy-edge-function.md`.
5. Pilot: set `user_feature_overrides` for `feature_byok_providers` and `feature_user_ai_oauth` on the pilot account, and
   walk each of the six sign-ins, a caption, a hashtag run and an agent reply, a forced `reauth_required`, and a
   disconnect. Drive it in the logged-in browser (the MCP key is not the pilot user).
6. Apply Migration B (`20261208130000_user_ai_providers_open_to_all.sql`) with
   `SET postora.user_ai_oauth_code_deployed = true` after Waleed's card and snapshot (the GUC + A2 precondition check
   prevent B from running before the new Edge code is deployed).
7. Rollback at any point after step 4: set `feature_user_ai_oauth` to `false` (sign-in stops being admitted and used;
   API keys keep working), or `feature_byok_providers` to `false` (everything returns to Postora routing). Neither needs
   a deploy. A1 and A2 are additive and are not rolled back.

## 12. Tests and CI

Deno (new or extended, hermetic, loopback only):

- `_shared/aiOAuth/loginFlow.test.ts`: every existing platform test unchanged (with `purge_expired_oauth_states` RPC
  mocked for the sweep); user-scope variants of PKCE start/finish, device start/poll/cancel, cross-user state isolation,
  OpenRouter user redirect URI, `too_many_pending`, and a source test asserting `from("oauth_states")` appears nowhere
  outside `scopedStates`.
- `_shared/aiOAuth/credentials.test.ts`: user-scope RPC names (`*_user_ai_oauth_*`) and `p_user_id`; `revision` returned;
  `forceRefreshOAuthCredential` with stale vs already-rotated revision and non-refreshable `openrouter`.
- `_shared/aiOAuth/chainTier.test.ts`, `piCall.test.ts`: user-scope gates; text-only refusal of `tools`.
- `_shared/ai-user-routing.test.ts`: the `oauth` outcomes of section 5.2, each read failure throwing, no cross-kind
  fallback, exact-revision marking, missing-`oauthRevision` throw, `oauthProviderForCode` mapping, and
  `invalidateRejectedUserTier` neither refreshing nor retrying.
- `_shared/ai-fallback-chain.test.ts`: the dispatch table of section 5.2; canary-host test proving user tiers
  (`api_key` and `oauth`) never call `loadOpenAiCompatibleBase` even when `ai_providers.api_endpoint` is set to a
  canary host; `attempt.authMethod = tier.authMethod` for user OAuth tiers; the in-tier refresh and single retry; a
  rejection after the retry carries the revision that was sent.
- `_shared/aiOAuth/toolTranscript` (in `piCall.test.ts` or `toolTranscript.test.ts`): a turn remembered under the user
  scope is not returned by `lookup` or matched by `hasCodexCall` for the platform scope, and the reverse.
- `user-ai-provider-auth/handler.test.ts`, `validation.test.ts`: every action; every refusal writes its log row; the
  canary redaction test; body `user_id` ignored; service-role token refused; an admin's platform connection is neither
  listed nor changed by any action.
- `user-ai-providers/handler.test.ts`, `validation.test.ts`: seven codes; `join_waitlist` gone.
- `generate-caption` / `generate-hashtags` tests: all 4 inline invalidation sites branch on `tier.authMethod === "oauth"`.
- `ai-agent-reply` suites: canary-host test in `dispatchChatCompletion`; user OAuth tier with and without tools (native
  OAuth tools skipped with `user_ai_tier_skipped` / `AI_USER_PROVIDER_TOOLS_UNSUPPORTED` in v1); `:1999-2008` and
  `:2028-2032` handling for user OAuth tiers and `AI_USER_OAUTH_REAUTH_REQUIRED`.
- Higgsfield (`higgsfield-oauth.test.ts`): non-Higgsfield and wrong-scope state rows are untouched by `consumeOAuthState`.

`.github/workflows/ci.yml`: add a named step "Typecheck and test user AI provider sign-in" that runs `deno check` on
`supabase/functions/user-ai-provider-auth/index.ts` and `supabase/functions/user-ai-providers/index.ts` and `deno test`
on the files above that no existing step names. The step is part of the required gate. This goes in the same pull
request because the suites are new; it does not change CI structure or timing rules (the CI critical-path rule applies
to restructuring, which this is not, and the pull request says so).

Vitest: the co-located tests in section 7, plus `tests/architecture.test.ts` unchanged and green.

Verification commands (run from the worktree root):

```bash
# SQL: disposable supabase/postgres container, as the db-harness job in ci.yml starts it
bash scripts/db-harness.sh 'postgres://supabase_admin:postgres@localhost:5432/postgres'

# Deno
deno check --node-modules-dir=none supabase/functions/user-ai-provider-auth/index.ts supabase/functions/user-ai-providers/index.ts supabase/functions/ai-agent-reply/index.ts
# Enumerate files: `deno test` cannot exclude the *.live.test.ts suites, which call real providers (ci.yml does the same).
tests=()
for dir in supabase/functions/user-ai-provider-auth supabase/functions/user-ai-providers supabase/functions/ai-agent-reply; do
  while IFS= read -r file; do tests+=("$file"); done < <(find "$dir" -type f -name '*.test.ts' ! -name '*.live.test.ts' | sort)
done
tests+=(
  supabase/functions/_shared/aiOAuth/loginFlow.test.ts supabase/functions/_shared/aiOAuth/credentials.test.ts
  supabase/functions/_shared/aiOAuth/chainTier.test.ts supabase/functions/_shared/aiOAuth/piCall.test.ts
  supabase/functions/_shared/ai-user-routing.test.ts supabase/functions/_shared/ai-fallback-chain.test.ts
)
deno test --no-config --allow-env --allow-sys=osRelease --allow-read --allow-write --allow-net=127.0.0.1 --node-modules-dir=none "${tests[@]}"

# Frontend
npm run typecheck
npm run test -- src/features/ai-providers src/lib src/hooks
npm run lint
npm run check:i18n
node --test scripts/ci/lint-i18n-regression.test.mjs
node scripts/ci/lint-i18n-regression.mjs --event pull_request --base "$(git merge-base origin/main HEAD)" --head "$(git rev-parse HEAD)" --report "$TMPDIR/lint-i18n.json" --summary "$TMPDIR/lint-i18n.md"

# Graph
graphify update .
```

Guard skills for the implementer (HEAVY): `clean-code-guard`, `test-guard`, `waleed-security-reviewer`. The manager runs
the single final review on the whole pull request.

## 13. Implementation slices (Stage 2)

Each slice is a commit set that leaves the tree green.

1. **Slice 1 — SQL, Plan v2, and shared scope plumbing.** A1, A2, GUC-guarded B, the three SQL suites, `SUITES`
   registration, `supabase/tests/README.md`, `clients.ts`, `loginFlow.ts`, `credentials.ts`, `toolTranscript.ts`,
   Higgsfield filter, and their Deno tests. Gate: `deno check` + all existing & new shared Deno tests green.
2. **Slice 2 — Routing, transports, and Edge functions.** `ai-fallback.ts`, `chainTier.ts`, `piCall.ts`,
   `ai-user-routing.ts`, `ai-routing-errors.ts`, `models.ts`, `user-ai-provider-auth` (new), `user-ai-providers` (seven
   codes, live lists, waitlist action removed), the five callers (`ai-agent-reply`, `generate-caption`,
   `generate-hashtags`, `ai-knowledge-excel-worker`, `ai-config`), `config.toml`, CI step, and all Edge tests.
3. **Slice 3 — Frontend, types, probes, and full gates.** Ports, gateways, hooks, dialogs, cards, callback route,
   flags (including `baseFromDb`), i18n, waitlist deletion, regenerated types, live probes for the UNVERIFIED cells of
   section 3.1 (trimming Kimi API key if its probe fails), and full verification gates.

## 14. Files touched (complete list)

New: the three migrations; `supabase/tests/user_ai_oauth_connections.sql`;
`supabase/tests/user_ai_oauth_connections_race.sql`; `supabase/functions/user-ai-provider-auth/{index,handler,validation}.ts`
and tests; `supabase/functions/_shared/higgsfield-oauth.test.ts`;
`src/features/ai-providers/infrastructure/userAiOAuthGateway.ts` and test;
`src/features/ai-providers/ui/{useUserAiOAuth.ts,AiProviderSignInList.tsx,DeviceCodeDialog.tsx,PkcePasteDialog.tsx}` and
tests; `src/pages/UserAiOpenRouterCallback.tsx`.

Edited: `scripts/db-harness.sh`; `supabase/tests/README.md`; `supabase/tests/byok_provider_keys.sql`;
`supabase/config.toml`; `.github/workflows/ci.yml`;
`supabase/functions/_shared/aiOAuth/{clients,loginFlow,credentials,chainTier,piCall,models,toolTranscript}.ts` and tests;
`supabase/functions/_shared/{ai-fallback,ai-user-routing,ai-routing-errors,higgsfield-oauth}.ts` and tests;
`supabase/functions/user-ai-providers/{handler,validation}.ts` and tests; `supabase/functions/ai-agent-reply/index.ts`;
`supabase/functions/generate-caption/handler.ts`; `supabase/functions/generate-hashtags/handler.ts`;
`supabase/functions/ai-knowledge-excel-worker/websiteSetup.ts`; `supabase/functions/ai-config/userOverrideActions.ts`;
`src/features/ai-providers/{index.ts,application/ports.ts,infrastructure/supabaseAiProvidersGateway.ts,ui/AiProvidersPanel.tsx,ui/AiProviderKeysCard.tsx,ui/AiRoutingCard.tsx,ui/useAiProviderKeys.ts,ui/useAiProviderModels.ts,ui/useAiRoutingPreferences.ts,tests/fixtures.tsx,tests/featureFlag.test.tsx}`
and tests; `src/lib/higgsfieldOAuthReturn.ts`; `src/components/AnimatedRoutes.tsx`; `src/hooks/useFeatureFlags.tsx`;
`src/pages/admin/AdminFeatureFlags.tsx`; `src/i18n/locales/ar/accounts.json`; `src/integrations/supabase/types.ts`.

Deleted: `src/features/ai-providers/ui/CodexWaitlistCard.tsx`, `src/features/ai-providers/ui/CodexWaitlistCard.test.tsx`.

Not touched: `supabase/functions/ai-provider-auth/**`, `src/pages/admin/AiOpenRouterCallback.tsx`,
`src/hooks/ai-config/useAiProviderAuth.ts`, `public.ai_provider_oauth_connections` and its functions,
`public.ai_provider_waitlist`.

## 15. Stage 1b debate resolutions (folded into v2)

- **P0-1 (User endpoint isolation):** `loadOpenAiCompatibleBase` (`ai_providers.api_endpoint`) is never called for
  `credentialSource === "user"` (both `api_key` and `oauth`) in `ai-fallback.ts` (guard before line 534) or
  `ai-agent-reply/index.ts` (`dispatchChatCompletion`). Endpoints resolve strictly from the code-level fixed map
  extended with Kimi Code, GLM Coding Plan, and MiniMax Coding Plan, throwing if absent; canary-host tests cover both.
- **P0-2 (Native OAuth tools in v1):** `agentRecoveryReadiness.ts:9` and `agentRecovery.ts:4` exclude non-platform /
  OAuth tiers from tool recovery, so v1 ships with native OAuth function-tools off/skipped for user-scope `anthropic`
  and `openai-codex` (`user_ai_tier_skipped` log row; `user_first` falls back; `user_only` returns
  `AI_USER_PROVIDER_TOOLS_UNSUPPORTED`). `openrouter` PKCE sign-in yields an API key and supports full tools.
- **P1-1 (`oauth_states` scope & purge):** `scopedStates(deps, { userId })` filters `scope_kind` and `user_id` on every
  PostgREST query; `purge_expired_oauth_states` RPC replaces direct PostgREST delete; `consume_state_and_save_user_ai_oauth_credentials`
  enforces `FOR UPDATE`, `leaseUntilMs > v_cutoff_ms`, dangling secret repair, and unique secret names.
- **P1-2 / P1-3 / P1-4 (Invalidation, `authMethod`, error codes):** All 4 inline invalidation sites + `invalidateRejectedUserTier`
  branch on `tier.authMethod === "oauth"`, map `oauthProviderForCode(provider)`, and throw if `oauthRevision` is missing;
  `attempt.authMethod = tier.authMethod` is set for user OAuth tiers (`ai-fallback.ts:499`); `AI_USER_OAUTH_REAUTH_REQUIRED`
  and `ai-agent-reply/index.ts` (`:1999-2008`, `:2028-2032`) are extended.
- **P1-5 (`OAuthContinuation` scope):** Credential scope (`"platform" | "user"`) added to `hasCodexCall` as well as
  `remember` and `lookup` in `toolTranscript.ts`.
- **P1-6 / P1-7 / P1-8 / P1-9 / P1-10 / P1-14 / #22:** Single-PR GUC-guarded Migration B (`postora.user_ai_oauth_code_deployed`),
  `preferred_provider_code` widening moved from A2 to B, `ai_providers` FK rows added in A2 and `byok_provider_keys.sql`,
  `userAiOAuth` added to `baseFromDb` in `useFeatureFlags.tsx`, and Higgsfield `consumeOAuthState` filters
  `.eq("provider_code", HIGGSFIELD_PROVIDER_CODE)` plus `.eq("scope_kind", expectedScope)` when supplied.
