# Refresh and health coverage for protected Page-linked Meta accounts

**Tier:** HEAVY (token refresh and reconnect state for protected accounts; a migration). **Exception:** none.
**Status:** plan only. Nothing here has been run. No production read or write and no Graph request was made while writing it.
**Tracking:** issue #547. It blocks the fleet and the curemedkw run of the capability backfill (PR #540, section 3.10 of that plan); the backfill's canary may proceed in parallel (owner decision, 2026-12-01).
**Required reading for the implementer:** `ARCHITECTURE.md` (all of it, in particular §12–§17, §23–§28, §37 and §45–§46) and `CLAUDE.md`.

Line numbers were read on `origin/main` at `5d8abb6d`. They drift; the function names are the stable reference.

## 0. Summary

> **Decision of 2026-12-01, after this plan was reviewed (PR #551): the latch was NOT built.**
> The owner chose **option 2, alert only**, for Decision 1. An expired Facebook User grant on a
> protected account is **reported** to the admin and never latches `needs_reauth`. There is **no
> `latch_expired_grant` key** in the rollout setting, and no latch path in the code. Wherever the
> sections below describe the latch or the `latch_expired_grant` flag, they describe a design that
> was considered and rejected — the shipped behaviour is the "with the flag off" behaviour, plus a
> standalone admin alert that does not wait for the overall health percentage. Section 4.1 (the
> latch) is dead text.

A protected Facebook Page or Page-linked Instagram account is refreshed by the Page reconciliation. On success that writer stores a NULL `token_expires_at`. The scheduled sweep selects only accounts with a non-null expiry, so the account is never selected again, and protected Meta accounts are also left out of the health population. An expired Facebook User grant ends a refresh as a silent deferral.

The plan adds a second, small selection to the existing sweep: protected accounts with an unknown expiry are reconciled on a fixed interval measured from their last successful reconciliation, and it brings those accounts into the health population with their own definition of "healthy". An expired User grant is reported, never latched. Everything is behind one setting that is off by default and has a report-only mode.

Two findings need an owner decision before the plan is accepted. They do not block writing or reviewing it.

### Decision 1: an expired User grant would latch every protected Page-linked account, on a cycle

The brief asks that an account whose refresh ends `page_user_grant_expired` surfaces as needs-reconnect with the normal alert. The plan implements that. The consequence must be seen first:

- Nothing renews the Facebook User grant except a reconnect. The reconciliation states it: "A shared-User grant is still never renewed here" (`refresh-tokens/protectedMetaRefresh.ts:19-22`).
- A long-lived User token lasts about 60 days by Meta's documentation. The bootstrap stores the earlier of the token expiry and the data-access expiry as the credential's expiry (`analytics-legacy-bootstrap/provider.ts:131-134`).
- So every protected Page-linked account reaches a known, passed grant expiry roughly every two months, **while its Page token still publishes**. Meta documents that a Page token obtained with a long-lived User token has no expiration date.
- Latching means each such customer is asked to reconnect about every two months. `needs_reauth` does not stop native Facebook or Instagram publishing in `process-post`, but it shows the red reconnect state, takes the account out of the legacy sweep query, and removes its analytics authority (`meta_analytics_current_authority` refuses a `needs_reauth` account).

The options:

1. **Latch**, as the brief says. Honest about the grant; costs every protected customer a reconnect about every two months.
2. **Alert only.** The expired grant is reported to the admin and shown as a warning, the account is not latched, and publishing and its status stay as they are. The Page token is then no longer re-derivable, which is the state every protected account is in today after its grant expires.
3. **Renew the User grant** on the schedule, as a separate follow-up. The database already has a writer that rotates the shared User secret; no service code calls it for renewal. This removes the cycle instead of reporting it. It is a larger change and is not in this plan.

The plan proposed option 1 behind its own flag, `latch_expired_grant`, default `false`. The owner chose option 2, and the flag was not built: the setting carries no latch key at all, and the expired grant is reported to the admin on its own alert. Option 3 gets an issue either way (section 9).

### Decision 2: a reconnect must be able to reach the protected branch

A needs-reconnect state is only useful if reconnecting fixes it. Today it does not for most users: under a global `legacy` mode, OAuth `authorize` takes the protected branch only for a user on the pilot list (`facebook-oauth/protectedPageConnect.ts:153-157, 196-201`). A non-pilot user who owns a protected account reconnects on the legacy branch, which does not renew the protected User grant, and the account latches again on the next sweep.

The plan therefore changes the gate: a user who already owns a protected Meta authority starts `authorize` on the protected branch (section 4). The owner confirms that this gate change is wanted; the alternative is to add each affected user to the pilot list by hand. The gate is live as soon as the function deploys — it is NOT behind the rollout setting — so it is verified on its own right after the merge.

## 1. How it works today

### 1.1 The sweep

`refresh-tokens/index.ts` is the only caller of the protected refresh (`runProtectedRefresh`, `:977`, called at `:1186`, `:1255` and `:1411`). Its scheduled path:

- selects active accounts that are not `needs_reauth` and have a non-null `token_expires_at`, oldest attempt first (`:1309-1319`);
- keeps those for which `tokenNeedsRefresh(platform, token_expires_at)` is true (`:1350`). That function returns false for a null expiry and otherwise checks the platform window, 7 days for Instagram (`_shared/tokenExpiryConstants.ts:83-84, 143-152`). `refresh-tokens/index.ts:1350` is its only caller;
- starts an account only while the worst case for one more account still fits: `SWEEP_BUDGET_MS` 45 s minus `ACCOUNT_WORST_CASE_MS` 24 s (`sweepBudget.ts`), so accounts are started in the first 21 s of a run. A Page reconciliation has a 24 s account budget of its own (`metaPageReconciliationProvider.ts:161-171`). In practice a run starts one or two accounts;
- for each account, calls `runProtectedRefresh` first; a protected Meta account never reaches the legacy code (`:1407-1422`).

The migrations in the repository schedule three jobs with platform filters, of which `refresh-tokens-long-lived` covers `facebook`, `instagram`, `threads` and `linkedin` every six hours (`20260118004934_...sql:36-50`). Those statements target the old cloud URL. What production actually schedules is not known from the repository and is read in section 8.1.

### 1.2 The Page reconciliation

`refreshProtectedPageAccount` in `refresh-tokens/protectedPageReconciliation.ts`:

1. honours the 5-minute attempt cooldown unless bypassed (`:487`);
2. begins a capture with `begin_meta_account_refresh` (operation `facebook_user_token`, one explicit target). The capture transaction stamps `last_refresh_attempt_at`;
3. checks the capture is live and the User grant's known expiry has not passed (`pageAuthorityAdmission`, `:449-459`). A passed expiry returns a **deferral** with reason `page_user_grant_expired` (`:461-470`): no counter, no latch, no alert;
4. reads the protected binding and checks identity agreement;
5. makes three bounded Graph calls with the captured User token: verify the User, find the Page, verify the Page identity (`:627-663`);
6. on success writes with `write_meta_page_reconciliation_success`: the selected account's operational token, an explicit NULL `token_expires_at`, cleared failure evidence, and the fence advanced once: the capability generation for Instagram, the connection version for a Facebook Page (`20261028110000_meta_page_token_reconciliation.sql:93-103, 662-682`);
7. on a classified provider error commits a failure with `record_meta_refresh_failure` (`commitProtectedPageFailure`, `:936-1022`). The policy is `meta_account_refresh_error_policy`: `provider_auth_expired`, `provider_auth_revoked`, `provider_invalid_grant` and `local_no_refresh_material` latch at once; `provider_error`, `provider_permission_denied` and `provider_response_invalid` latch at three; transient categories never latch (`20261027120000_meta_account_refresh_lifecycle.sql:503-545`). When the committed result carries the alert marker, the notification transport sends the failure alert.

So a reconciliation already does what the goal needs: it re-derives the Page token while the grant is valid, and a dead grant becomes a counted, latched and alerted failure. What is missing is that nothing triggers it.

### 1.3 Health

After a sweep, `refresh-tokens` computes a health percentage over active accounts and alerts below 70 %, at most once in 24 hours (`:1785-1870`, constants at `:128-131`). Protected Facebook and Instagram accounts are filtered out of that population (`:1793-1803`). Inside the population, an account with a null `token_expires_at` counts as not healthy (`:1808-1813`).

The `/connection-health` page reads `social_accounts` directly and shows a null expiry as "Unknown — No expiry info" (`src/pages/ConnectionHealth.tsx:79-86`). `check-connection-health` only tests an account on request and has no notion of protected mode (`check-connection-health/index.ts:222-245`).

Publishing has its own detector: `process-post` latches `needs_reauth` when Meta answers a native publish with the exact revoked-grant error (`docs/superpowers/plans/2026-11-21-meta-publish-reauth.md`). An account that posts regularly is therefore already covered at publish time. The gap this plan closes is the idle account and the token that could have been re-derived before a post failed.

## 2. Selection: a separate cadence for unknown-expiry protected accounts

`tokenNeedsRefresh` is not changed. A null expiry keeps meaning "not due by expiry" for every platform.

### 2.1 Which accounts

A new pure module `refresh-tokens/protectedRefreshCadence.ts` decides. An account is a **cadence candidate** when all of these hold:

- `platform` is `facebook` or `instagram`, it is active and not `needs_reauth`;
- `protectedContext.accountMode(account)` is `protected`;
- `token_expires_at` is NULL.

Protected accounts with a **known** expiry are deliberately left to the existing 7-day rule. That includes an account the bootstrap has just installed, which keeps its legacy expiry until its first reconciliation. The capability backfill depends on this: its revert is only possible before the first protected refresh (PR #540, section 3.5), and this plan must not bring that refresh forward.

Direct-login protected Instagram accounts keep a real expiry and stay on the direct path. They are never cadence candidates.

### 2.2 When an account is due

The clock is the **last committed successful reconciliation**, not `last_refresh_attempt_at`. The attempt marker is stamped when the capture begins, so it also moves when the attempt then defers; a clock based on it would treat an account that keeps deferring as freshly handled for a whole interval.

No existing column records a successful reconciliation for both platforms. The capability row carries one for Instagram only, and it is overwritten by the next failure. The plan adds one small bookkeeping table (section 6) with `last_success_at` and the last outcome per account.

An account is due when it has no row, or its `last_success_at` is older than the interval. Among due accounts the order is: never recorded first, then oldest `last_success_at`.

### 2.3 The interval

Every committed reconciliation, success or failure, advances the account's fence. That has a cost, and the cost sets the interval:

| Platform | Fence advanced | What it invalidates |
|---|---|---|
| Instagram | `instagram_account_capabilities.credential_generation` | A Story job in flight fails its next checkpoint and needs a retry (`20261108160000_instagram_story_jobs.sql:136-142`). An Instagram collection job claimed on the old generation is refused when it writes (`context_credential_generation`). Permission evidence is kept. |
| Facebook Page | the connection version and the binding fence | The connection version is part of the Facebook analytics authority (`meta_analytics_current_authority`), and stored permission observations are keyed on that authority, so the Page needs a fresh observation before analytics admits it again. |

Proposed default: **7 days**, configurable from 1 to 30. Seven days bounds how long a revoked grant on an idle account goes unnoticed, and costs each account at most one fence advance a week. The legacy sweep refreshed each account about every 53 days, so this is more frequent than before; the debate round should challenge the number. Verifying what a new Facebook connection version costs the analytics collector is an implementation task (section 7).

### 2.4 Where it sits in the sweep

- The expiry-driven list is built exactly as today.
- Cadence-due accounts are appended **after** it, at most `max_per_run` of them (default 1). Appending after, with a cap, means a cadence account can never take the budget of an account that is about to expire.
- Each appended account passes through the same `mayStartAnotherAccount` check and the same `runProtectedRefresh` call with `trigger: "scheduled"`, so the cooldown, the budget and the failure policy are the existing ones.
- The cadence selection runs only on a scheduled sweep whose platform filter is empty or includes `facebook` or `instagram`. Manual and force requests are unchanged.
- The response gains a `cadence` object: `mode`, `due`, `started`, `backlog`, `oldest_due_days`. Ids only, never a token.

Capacity: with one cadence account per run and four runs a day, 28 accounts a week are reconciled, enough for one pass a week over that many accounts. If the population outgrows it, `backlog` and `oldest_due_days` show it and `max_per_run` is raised. If the oldest due account is more than twice the interval overdue, the health alert of section 3 says so.

### 2.5 Guards

A due account is skipped for this run, without being recorded as an outcome, when:

- `analytics_legacy_bootstrap_enabled` is `true`. The bootstrap's input fence includes the capability and connection rows, so a reconciliation in the middle of a bootstrap run would end that job as `stale_capture`. The job tables are not readable by the service role, so the master switch is the signal;
- the account has an Instagram Story job in a non-terminal phase.

## 3. Health population

Protected Meta accounts stop being filtered out wholesale (`refresh-tokens/index.ts:1793-1803`). A pure function in `protectedRefreshCadence.ts` classifies each one:

| Account | Healthy when |
|---|---|
| Protected, known `token_expires_at` (direct Instagram, or Page-linked before its first reconciliation) | The existing rule: not `needs_reauth` and the expiry is in the future |
| Protected, NULL `token_expires_at` | Not `needs_reauth`, and its `last_success_at` is within twice the interval |
| Any account refused this run with the lifecycle-prerequisite code | Still excluded, as today (`refusedAccountIds`) |

The existing rule counts a null expiry as unhealthy. Adding protected accounts under that rule would report every reconciled account as expired and trip the 70 % alert on the first run, which is why they get their own row above.

Two counts are added to the health alert payload sent to `send-token-failure-alert`: `protectedStaleCount` (NULL expiry and no success within twice the interval) and `grantExpiringCount` (a bound User grant with a known expiry inside 14 days; section 4.3). The implementer confirms that function accepts and renders the two optional fields, and adds them if not.

In `report` mode the classification is computed and logged, and the old population is still the one that drives the alert.

The `/connection-health` page is not changed here. It will keep showing "Unknown" for a reconciled account. Giving it a truthful label needs the cadence data exposed to the browser through a secure read, which is a separate, small change (section 9).

## 4. An expired User grant: needs-reconnect with the normal alert

### 4.1 The change

In `refreshProtectedPageAccount`, `deferStaleAuthority("user_grant")` is reached at two points (`:532` and `:623`). When `latch_expired_grant` is on, those two points call `commitProtectedPageFailure` with the open capture and the category `local_no_refresh_material` instead of returning a deferral.

- That category already exists in the closed list and its policy is "permanent": it counts once and latches at once (`meta_account_refresh_error_policy`). The SQL describes it as "a grant that has no refresh material", which is what a locally expired grant is. No provider evidence is claimed: the category is a `local_` one.
- The committed failure writes `needs_reauth`, the failure count and, subject to the database's own snooze and 24-hour cooldown, the alert marker. `commitProtectedPageFailure` then sends the same failure alert every other latched account gets. Nothing new is added to the alert path.
- The capture-expired case (`"capture"`) stays a deferral. It is a timing problem, not a grant problem.

With the flag off, the deferral stays, and the outcome is recorded in the cadence table so the account is counted in `grantExpiringCount` and reported.

An alternative for the debate: a dedicated category `local_user_grant_expired`. It is more precise in the stored error, and it costs a replacement of the accepted policy function plus the closed category lists in `metaRefreshStore.ts:47-70` and `protectedPageReconciliation.ts:833-862`. The plan prefers the existing category.

One fact to prove in the SQL suite before relying on this: that `begin_meta_account_refresh` returns a capture for an account whose grant expiry has passed, and that `record_meta_refresh_failure` accepts that capture. The TypeScript admission check runs after the capture, which implies it; the test makes it certain. If the database refuses either step, the latch needs a new service-only writer and this section is revised before implementation.

### 4.2 The reconnect must work (the gate change)

`resolveOAuthLifecycleDecision` in `facebook-oauth/protectedPageConnect.ts` computes `protectedPilot` from the pilot list only (`:153-157`). The change: under a global `legacy` mode, `authorize` also takes the protected branch when the authenticated user already owns a protected Meta authority, read with the existing existence-only reader in `_shared/protectedAccountCutover.ts` (`AUTHORITY_TABLES`, `:77-79`). No token column is read.

It applies to every flow that goes through this gate: `facebook-oauth`, `instagram-business-oauth` and `instagram-oauth`. Nothing else in the lifecycle changes: once `authorize` begins a protected attempt, the later steps follow it through `attemptOwned`, as for a pilot user.

Effect: a user with any protected account connects and reconnects all their Meta accounts on the protected branch from then on. That is the per-account cutover applied at the user level, and it is what makes a needs-reconnect state repairable. It also changes behaviour for users the bootstrap has already moved, including before this plan, so it is deployed and verified on its own before the latch is switched on.

### 4.3 Warning before the expiry

The cadence selection reads, for each protected NULL-expiry account, the bound credential's `token_expires_at` through a service-only read that returns the timestamp and never the token (the binding reader the reconciliation already uses, or a narrow RPC if that reader is not usable outside a capture; the implementer decides and states which). A grant inside 14 days of a known expiry is counted in `grantExpiringCount`. No per-customer notice is sent by this plan; the count tells the admin how many reconnects are coming.

## 5. Rate limits

- At most `max_per_run` (default 1, ceiling 3) cadence reconciliations per scheduled run, each three sequential Graph requests with a 4 s timeout, no retry, inside the 24 s account budget (`metaPageReconciliationProvider.ts:83-92`).
- With the schedule in the repository, four runs a day: at most 12 additional Graph requests a day at the default. The real schedule is read in section 8.1 and the figure restated.
- A rate-limited or unavailable answer is a transient category: it holds the count, never latches, and the account simply stays due.
- The cadence never bypasses the 5-minute attempt cooldown and never runs on a manual or force request.
- The latch of section 4.1 makes no provider request at all.

## 6. Migration

One migration, applied before the merge, because merged Edge Function code is deployed within two minutes (`docs/runbooks/deploy-edge-function.md:13`). With the setting absent or `off`, the new code changes nothing.

```sql
BEGIN;

-- Bookkeeping for the protected Page reconciliation cadence. Not an authority:
-- no token, no scope, no identity. A missing or stale row only makes an account due sooner.
CREATE TABLE public.meta_protected_refresh_cadence (
  social_account_id uuid PRIMARY KEY,
  user_id           uuid NOT NULL,
  platform          text NOT NULL CHECK (platform IN ('facebook', 'instagram')),
  last_success_at   timestamptz CHECK (last_success_at IS NULL OR isfinite(last_success_at)),
  last_outcome      text NOT NULL CHECK (last_outcome IN
                      ('refreshed', 'committed_failure', 'deferred', 'local_failure', 'indeterminate', 'unsupported')),
  last_reason       text CHECK (last_reason IS NULL OR last_reason ~ '^[a-z][a-z0-9_]{0,99}$'),
  last_outcome_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (social_account_id, user_id, platform)
    REFERENCES public.social_accounts (id, user_id, platform) ON DELETE CASCADE
);
CREATE INDEX meta_protected_refresh_cadence_due
  ON public.meta_protected_refresh_cadence (last_success_at NULLS FIRST);
CREATE INDEX meta_protected_refresh_cadence_owner
  ON public.meta_protected_refresh_cadence (user_id);

ALTER TABLE public.meta_protected_refresh_cadence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_protected_refresh_cadence FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.meta_protected_refresh_cadence TO service_role;

CREATE FUNCTION public.record_meta_protected_refresh_outcome(
  p_user_id uuid, p_social_account_id uuid, p_outcome text, p_reason text
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp SET lock_timeout = '2s' SET statement_timeout = '4s' AS $fn$
DECLARE v_platform text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_SERVICE_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN
       ('refreshed', 'committed_failure', 'deferred', 'local_failure', 'indeterminate', 'unsupported')
     OR (p_reason IS NOT NULL AND p_reason !~ '^[a-z][a-z0-9_]{0,99}$') THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT a.platform INTO v_platform FROM public.social_accounts a
   WHERE a.id = p_social_account_id AND a.user_id = p_user_id
     AND a.platform IN ('facebook', 'instagram');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_ACCOUNT_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.meta_protected_refresh_cadence AS c
    (social_account_id, user_id, platform, last_success_at, last_outcome, last_reason)
  VALUES (p_social_account_id, p_user_id, v_platform,
          CASE WHEN p_outcome = 'refreshed' THEN clock_timestamp() END, p_outcome, p_reason)
  ON CONFLICT (social_account_id) DO UPDATE SET
    last_success_at = CASE WHEN EXCLUDED.last_outcome = 'refreshed'
                           THEN clock_timestamp() ELSE c.last_success_at END,
    last_outcome    = EXCLUDED.last_outcome,
    last_reason     = EXCLUDED.last_reason,
    last_outcome_at = clock_timestamp();
END;
$fn$;
REVOKE ALL ON FUNCTION public.record_meta_protected_refresh_outcome(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_meta_protected_refresh_outcome(uuid, uuid, text, text)
  TO service_role;

INSERT INTO public.app_settings (key, value, description) VALUES
  ('protected_page_refresh_cadence',
   '{"version":1,"mode":"off","interval_days":7,"max_per_run":1}',
   'Scheduled reconciliation of protected Page-linked Meta accounts with an unknown token expiry. mode: off | report | on')
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';
COMMIT;
```

Notes on it:

- The service role may read the table and may write only through the RPC. The owner foreign key makes a cross-owner row impossible and removes the row with the account.
- The RPC is called by `refresh-tokens` after **every** protected Page outcome, scheduled or manual, so a supervised force refresh also resets the clock. A lost call only makes the account due sooner.
- The setting is parsed strictly by the function: unknown keys, a wrong type, `interval_days` outside 1 to 30 or `max_per_run` outside 1 to 3 read as `off` and log `protected_cadence_settings_invalid`. It is read once per run.
- No existing function or table is altered. If the debate chooses the dedicated failure category of section 4.1, a second migration replaces `meta_account_refresh_error_policy`; it is not proposed here.
- `src/integrations/supabase/types.ts` is regenerated for the new table and function (`ARCHITECTURE.md` §23).

## 7. Tests and files

| File | Change |
|---|---|
| `supabase/migrations/<timestamp>_meta_protected_refresh_cadence.sql` (new) | Section 6. |
| `supabase/tests/meta_protected_refresh_cadence.sql` (new), registered in `scripts/db-harness.sh` | RLS: anon and authenticated cannot read or call. The RPC refuses a non-service caller, a foreign owner, a non-Meta account, an unknown outcome and a malformed reason. `refreshed` sets `last_success_at`; any other outcome keeps it. Deleting the account removes the row. |
| `supabase/tests/meta_page_token_reconciliation.sql` | (Was planned for section 4.1, the latch; the latch was not built, so no change was needed here.) |
| `supabase/functions/refresh-tokens/protectedRefreshCadence.ts` (new) | Pure: settings parser, candidate filter, due ordering, per-run cap, health classification. No Supabase or `fetch` import. |
| `supabase/functions/refresh-tokens/protectedRefreshCadence.test.ts` (new) | Settings: absent, `off`, `report`, `on`, each invalid shape reads as `off`. Candidates: protected with NULL expiry is one; protected with a known expiry, legacy with NULL expiry, `needs_reauth`, inactive and a non-Meta platform are not. Due: no row, old success, recent success, exactly at the interval. Order and cap. Health: each row of the table in section 3. |
| `supabase/functions/refresh-tokens/index.ts` | Read the setting once. Append capped cadence accounts after the expiry-driven list. Record every protected Page outcome through the RPC. Replace the wholesale health exclusion with the classification. Add the `cadence` object to the response. |
| `supabase/functions/refresh-tokens/refreshTokensHandlers.test.ts` | Mode `off`: the selection and the response are byte-for-byte today's. Mode `report`: due accounts are listed, no capture is begun, the old health population drives the alert. Mode `on`: one cadence account is started after the expiry-driven ones; a second waits; a spent budget starts none. The bootstrap switch and an in-flight Story job skip the account. A force request never runs the cadence. |
| `supabase/functions/refresh-tokens/protectedPageReconciliation.ts` | Unchanged. An expired User grant stays a deferral with reason `page_user_grant_expired` at both admission points; the owner decision removed the latch, so no `local_no_refresh_material` commit exists. |
| `supabase/functions/refresh-tokens/protectedPageReconciliation.test.ts` | Flag off: deferral, no failure write, no alert. Flag on: one failure write with that category, `needs_reauth` in the outcome, one alert when the marker is written, none when it is not. Capture expiry still defers in both. |
| `supabase/functions/facebook-oauth/protectedPageConnect.ts` and its tests | `authorize` under global `legacy` takes the protected branch for a user who owns a protected authority; a user who owns none and is not a pilot still takes the legacy branch; every non-`authorize` action is unchanged; a failed authority read falls back to the legacy branch and logs, it does not open the protected branch. |
| `supabase/functions/send-token-failure-alert/` | Accept and render the two optional counts, if it does not already ignore unknown fields. |
| `docs/runbooks/protected-refresh-coverage.md` (new) | The read-only queries of section 8.1, the three settings stages, what to watch, and how to turn it off. `docs-guard` on it. |
| `CLAUDE.md`, Edge Functions table | No new function; no row. |

An implementation task that is research, not code: confirm what a new Facebook connection version does to the analytics collector and to stored permission observations (section 2.3), and state it in the runbook. If a weekly advance breaks Facebook analytics for a day each time, the interval for Facebook Pages is raised or the collector is taught to re-observe.

Gates per `CLAUDE.md`: the implementer runs `clean-code-guard`, `test-guard` and `waleed-security-reviewer`; the manager runs `/code-review` once on the whole PR; CI green on the exact head. The PR contains a migration and auth changes, so it merges only after Waleed's card approval.

## 8. Rollout and verification

### 8.1 Before anything is applied (read-only)

Each query selects no token column and no cron command text (the scheduled statements carry a key).

1. **The real schedule.** `jobname`, `schedule`, `active`, and one boolean for whether the command mentions `refresh-tokens` and one for whether it names `instagram`, from `cron.job`. This fixes the runs-per-day figure of sections 2.4 and 5.
2. **The population.** Count of active protected Meta accounts by platform and by whether `token_expires_at` is NULL; for the NULL ones, the age of `last_refresh_attempt_at`.
3. **The grant expiry distribution** (for decision 1). For each protected Page-linked account, the bound credential's `token_expires_at` reduced to a bucket: unknown, already passed, within 14 days, within 60 days, later. Counts per bucket, and the same per user for the reconnect load.
4. **The reconnect branch** (for decision 2). `credential_facebook_user_mode`, the size of the pilot list, and how many users own a protected account without being on it.

The counts go on the owner card with decisions 1 and 2.

### 8.2 Stages

| Stage | Setting | What happens | Verified by |
|---|---|---|---|
| 0 | Migration applied; setting `off` | Nothing changes | The SQL suite on the harness; the table exists and is empty; a scheduled run's response is unchanged |
| 1 | Merge. Setting still `off` | The sweep and the health block deploy inert. The OAuth gate is NOT inert: it is live for every user who already owns a protected authority | Deployed hashes match the merge commit (`docs/runbooks/deploy-edge-function.md`); one scheduled run with an unchanged result; the post-merge gate check of the runbook |
| 2 | `mode: "report"` | Cadence and health are computed and reported; no capture, no latch, the old health population still drives the alert | The `cadence` object lists the due accounts; it agrees with the queries of 8.1 |
| 3 | `mode: "on"` | Scheduled reconciliations run, one batch per run. An expired grant is reported, not latched | For each reconciled account: a `refreshed` row with a fresh `last_success_at`, `needs_reauth` false, the fence advanced once. Backlog falls run by run. A post still publishes on a reconciled account |

There is no stage 4. The latch was never built (owner decision of 2026-12-01), so there is no flag to switch and no stage after `on`.

Each settings change is a production write under its own approval, made with a guarded update against the value read just before. Stage 2 lasts at least one full day of scheduled runs. Turning it off is one settings write to `mode: "off"`; the table can stay.

The backfill's fleet is unblocked when stage 3 has run for one full interval without an unexpected failure, which is the evidence that reconciled accounts are being refreshed and watched.

### 8.3 Negative checks

- A legacy account with a null expiry is not selected and not reclassified.
- A protected account with a known expiry is not selected by the cadence, so the backfill's revert window is not shortened.
- A manual or force refresh does not run the cadence and still records its own outcome.
- No log line or response contains a token; the functions log is searched by count for token-shaped strings after stage 3's first run.

## 9. Accounts protected before this change, and follow-ups

**Accounts already protected** (the pilot users' accounts and the Page-linked accounts the bootstrap installed before 2026-11-15):

- Those that have been reconciled at least once already have a NULL expiry and have not been refreshed since. They have no cadence row, so at stage 3 they are due at once and are worked through oldest first, one per run.
- Their User grants were issued weeks ago. Some may already be past their known expiry. At stage 3 those are reported; at stage 4 they latch on their first cadence run. The would-latch count of stage 2 says how many, before either happens.
- Those not yet reconciled keep their known expiry and stay on the 7-day rule until their first reconciliation, then join the cadence.
- From the gate change on, their owners reconnect on the protected branch.

**Follow-ups to file when this plan is accepted:**

1. **Renew the Facebook User grant on a schedule** (decision 1, option 3). Heavy. Without it, either customers reconnect about every two months or expired grants are only reported.
2. **A truthful label on `/connection-health`** for protected accounts with an unknown expiry, from the cadence data through a secure read. Medium.
3. **The capability backfill's bootstrap lane and grant age.** The bootstrap verifies a stored legacy User token with Meta before installing. Tokens stored at a legacy connect more than about 60 days ago are likely to fail that check as invalid. This affects how many of the backfill's accounts can be installed at all; it belongs to PR #540 and is reported to its owner, not changed here.

## 10. Open questions

1. Decision 1: latch, alert only, or renew.
2. Decision 2: the gate change, or the pilot list by hand.
3. The interval: 7 days is a proposal; the fence cost for Facebook Pages may argue for longer.
4. Whether `begin_meta_account_refresh` and `record_meta_refresh_failure` accept an account with a passed grant expiry (section 4.1). The SQL test answers it before the latch is implemented.
5. The production cron schedule, which the repository does not show.
6. The `mem0` recall required by `CLAUDE.md` could not be run in the planning session: no `mem0` tool was available. The manager should run it before implementation starts.
