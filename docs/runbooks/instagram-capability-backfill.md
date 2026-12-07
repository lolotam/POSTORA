# Instagram capability backfill runbook

Date: 2026-12-01. Plan: `docs/superpowers/plans/2026-11-30-instagram-capability-backfill.md`
on branch `docs/ig-capability-backfill-plan` (head `38d0b73c`). Scripts:
[`scripts/ops/instagram-capability-backfill-inventory.sql`](../../scripts/ops/instagram-capability-backfill-inventory.sql)
and
[`scripts/ops/revert-instagram-capability-bootstrap.sql`](../../scripts/ops/revert-instagram-capability-bootstrap.sql).

> **This runbook authorizes NOTHING.** Every production step below is listed so
> it can be reviewed, not so it can be run. Three owner cards are required: one
> before the canary (§5.1), one before the fleet (§5.2) and one before the
> `curemedkw` run (§5.3). A green CI run, this document, the plan and the
> test suites are none of them an approval.

Every id in this document is a **placeholder**. Replace `<...>` with the value
the operator recorded at the time. Never paste a customer id into chat, an
issue, a PR or a log line: the private notes hold them.

---

## 1. What this backfill is

The `analytics-legacy-bootstrap` worker can install a capability row for a
legacy Instagram account, but it only ever sees accounts somebody put on its
allowlist. The backfill lists the accounts that are missing a row, in batches,
and the worker installs them.

The install writes five things together:

| Object | Effect |
|---|---|
| `facebook_user_credential_bindings` | the account now runs in **protected** refresh mode |
| `facebook_user_credentials` | the shared Facebook User grant the account is bound to |
| `instagram_account_capabilities` | the capability row Story publishing and owner analytics read |
| `facebook_user_credential_connection_fences` | the account's connection high-water mark |
| `analytics_legacy_bootstrap_jobs` + receipts + audit | the worker's own record of the attempt |

**Nothing moves an account back to legacy.** After the install, the account is
protected: the hourly sweep refreshes it, a protected refresh advances its
capability generation, and the only way back to a legacy account is a
reconnect. That is why the order below is snapshot, dry run, one canary, then
the fleet, and why every install is reconciled against the database before the
next step.

### 1.1 The two blockers

1. **The revert window.** The revert of §9 works only until the account's
   first protected refresh. After that the account is past the point of no
   return and the only way back is a reconnect.
2. **The fleet blocker (§7.5).** After the first protected refresh, the hourly
   sweep no longer selects the account (its `token_expires_at` becomes NULL),
   and protected accounts are also outside the health-monitoring population.
   The fleet and the `curemedkw` run are **blocked** until the owner either
   accepts that gap on the fleet card or the §7.4 follow-up is merged and
   deployed. The canary is not blocked: it is owner-controlled and refreshed by
   hand.

---

## 2. The order

| Step | Section | Writes to production? |
|---|---|---|
| 1. Snapshot | [§3.1](#31-step-1-snapshot) | reads only, on the server |
| 2. Dry-run inventory and preconditions | [§3.2](#32-step-2-dry-run-inventory-and-preconditions) | reads only |
| 3. The `account_type` probe | [§3.3](#33-step-3-the-account_type-probe) | one read-only Graph request; enqueues a credential-bearing request in pg_net |
| 4. Reconnect report (forecast) | [§4](#4-the-reconnect-report) | no |
| 5. Revert rehearsal | CI, on the harness | no |
| 6. **Owner card 1** | [§5.1](#51-owner-card-1-before-the-canary) | no |
| 7. One canary | [§6](#6-step-5-one-canary-account) | **the first production write** |
| 8. **Owner card 2 (the fleet card)** | [§5.2](#52-owner-card-2-the-fleet-card) | no |
| 9. The fleet, at most 5 per run | [§7](#7-step-6-the-fleet-at-most-5-per-run) | writes |
| 10. **Owner card 3 (before the `curemedkw` run)** | [§5.3](#53-owner-card-3-before-the-curemedkw-run) | no |
| 11. The `curemedkw` accounts | [§7.4](#74-the-curemedkw-accounts-last) | writes |
| 12. Verification and the final report | [§11](#11-verification) | reads |

**A card comes before the writes it approves.** Card 1 approves the canary,
card 2 approves the fleet (it carries the refresh decision of §7.5, the
candidate list and the grant-expiry monitoring), and card 3 approves the
`curemedkw` run. No fleet run and no `curemedkw` run starts before its card
is answered.

**Every exit goes through the close transaction of §7.3.** From the moment the
settings are committed to the moment they are restored, a failed enqueue, an
operator mistake, a provider error and a decision to stop all take the same
path: shut the worker down, prove the last request finished, reconcile every
id, restore the baseline. The worker is never left enabled with a temporary
allowlist.

---

## 3. Before any write

### 3.1 Step 1: snapshot

On the Contabo host, export the affected tables **without their token
columns** into a root-only directory, and record the path, the size, the
SHA256 and the time.

- All exports run inside one `REPEATABLE READ, READ ONLY` transaction, so they
  describe one instant.
- Tables: `instagram_account_capabilities`,
  `facebook_user_credential_bindings`,
  `facebook_user_credential_connection_fences`,
  `analytics_legacy_bootstrap_jobs`,
  `analytics_legacy_bootstrap_receipts`,
  `analytics_legacy_bootstrap_epochs`,
  `analytics_legacy_bootstrap_run`, `instagram_story_jobs`, the `app_settings`
  rows this runbook reads, and the cron job's `active` flag.
- `facebook_user_credentials` is exported **without** `token`.
  `social_accounts` is exported for the affected ids only, **without**
  `access_token`, `refresh_token` and `account_metadata` (that column holds
  Page and User tokens).
- The files stay on the server with mode `0600`. They are never copied to a
  workstation, a PR or chat. Waleed owns the retention decision; the default
  is deletion after the two-week recheck, on his confirmation, recorded with
  the receipt.

The snapshot is what proves what the state was. It cannot restore a deleted
credential: §9 names the accounts where that would matter.

### 3.2 Step 2: dry-run inventory and preconditions

Every item below is read-only. **Any item that fails stops the plan before the
owner card.**

#### 3.2.1 The inventory

Run the saved query, in a private `psql` session, as a role that can read
these tables:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f scripts/ops/instagram-capability-backfill-inventory.sql
```

It selects no token column: every token appears as a boolean. The result lists
customer accounts, so it stays in the private notes.

The grouped before/after counts are the same statement with the final `SELECT`
replaced by the grouped one (the `WITH` clause is unchanged):

```sql
SELECT capability_state, login_kind, count(*) FROM hinted GROUP BY 1, 2 ORDER BY 1, 2;
```

Reading the result:

- `predicted_outcome = 'bootstrap'` is the candidate list for the allowlist
  **only after verifying `platform_user_id_numeric IS TRUE`** (see below: a
  `NULL` `platform_user_id` makes `platform_user_id !~ '^[0-9]+$'` evaluate to
  `NULL` rather than `true`, so a `NULL`-ID row can bypass
  `reconnect_token_unusable` and fall through to `'bootstrap'` or
  `'bootstrap_no_story_gain'`). **Require support review for ANY row where
  `platform_user_id_numeric IS NOT TRUE` (`false` OR `NULL`) regardless of
  `predicted_outcome` bucket (including rows falling through to `'bootstrap'`)
  before admitting any account to the allowlist.**
- `bootstrap_no_story_gain` is the "will not gain Stories" class: the scope
  list stored at connect does not include `instagram_content_publish`, so the
  live read is expected to confirm that the publish permission was never
  granted. These are **not** backfilled unless the owner asks for it on the
  card (for owner analytics). The card states the count and states that the
  exclusion rests on a **stored, possibly stale** hint, not on a live read.
- `publish_scope_hint` is null when the legacy connect recorded nothing. Those
  accounts stay in `bootstrap`: the live read decides.
- Every `reconnect_*` value belongs in the reconnect report of §4. **`predicted_outcome` is an inventory-only triage/precedence bucket (forecast only — NOT an exhaustive classification or 1-to-1 mirror of `begin_analytics_legacy_bootstrap` runtime refusals at `20261114190000:141-151`):**
  - **Inventory order vs. runtime precedence:** the inventory `CASE` evaluates `reconnect_publish_scope_not_granted` first, then `reconnect_token_unusable` (unusable/missing Instagram operational token OR non-numeric/blank `platform_user_id`), then `reconnect_direct_login`, then `reconnect_linked_page_unavailable` (`login_kind = 'page_linked'` and `NOT page_row_usable`, or missing `page_id`), then `reconnect_page_token_only`. At runtime, `begin_analytics_legacy_bootstrap` checks `token_invalid` (`NOT a.is_active OR needs_reauth OR token_expires_at <= clock_timestamp()`, `:141-142` — it does **not** check `operational_token_present`, i.e. `a.access_token`, at this step) first, then blank/null `platform_user_id` (`account_identity_invalid` → `blocked`, `:143-144` — non-blank alphanumeric IDs pass this guard), then `linked_page_missing` (`:145-146`), then `linked_page_unavailable` **only when `candidate_source = 'legacy_page'`** (`:147-149`), then `stored_user_credential_missing` (`NULLIF(candidate, '') IS NULL`, `:150` — checking the selected protected grant, `a.access_token`, or `legacy_page` token separately). Use the inventory flags conservatively for triage, and always use the reconciled `analytics_legacy_bootstrap_jobs (state, reason_code)` when explaining or acting on an actual live refusal — **and reconcile that job with the run under review before acting on it**: the job row the inventory joins is the account's single persisted job row, **not** a result tied to the run under review, so an account that became dispatchable again after its inputs changed can still show an **earlier** attempt's `state` and `reason_code`. **Verify both the `state` and the `reason_code` against the run under review**; a job row that does not match the run is stale and is **never** a reason to request a reconnect.
  - **Identity vs. token failure (`platform_user_id_numeric`):** because the inventory `CASE` groups `platform_user_id !~ '^[0-9]+$'` and missing `operational_token_present` under the inventory-only `reconnect_token_unusable` flag — while a `NULL` `platform_user_id` evaluates `platform_user_id !~ '^[0-9]+$'` as `NULL` (not `true`) and can therefore fall through to `'bootstrap'` or `'bootstrap_no_story_gain'` — operators MUST check **`platform_user_id_numeric IS NOT TRUE` (`false` OR `NULL`) across ALL inventory rows regardless of `predicted_outcome` bucket (including rows falling through to `'bootstrap'`)** and route every such identity-flagged row to support review first before admitting any account to an allowlist. Inspect `platform_user_id_numeric` alongside `operational_token_present`, `needs_reauth`, `token_expired`, and `attaches_shared_grant` on `reconnect_token_unusable` rows to separate **identity flags** (`platform_user_id_numeric IS NOT TRUE` — `false` or `NULL`, route to support review first) from **token flags** (operational token missing/expired/`needs_reauth` with a valid numeric ID, noting that a missing operational token with a valid protected grant can still be evaluated separately via `candidate`). Also inspect `login_kind`, `page_id_known`, `page_row_usable`, and `attaches_shared_grant` on `reconnect_token_unusable` rows: for overlapping `page_linked` cases where `NOT page_row_usable` or `NOT page_id_known`, **if `attaches_shared_grant = true` AND `page_id_known = true`, verify the validity of the protected grant first** before requesting a Page relink alongside the Instagram reconnect per §4.
  - **Protected grant vs. legacy Page usability (`attaches_shared_grant = true` AND `page_id_known = true`):** `begin_analytics_legacy_bootstrap` emits `linked_page_unavailable` only for `candidate_source = 'legacy_page'` (`20261114190000:147-149`), whereas the inventory `CASE` routes any `login_kind = 'page_linked' AND NOT page_row_usable` to `reconnect_linked_page_unavailable` whether `attaches_shared_grant` is `true` or `false`. For `reconnect_linked_page_unavailable` rows where **`attaches_shared_grant = true` AND `page_id_known = true`**, operators MUST verify the validity of the bound protected grant (and Page link/authority) before requesting a Page relink. **NEVER** apply the `NOT page_row_usable` rule to `login_kind = 'direct'` accounts — direct-login accounts have no Facebook Page, so `page_row_usable = false` is expected and they MUST stay `reconnect_direct_login`.
- **Grant expiry preflight (read-only).** `scripts/ops/instagram-capability-backfill-inventory.sql` exposes grant usability booleans (`protected_user_token_usable`, `page_protected_user_token_usable`), not `facebook_user_credentials.token_expires_at`. Before admitting any candidate under a manual-coverage exception (§7.5), also run the read-only grant `token_expires_at` preflight check of §7.2.
- **`reconnect_bootstrap_already_refused` is not final.** The dispatcher can
  take an account again whose inputs moved since its refusal: a job whose
  reason is `stored_user_credential_missing`, `linked_page_missing` or
  `linked_page_unavailable` becomes dispatchable when its input fence
  differs from the current one, or when its Page row is no longer the one
  that is found now. So an account in this class is **re-evaluated by the
  dispatch preflight of §7.2**, which runs over these accounts as well; one
  whose refusal is still settled goes to the reconnect report, and one the
  preflight refuses only temporarily (a live lease, a future `retry_at`, an
  exhausted attempt budget) waits for the next run.
- **Eligibility is not dispatchability.** This query says whether an account is
  a sensible candidate. Whether the worker picks it in a given run is answered
  by the dispatch preflight of §7.2, immediately before that run.
- The accounts the revert cannot undo are named separately on the card:
  `has_binding = true` (a pre-existing binding is replaced),
  `capability_state = 'not_authoritative'` (a pre-existing capability row is
  updated in place) and `attaches_shared_grant = true` (the account joins a
  grant other accounts already use).

#### 3.2.2 Deployed code is the reviewed code

- **Pin a commit.** Record the `origin/main` SHA every comparison below is
  made against. Every later comparison uses that SHA, not a moving branch.
- The functions volume matches that commit by SHA256 (see
  [deploy-edge-function.md](deploy-edge-function.md)) for every path the
  backfill executes: `analytics-legacy-bootstrap/` (the install),
  `background-jobs-worker/` (the Story path the canary exercises),
  `refresh-tokens/` (the supervised refresh) and the `_shared/` modules they
  import. `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` are set for the
  functions container.
- **Deploy pause.** The `Edge Functions Sync (POSTORA)` schedule deploys
  `origin/main` every two minutes. It mirrors the whole functions tree and
  restarts the shared functions container on any content change, so a merge
  that touches an unrelated function can restart the container in the middle of
  a drain or a refresh. A freeze limited to the backfill's paths does not
  prevent that. **For each operating window** (the canary, each fleet run with
  its refreshes), the marker is created and removed.

  **The marker is created and removed under the scheduler's own lock.** The scheduler takes
  `flock` on `/tmp/postora-deploy.lock` and only after it holds that lock does
  it test for the pause marker. Confirming that no sync is in flight and then
  writing the marker are two separate steps, and a sync can start in between,
  so the marker is checked and written while that same lock is held:

  ```bash
  # Run this in the scheduler's own environment (the Dokploy container), so
  # the lock file is the same file the scheduler locks.
  exec 200>/tmp/postora-deploy.lock
  flock -w 180 200 || { echo "ERROR: could not take the deploy lock; DO NOT PROCEED" >&2; exit 1; }
  if [ -L /etc/dokploy/postora-edge-deploy.paused ]; then
    echo "ERROR: symlink exists at /etc/dokploy/postora-edge-deploy.paused (dangling or redirected symlink); stop and investigate; DO NOT PROCEED" >&2
    flock -u 200
    exit 1
  elif [ -f /etc/dokploy/postora-edge-deploy.paused ]; then
    echo "BORROWED PAUSE: regular pause marker already exists; do not overwrite" >&2
    flock -u 200
    exit 2
  elif [ -e /etc/dokploy/postora-edge-deploy.paused ]; then
    echo "ERROR: non-regular path exists at /etc/dokploy/postora-edge-deploy.paused (scheduler checks -f); stop and investigate; DO NOT PROCEED" >&2
    flock -u 200
    exit 1
  fi
  MARKER_STAMP="owner=ig-capability-backfill window=<window-id> created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if ! printf '%s\n' "$MARKER_STAMP" > /etc/dokploy/postora-edge-deploy.paused; then
    echo "ERROR: failed to write pause marker; DO NOT PROCEED" >&2
    flock -u 200
    exit 1
  fi
  if ! MARKER_INODE="$(stat -c '%i' /etc/dokploy/postora-edge-deploy.paused)" || [ -z "$MARKER_INODE" ]; then
    echo "ERROR: failed to capture pause marker inode; DO NOT PROCEED" >&2
    rm -f /etc/dokploy/postora-edge-deploy.paused 2>/dev/null || true
    flock -u 200
    exit 1
  fi
  printf 'stamp=%s\ninode=%s\n' "$MARKER_STAMP" "$MARKER_INODE"
  flock -u 200
  ```

  Record `$MARKER_STAMP` and `$MARKER_INODE` in the run notes (`postora-edge-deploy.sh`
  tests only `[ -f "$PAUSE_MARKER" ]`, so writing this ownership stamp is safe).
  If any step above exits non-zero, **do not proceed**. **Symlinks (`-L`) are
  rejected first under `/tmp/postora-deploy.lock`** before checking `-f` or `-e`,
  because a dangling symlink passes neither `-f` nor `-e` and a symlink to a
  regular file passes `-f`.
  A sync that is already running holds the lock, so the operator waits for it
  and then takes the lock before writing the marker; a sync that starts
  afterwards finds the marker and exits without touching the volume. A marker
  written from a different filesystem is a different lock and does not make
  the pause atomic: in that case the operator does not run the window.
  Hotfix operators follow this same `/tmp/postora-deploy.lock` and ownership/inode
  protocol in [deploy-edge-function.md](deploy-edge-function.md).

  **Before removing any pause marker that the backfill itself created**, acquire
  the scheduler lock again in the Dokploy container and verify under that lock
  that the marker is still the backfill's own marker (not a symlink, matching the
  recorded stamp and inode) before deleting it:

  ```bash
  exec 200>/tmp/postora-deploy.lock
  flock -w 180 200 || { echo "ERROR: could not take the deploy lock; DO NOT PROCEED" >&2; exit 1; }
  if [ -L /etc/dokploy/postora-edge-deploy.paused ] \
     || [ ! -f /etc/dokploy/postora-edge-deploy.paused ] \
     || ! CURRENT_STAMP="$(cat /etc/dokploy/postora-edge-deploy.paused)" \
     || ! CURRENT_INODE="$(stat -c '%i' /etc/dokploy/postora-edge-deploy.paused)" \
     || [ "$CURRENT_STAMP" != "$MARKER_STAMP" ] \
     || [ "$CURRENT_INODE" != "<recorded-inode>" ]; then
    echo "PAUSE MARKER NOT OURS OR UNREADABLE: do not delete; coordinate with current owner and DO NOT PROCEED" >&2
    flock -u 200
    exit 2
  fi
  if ! rm /etc/dokploy/postora-edge-deploy.paused; then
    echo "ERROR: failed to remove pause marker; DO NOT PROCEED or assume deploys resumed" >&2
    flock -u 200
    exit 1
  fi
  flock -u 200
  ```

  **Borrowed deploy pause (a marker that already exists is not this plan's to remove).** If
  `/etc/dokploy/postora-edge-deploy.paused` is a symlink (`-L`, dangling or not) or
  exists as a non-regular path (`-e` without `-f`), the scheduler either behaves
  unexpectedly or does **not** pause — fail and stop to investigate (`DO NOT PROCEED`).
  If it already exists as a regular non-symlink file (`-f`, matching `postora-edge-deploy.sh`)
  when a window opens, it belongs to another owner or process ("borrowed pause"). For a regular-file borrowed pause,
  the operator MUST NOT overwrite or delete it. **Before the run proceeds**, that marker's owner
  MUST explicitly agree to hold the marker in place through backfill/window close,
  and the operator records both the owner and that commitment on the owner card
  (and in run notes). If the existing owner cannot commit to holding the marker
  through close, the run MUST NOT proceed until that owner finishes and removes
  their marker so the backfill can take its own marker under the lock. Only a
  marker this plan created—and verified under the scheduler lock as still
  belonging to the backfill—is removed when its window ends.

  The pause is a server action, it is announced because it holds back
  everyone's merges, it is kept short, and it is listed on the card. The hash
  comparison is made **after** the pause is in place: before the canary,
  before each fleet run and before each batch of refreshes. A difference stops
  the run.
- The five migrations that define the bootstrap are recorded in
  `supabase_migrations.schema_migrations`: `20261114160000_analytics_legacy_bootstrap`,
  `20261114160100_analytics_legacy_bootstrap_cron`,
  `20261114160200_analytics_bootstrap_authority_readers`,
  `20261114190000_analytics_direct_identity_recovery` and
  `20261115100000_facebook_analytics_all`. Check the **name** as well as the
  version: `20261114160000` is shared with `ai_agent_auth_tools`.
- The live bodies of `dispatch_analytics_legacy_bootstrap`,
  `begin_analytics_legacy_bootstrap`, `commit_analytics_legacy_bootstrap` and
  `complete_analytics_legacy_bootstrap` equal the ones the pinned commit
  produces. Compare `md5(pg_get_functiondef(oid))` on production with the same
  expression on a harness database built from the pinned commit. A difference
  means production runs something this plan did not read.

#### 3.2.3 Nothing is running, and nothing can start by itself

- `cron.job.active` is `false` for `analytics-legacy-bootstrap-drain`. This is
  a hard precondition and it **stays inactive for the whole backfill**. An
  active cron would dispatch on its own schedule and break the isolation of
  §6.
- `analytics_legacy_bootstrap_run.lease_until` and every
  `analytics_legacy_bootstrap_jobs.lease_until` are null or in the past.
- Record the current values of `analytics_legacy_bootstrap_enabled` and
  `analytics_legacy_bootstrap_policy` as the **baseline**. The baseline master
  switch must be `false`. If it is `true`, another rollout is using the worker:
  stop and put that on the card instead of proceeding. List the ids the
  allowlist holds today with their platform, job state and reason. Any
  Facebook Page id or Instagram id on it that nobody approved for this backfill
  is named on the card; none of them will be dispatched.
- **pg_net preflight.** The probe, the per-account Business check, the worker
  invocation and the supervised refresh are sent with pg_net from inside the
  database. pg_net stores each request, headers included, in its queue until
  its background worker sends it. Before using it:
  - record the installed pg_net version and the signatures the statements below
    depend on, because they differ between pg_net releases:

    ```sql
    SELECT extversion FROM pg_extension WHERE extname = 'pg_net';
    SELECT p.oid::regprocedure || ' :: ' || pg_get_function_arguments(p.oid)
      FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
     WHERE n.nspname = 'net' AND p.proname IN ('http_get','http_post');
    ```

    The statements in this runbook use the named arguments `url`, `params`,
    `headers`, `body` and `timeout_milliseconds`. If the installed version
    names them differently, copy its names;
  - confirm that `anon`, `authenticated` and `service_role` cannot read the
    `net` schema's queue and response tables;
  - confirm that statement logging would not capture a header (the statements
    below never contain a token or the secret as text; they read them from a
    column or from `get_cron_secret()` inside the statement).
  - **Establish durable request-ID-to-target attribution for the whole gate
    window, BEFORE any write.** The quiescence checks in §6.2 and the fleet
    attribution gate in §7.3 classify `net._http_response` rows by the
    function that produced them. A request can leave `net.http_request_queue`
    between two snapshots, so the operator may never observe its queue row, and
    the installed `net._http_response` table is **not assumed** to carry a
    URL or target column. Therefore, before any write, **record whether the
    installed pg_net's response table exposes a target/URL column and whether
    a durable request-ID-to-target ledger exists**; when it does not, the
    operator maintains one in the run notes:

    - every `net.http_post` this run issues (the §6.3 drain, the §6.8
      supervised force refresh, and every §7.3 fleet supervised refresh)
      records `request_id` -> literal target function URL **at enqueue time**;
    - because a `cron.job` target snapshot records only a producer's URL and
      **not** the `request_id`s that an active producer enqueues into
      `net.http_request_queue` (which can dequeue between queue snapshots),
      leaving any unrelated `cron.job` producer active when
      `net._http_response` lacks a target/URL column requires **durable
      enqueue-time `request_id` -> literal target persistence for that
      producer** (tracked in issue `#550` item `#9`) as a hard prerequisite;
      any producer lacking durable enqueue-time `request_id` capture cannot
      be attributed from the `cron.job` snapshot alone and must instead be
      included in the run's paused producer set for the gate window.

    **A `net._http_response` row whose `id` is neither an id observed in
    `net.http_request_queue` nor an id in that ledger is UNRESOLVED.** It is
    not "unrelated" and it is not "absent": the run **holds** and escalates
    rather than treating it as permitted publishing or observability traffic.
    On the pre-enqueue abort path, an unmatched response may be classified as
    unrelated **only** when the ledger proves that **no producer of that
    target was capable of issuing it during the window** (every producer of
    that target was paused or absent for the whole window); otherwise the
    abort escalates and the pause stays in place. This rule keeps an
    unattributed response from permitting an unsafe unpause while still
    letting a genuinely clean abort finish.

  The cron secret already travels this way every time an existing cron job
  fires. A Page token in that queue is new, which is why the probe is
  authorised separately (§3.3).

  **The installed version's delivery and timeout behaviour is not established
  by this plan, so no request in this plan is treated as cancelled or finished
  on the strength of a transport result alone.** §6.4 states the rule.

#### 3.2.4 The remaining preconditions

- **Page-linked Story history.** Among accounts that already have an eligible
  row: has a Page-linked one ever reached `instagram_story_jobs.phase =
  'published'`? One such job proves the Story path works for Page-linked
  accounts. **If none exists, this item is inconclusive, not a pass.** In both
  cases the probe of §3.3 still runs.
- **Analytics collection settings.** Read
  `collection_instagram_insights_enabled` and
  `collection_instagram_rollout_policy` and put their values on the card. A
  backfilled account stops being refused at owner-analytics enqueue, so the
  owner must see whether collection would then admit it.
- **Connect branch.** Read `credential_facebook_user_mode` and
  `credential_facebook_user_protected_pilot_user_ids` (needed for §7.4 and
  §10).
- **The refresh cron command and cadence setting.** Read all `refresh-tokens` cron jobs (schedule, `active` flag, execution context `database`/`username`/`nodename`/`nodeport`, and command) and `protected_page_refresh_cadence`, for §6.1–§6.2 and the URL of §6.8:

  ```sql
  SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command
    FROM cron.job
   WHERE command ILIKE '%refresh-tokens%';

  SELECT key, value
    FROM public.app_settings
   WHERE key = 'protected_page_refresh_cadence';
  ```
- **Choose the canary** (§6.1) and a low-activity window (§7.1), and prepare
  the reconnect report (§4).

The bootstrap itself has no dry-run mode, and even
`begin_analytics_legacy_bootstrap` writes a job row and audit rows. The
inventory query stands in for it: it applies the same predicates `begin_` uses
to choose a token candidate and writes nothing. The canary is the first live
proof.

### 3.3 Step 3: the `account_type` probe (read-only)

A capability row may not be enough for a Page-linked Story: the Story path
makes one more request, `GET <ig-user-id>?fields=account_type`, and accepts
the account only when the answer is exactly `BUSINESS`. The probe settles that
before anything is written.

- **Account:** one Page-linked Instagram account that is owner-controlled and
  **already has an eligible capability row**. If no such account exists, stop
  and ask the owner which account to use.
- **Request:** exactly one `GET
  https://graph.facebook.com/v21.0/<ig-user-id>?fields=account_type`, with that
  account's stored operational token (the Page token) in the `Authorization`
  header. This is the request `load` makes.
- **How:** from inside the database, so the token never appears on a command
  line or in a shell history. One statement selects the token and passes it
  straight to `net.http_get`:

  ```sql
  SELECT net.http_get(
    url := 'https://graph.facebook.com/v21.0/' || a.platform_user_id,
    params := jsonb_build_object('fields', 'account_type'),
    headers := jsonb_build_object('Authorization', 'Bearer ' || a.access_token),
    timeout_milliseconds := 15000
  ) AS request_id
    FROM public.social_accounts AS a
   WHERE a.id = '<eligible-page-linked-account-id>' AND a.user_id = '<owner-id>';
  ```

  Record the returned request id. **The same statement, with a different
  account id, is the per-account Business check of §7.3.**
- **What it writes.** The Graph request reads and changes nothing at Meta, and
  no application table is written. It is not free of local writes: `net.http_get`
  cannot run in a read-only transaction, and it places the request, with the
  Page token in its `Authorization` header, in pg_net's queue until the request
  is sent, then stores the response. The pg_net preflight of §3.2.3 covers who
  can read those tables. Waleed authorises the probe with that stated, before
  it is run. It is the one credential-bearing action before the owner card; the
  first write to application data is still the canary.
- **Reading the result.** Read only four things from the pg_net response row,
  each computed inside the database. The raw body and the raw message are not
  copied anywhere, and a body that is not JSON is parsed as an empty one
  rather than printed:

  ```sql
  DO $probe_result$
  DECLARE
    v_row net._http_response;
    v_body jsonb := '{}'::jsonb;
    v_message text;
  BEGIN
    SELECT * INTO STRICT v_row FROM net._http_response WHERE id = '<request-id>'::bigint;
    BEGIN
      v_body := v_row.content::jsonb;
    EXCEPTION WHEN others THEN
      v_body := '{}'::jsonb;   -- the raw body is never printed
    END;
    v_message := v_body #>> '{error,message}';
    RAISE NOTICE 'status=% account_type=% error_code=% names_the_field=% says_the_field_is_not_valid=%',
      v_row.status_code,
      v_body ->> 'account_type',
      CASE WHEN (v_body -> 'error' ->> 'code') ~ '^[0-9]+$'
           THEN (v_body -> 'error' ->> 'code')::integer END,
      (v_message ILIKE '%account_type%'),
      -- The provider's own diagnostic that names the field as the rejected
      -- one. The field name has to sit next to the invalidity phrase: an
      -- error about an invalid object or token that mentions the field is
      -- not a statement about the field. The regex also keeps the
      -- underscore literal, which ILIKE would treat as a wildcard.
      (v_message ~* '(field|parameter|argument)[[:space:]]+"?account_type"?[[:space:]]+(is[[:space:]]+)?(not[[:space:]]+valid|does[[:space:]]+not[[:space:]]+exist|unknown|unsupported)'
       OR v_message ~* 'unknown[[:space:]]+field[[:space:]]+"?account_type"?');
  END;
  $probe_result$;
  ```

  The request is only answered once pg_net's worker has sent it. While the
  response row does not exist yet, the probe has not run: wait and re-read, do
  not issue a second request.

  Read the result as follows. The two field booleans are separate on purpose:
  an error that merely mentions the field is not a statement about the field.

  | Result | Meaning | Next |
  |---|---|---|
  | HTTP 200 with `account_type` exactly `BUSINESS` | the Story path can work for Page-linked accounts | continue |
  | HTTP 200 with a type Meta names as not Business | that account is not a Business account; nothing is learned about the field | repeat once on another owner-controlled eligible account, with Waleed's agreement |
  | HTTP 200 with **no** `account_type` at all | the host did not answer the field **for this request**. The Story path would refuse this account as an unverified permission, whatever the reason. Nothing here proves the host cannot serve the field | **Stop. No backfill.** Fix the Story path first (separate plan), then return to this one |
  | an error that **says the field is not valid** (the provider's own diagnostic, with the field name next to the invalidity phrase) | the provider rejected the field | **Stop. No backfill.** Fix the Story path first, then return to this one |
  | an error that **only mentions** the field, or error code 100 without that diagnostic | inconclusive: code 100 also covers a bad object id or a malformed request, and an error about an invalid object or token that mentions the field says nothing about the field | stop writes; check the request and the account, then repeat with Waleed's agreement |
  | HTTP 200 with a value the runtime does not recognise | inconclusive: the runtime treats it as unknown, not as a refusal | stop writes; report the value on the card; the owner decides |
  | Token invalid (190), rate limit (HTTP 429 or codes 4, 17, 32, 613), a transport failure or any other error | inconclusive | stop writes; repeat later, or on another eligible account, with Waleed's agreement |

  The result goes on the owner card. **Only the exact value `BUSINESS` lets the
  plan continue.**

### 3.4 Step 4: the revert rehearsal

The revert of §9 must have passed in CI on the exact head of the branch that
carries it. It is a hard gate before the canary:

```bash
docker exec -e HARNESS_DB_NAME=partner_api_harness pg-harness \
  bash -c "cd /repo && bash scripts/db-harness.sh 'postgres://supabase_admin:postgres@localhost:5432/postgres'"
```

The suite is `supabase/tests/instagram_capability_bootstrap_revert.sql`. It
installs an account through the real RPCs, runs the operator script with the
install's receipt id, and asserts the legacy state, the re-bootstrap, the
receipt replay refusal, the recorded attempt budget, and every refusal.

---

## 4. The reconnect report

Accounts that are not backfilled are reported, and nothing is written for them.
No scope is ever marked authoritative for these accounts.

| Class (`predicted_outcome`, or the bootstrap's own result) | What happens |
|---|---|
| `reconnect_direct_login` (bootstrap: `direct_verification_unsupported`) | the customer reconnects the Instagram account |
| `reconnect_page_token_only` (bootstrap: `stored_user_credential_missing`) | the customer reconnects the Instagram account |
| `reconnect_linked_page_unavailable` (bootstrap: `linked_page_unavailable` when `candidate_source = 'legacy_page'`; `linked_page_missing` when the account has no Page id at all; inventory triage label applies to remaining `login_kind = 'page_linked'` accounts after `reconnect_publish_scope_not_granted` and `reconnect_token_unusable` whenever the linked Page is missing or unusable, never to `login_kind = 'direct'`) | **if `attaches_shared_grant = true` AND `page_id_known = true`, verify the validity of the protected grant first** before requesting a Page relink (runtime does not emit `linked_page_unavailable` for `candidate_source = 'protected'` at `20261114190000:147`); otherwise the customer reconnects the Facebook Page and the Instagram account |
| `reconnect_token_unusable` (inventory-only triage flag covering unusable/missing Instagram operational token and non-numeric/blank `platform_user_id`; **note:** a `NULL` `platform_user_id` evaluates `platform_user_id !~ '^[0-9]+$'` as `NULL` and can fall through to `'bootstrap'` or `'bootstrap_no_story_gain'` — **not** a 1-to-1 predictor of runtime `token_invalid` or `account_identity_invalid`; always use the reconciled `analytics_legacy_bootstrap_jobs (state, reason_code)` when explaining or acting on an actual live refusal, as runtime checks `token_invalid` via `is_active`/`needs_reauth`/`token_expires_at`, `account_identity_invalid` only for blank/null IDs, and the selected credential candidate separately via `stored_user_credential_missing`) | **Across ALL inventory rows regardless of `predicted_outcome` bucket (including rows falling through to `'bootstrap'`), require support review for ANY row where `platform_user_id_numeric IS NOT TRUE` (`false` OR `NULL`) before admitting any account to the allowlist.** On `reconnect_token_unusable` rows, inspect `platform_user_id_numeric` alongside `operational_token_present`, `needs_reauth`, `token_expired`, and `attaches_shared_grant` to separate **identity flags** (`platform_user_id_numeric IS NOT TRUE` — `false` or `NULL` → support looks at the account first) from **token flags** (valid numeric ID with unusable/missing operational token; note a missing operational token with a usable protected grant is evaluated via `candidate` at runtime); also inspect `login_kind`, `page_id_known`, `page_row_usable`, and `attaches_shared_grant` so if `login_kind = 'page_linked'` and (`NOT page_row_usable` or `NOT page_id_known`), **verify the validity of the protected grant first when `attaches_shared_grant = true AND page_id_known = true`** before requesting a Page relink alongside the Instagram reconnect (keeping Instagram token/identity remediation separate), otherwise the customer reconnects **both the Facebook Page and the Instagram account** (or the Instagram account only for `direct` / usable Page) |
| `reconnect_publish_scope_not_granted`, `bootstrap_no_story_gain`, or a bootstrap result whose row is `ok` without `instagram_content_publish` | the customer reconnects and grants the publish permission |
| `reconnect_bootstrap_already_refused`, or a bootstrap result of `identity_mismatch`, `app_mismatch` or `account_identity_invalid` | support looks at the account first; then the customer reconnects |
| `stale_capture`, `provider_error`, `provider_malformed`, `budget_exhausted` or `rate_limited` | **not a reconnect**: transient. The job is in `retry` (or `permission_pending`) with a `retry_at`; it is run again later, within three attempts per account per day. It moves to a reconnect class only if it is still failing when the backfill closes |

`stale_capture` means something else changed the account, its Page or its
credential between the capture and the commit. It says nothing is wrong with
the account. The answer is to retry, in a quieter window.

The report has two parts:

- **By count**, per class, in the final report and on the owner card. Counts
  contain no customer data.
- **By id**: `social_account_id`, `user_id`, `platform_username`, login kind
  and class. This list is what the reconnect notice is sent from. It is handed
  to the manager privately and is not written to the PR, an issue or a log
  line.

The report is produced twice: a forecast from the inventory query, and the
final one after the fleet, when the accounts the bootstrap refused are added
from `analytics_legacy_bootstrap_jobs (state, reason_code)`.

**Before a notice is sent**, the legacy-branch question must be settled: a
reconnect on the legacy branch does not create a capability row, so a notice
sent to a user who still takes the legacy branch would not fix their Stories.

---

## 5. The owner cards

### 5.1 Owner card 1 (before the canary)

Nothing in §6 or later runs before Waleed answers a card that states:

- the inventory counts per class: how many accounts will be backfilled, how
  many reconnect, and how many are "will not gain Stories". For that last class
  the card asks two separate questions: whether a stored, possibly stale scope
  hint should keep them out of the Story backfill (the alternative is to move
  them to the `bootstrap` list, where the live read decides), and whether he
  wants them installed for analytics (noting that analytics-only approval waives
  only the `instagram_content_publish` scope requirement and does **not** waive
  the `account_type = 'BUSINESS'` requirement before supervised refresh);
- the result of the `account_type` probe, and whether the Page-linked Story
  history item of §3.2.4 was conclusive;
- the canary account with its `token_expires_at` (`token_expires_at IS NOT NULL AND token_expires_at > now() + interval '8 days'` — **tight-deadline / short-expiry canary waivers are disallowed**, because `refresh-tokens/index.ts` and SQL have no per-account sweep exclusion), the **mandatory canary sweep-exclusion & single quiescence gate** required before **every** canary (§6.1–§6.2: after read-only pre-mutation checks pass — including `current_setting('track_activities') = 'on'` AND `rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER')` with zero `pg_stat_activity` rows (`pid <> pg_backend_pid()`) having `query = '<insufficient privilege>'`, `state = 'disabled'`, or `state IS NULL` on `('client backend', 'parallel worker', 'background worker')`, while allowing `state IS NULL` on `pg_net%` and PostgreSQL auxiliary processes; `current_setting('cron.use_background_workers', true)` + `current_setting('port')::int` + `pg_control_system().system_identifier` + `cron.job` `(database, nodename, nodeport)` execution-context checks requiring `database = current_database()` in every mode and strict loopback/cluster-verified `(nodename, nodeport)` in connection mode — pause in one transaction **EVERY** `active = true` `cron.job` that invokes or could ambiguously invoke `refresh-tokens` — **zero exempt `refresh-tokens` jobs allowed during canary**, while unrelated non-`refresh-tokens` jobs whose literal target URL is another function stay active — recording `orig_pid`, `orig_backend_start`, `orig_xid = pg_current_xact_id()` before `COMMIT` and `paused_by_run_jobids`; verify `protected_page_refresh_cadence.mode IN ('off', 'report')` or unset in `app_settings`; verify prior runs of all `refresh-tokens` jobs finished via `cron.job_run_details` after confirming `cron.log_run = on` plus visibility-gated `pg_stat_activity` snapshots; and pass the single quiescence gate by draining **every** `/functions/v1/refresh-tokens` row and any unparseable/ambiguous row in `net.http_request_queue`, tracking all observed `id`s, recording `queue_empty_at`, matching `net._http_response` JSON handler bodies, verifying `pg_net` worker liveness separately via `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`, and waiting `>= 180 s` after `queue_empty_at` after verifying deployed gateway/`workerTimeoutMs` ~`150 s` ceilings, corroborated only by `system_logs (source, created_at)`, `token_refresh_history (trigger_type, created_at)`, and open `meta_account_refresh_captures`), its release condition (kept paused (`active = false`) through **every** canary outcome including unknown-delivery escalation until pending drain/refresh requests finish on the server side, §6.10 closure is verified, baseline policy + `enabled = false` are restored/verified via `baseline_policy_restored_by_run`, and only `paused_by_run_jobids` matching the snapshot are restored — or guarded pre-enqueue abort restoration requiring bootstrap-scoped no-enqueue proof, full expected-paused-state, and full Step 3 quiescence proof if aborted before confirmed enqueue), the explicit **canary rollback-window close deadline** (strictly before releasing the sweep pause or any earliest eligible scheduled `refresh-tokens` sweep tick across expiry and cadence paths), and **every
  publication the canary makes on it: one real, public Reel, its Story, and a
  second ordinary post after the supervised refresh.** If the canary is a customer
  account, the customer's agreement must cover all three;
- the exact settings statements of §6.2, and the baseline values;
- any unapproved id found on the current allowlist;
- the values of `collection_instagram_insights_enabled` and
  `collection_instagram_rollout_policy`;
- the accounts that cannot be reverted, by reason (pre-existing binding,
  pre-existing capability row, shared grant), and the point of no return,
  including that a scheduled refresh can reach it earlier than planned;
- **that a revert names the owner-approved install receipt id of the install it
  undoes, and that the receipt id is recorded for every install of the run
  (§6.5);**
- for every account that attaches to an existing protected grant, the other
  accounts bound to that grant, and confirmation that any grant with
  `token_expires_at IS NULL` is excluded from the manual-coverage exception
  until reconnected/verified with a known expiry (§7.5);
- the deploy pause for each operating window, which holds back every merge
  while it is in place, **the owner of any borrowed pause marker that already
  exists and that owner's explicit agreement to hold the marker in place through
  backfill/window close**, and the lock-verified ownership check before removing
  any backfill-created marker;
- that the fleet is blocked on the refresh decision of §7.5, which is asked on
  a separate fleet card after the canary;
- that the in-database calls place the cron secret, and for the probe and the
  per-account Business check a Page token, in pg_net's queue until they are
  sent;
- that the `curemedkw` accounts go last, in their own run, with the shorter
  card of §5.3 before it (§7.4).

### 5.2 Owner card 2 (the fleet card)

No fleet run starts before this card is answered. It shows the canary's
result (**a successful refreshed canary** with all three publications verified,
its refresh outcome, its generation and reason, and its rollback-window closure
timestamp and method `supervised_refresh` — `safe_abort_no_install`,
`safe_abort_revert`, `committed_refresh_failed`, and unknown-delivery escalation
all block fleet progression), the fleet's candidate list with each account's
`token_expires_at` (`> now() + 8 days` required for every fleet candidate —
**short-expiry fleet waivers are disallowed** because no per-account
`refresh-tokens` sweep exclusion exists in `refresh-tokens/index.ts` or SQL) and
its resolution cutoff date (`min(T + 14 days, token_expires_at - 8 days)`), the
fleet blocker of §7.5 with the evidence for the accounts protected before
2026-11-15, and the names of the accounts that cannot be reverted. It also states
that analytics-only approval waives only the publish scope and never waives the
`account_type = 'BUSINESS'` requirement before supervised refresh.

**The card also names who monitors the bound Facebook User grant's expiry**
for the backfilled accounts, **when that person starts a protected
reconnect**, and a deadline per account that falls **before** the bound
grant's `token_expires_at`. A manual refresh schedule alone does not cover
this: the reconciliation never renews the User grant, so once the grant's known
expiry passes even a faithfully executed manual refresh defers with
`page_user_grant_expired` and only a reconnect repairs the account. The card
therefore states the monitoring owner, the monitoring cadence, the reconnect
deadline and the path that starts it, which is the protected reconnect of
§7.4. **Unknown grant expiry (`token_expires_at IS NULL`) is excluded from the
manual-coverage exception until reconnected/verified with a known expiry**
(§7.5): candidates are checked with a read-only grant `token_expires_at`
preflight (§7.2) before the run, and any installed binding is re-checked for
`token_expires_at IS NULL` during §7.3 reconciliation **before** any supervised
refresh (any account whose bound grant has `token_expires_at IS NULL` cannot
use the manual-coverage exception or be refreshed under it).

### 5.3 Owner card 3 (before the `curemedkw` run)

The shorter card for the last run. It shows the fleet's results (how many
installed and Story-ready, how many reverted, how many went to the reconnect
report), the `curemedkw` accounts' pre-write health check (§7.4 item 1), the
third publication each of their Stories needs (the retry of one previously
refused Story is the proof for the account the issue was opened for), and the
recovery path of §7.4 item 5.

**The card approves the recovery path for both of its triggers**: a refresh
that ends `needs_reauth`, and a refresh that ends `failed` twice. That
approval covers the `credential_facebook_user_protected_pilot_user_ids`
write the recovery makes. A recovery that is not one of those two triggers
is escalated to the owner on its own card.

### 5.4 What a card is not

A card is the owner's answer. Nothing in this document, in the plan, in the
CI run or in the test suites substitutes for it, and a green run is not an
approval.

---

## 6. Step 5: one canary account

### 6.1 Canary choice

A Page-linked account from the `bootstrap` list that is owner-controlled and
revertible:

- `has_binding = false`, no capability row at all
  (`capability_state = 'missing'`), and `attaches_shared_grant = false`;
- its `token_expires_at` is **non-null**, is recorded on the card, and is **more
  than 8 days away**: in `supabase/functions/refresh-tokens/index.ts`, scheduled
  sweeps (`cron.job` entries invoking `refresh-tokens`; in live Contabo
  production `cron.job` has only one `refresh-tokens` job: `jobid = 16`,
  `jobname = 'refresh-tokens'`, `schedule = '0 * * * *'`) select Instagram
  accounts via **two** paths: (1) expiry-driven selection inside 7 days before
  expiry (`tokenNeedsRefresh` at `refresh-tokens/index.ts:4343-4380`,
  `_shared/tokenExpiryConstants.ts:83-88`), and (2) protected cadence selection
  (`readCadencePopulation` / `selectCadenceAccounts` / `runCadenceAccounts` at
  `refresh-tokens/index.ts:1637-1687, 2206-2320, 2422-2545`,
  `protectedRefreshCadence.ts`), which selects protected Page-linked accounts
  with `token_expires_at IS NULL` when `protected_page_refresh_cadence.mode = 'on'`
  and `analytics_legacy_bootstrap_enabled = false` (unless a Story job is in
  flight). **No per-account `refresh-tokens` sweep exclusion exists in
  `refresh-tokens/index.ts` or SQL**, so **tight-deadline / short-expiry canary
  waivers are disallowed**: **reject any candidate whose `token_expires_at` is
  `NULL` or `<= now() + interval '8 days'`.**
- **mandatory verified sweep exclusion & single quiescence gate before EVERY canary (and release
  condition):** even with `token_expires_at > now() + interval '8 days'`, an
  unresolved request or cadence tick can outlast a deadline. **Before EVERY
  canary** (not only tight-deadline cases), enforce the unified control and
  single quiescence gate of §6.2 across **both** scheduled `refresh-tokens`
  sweep paths:
  1. **Run all read-only prechecks BEFORE the first mutation** (before pausing
     any `cron.job` or writing any setting): verify canary `token_expires_at > now() + interval '8 days'`,
     dispatchability and worker lease/pause state (§7.2), agreement between
     the §3.2.3 baseline and live `app_settings` / `analytics-legacy-bootstrap-drain`
     cron state, `protected_page_refresh_cadence` in `app_settings` (`mode IN ('off', 'report')`
     or unset/absent — never `'on'`, failing closed on unreadable shape),
     `cron.log_run = 'on'` (`SHOW cron.log_run;`, failing closed if `cron.log_run`
     is disabled because `cron.job_run_details` cannot verify prior cron runs),
     and full `pg_stat_activity` visibility (`current_setting('track_activities') = 'on'`
     **and** `(rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER'))`
     verified via `pg_roles` **and** `0` rows in `pg_stat_activity` where
     `pid <> pg_backend_pid()` AND `(query = '<insufficient privilege>' OR state = 'disabled' OR (backend_type IN ('client backend', 'parallel worker', 'background worker') AND state IS NULL))`
     — explicitly allowing `state IS NULL` for `backend_type LIKE 'pg_net%'` as
     well as PostgreSQL auxiliary processes `'autovacuum launcher'`,
     `'background writer'`, `'checkpointer'`, `'logical replication launcher'`,
     `'pg_cron launcher'`, `'walwriter'`, `'archiver'`, `'slotsync worker'`,
     `'io worker'`; masked or untracked activity is inconclusive, never absent).
  2. **Fail-closed `cron.job` filter & single-transaction pause (ZERO exempt `refresh-tokens` jobs):**
     before taking the baseline, verify cross-owner visibility of **all owners'
     rows** in both `cron.job` and `cron.job_run_details` (via `pg_policies` /
     `relrowsecurity` and operator role privileges, since `pg_cron` may restrict
     a role to its own rows) and authority to pause all selected jobs
     (`cron.alter_job`), stopping before any mutation if either cannot be
     established; inspect `current_setting('cron.use_background_workers', true)`,
     `current_setting('port')::int`, and `pg_control_system().system_identifier`
     (verified live Contabo production facts: `cron.job` has ONLY ONE
     `refresh-tokens` job in production — `jobid = 16`, `jobname = 'refresh-tokens'`,
     `schedule = '0 * * * *'`, `nodename = 'localhost'`, `nodeport = 5432`,
     `database = 'postgres'`, `username = 'supabase_admin'` — and every
     `cron.job` row on Contabo uses `nodename = 'localhost', nodeport = 5432,
     database = 'postgres'`; `pg_stat_activity` shows `pg_net 0.20.3 worker |
     state = 'idle'`, `track_activities = 'on'`, `cron.use_background_workers =
     'off'`, `port = '5432'`); then inspect the **entire `cron.job` table**
     (`SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command FROM cron.job ORDER BY jobid;`)
     and any SQL wrapper/function definitions called by scheduled jobs (e.g., via
     `pg_get_functiondef(...)`), recording the baseline `active` flag, `schedule`,
     `database`, `username`, `nodename`, `nodeport`, and `command` of every job
     so indirect `refresh-tokens` enqueue producers and cross-database/remote-node
     execution contexts are caught under the same fail-closed pause rule and
     post-quiescence recheck. Require `database = current_database()` (`'postgres'`)
     in **EVERY** `pg_cron` mode (both background-worker and connection mode).
     In connection mode (`current_setting('cron.use_background_workers', true) = 'off'`),
     reject empty `nodename` (`''`) and wildcard/unverified socket prefixes
     (`LIKE '/var/run/postgresql%'`); accept **ONLY** `nodename IN ('localhost',
     '127.0.0.1', '::1')` **AND** `nodeport = current_setting('port')::int`
     (`5432`) verified to resolve to the inspected cluster
     (`pg_control_system().system_identifier`), **failing closed otherwise** (or
     if execution mode/`port` is uncertain, wrappers are unresolvable, or any
     refresh-capable or ambiguous job targets another database/listener).
     During the canary window, pause **EVERY `active = true` `cron.job` that
     invokes or could ambiguously invoke `refresh-tokens`** (**ZERO exempt
     `refresh-tokens` jobs allowed during canary!** — including any direct
     `refresh-tokens` URL, multi-statement, multi-call, SQL-wrapped,
     dynamic/non-literal, or ambiguous command), while unrelated
     non-`refresh-tokens` jobs (whose literal target URL is another function
     such as `process-scheduled-posts`, `observability-collector`, etc., and whose
     wrappers if any do not invoke `refresh-tokens`) stay active under full-table
     drift checks. Exempting any future `refresh-tokens` cron job during canary
     is disallowed unless durable request-ID attribution and shared-grant
     isolation are implemented in code/SQL first. Pause all selected
     `active = true` jobs in **ONE transaction** (`BEGIN; ... COMMIT;`) after
     first selecting and recording `orig_pid = pg_backend_pid()`,
     `orig_backend_start`, and `orig_xid = pg_current_xact_id()` inside `BEGIN`
     before `cron.alter_job` / `COMMIT`, via
     `SELECT cron.alter_job(<jobid>, active := false);`, and record the exact
     `paused_by_run_jobids` list actually transitioned `true -> false` by this
     run (rolling back the entire transaction if any job fails to pause).
  3. **Verify prior runs of paused jobs finished + pass the ONE single quiescence gate (§6.2):**
     confirm via `cron.job_run_details` (valid only after confirming `cron.log_run = 'on'`)
     for all `refresh-tokens`-producing or ambiguous `jobid`s from the Step 1
     `cron.job` snapshot (`<all-refresh-jobids>`, including jobs already
     `active = false` prior to Step 2) and fresh `pg_stat_activity` snapshots
     (including `backend_type`; excluding `pg_backend_pid()`, `state = 'idle'`,
     and verified unrelated non-`refresh-tokens` cron jobs whose literal target
     URL is another function, **and failing closed if any row matches
     `query = '<insufficient privilege>' OR state = 'disabled' OR (backend_type IN
     ('client backend', 'parallel worker', 'background worker') AND state IS NULL)`**
     — explicitly allowing `state IS NULL` for `backend_type LIKE 'pg_net%'` and
     PostgreSQL auxiliary processes `'autovacuum launcher'`,
     `'background writer'`, `'checkpointer'`, `'logical replication launcher'`,
     `'pg_cron launcher'`, `'walwriter'`, `'archiver'`, `'slotsync worker'`,
     `'io worker'`; masked or untracked activity is inconclusive, never absent)
     that all prior runs of paused jobs have ended; select `id, method, url,
     body` from **`net.http_request_queue` inspected IN FULL** (a row is exempt
     only when its URL **positively** matches a target verified as unrelated —
     **every** `/functions/v1/refresh-tokens` row, every `NULL` or blank URL, and
     every malformed or otherwise unclassified nonempty URL is non-exempt; the
     same classification is used in Step 3C, in Step 4, and in the pre-enqueue
     abort check), record all observed `id`s, wait until all paused cron producers
     have stopped and `net.http_request_queue` has zero
     `/functions/v1/refresh-tokens` or unparseable/ambiguous rows, and record
     `queue_empty_at`. Because **queue emptiness proves only that requests exited
     the `pg_net` queue, NOT that execution finished**, verify handler
     completion on `net._http_response` by observed request ID (inspecting the
     final JSON body from `refresh-tokens` — every `refresh-tokens` response is
     non-exempt, and timeouts or gateway responses leave delivery ambiguous).
     **Durable request-ID-to-target attribution is required for the whole gate
     window** (§3.2.3): a response id that is neither in the ledger nor an
     observed queue row is UNRESOLVED, not "unrelated", and the run holds,
     verify `pg_net` worker liveness separately via
     `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`
     (do **not** require non-NULL `state` on `pg_net%` for liveness) **and** wait
     at least **180 seconds after `queue_empty_at`** after verifying deployed
     gateway and edge-worker timeout ceilings (`$VOL/main/index.ts`
     `workerTimeoutMs` ceiling ~`150 s` per `deploy-edge-function.md:172-173`
     and `ai-image-worker/worker.ts:12`), using `system_logs (source, created_at)`,
     `token_refresh_history (trigger_type, created_at)`, and open
     `meta_account_refresh_captures` as corroborating evidence only (never
     sufficient alone). If ambiguous delivery cannot be disproven, **fail closed
     and escalate**.
  If any of (1)–(3) cannot be verified, **do not start the canary**: if (1) or
  (2) fails before any pause commits, nothing changed; **if Step 2 loses its
  `COMMIT` acknowledgement** (unknown commit outcome), **keep the single-operator
  change freeze in place, stop before enabling `app_settings`, first verify on
  the new connection that the original backend/transaction has ended (`0` rows
  in `pg_stat_activity` for `(orig_pid, orig_backend_start)` AND
  `pg_xact_status(orig_xid) IN ('committed', 'aborted')`, escalating without
  writing if `'in progress'`, `NULL`/inconclusive, or `orig_*` were not
  recorded), and ONLY THEN run a read-only `cron.job` reconciliation** against
  the Step 1 baseline snapshot and `<selected-active-jobids>` before restoring
  anything (if `pg_xact_status = 'aborted'` and live `cron.job` matches the
  unmodified Step 1 baseline, it rolled back; if `pg_xact_status = 'committed'`
  and `<selected-active-jobids>` all flipped `active = true -> false` cleanly,
  record those verified jobids as `paused_by_run_jobids` and reconcile through
  Step 3 before any restore; if any partial or unexpected `cron.job` change
  appears or `pg_xact_status` disagrees with the snapshot, keep paused jobs
  paused (`active = false`) and escalate); if (1)–(3) fails *without*
  ambiguous/unresolved `refresh-tokens` delivery (and before `app_settings`
  mutation / enqueue), restore only `paused_by_run_jobids` matching the
  pre-pause snapshot (after verifying full expected-paused-state including
  `(database, nodename, nodeport)` / `system_identifier` and full Step 3
  quiescence proof — reusing Step 3's completed window ONLY when zero new
  `refresh-tokens` or unparseable/ambiguous `cron.job_run_details`,
  `net.http_request_queue`, or `net._http_response` activity occurred since
  Step 3 passed); **if Step 3 encounters ambiguous/unresolved `refresh-tokens`
  delivery (or masked/untracked `pg_stat_activity`), keep `paused_by_run_jobids`
  paused (`active = false`) and escalate per §6.2 Step 3**. Enforce an explicit
  **single-operator change freeze** on `cron.job` (no adding, editing, or
  enabling refresh jobs or wrappers) and `app_settings`
  (`protected_page_refresh_cadence`, bootstrap keys) across the entire canary
  window — including during unknown-delivery escalation (**§6.10 item 5**) —
  and **release the sweep pause only after** all pending drain and supervised
  force-refresh requests are confirmed finished on the server side, §6.10
  rollback-window closure is verified (or confirmed pre-enqueue abort
  restoration in §6.2), baseline policy +
  `analytics_legacy_bootstrap_enabled = false` are restored and verified
  (`baseline_policy_restored_by_run`), and the **full `cron.job` table**
  (including `database, username, nodename, nodeport`) +
  `protected_page_refresh_cadence` are re-verified against the expected paused
  state (the Step 1 baseline snapshot with only `paused_by_run_jobids` rows
  having `active = false`) — both during unknown-delivery escalation and before
  final closure/unpause, escalating immediately on any newly added, edited, or
  re-enabled producer, execution-context change, or cadence drift — before
  restoring `paused_by_run_jobids` and verifying `cron.job` matches the
  unmodified Step 1 baseline snapshot.
- **canary rollback-window close requirement**: the canary's rollback (revert)
  window MUST be verified and explicitly closed **strictly before releasing the
  `refresh-tokens` sweep pause** (and before any earliest eligible scheduled
  sweep tick across both expiry-based and cadence-based selection) — either by
  passing §6.5–§6.9 (confirming `credential_generation` has not moved and running
  the supervised force refresh of §6.8 to pass the point of no return
  intentionally) or by reverting the canary (§9) before any sweep can touch it
  (unless §6.5–§6.9 hits unknown delivery / an unresolved refresh, in which case
  **§6.10 item 5** preserves `"never revert on unresolved refresh"`, keeps the
  `refresh-tokens` sweep exclusion active, and escalates without marking
  closure);
- it has no scheduled post in the next two hours;
- it is never a `curemedkw` account.

If the affected set holds no such owner-controlled account, stop and ask the
owner; a customer account is a canary only with his decision and the
customer's agreement to all three publications.

### 6.2 Preflight, single quiescence gate, and guarded settings update

**Step 1 — Read-only pre-mutation checks (BEFORE pausing any cron job or changing
any setting).** Run ALL read checks first:
1. Canary `token_expires_at IS NOT NULL AND token_expires_at > now() + interval '8 days'`.
2. Dispatch preflight of §7.2 for the canary id against the policy about to be
   written, including worker global `analytics_legacy_bootstrap_run.lease_until`
   and `pause_until` (null or in the past) and job `lease_until` (null or past).
3. Baseline agreement: `analytics_legacy_bootstrap_enabled = 'false'::jsonb`,
   `analytics_legacy_bootstrap_policy` equals the §3.2.3 recorded baseline, and
   `cron.job.active = false` for `analytics-legacy-bootstrap-drain`.
4. `protected_page_refresh_cadence` in `app_settings` has `value ->> 'mode'` in
   `('off', 'report')` or the key is unset/absent (never `'on'`; fail closed on
   unreadable or unexpected shape).
5. `SHOW cron.log_run;` is `'on'` (so `cron.job_run_details` can verify
   refresh cron runs; fail closed if disabled); inspect
   `current_setting('cron.use_background_workers', true)` and
   `current_setting('port')::int` (live Contabo production runs
   `cron.use_background_workers = 'off'` and `port = '5432'`, so `pg_cron`
   runs job executions as `client backend` connections to `localhost:5432`
   with `cron.job` `(nodename, nodeport, database, username)` =
   `('localhost', 5432, 'postgres', 'postgres')` and
   `('localhost', 5432, 'postgres', 'supabase_admin')`); verify full
   `pg_stat_activity` visibility (`rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER')`
   via `pg_roles` **and** zero `pg_stat_activity` rows matching the **Step 3B
   visibility predicate** — the predicate is **identical in Step 1 and
   Step 3B**: `query = '<insufficient privilege>'` fails closed across **ALL**
   rows, `state = 'disabled'` fails closed across **ALL** rows, and `state IS
   NULL` fails closed for `client backend`, `parallel worker`, and
   `background worker` **only** — `pg_net%` and the expected non-SQL
   auxiliary background processes
   `backend_type IN ('autovacuum launcher', 'background writer', 'checkpointer', 'logical replication launcher', 'pg_cron launcher', 'walwriter', 'archiver', 'slotsync worker', 'io worker')`
   are **exempt** from the `state IS NULL` check (a healthy installation
   exposing a NULL-state `pg_net` worker passes, exactly as §6.1, Step 3, and
   Step 4 allow), and any row whose `state <> 'idle'` and whose `query`
   mentions `refresh-tokens` or whose `application_name` mentions `pg_cron`
   fails closed — because masked activity is inconclusive, never absent);
   **before taking the baseline**,
   verify cross-owner visibility of **all owners' rows** in both `cron.job` and
   `cron.job_run_details` (via `pg_policies` / `relrowsecurity` and operator role
   privileges, since `pg_cron` may restrict a role to its own rows) and
   authority to pause all selected jobs (`cron.alter_job`), stopping before any
   mutation if either cannot be established; then snapshot the **entire
   `cron.job` table** (`ORDER BY jobid`, without filtering on `command`), plus
   inspect any SQL wrapper/function definitions called by scheduled jobs (e.g.
   `pg_get_functiondef(...)`) to catch indirect `refresh-tokens` enqueue
   producers, recording each job's `jobid`, `jobname`, `schedule`, `active`,
   `database`, `username`, `nodename`, `nodeport`, and `command`. For
   **The Step 1 execution-context predicate is the SAME predicate Step 4
   applies (one predicate, both gates).** For every refresh-capable or
   ambiguous job, require `database = current_database()` (`'postgres'`) in
   **EVERY** `pg_cron` mode (background-worker **and** connection mode), and
   in connection mode (`current_setting('cron.use_background_workers', true) =
   'off'`) accept **ONLY** `nodename IN ('localhost', '127.0.0.1', '::1')`
   **AND** `nodeport = current_setting('port')::int` (`5432`), both verified to
   resolve to the inspected cluster (`pg_control_system().system_identifier`);
   **reject** `nodename = ''`, `nodename LIKE '/var/run/postgresql%'`, any
   other wildcard or unverified socket prefix, and any other port or database
   — **fail closed** if the execution mode, the `port`, or the cluster
   identity cannot be established, or if any `refresh-tokens`-capable or
   ambiguous job targets another listener/database whose
   `net.http_request_queue` is not inspected in this session. **A job Step 1
   accepts is a job Step 4 accepts, and a job Step 1 rejects is never paused
   later** — the two gates never disagree about the execution context of a
   producer, so an operator cannot commit a production pause and only then
   discover that the target's execution context cannot be verified.
   Apply the **fail-closed `cron.job` filter** to jobs that produce, or could
   ambiguously produce, `refresh-tokens` requests (unrelated maintenance or
   publishing jobs proven not to produce `refresh-tokens` requests remain
   under full-table drift checks without needing a `platforms` literal):
   **during the canary, EVERY such job is selected for pausing** — there is
   **NO exemption**. A job whose `command` is a **single verified
   `refresh-tokens` invocation** (a single literal `net.http_post` call —
   never multi-statement, wrapped, looped, or multi-call commands) whose
   actual `body` argument is a fixed, parseable JSON literal with a
   **non-empty string array `platforms`** excluding `'instagram'`
   (case-insensitive) and no `accountId` or `accountIds` targeting the canary
   is **still paused**: Card 1 and Step 4 require **ZERO** `active = true`
   `cron.job`s that invoke or could ambiguously invoke `refresh-tokens`, so a
   producer left active is a **hold**, not a clean abort, and repeating
   Step 3 does not resolve it. **No procedure in this runbook permits the
   single-invocation exception**; it existed only here and is removed.

If any Step 1 check fails, **stop before mutating anything** and the canary waits.

```sql
-- Step 1 read-only inspection queries (run BEFORE any mutation)
SHOW cron.log_run;

SELECT current_database() AS current_db,
       current_setting('port')::int AS current_port,
       current_setting('cron.use_background_workers', true) AS cron_use_background_workers;

SELECT current_user,
       r.rolsuper,
       pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER') AS has_read_all_stats,
       (r.rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER')) AS activity_visibility_ok
  FROM pg_roles AS r
 WHERE r.rolname = current_user;

-- Must return 0 rows. This is the Step 3B visibility predicate, verbatim (one
-- predicate, both gates): query = '<insufficient privilege>' fails closed across
-- ALL rows; state = 'disabled' fails closed across ALL rows; state IS NULL fails
-- closed for client backend / parallel worker / background worker ONLY (pg_net%
-- and the expected non-SQL auxiliary processes are exempt from the state IS NULL
-- check); and any non-idle row whose query mentions refresh-tokens or whose
-- application_name mentions pg_cron fails closed.
SELECT pid, backend_type, usename, application_name, state, query_start, left(query, 200) AS query_head
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid()
   AND (
     query = '<insufficient privilege>'
     OR state = 'disabled'
     OR (
       backend_type IN ('client backend', 'parallel worker', 'background worker')
       AND state IS NULL
     )
     OR (
       state <> 'idle'
       AND (query ILIKE '%refresh-tokens%' OR application_name ILIKE '%pg_cron%')
     )
   );

SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command
  FROM cron.job
 ORDER BY jobid;
-- The Step 1 execution-context predicate is the Step 4 predicate (one predicate,
-- both gates): for every refresh-capable/ambiguous job require
-- database = current_database() ('postgres') in EVERY cron mode, and in connection
-- mode (cron.use_background_workers = 'off') accept ONLY
-- nodename IN ('localhost', '127.0.0.1', '::1') AND
-- nodeport = current_setting('port')::int (5432), both verified against the
-- inspected cluster (pg_control_system().system_identifier). Reject
-- nodename = '', nodename LIKE '/var/run/postgresql%', any unverified socket
-- prefix, and any other port or database.
-- Also inspect pg_get_functiondef(p.oid) for any SQL wrapper/function invoked by cron.job.

SELECT key, value
  FROM public.app_settings
 WHERE key IN (
   'analytics_legacy_bootstrap_enabled',
   'analytics_legacy_bootstrap_policy',
   'protected_page_refresh_cadence'
 );
```

**Step 2 — Single-transaction cron pause.** If Step 1 passes, pause **EVERY**
`active = true` job selected under the fail-closed filter in **ONE
transaction** — **no selected job is exempt**, not even a verified single
`refresh-tokens` invocation, because Card 1 and Step 4 require **ZERO**
`active = true` `cron.job`s that invoke or could ambiguously invoke
`refresh-tokens` — first capturing and recording `orig_pid = pg_backend_pid()`,
`orig_backend_start`, and `orig_xid = pg_current_xact_id()` inside `BEGIN` before
`cron.alter_job` / `COMMIT`, and recording the exact `paused_by_run_jobids` list
actually transitioned `active = true -> false` by this run (rolling back whole
if any alter fails so partial pauses never stick):

```sql
BEGIN;
-- 1. Capture and record orig_pid, orig_backend_start, and orig_xid in run notes BEFORE UPDATE/COMMIT:
SELECT pg_backend_pid() AS orig_pid,
       (SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS orig_backend_start,
       pg_current_xact_id() AS orig_xid;

-- 2. Inspect inside the transaction and pause EVERY active = true job in the
-- fail-closed selection (there is NO single-invocation exemption during the
-- canary), and record the exact jobids:
SELECT jobid, cron.alter_job(jobid, active := false) AS altered
  FROM cron.job
 WHERE jobid = ANY ('{<selected-active-jobids>}'::bigint[])
   AND active = true;
-- Record the returned jobid list as paused_by_run_jobids BEFORE sending COMMIT.

-- 3. Before COMMIT, prove that no selected job is still active. Must return 0 rows.
SELECT jobid, jobname
  FROM cron.job
 WHERE jobid = ANY ('{<selected-active-jobids>}'::bigint[])
   AND active = true;
COMMIT;
```

**Lost-`COMMIT`-acknowledgement reconciliation (Step 2):** if the session
disconnects or loses the `COMMIT` acknowledgement for Step 2, **do NOT enable
`app_settings` and do NOT blindly assume rollback or unpause anything**. Keep
the single-operator change freeze in place and first verify on a new connection
that the original backend and transaction have ended (if `orig_pid`,
`orig_backend_start`, or `orig_xid` were not captured before disconnect, make
no writes and escalate immediately):

```sql
-- Must return 0 rows and pg_xact_status IN ('committed', 'aborted') BEFORE classifying cron.job:
SELECT count(*) AS still_live_orig_backend
  FROM pg_stat_activity
 WHERE pid = '<orig_pid>'::int
   AND backend_start = '<orig_backend_start>'::timestamptz;

SELECT pg_xact_status('<orig_xid>'::xid8) AS orig_xact_status;
```

If `still_live_orig_backend > 0` OR `orig_xact_status` is `'in progress'`,
`NULL`, or inconclusive, **make no writes, keep the freeze in place, and
escalate immediately to the owner** (never classify a fresh snapshot while the
original `COMMIT` may still be finishing). **Only AFTER** confirming `0` rows
in `pg_stat_activity` for `(orig_pid, orig_backend_start)` **AND**
`pg_xact_status(orig_xid) IN ('committed', 'aborted')`, inspect live `cron.job`
(`SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command FROM cron.job ORDER BY jobid;`)
against the Step 1 baseline snapshot and `<selected-active-jobids>`: (1) if
`orig_xact_status = 'aborted'` AND live `cron.job` still matches the unmodified
Step 1 baseline, the transaction rolled back (nothing changed); (2) if
`orig_xact_status = 'committed'` AND `<selected-active-jobids>` all
transitioned `active = true -> false` cleanly with no other drift, record those
verified jobids as `paused_by_run_jobids` and reconcile through Step 3 before
any restoration; (3) if any partial or unexpected `cron.job` change appears, or
if `orig_xact_status` contradicts the snapshot, keep paused jobs paused
(`active = false`) and escalate immediately to the owner.

**Step 3 — Verify paused cron runs finished + ONE unified quiescence gate.**
After Step 2 commits:
1. **Confirm prior runs of ALL `refresh-tokens` or ambiguous jobs ended:** because
   `cron.log_run = 'on'` was confirmed in Step 1, query `cron.job_run_details`
   for **all `refresh-tokens`-producing or ambiguous `jobid`s from the Step 1
   `cron.job` snapshot** (`<all-refresh-jobids>`, including jobs that
   were already `active = false` prior to Step 2 so an in-flight run from an
   externally disabled job cannot overlap the canary; `end_time IS NULL OR
   status = 'running'` must return zero rows), **and** take
   fresh snapshots of `pg_stat_activity` (selecting `backend_type`, excluding
   `pg_backend_pid()`, `state = 'idle'`, and verified unrelated
   non-`refresh-tokens` cron jobs whose literal target URL is another function
   — **failing closed if any row matches `query = '<insufficient privilege>' OR
   state = 'disabled' OR (backend_type IN ('client backend', 'parallel worker',
   'background worker') AND state IS NULL)`**, while explicitly allowing
   `state IS NULL` for `backend_type LIKE 'pg_net%'` and PostgreSQL auxiliary
   processes `'autovacuum launcher'`, `'background writer'`, `'checkpointer'`,
   `'logical replication launcher'`, `'pg_cron launcher'`, `'walwriter'`,
   `'archiver'`, `'slotsync worker'`, `'io worker'`; masked or untracked
   activity is inconclusive, never absent) to prove no cron worker (`client
   backend` when `cron.use_background_workers = 'off'`) is still running a
   paused job or calling `net.http_post` for `refresh-tokens`.
2. **Track queue exit and establish `queue_empty_at` (ZERO exempt `refresh-tokens` rows):**
   select `id, method, url, body` from **`net.http_request_queue` inspected IN
   FULL**. A queue row is **exempt** only when its URL **positively** matches a
   target Step 1 verified as unrelated (a literal, verified
   non-`refresh-tokens`, non-bootstrap function URL). **Every other row is
   non-exempt**: a `/functions/v1/refresh-tokens` row, a `NULL` or blank URL, a
   malformed or otherwise unclassified nonempty URL, and any URL that is not
   positively matched. Because **zero exempt `refresh-tokens` jobs are allowed
   during canary**, **every** `/functions/v1/refresh-tokens` row in
   `net.http_request_queue` (and every unparseable/ambiguous row) is
   **non-exempt** in BOTH Step 3 and Step 4. **This is the SAME classification
   Step 4 and the pre-enqueue abort check use** — a nonempty malformed or
   unclassified URL is never silently dropped. Record all observed `id`s, wait
   until all paused cron producers have stopped and `net.http_request_queue`
   has zero `/functions/v1/refresh-tokens` or unparseable/ambiguous rows, and
   record `queue_empty_at`:
   - Queue emptiness proves **only** that requests exited `net.http_request_queue`,
     **NOT** that the Edge handler finished execution.
3. **Prove handler execution completion (do NOT use any "last cron run > 180 s
   and queue is empty" shortcut — a request can remain queued after a cron job
   ends):**
   - Match every observed request ID in `net._http_response`
     (`SELECT id, status_code, timed_out, error_msg, content FROM net._http_response WHERE id = ANY ('{<observed-request-ids>}'::bigint[]);`)
     and inspect the final JSON body from `refresh-tokens` (confirming handler
     completion keys such as `message`, `results`, `refreshed`, `checked`, or
     `error_code` with `COALESCE(timed_out, false) = false` and `error_msg IS
     NULL` — because some `pg_net` versions leave `timed_out` `NULL` on normal
     completed HTTP responses; every `refresh-tokens` response is non-exempt in
     both Step 3 and Step 4, and transport timeouts, empty/non-JSON bodies, or
     gateway `502`/`504` responses leave delivery ambiguous).
   - Verify `pg_net` worker liveness separately via
     `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`
     (do **not** require non-NULL `state` on `pg_net%` for liveness — live
     Contabo PostgreSQL shows `pg_net 0.20.3 worker | state = 'idle'`, and
     `state IS NULL` on `pg_net%` does not fail visibility or liveness),
     confirming `net.http_post` `timeout_milliseconds` / `pg_net` config,
     deployed gateway queue/upstream timeouts, and `$VOL/main/index.ts`
     `workerTimeoutMs` (`~150 s` per `deploy-edge-function.md:172-173` and
     `ai-image-worker/worker.ts:12`) together establish a **hard end-to-end
     bound from `pg_net` dequeue through handler termination** strictly
     `< 180 s`, and wait **at least 180 seconds after `queue_empty_at`** (or
     strictly past that verified end-to-end bound + safety margin if `>= 180 s`;
     **fail closed and escalate if no hard end-to-end dequeue-to-termination
     bound can be proven**, since `workerTimeoutMs` alone only bounds worker
     lifetime once started).
   - Check corroborating evidence within the attested window (`>= '<window_start>'::timestamptz`):
     - `public.system_logs` via `(source, created_at)` (`WHERE source = 'refresh-tokens' AND created_at >= '<window_start>'::timestamptz`),
     - `public.token_refresh_history` via `(trigger_type, created_at)` (`WHERE trigger_type IN ('cron', 'manual', 'force') AND created_at >= '<window_start>'::timestamptz` — zero exempt continuing `refresh-tokens` sweeps exist during canary), and
     - open `public.meta_account_refresh_captures` (`WHERE status = 'open'`).
     **Open captures and logs are corroborating evidence only** — capture expiry
     (`expires_at <= clock_timestamp()`) or absence of a log line alone **never**
     proves a handler finished.
   - If ambiguous delivery still cannot be disproven, **fail closed, do not
     enable the bootstrap worker, keep `paused_by_run_jobids` paused, and
     escalate**.

```sql
-- Step 3A: Prior runs of ALL refresh-producing or ambiguous jobs finished (only valid when cron.log_run = 'on')
SELECT runid, jobid, status, start_time, end_time
  FROM cron.job_run_details
 WHERE jobid = ANY ('{<all-refresh-jobids>}'::bigint[])
   AND (end_time IS NULL OR status = 'running');

-- Step 3B: Fresh pg_stat_activity snapshot (exclude own backend, idle, and verified unrelated non-refresh-tokens jobs;
-- fail closed on query = '<insufficient privilege>' or state = 'disabled' on ANY row,
-- or state IS NULL on client backend / parallel worker / background worker — allowing state IS NULL for pg_net% and auxiliary processes)
SELECT pid, backend_type, usename, application_name, state, query_start, left(query, 200) AS query_head
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid()
   AND (
     query = '<insufficient privilege>'
     OR state = 'disabled'
     OR (
       backend_type IN ('client backend', 'parallel worker', 'background worker')
       AND state IS NULL
     )
     OR (
       state <> 'idle'
       AND (query ILIKE '%refresh-tokens%' OR application_name ILIKE '%pg_cron%')
     )
   );
-- If application_name ILIKE '%pg_cron%' appears above, it must return 0 rows unless matched to a verified
-- unrelated non-refresh-tokens job from the Step 1 snapshot whose literal target URL is another function.

-- Step 3C: Unified Step 3 & Step 4 pg_net queue inspection (ZERO exempt refresh-tokens jobs during canary).
-- The queue is inspected IN FULL. A row is EXEMPT only when its URL POSITIVELY matches a
-- target Step 1 verified as unrelated (a literal, verified non-refresh-tokens, non-bootstrap
-- function URL). EVERY other row is NON-EXEMPT: a /functions/v1/refresh-tokens row, a NULL or
-- blank URL, a malformed or otherwise unclassified nonempty URL, and any URL that is not
-- positively matched. Fill '<verified-unrelated-target-urls>' with the exact URL patterns
-- positively verified in Step 1; an empty array classifies EVERY queued row as non-exempt
-- (the safe default). Step 4 and the pre-enqueue abort check use this same predicate.
SELECT id, method, url, body
  FROM net.http_request_queue
 WHERE NOT (
         url IS NOT NULL
         AND btrim(url) <> ''
         AND url ILIKE ANY ('{<verified-unrelated-target-urls>}'::text[])
       );
-- After all paused cron producers finished and zero rows remain in the query above:
SELECT clock_timestamp() AS queue_empty_at;

-- Step 3D: Reconcile observed request IDs in net._http_response, verify pg_net worker liveness separately
-- (do NOT require non-NULL state on pg_net% for liveness), and wait >= 180s after queue_empty_at:
SELECT EXISTS (
  SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%'
) AS pg_net_worker_alive;

SELECT id, status_code, timed_out, error_msg, content
  FROM net._http_response
 WHERE id = ANY ('{<observed-request-ids>}'::bigint[]);

-- Step 3E: Corroborating evidence only (never sufficient alone)
SELECT id, created_at, level, source, message
  FROM public.system_logs
 WHERE source = 'refresh-tokens'
   AND created_at >= '<window_start>'::timestamptz
 ORDER BY created_at DESC;

SELECT id, created_at, trigger_type, cron_category, platform, status, account_id
  FROM public.token_refresh_history
 WHERE trigger_type IN ('cron', 'manual', 'force')
   AND created_at >= '<window_start>'::timestamptz
 ORDER BY created_at DESC;

SELECT id, operation, status, captured_at, expires_at
  FROM public.meta_account_refresh_captures
 WHERE status = 'open';
```

**Step 4 — Post-quiescence recheck (BEFORE enabling `app_settings`).** After Step 3
quiescence passes and immediately before recording `run_started_at` and enabling
the bootstrap worker, **re-run all Step 1 prechecks**:
- Canary `token_expires_at IS NOT NULL AND token_expires_at > now() + interval '8 days'`.
- **Card 1 rollback-window close deadline margin:** re-verify that the explicit
  Card 1 approved rollback-window close deadline remains **in the future with
  sufficient remaining margin** to complete the drain, Story/Reel publication,
  supervised force refresh, and second ordinary post (or revert via §9 if
  needed) before that deadline expires.
- Dispatchability and worker `lease_until` / `pause_until` (§7.2).
- Baseline agreement (`analytics_legacy_bootstrap_enabled = false`,
  `analytics_legacy_bootstrap_policy = baseline`, `analytics-legacy-bootstrap-drain`
  `active = false`).
- `protected_page_refresh_cadence` is `'off'`, `'report'`, or unset (never `'on'`),
  matching the Step 1 baseline.
- Activity visibility still holds (`current_setting('track_activities') = 'on'`
  and `(rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER'))`
  and `0` rows in `pg_stat_activity` where `pid <> pg_backend_pid()` AND
  `(query = '<insufficient privilege>' OR state = 'disabled' OR (backend_type IN ('client backend', 'parallel worker', 'background worker') AND state IS NULL))`,
  explicitly allowing `state IS NULL` for `backend_type LIKE 'pg_net%'` and
  PostgreSQL auxiliary processes `'autovacuum launcher'`, `'background writer'`,
  `'checkpointer'`, `'logical replication launcher'`, `'pg_cron launcher'`,
  `'walwriter'`, `'archiver'`, `'slotsync worker'`, `'io worker'`; masked or
  untracked activity is inconclusive, never absent), and `pg_net` worker
  liveness holds via `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`.
- **Full `cron.job` drift & fail-closed filter recheck (under single-operator
  change freeze):** re-inspect `current_setting('cron.use_background_workers', true)`,
  `current_setting('port')::int`, and `pg_control_system().system_identifier`
  alongside the **entire `cron.job` table**
  (`SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command FROM cron.job ORDER BY jobid;`,
  plus SQL wrapper definitions) against the expected paused state (the Step 1
  baseline snapshot with only `paused_by_run_jobids` rows having `active = false`,
  and unchanged `schedule`, `database`, `username`, `nodename`, `nodeport`, and
  `command`, **and the Step 1 wrapper/function definitions unchanged** — a
  wrapper can change without altering `cron.job.command`, so the wrapper
  definitions are part of the expected paused state and the **same comparison
  is required before every unpause**, before the pre-enqueue abort check, in the
  §11 item 8 verification, and at the §7.3 fleet close); requiring
  `database = current_database()` (`'postgres'`) in every
  mode, and in connection mode `cron.use_background_workers = 'off'` accepting
  ONLY `nodename IN ('localhost', '127.0.0.1', '::1')` AND
  `nodeport = current_setting('port')::int` (`5432`) verified to resolve to
  the inspected cluster's `system_identifier`, rejecting `''` and
  `LIKE '/var/run/postgresql%'`) — escalate immediately on any newly added,
  edited, or re-enabled producer, execution-context change / mismatched port or
  uninspected database/listener, or `protected_page_refresh_cadence` drift —
  and confirm **ZERO `active = true` `cron.job`s** invoke or could ambiguously
  invoke `refresh-tokens` (**zero exempt `refresh-tokens` jobs allowed during
  canary**, while unrelated non-`refresh-tokens` jobs whose literal target URL
  is another function stay active under full-table drift checks).
- Quiescence still holds (**ZERO exempt `refresh-tokens` rows/responses**):
  `net.http_request_queue`, inspected **IN FULL** with the Step 3C predicate,
  has zero `/functions/v1/refresh-tokens` or unparseable/ambiguous rows; zero
  new `refresh-tokens` responses in `net._http_response` occurred after
  `queue_empty_at` **other than the request IDs Step 3 already reconciled and
  verified** — Step 3's reconciled request-ID set and its completion
  checkpoint are **carried forward** into Step 4, so a response Step 3 matched
  to an observed request ID and verified against the handler JSON is **not**
  "new activity" and does not send a valid drain back through quiescence;
  elapsed time since `queue_empty_at` exceeds `>= 180 s` and the verified
  end-to-end dequeue-to-termination bound + safety margin; and no new runs for
  `<all-refresh-jobids>` or unattributed refresh sessions appear in
  `cron.job_run_details` or `pg_stat_activity`, with zero masked, untracked,
  or unexpected-NULL-state `pg_stat_activity` rows under the Step 1 visibility
  gate. **A response whose request ID is neither in Step 3's reconciled set nor
  in the request-ID-to-target ledger of §3.2.3 is UNRESOLVED, not
  "unrelated":** the run holds and escalates instead of treating it as
  permitted publishing or observability traffic.

If Step 4 detects any **new `refresh-tokens` or unparseable/ambiguous run/row/response,
masked/untracked `pg_stat_activity`, producer/cadence drift, or
unresolved/ambiguous delivery**, **keep `paused_by_run_jobids` paused
(`active = false`)**, do **NOT** enable `app_settings`, and route back through
the **Step 3 quiescence gate** (escalating immediately on any freeze breach,
execution-context mismatch, or unresolved delivery) until the new activity is
reconciled on the server side. **Only** on a clean Step 4 failure (including an
insufficient Card 1 deadline margin) or operator abort with **no** new
`refresh-tokens` or unparseable/ambiguous activity, **no** masked/untracked
`pg_stat_activity`, **no** producer/cadence drift, and **no** unresolved
delivery (after verifying `app_settings` still matches the baseline and zero
`analytics-legacy-bootstrap` or unparseable/ambiguous queue/response rows or
`refresh-tokens` requests were enqueued) may the operator **unpause ONLY
`paused_by_run_jobids`** that still match the expected paused state
(`active = false` and unchanged `schedule`, `database`, `username`, `nodename`,
`nodeport`, and `command`), verify `cron.job` matches the unmodified Step 1
baseline snapshot, and let the canary wait.

**Record the run start time** and keep it. The revert of §9 needs it, and it
must be the instant *before* the settings commit:

```sql
SELECT clock_timestamp() AS run_started_at;
```

**Isolation, with guarded updates.** One transaction that fails closed: it
locks both settings rows, refuses a parked id that is mid-install, writes
both rows only from the recorded baseline, and **raises unless both writes
landed exactly one row**. Nothing is left half-applied, and a comment asking
the operator to check a row count is not the check.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $isolation$
DECLARE
  v_switch integer;
  v_policy integer;
BEGIN
  -- Both rows are locked, in a fixed order, before either is written.
  PERFORM key FROM public.app_settings
   WHERE key IN ('analytics_legacy_bootstrap_enabled','analytics_legacy_bootstrap_policy')
   ORDER BY key FOR UPDATE;

  -- No parked id may be mid-install: parking such a job would strand it.
  IF EXISTS (SELECT 1
               FROM public.analytics_legacy_bootstrap_jobs AS j
               JOIN public.social_accounts AS a ON a.id = j.social_account_id
              WHERE a.id <> '<canary-id>'::uuid
                AND j.state IN ('verifying','permission_pending')) THEN
    RAISE EXCEPTION 'a parked id is mid-install; the run does not start';
  END IF;

  -- The switch: only from the recorded baseline.
  UPDATE public.app_settings
     SET value = 'true'::jsonb
   WHERE key = 'analytics_legacy_bootstrap_enabled'
     AND value = 'false'::jsonb;
  GET DIAGNOSTICS v_switch = ROW_COUNT;

  -- The policy: only from the recorded baseline.
  UPDATE public.app_settings
     SET value = jsonb_build_object(
       'version', 1,
       'account_ids', jsonb_build_array('<canary-id>'::text),
       'max_accounts_per_run', 1,
       'max_attempts_per_account_per_day', 3)
   WHERE key = 'analytics_legacy_bootstrap_policy'
     AND value = '<the-baseline-policy-json>'::jsonb;
  GET DIAGNOSTICS v_policy = ROW_COUNT;

  -- Somebody else changed the settings: this transaction rolls back whole.
  IF v_switch <> 1 OR v_policy <> 1 THEN
    RAISE EXCEPTION 'the settings were changed by somebody else (switch=%, policy=%)',
      v_switch, v_policy;
  END IF;
END;
$isolation$;

COMMIT;
```

The ids that were on the list are **parked, not lost**. Dispatch requires
allowlist membership, so no other account, and no unapproved Facebook Page,
can be picked.

**From this commit on (`baseline_policy_restored_by_run = false` until §7.3
commits `UPDATE 1`), every exit before confirmed enqueue and every exit after
enqueue takes an explicit guarded recovery path** — never leaving the worker
enabled with a temporary allowlist or stranding `paused_by_run_jobids`:

- **Pre-enqueue abort recovery (ANY abort AFTER §6.2 settings commit and BEFORE
  confirmed enqueue in §6.3):**
  1. **If positive proof establishes NO enqueue commit occurred** (`safe_abort_pre_enqueue`
     applies **ONLY** when positive proof establishes no §6.3 `net.http_post`
     enqueue statement was issued in this run — or its client transaction
     returned an explicit `ROLLBACK` before any commit attempt — **AND** DB
     reconciliation confirms zero new `analytics-legacy-bootstrap` rows in
     `net.http_request_queue` / `net._http_response` — with the queue inspected
     **IN FULL** using the §6.2 Step 3C predicate (a row counts against the
     abort unless its URL **positively** matches a verified unrelated
     non-bootstrap, non-`refresh-tokens` function such as
     `process-scheduled-posts` or `observability-collector`; a nonempty
     malformed or otherwise unclassified URL is **not** dropped), and every
     response id in the window **positively attributed** through the §3.2.3
     request-ID-to-target ledger (an unattributable id is unresolved, not
     "unrelated", and it blocks the abort) — and zero new
     attributable bootstrap DB rows (`analytics_legacy_bootstrap_jobs` moves,
     `analytics_legacy_bootstrap_receipts`, `analytics_legacy_bootstrap_audit`,
     or bootstrap-attributed `facebook_user_credential_bindings` /
     `instagram_account_capabilities`) for this run since `run_started_at`,
     rather than failing on unrelated `pg_net` traffic):
     - run the guarded shutdown below (`enabled = true -> false` where
       `policy = <the-policy-this-run-wrote>`);
     - run the §7.3 close transaction to restore `analytics_legacy_bootstrap_policy`
       to the recorded baseline (recording `baseline_policy_restored_by_run = true`
       only after confirmed `UPDATE 1` + `COMMIT`);
     - verify restoration via `SELECT` (`analytics_legacy_bootstrap_enabled = false`,
       `analytics_legacy_bootstrap_policy = <baseline>`, `analytics-legacy-bootstrap-drain`
       `cron.job.active = false`, `protected_page_refresh_cadence` matching the
       run-type-specific baseline — `'off'`, `'report'`, or unset for canary
       runs and non-exception fleet runs, or matching the card-approved `'on'`
       baseline when a fleet card explicitly accepts cadence sweeps — and zero
       attributable bootstrap install/drain rows since `run_started_at`,
       escalating immediately on any mismatch);
     - **for canary runs with `paused_by_run_jobids`**, keep the canary
       `refresh-tokens` quiescence requirement intact — BEFORE restoring any
       paused job, complete the **full expected-paused-state & full Step 3
       quiescence proof**: verify `current_setting('track_activities') = 'on'`,
       `current_setting('cron.use_background_workers', true)` /
       `current_setting('port')::int` / `pg_control_system().system_identifier`,
       and the **full `cron.job` table**
       (`SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command FROM cron.job ORDER BY jobid;`
       plus SQL wrappers) match the Step 1 baseline snapshot with only
       `paused_by_run_jobids` rows having `active = false`, verify
       `protected_page_refresh_cadence` still matches the recorded Step 1
       baseline, and require the **full Step 3 quiescence proof**
       (`queue_empty_at` + matched `net._http_response` handler JSON bodies for
       all observed `refresh-tokens` / ambiguous IDs + `pg_net` worker liveness
       via `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`
       + verified end-to-end bound + `>= 180 s` elapsed after `queue_empty_at`,
       with zero rows in `pg_stat_activity` matching `query = '<insufficient privilege>'
       OR state = 'disabled' OR (backend_type IN ('client backend', 'parallel worker',
       'background worker') AND state IS NULL)`). Step 3's completed quiescence
       window may be reused **ONLY IF** expected-paused-state holds **AND** zero
       new `refresh-tokens` or unparseable/ambiguous `cron.job_run_details`
       runs, `net.http_request_queue` rows, or `net._http_response` activity
       occurred since Step 3 passed (plus zero running `refresh-tokens` /
       unattributed `pg_cron` sessions and zero masked, untracked, or
       unexpected-NULL-state `pg_stat_activity` rows).
       Otherwise, **re-establish full Step 3 quiescence** (`queue_empty_at` +
       matched `net._http_response` + `>= 180 s` elapsed bound) **OR keep
       `paused_by_run_jobids` paused (`active = false`) and escalate
       immediately**. If any drift or new/unresolved refresh activity appears,
       **keep `paused_by_run_jobids` paused (`active = false`)** and escalate
       immediately. Only when both checks pass, unpause **ONLY
       `paused_by_run_jobids`** back to their recorded baseline `active` state
       and verify `cron.job` matches the unmodified Step 1 baseline snapshot; and
     - record outcome **`safe_abort_pre_enqueue`** (blocks fleet progression; no
       rollback-window closure receipt is demanded for a non-enqueued account).
  2. **If enqueue MAY have committed (ambiguous enqueue):** any attempted enqueue
     whose commit acknowledgement was lost or is unknown **NEVER** qualifies as
     `safe_abort_pre_enqueue` — absence of rows in `net.http_request_queue`,
     `net._http_response`, or install/drain tables is **NOT** proof of rollback
     and **MUST** enter the unknown-delivery branch under **§6.10 item 5** — run
     the guarded shutdown below (`enabled = false`), **leave `paused_by_run_jobids`
     paused (`active = false`)**, do NOT revert (an ambiguous drain blocks revert
     for every account that could have been dispatched from this run's
     allowlist), and escalate immediately to the owner.
- **Post-enqueue exit:** every exit once §6.3 enqueue occurred goes through §6.4
  and §6.10.

### 6.3 Invoke once, and keep the request id

The invocation is the cron job's own command, sent from inside the database.
The secret is never typed, echoed or placed on a command line:

```sql
SELECT net.http_post(
  url := 'https://api.postora.cloud/functions/v1/analytics-legacy-bootstrap',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer ' || public.get_cron_secret()),
  body := '{"action":"drain"}'::jsonb,
  timeout_milliseconds := 45000
) AS request_id;
```

This is the cron job's own command
(`supabase/migrations/20261114160100_analytics_legacy_bootstrap_cron.sql`).

**Record the request id immediately.** It is the only way to prove later that
this invocation has finished. **Ambiguous-enqueue rule (applies to both drain
and force refresh):** if the `net.http_post` enqueue may have committed (for
example, the operator session disconnects before recording the `request_id` or
the transaction outcome is unknown), **treat the ambiguous enqueue as unresolved
until its transaction outcome and request delivery are verified by database
reconciliation** (`net.http_request_queue`, `net._http_response`, and job/audit
rows). Do not assume the enqueue rolled back, do not re-enqueue, and do not
re-enable or revert until resolved. *(Note: persisting the `request_id` and its
target in the same database transaction as the enqueue remains an open
pre-canary runtime/migration item tracked in issue #550 item #9.)*

### 6.4 Wait for the drain, then shut down, then reconcile

The response is a report, not a transaction receipt: the worker commits
account by account, can stop early, and can answer `503` **either before or
after** a commit (so a `503` confirms the handler finished execution, never
whether anything committed; database reconciliation settles that). **The
order matters, because the worker's own gates read the settings this run
wrote**: `dispatch_analytics_legacy_bootstrap` returns `disabled` when the
policy is null, and `begin_analytics_legacy_bootstrap` refuses with
`not_authorized` when the account is not on the allowlist. A shutdown that
runs before the request has been delivered therefore cancels the drain
instead of ending it, and a canary or a fleet run would make no progress on a
healthy worker.

**Normal path (clock offset and enqueue-to-response deadline).** Leave the run's
policy enabled and wait for the drain's response for the recorded request id.
**Clock offset:** the operator's wait begins at **enqueue** (when
`net.http_post` commits), whereas the handler's 40 s budget
(`supabase/functions/analytics-legacy-bootstrap/handler.ts:29`,
`supabase/functions/analytics-legacy-bootstrap/worker.ts:134`) begins only when
the handler actually starts executing after `pg_net` dequeues and delivers the
request. Wait up to the end-to-end **enqueue-to-response deadline of 75 s**
from enqueue — covering up to **30 s** of `pg_net` queue/delivery delay plus
the full **45 s** transport timeout (`timeout_milliseconds := 45000` in
`supabase/migrations/20261114160100_analytics_legacy_bootstrap_cron.sql:11`),
which bounds the handler's 40 s execution budget from start of execution. Only
after the response arrives (or the 75 s enqueue-to-response deadline elapses) do
you shut down and reconcile. Keep three things distinct: (1) receiving a
`net._http_response` row ends the wait before shutdown; (2) inspecting
`status_code` and `content` (plus `timed_out` and `error_msg`) proves whether the
handler itself completed (versus a gateway `502`/`504` or transport timeout =
unknown delivery, or an early handler refusal / `503` that may never have read
the run settings); and (3) reconciling database rows (`jobs`, `receipts`, `audit`)
settles whether any write committed. Inspect `content` only in the private
`psql` session (never copy customer account IDs into chat, PRs, or logs):

```sql
SELECT id, status_code, timed_out, error_msg, content
  FROM net._http_response
 WHERE id = '<request-id>'::bigint;
```

**Aborted path.** On a cancellation, a failed enqueue or exceeding the 75 s
enqueue-to-response deadline without a response row, shut down immediately,
exactly as the guarded shutdown below describes, and keep the no-reenable gate
in place until the earlier request is resolved. The request is not reissued,
and the worker is never left enabled with a temporary allowlist.

**Guarded shutdown.** One transaction that fails closed: it locks both rows,
sets `analytics_legacy_bootstrap_enabled` to `false` **only where** the switch
is `true` **and** the stored policy is exactly the value this run wrote, and
raises unless that write landed exactly one row. If the policy is not ours,
another rollout has taken the worker: the transaction changes nothing, the
operator does not disable it, does not restore anything, and escalates to the
owner.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $shutdown$
DECLARE
  v_switch integer;
BEGIN
  PERFORM key FROM public.app_settings
   WHERE key IN ('analytics_legacy_bootstrap_enabled','analytics_legacy_bootstrap_policy')
   ORDER BY key FOR UPDATE;

  UPDATE public.app_settings
     SET value = 'false'::jsonb
   WHERE key = 'analytics_legacy_bootstrap_enabled'
     AND value = 'true'::jsonb
     AND EXISTS (SELECT 1 FROM public.app_settings
                  WHERE key = 'analytics_legacy_bootstrap_policy'
                    AND value = '<the-policy-this-run-wrote>'::jsonb);
  GET DIAGNOSTICS v_switch = ROW_COUNT;

  -- Zero rows: the policy is not ours, or the switch was already off
  -- because somebody else took the worker. Either way this transaction
  -- changes nothing and the operator escalates instead of forcing.
  IF v_switch <> 1 THEN
    RAISE EXCEPTION 'the worker is not ours to shut down (rows=%)', v_switch;
  END IF;
END;
$shutdown$;

COMMIT;
```

**Prove the request has finished, and read a transport failure as unknown
delivery.** A pg_net timeout proves that the client stopped waiting; it does
not prove that the gateway discarded the request or that the Edge handler
finished, and a request that has not reached dispatch yet holds no lease at
all. The request has finished only when the **server side** says so:

- **the response row for the recorded request id carries the handler's own
  answer**: a status and a body that only the handler produces —
  - HTTP 200 with a body that has both `status` and `accounts` (the drain
    report);
  - HTTP 400 or 405 with `error` = `invalid_request` or `invalid_method`;
  - HTTP 401 or 403 with `error` = `unauthorized`;
  - HTTP 503 with `error` = `audit_or_store_unavailable` (confirms the handler
    finished execution, **not** whether anything committed —
    `supabase/functions/analytics-legacy-bootstrap/handler.ts:32-37, 56` returns
    this same `503` when recording a refusal fails, before any drain runs, or
    when the drain itself throws; database reconciliation below settles whether
    anything committed before proceeding).

  A **gateway** answer is not the handler's answer, even when it is JSON: a
  502, a 504, a body with some other `error` value, or a body without those
  exact keys is unknown delivery;
- **or the functions log shows the drain for that request id finishing**.

Both are tied to the recorded request id. **Nothing else releases the gate.**

Everything else is **unknown delivery**, not completion:

- a response row whose body is empty or is not the function's JSON answer —
  a gateway 502, a 504 or an empty body means the gateway stopped waiting,
  and the handler may still be running;
- a response row that carries only an error or a timeout;
- a transport error or a timeout with no response row at all;
- **a job that merely moved, an audit row that appeared, or a terminal job**.
  A terminal job proves nothing about the request either: the dispatcher
  admits terminal jobs whose inputs or generations moved, and a terminal job
  can pre-date the request entirely. A request that has not reached dispatch
  yet leaves every job exactly as it was. The terminal job states are used to
  **reconcile the outcome** below, never to release this gate.

In the unknown-delivery case (including an ambiguous drain enqueue), the worker
stays disabled, no new request is issued, **the canary's `paused_by_run_jobids`
`refresh-tokens` cron jobs stay paused (`active = false`)**, **revert is blocked for EVERY
account that could have been dispatched from this run's allowlist even if zero
rows exist for that account**, and nothing is re-enabled until server-side
completion or cancellation is established for that request id. Expired leases
alone are not enough, because a request that is still queued holds no lease yet.

While the switch is `false` a late drain dispatches nothing, so this gate is
what keeps a late request from dispatching under a later policy.

Then wait for the leases to expire (45 s for the run, 40 s per job).

**No further invocation, and no re-enabling, until the previous request is
known to have finished.** If that cannot be established, stop.

**Reconcile the canary id from its rows**, not from the response: its job
(`state`, `reason_code`, `installed`), its receipt, its binding and its
capability row. **Record the install receipt id** of that receipt: it is the
receipt that any revert of this install must name (§9), it goes on the card,
and it is what distinguishes this install from a later one for the same
account.

**Isolation, judged by bootstrap provenance.** Look for writes the bootstrap
made outside the run: a receipt with `installed_at` at or after the run start,
a job whose `updated_at` moved, or an audit row for an account, where the
account is not the canary. Any of those is an isolation failure and stops the
plan. A capability or binding change on another account that carries no such
receipt, job or audit row is ordinary production traffic (a reconnect, a
scheduled refresh): note it and look at it separately, but it is not an
isolation failure.

**Then read the response.** `status` is `dispatched` and `accounts` lists
exactly one entry whose `account_id` is the canary. `busy_or_paused` with no
row changed is a deferred dispatch, not a failure: repeat later. A missing or
lost response is an unknown outcome and is resolved by the database rows
above, never by invoking again blindly. An unexpected id is an isolation
failure.

### 6.5 Check the row

`permission_read_state = 'ok'`, non-null `scopes_read_at`,
`instagram_content_publish` in `granted_scopes`, `login_kind = 'page_linked'`,
`generation_reason = 'verified_legacy_bootstrap'`.

If the job is `permission_pending` (the permission read failed), run the
worker again after its `retry_at`, with the same isolation, before going
further. If the read succeeded without the publish scope, the canary cannot
prove the Story path: revert it (§9) and choose another.

### 6.6 Publish one real Reel with a Story

A Story job starts as `awaiting_reel` and is queued only after the Reel of the
same post succeeds, so this is a real public Reel followed by a real public
Story. Follow the Story job to `published`.

**This published Story is the canary's per-account Business check**: a
`published` Story proves this account is a Business account, and a Story that
failed as `story_account_not_business` never reaches §6.8.

### 6.7 Check the logs

Search the functions container log since the invocation of §6.3 for strings
shaped like Meta tokens, `access_token=` and `Bearer ` followed by a long
value, **printing only the match count**. The expected count is zero. A
non-zero count stops the plan and is reported without the matched text.

### 6.8 The supervised force refresh (the point of no return)

This is itself a production write. First confirm with the generation check of
§6.5 that no refresh has happened already.

Then invoke `refresh-tokens` from inside the database, the same way as §6.3:

**The URL is checked against the approved endpoint before the secret is
attached.** Read the cron job's command during the preflight (§3.2.3):

```sql
SELECT jobname, command FROM cron.job WHERE jobname LIKE 'refresh-tokens%';
```

The approved endpoint is exactly
`https://api.postora.cloud/functions/v1/refresh-tokens`. **If the cron job
names any other origin or path, stop and escalate.** A request that carries
the cron secret must not be sent to a host nobody approved: the secret is
the bearer credential for every cron-invokable function, and an answer from
an unintended host cannot take it back. The migrations that created that cron
job still name the historical Supabase Cloud host, so drift is expected here,
and drift is escalated rather than copied.

```sql
SELECT net.http_post(
  url := 'https://api.postora.cloud/functions/v1/refresh-tokens',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer ' || public.get_cron_secret()),
  body := jsonb_build_object('accountId', '<canary-id>', 'force', true)::jsonb,
  timeout_milliseconds := 60000
) AS request_id;
```

**Record the request id immediately, with the account.** The invocation goes
through pg_net like the drain, so it returns a request id. That id goes into
the operator's run notes next to the account id. **Ambiguous-enqueue rule:** if
the enqueue may have committed (for example, the session disconnects before
recording the `request_id` or the transaction outcome is unknown), **treat the
ambiguous enqueue as unresolved until its transaction outcome and delivery are
verified by database reconciliation** (`net.http_request_queue`,
`net._http_response`, and refresh attempt/generation state) — do not assume it
rolled back, do not retry, and do not revert (§6.4 / #550 item #9).

What it does and whom it touches: for a Page-linked account the protected path
is the Page reconciliation. It captures the shared User grant with exactly one
explicit target, leaves that grant unchanged, and writes only the selected
account's operational token. Other accounts bound to the same grant are not
written. The 24-hour minimum age of the direct path does not apply to this
branch, and `force` bypasses the cooldown.

**An unresolved force refresh — or any ambiguous/unresolved drain whose run
allowlist could have dispatched the account (even if zero request or account
rows exist for it) — blocks revert, retry and progression.** A refresh whose
response was lost may still be queued, and a queued request that starts after a
revert would write to the account; likewise a drain carries no `account_id` and
an ambiguous/unresolved drain could have targeted any account on its allowlist. The force endpoint reaches the
protected path first, but when the account is not in protected mode it returns
nothing and the endpoint falls through to the legacy refresh, which does write.
The capability generation does not close this: an unchanged generation cannot
tell an unsuccessful refresh from a request that has not started yet. **The
generation check verifies a commit, never the end of a request.**

So the account's revert, its retry and the run's progression are blocked until
the recorded request id is known to have finished, by the same server-side
evidence as the drain (§6.4, polling `SELECT id, status_code, timed_out, error_msg, content FROM net._http_response WHERE id = '<request-id>'::bigint;` in the private session): a pg_net response row for that id whose body is
the function's own JSON answer, or the functions log showing that refresh
finishing. A response row that carries only an error or a timeout, a gateway
status, a transport error with no response row, or a job that merely moved
(the refresh writes the account's token before it finishes) is unknown
delivery, and so is a request that has not started at all. The account stays
blocked in every one of those cases. Until then the account stays as it is and
the operator reports it.

Read the result:

| Result `status` | Meaning | Next |
|---|---|---|
| `refreshed` | committed. Past the point of no return | verify as below |
| `skipped` or `cooldown`, with a transient `error_code`: `refresh_cooldown`, `page_budget_exhausted`, `page_capture_expired` | deferred. Nothing was written. Not a failure and not a reason to reconnect | invoke again later; the account is still revertible |
| `skipped` with `error_code` `page_user_grant_expired` | the bound Facebook User grant has passed its known expiry. Waiting will not help | do not retry. Confirm the bound credential's `token_expires_at`, then revert the account if it is still revertible, or take the recovery path of §7.4 |
| `skipped` with any other `error_code` (for example `page_user_material_missing`, `page_binding_missing`, `page_authority_unknown`) | the protected authority is not usable as stored | stop and report; do not retry blindly |
| `error` | indeterminate: the outcome is unknown | read the capability generation and reason to learn whether it committed; that proves a commit and nothing else. Keep the account blocked until the recorded request id is known to have finished, then do not repeat blindly |
| `failed` | a committed failure that did not latch re-authentication | stop and report (the one-retry exception for customer/fleet runs lives exclusively in §7.4 item 4; never retry a failed canary refresh) |
| `needs_reauth` | the account is latched | stop; recovery path of §7.4 |

A committed refresh is verified by: `needs_reauth = false`; `failure_count` and
`last_refresh_error` cleared; the capability generation one higher than the
recorded pre-attempt generation (`install_receipt.capability_generation + 1`
for the single-attempt canary, or `pre_attempt_generation + 1` for each
committed fleet attempt including an allowed §7.4 retry while maintaining
strict `reconciled_refresh_generation > install_receipt.capability_generation`),
with `generation_reason = 'credential_refreshed'`; and
`permission_read_state` still `ok` with non-null `scopes_read_at` **and
`instagram_content_publish` in `granted_scopes` for the canary and Story-ready
accounts**. **Analytics-only waiver (§7.3):** for owner-approved analytics-only
Business accounts, the `instagram_content_publish` scope assertion is
explicitly **waived** during refresh verification, while
`permission_read_state = 'ok'`, non-null `scopes_read_at`, and confirmed
`account_type = 'BUSINESS'` remain required.
**`social_accounts.token_expires_at` is NULL after a successful
reconciliation**, so a later expiry is not a success criterion. The grant's own
expiry is read from the bound `facebook_user_credentials.token_expires_at`.

**Record pre-release refresh reconciliation evidence (for §11 item 5).** Before
releasing `paused_by_run_jobids` in §6.10, record the request-linked refresh
reconciliation evidence from this step: the recorded `request_id`, the
`net._http_response` handler JSON `status` / `error_code`, the pre-release
`instagram_account_capabilities (credential_generation, generation_reason,
permission_read_state, scopes_read_at, granted_scopes,
has_instagram_content_publish)` (where `has_instagram_content_publish` is
computed as `'instagram_content_publish' = ANY (granted_scopes)`), the bound
grant/credential ID (`facebook_user_credential_bindings.credential_id`), the
bound grant's `token_expires_at` (`facebook_user_credentials.token_expires_at`),
and the pre-release `social_accounts` health fields (`needs_reauth`,
`failure_count`, `last_refresh_error`, `token_expires_at`). This pre-release
snapshot is the reconciled refresh evidence/receipt used in §11 item 5 (with
live expiry verified separately in §11) so subsequent post-closure scheduled
sweeps cannot overwrite or mask a `committed_refresh_failed` closure or mutate
`granted_scopes` before final verification.

### 6.9 Publish a second ordinary post

A post that is not a Story, after the refresh, to prove ordinary publishing
still works on the protected path. This is the third publication named on the
card.

### 6.10 Close the canary

Stop if any of §6.5 to §6.9 fails. Handle canary closure via the explicit branch
that matches what happened — **never revert on an unresolved refresh,
unresolved drain, or unknown delivery** (any ambiguous/unresolved drain blocks
revert for every account that could have been dispatched from this run's
allowlist, even if zero rows exist for that account), and **keep the canary's
`paused_by_run_jobids` paused (`active = false`) until pending
drain/refresh requests finish and rollback-window closure is verified**:

Before releasing `paused_by_run_jobids` in any resolved branch (1–4) below:
- **Idempotent baseline restoration tracking (`baseline_policy_restored_by_run`):**
  - If `baseline_policy_restored_by_run` is **not** `true`, run the §7.3 close
    transaction once (`UPDATE 1` + `COMMIT` -> record
    `baseline_policy_restored_by_run = true` only after confirmed `UPDATE 1` +
    `COMMIT`; if the `COMMIT` acknowledgement is lost, follow §7.3's read-only
    `SELECT` reconciliation path before retrying or marking restored; escalate
    immediately on 0 rows or unexplained drift).
  - If `baseline_policy_restored_by_run = true` is **already** recorded (for
    example, when resuming closure after an escalation or reconcilable lost
    `COMMIT` ack already restored the baseline policy with `enabled = false`),
    **do NOT re-run the one-time §7.3 `UPDATE`**; instead run the §7.3 `SELECT`
    verification to confirm `analytics_legacy_bootstrap_policy = <baseline>`,
    `analytics_legacy_bootstrap_enabled = false`, `analytics-legacy-bootstrap-drain`
    `cron.job.active = false`, and `protected_page_refresh_cadence` is `'off'`,
    `'report'`, or unset (never `'on'`), escalating immediately on any mismatch.
- **Snapshot-matched release (under single-operator change freeze):** confirm
  `current_setting('cron.use_background_workers', true)` / `current_setting('port')::int`
  and the **full `cron.job` table** (`SELECT jobid, jobname, schedule, active, database, username, nodename, nodeport, command FROM cron.job ORDER BY jobid;`,
  plus wrappers), `paused_by_run_jobids`, and
  `protected_page_refresh_cadence` still match the expected paused state (the
  Step 1 baseline snapshot with only `paused_by_run_jobids` rows having
  `active = false` and unchanged `schedule`, `database`, `username`, `nodename`,
  `nodeport`, and `command`, plus baseline `protected_page_refresh_cadence`;
  escalating immediately on any added, edited, or re-enabled producer,
  execution-context change, or cadence drift),
  then unpause **ONLY `paused_by_run_jobids`** back to `active = true` (their
  recorded baseline `active` state) and verify `cron.job` matches the unmodified
  Step 1 baseline snapshot.

1. **Success path (§6.5–§6.9 all passed):** the supervised refresh of §6.8
   committed and verified and the second ordinary post (§6.9) succeeded. Close
   the canary with the §7.3 close transaction (or §7.3 `SELECT` verification if
   `baseline_policy_restored_by_run = true`), record `run_closed_at = clock_timestamp()`
   and the rollback-window closure timestamp and method (`supervised_refresh`
   via §6.8), and **only after closure and snapshot/baseline checks are
   verified** restore `paused_by_run_jobids` back to their recorded baseline
   `active` state. Only a **successful refreshed canary with all three
   publications verified** satisfies the fleet-progression gate on Card 2
   (§5.2, §11.4).
2. **Known pre-refresh failure with no install attributable to the run (no
   unresolved drain or unresolved force refresh):** if §6.4/§6.5 fails or stops
   **with no install receipt attributable to this run** (for example:
   `busy_or_paused`, worker stopped before visiting the canary, pre-install
   refusal `needs_reconnect` / `blocked` / `retry`, or `503
   audit_or_store_unavailable` before `commit_analytics_legacy_bootstrap`),
   verify from `analytics_legacy_bootstrap_receipts`,
   `facebook_user_credential_bindings`, `instagram_account_capabilities`, and
   `analytics_legacy_bootstrap_jobs` that zero install rows were created for the
   canary by this run, **skip §9 revert** (no install receipt exists to pass to
   §9), run the §7.3 close transaction (or §7.3 `SELECT` verification if
   `baseline_policy_restored_by_run = true`) to ensure baseline policy,
   `analytics_legacy_bootstrap_enabled = false`, and `cron.job.active = false`
   for `analytics-legacy-bootstrap-drain`, release `paused_by_run_jobids` only
   after closure and snapshot/baseline checks are verified, and record the
   closure timestamp and outcome as **`safe_abort_no_install`**. A safe abort
   closes the canary safely **and blocks fleet progression** (a new canary is
   required before Card 2).
3. **Known pre-refresh failure after install / safe abort revert (no unresolved
   drain or unresolved force refresh, install attributable to the run, and no
   refresh committed):** if §6.5–§6.8 fails **after** an install attributable to
   this run and **before** any refresh has committed (and after any confirmed
   deferred/non-committed refresh request id and drain have finished on the server
   side), revert the canary via §9 (naming the install receipt id from §6.4)
   **strictly before releasing the `refresh-tokens` sweep pause**, verify the
   revert, run the §7.3 close transaction (or §7.3 `SELECT` verification if
   `baseline_policy_restored_by_run = true` was already recorded during prior
   escalation), release `paused_by_run_jobids` only after closure and
   snapshot/baseline checks are verified, and record the rollback-window
   closure timestamp and outcome as **`safe_abort_revert`**. A safe abort closes
   the canary safely **and blocks fleet progression** (a new canary is required
   before Card 2).
4. **Committed-refresh failure (`failed`, `needs_reauth`, or failure AFTER
   supervised force refresh committed):** if §6.8's supervised force refresh
   committed a failure (`failed` or `needs_reauth` from
   `record_meta_refresh_failure`, advancing `credential_generation` with
   `generation_reason = 'credential_refresh_failed'`, `20261027120000:2700-2701`)
   **or** committed a refresh (`generation_reason = 'credential_refreshed'`) and
   subsequent post-refresh verification (§6.8) or the second ordinary post
   (§6.9) failed, **do NOT call revert** (§9 refuses with `REVERT_GENERATION_MOVED`
   whenever `credential_generation` or `generation_reason` moved — the account
   is past the point of no return). Once the recorded request id has finished on
   the server side, run the §7.3 close transaction (or §7.3 `SELECT` verification
   if `baseline_policy_restored_by_run = true` was already recorded during prior
   escalation) to verify/restore the baseline policy,
   `analytics_legacy_bootstrap_enabled = false`, and `cron.job.active = false`
   for `analytics-legacy-bootstrap-drain`, release `paused_by_run_jobids` only
   after closure and snapshot/baseline checks are verified, record the timestamp
   when the committed refresh/failure closed the rollback window (outcome
   `committed_refresh_failed`, recording the observed `generation_reason`),
   **escalate recovery without attempting revert** (recover the unhealthy or
   latched canary via §7.4 protected reconnect), and **block fleet progression**
   (a new healthy canary is required before Card 2).
5. **Unknown delivery / unresolved drain or unresolved force refresh (§6.4 /
   §6.8):** if either the drain or the force refresh is in unknown delivery /
   unresolved state (including an ambiguous enqueue), **preserve `"never revert on
   unresolved refresh"` and the ambiguous-drain revert guard**: do NOT revert, do
   NOT retry, do NOT mark rollback-window closure, and do NOT proceed to fleet.
   **Keep the canary excluded from both scheduled `refresh-tokens` sweep paths**
   (keep `paused_by_run_jobids` `active = false` and verify
   `protected_page_refresh_cadence` remains `'off'`, `'report'`, or unset —
   never `'on'`) throughout unknown-delivery escalation until the unresolved
   request is resolved on the server side and rollback-window closure is
   verified. If the drain itself is unresolved, keep the no-reenable gate in
   place (`enabled = false`, §6.4); if the drain finished and only the force
   refresh is unresolved, run the §7.3 close transaction to restore the baseline
   policy with `enabled = false` (recording `baseline_policy_restored_by_run =
   true` only after confirmed `UPDATE 1` + `COMMIT`; escalate immediately on any
   mismatch or ambiguous commit) while leaving the canary row untouched. When
   delivery later resolves, resume closure via branches 1–4 above (which use
   `SELECT` verification instead of re-running the one-time §7.3 `UPDATE` when
   `baseline_policy_restored_by_run = true`). **Halt and escalate immediately to
   the owner** with the recorded `request_id` (and note the paused
   `refresh-tokens` cron job(s) so the owner decides explicitly on an escalation
   card if resolution takes long enough to affect other
   `refresh-tokens` (`jobid = 16`) accounts).

---

## 7. Step 6: the fleet, at most 5 per run

### 7.1 Expiry buffer, window and the cutoff

- **Blocked until the owner lifts the refresh blocker of §7.5.** The canary
  may run; the fleet and the `curemedkw` run may not, until then.
- **Expiry buffer, as for the canary.** Standard fleet admission admits an
  account only if its `token_expires_at` is **non-null and more than 8 days
  away** (`token_expires_at > now() + interval '8 days'`), so the scheduled sweep
  cannot refresh it (via expiry-driven 7-day selection or cadence selection on
  `NULL` expiry) and close its revert window while its permission read is still
  pending or its Story readiness is unknown. **Exclude any candidate whose
  `token_expires_at` is `NULL` or whose `token_expires_at - 8 days` cutoff has
  already passed (`token_expires_at <= now() + interval '8 days'`).** Because
  **no per-account `refresh-tokens` sweep exclusion exists in
  `refresh-tokens/index.ts` or SQL**, **short-expiry fleet waivers inside 8 days
  are disallowed**: every fleet candidate MUST satisfy
  `token_expires_at IS NOT NULL AND token_expires_at > now() + interval '8 days'`,
  and its resolution deadline is always **`min(T + 14 days, token_expires_at - 8
  days)`** across fleet admission, §7.3 reconciliation, and §11 final
  verification (recorded per account at install).
- **Window.** Run in a low-activity window: no scheduled posts for the run's
  users in the next two hours, and outside the minutes around the scheduled
  `refresh-tokens` sweep ticks. A publish or refresh that touches an
  account mid-run makes its job end `stale_capture`, which is harmless but
  wastes one of three daily attempts.

**The cutoff action for every unresolved install at the cutoff.** The
resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`) applies to
**every unresolved install** (`installed = true` without a verified terminal
outcome), **regardless of its `analytics_legacy_bootstrap_jobs.state`**
(`permission_pending`, `ready`, `permissions_missing`, `needs_reconnect`,
`blocked`, or any other job state — never limited to `permission_pending`).
When any unresolved install reaches that cutoff, the action is fixed in
advance, so the cutoff is not improvised under pressure:

1. **Stop the retries.** The account leaves every allowlist. No further run
   touches it, and the retry budget is not spent on it again.
2. **No-revert guard for ambiguous enqueue / unverified drain or force refresh
   (MUST run BEFORE any revert SQL).** Check the run notes,
   `net.http_request_queue`, `net._http_response`, and
   `analytics_legacy_bootstrap_audit` / refresh logs for any **ambiguous
   enqueue** (drain or force refresh whose commit/delivery outcome is not yet
   verified by DB reconciliation) or any **unverified / unknown-delivery** drain
   or force-refresh request. Because a drain request carries no `account_id`,
   **any ambiguous/unresolved drain blocks revert for EVERY account that could
   have been dispatched from that run's allowlist — even if zero request rows
   or zero account-level job/audit rows exist for the account.** If any
   unresolved/ambiguous drain covers the account's run allowlist OR any
   unverified force-refresh request exists for the account, **do NOT run
   `scripts/ops/revert-instagram-capability-bootstrap.sql` (skip step 3 below),
   leave the account untouched, and escalate directly to step 4** until
   server-side completion or cancellation is established for that request.
3. **Revert it if it is revertible (only after step 2 confirms zero
   unresolved requests).** The revert of §9 runs under its own card and names
   the install receipt id of that install. A revert that refuses because a
   protected refresh already happened means the account is past the point of no
   return, and the cutoff escalates it to step 4.
4. **Escalate an account that cannot be reverted (or was blocked by step 2).**
   If blocked by step 2, leave the account untouched and escalate the
   unresolved request to the owner immediately. Otherwise, an account with a
   pre-existing binding, a pre-existing capability row or a shared grant is
   named on the card in advance (§9.3), so this case is known before the
   install. It goes to the owner as one of exactly two named outcomes: an
   owner-approved protected reconnect, which is the recovery path of §7.4, or
   an explicit exception that records that the account stays installed, not
   Story-ready, and not manually refreshed by the backfill — **explicitly
   documenting on the owner card that no per-account `refresh-tokens` sweep
   exclusion exists in `refresh-tokens/index.ts` or SQL, so scheduled
   `refresh-tokens` sweeps will still select and advance it once its token
   enters the 7-day window (or on cadence if `token_expires_at IS NULL` and
   `protected_page_refresh_cadence.mode = 'on'`)** (§7.3, §7.5). The owner
   chooses on a card; the operator does not pick one on their own.
5. **Report it.** The account is listed in the final report under the cutoff
   outcome, with its job state and reason at cutoff, the date it reached the
   cutoff, what was done about it, and the owner decision where there was one.

### 7.2 The dispatch preflight (read-only, before any setting is changed)

It mirrors `dispatch_analytics_legacy_bootstrap` as it is in the pinned commit
(`supabase/migrations/20261114190000_analytics_direct_identity_recovery.sql`,
lines 7-49). The predicates are **copied, not paraphrased**:

```sql
-- Worker-wide.
(SELECT lease_until IS NULL OR lease_until < clock_timestamp() FROM public.analytics_legacy_bootstrap_run)
  AND (SELECT pause_until IS NULL OR pause_until <= clock_timestamp() FROM public.analytics_legacy_bootstrap_run)

-- Per account, as the SQL has it.
(j.id IS NULL OR (SELECT count(*) FROM unnest(j.attempt_times) t
                   WHERE t > clock_timestamp() - interval '24 hours')
                 < (policy->>'max_attempts_per_account_per_day')::integer)
AND (j.id IS NULL OR (j.state IN ('pending','verifying','permission_pending','retry') OR
      j.reason_code IN ('stored_user_credential_missing','linked_page_missing','linked_page_unavailable')
       AND j.input_fence IS DISTINCT FROM public.analytics_bootstrap_fence(
             j.social_account_id, j.source_account_id, j.source_credential_id) OR
      j.reason_code IN ('linked_page_missing','linked_page_unavailable') AND j.source_account_id IS DISTINCT FROM (
       SELECT page_source.id FROM public.social_accounts page_source
        WHERE page_source.user_id = a.user_id AND page_source.platform = 'facebook'
          AND page_source.platform_user_id = CASE WHEN a.platform = 'facebook'
               THEN a.platform_user_id
               ELSE COALESCE((SELECT b.verified_facebook_page_id
                                FROM public.facebook_user_credential_bindings b
                               WHERE b.social_account_id = a.id AND b.user_id = a.user_id),
                             a.account_metadata->>'facebook_page_id') END
        ORDER BY page_source.id LIMIT 1) OR
      EXISTS(SELECT 1 FROM public.instagram_account_capabilities c
              WHERE c.social_account_id = a.id AND c.credential_generation > j.captured_generation) OR
      EXISTS(SELECT 1 FROM public.facebook_user_credential_connection_fences f
              WHERE f.social_account_id = a.id AND f.connection_version > j.captured_connection)))
AND (j.retry_at IS NULL OR j.retry_at <= clock_timestamp())
AND (j.lease_until IS NULL OR j.lease_until < clock_timestamp())

-- The backfill policy, on top of the SQL.
policy->'account_ids' @> jsonb_build_array(a.id::text)
AND a.platform = 'instagram'      -- this plan lists no Facebook Page
```

**The discarded attempt budget, on top of the SQL.** The SQL counts attempts
on the job row, and a revert deletes that job. An account whose job was
deleted therefore has no attempt history in the database, and the retained
audit rows do not enforce the limit, so without a rule of its own it would be
admitted for another attempt straight after the revert.

The operator keeps an **exclusion list** of every account whose deleted job
carried an attempt inside the last 24 hours, together with the moment that
attempt ages out. The revert records that moment: it is in the revert's
result and in the `revert` audit row of §9. **An id on that list is not put on
an allowlist before that moment, whatever the SQL says.** The list is read
before the settings are written, and an entry leaves it only when its moment
has passed.

**The preflight also covers the refused accounts.** An account whose bootstrap
job is terminal but whose inputs have moved — the reason is
`stored_user_credential_missing`, `linked_page_missing` or
`linked_page_unavailable` and its fence or its Page row differs from the
current one — is dispatchable again, so the preflight is run over the
accounts the inventory classified as `reconnect_bootstrap_already_refused` as
well. The inventory's class is a forecast (§3.2.1), not the decision.

**A refusal is not always a refusal.** The preflight also refuses an account
for reasons that pass: a live lease, a `retry_at` in the future, an
exhausted rolling attempt budget, a paused worker. Those are **temporary
deferrals**, and such an account waits for the next run — it is not a
reconnect and it is not reported as one. Only an account whose job carries a
settled refusal **and** whose inputs have not moved is a reconnect. So:

| Why the preflight refused the account | What happens |
|---|---|
| a live lease, a future `retry_at`, an exhausted attempt budget, a paused worker | wait for the next run; nothing is reported |
| a settled refusal whose inputs have not moved | the reconnect report |
| a settled refusal whose inputs have moved | the preflight admits it; it becomes a candidate |

Only ids that pass the preflight, have `platform_user_id_numeric IS TRUE`
(any row with `platform_user_id_numeric IS NOT TRUE` — `false` OR `NULL`,
regardless of `predicted_outcome` bucket including `'bootstrap'` fall-through
rows — goes to support review first per §3.2.1 / §4), are not on the
attempt-budget exclusion list, **and (when running under a §7.5 manual-coverage
exception) pass the read-only grant `token_expires_at` preflight below** go on
the run's allowlist. An id that fails is not a failed run.

**Read-only grant `token_expires_at` preflight (manual-coverage runs, §7.5):**
before adding any candidate to the allowlist under a manual-coverage exception,
check whether the Instagram account or its linked Facebook Page already binds
to a `facebook_user_credentials` row whose `token_expires_at IS NULL`, and hold
out any such account until reconnected/verified with a known grant expiry:

```sql
SELECT a.id AS social_account_id,
       b.credential_id AS direct_credential_id,
       g.token_expires_at AS direct_grant_expires_at,
       pb.credential_id AS page_credential_id,
       pg.token_expires_at AS page_grant_expires_at
  FROM public.social_accounts AS a
  LEFT JOIN public.facebook_user_credential_bindings AS b
         ON b.social_account_id = a.id AND b.user_id = a.user_id
  LEFT JOIN public.facebook_user_credentials AS g
         ON g.id = b.credential_id AND g.user_id = b.user_id
  LEFT JOIN LATERAL (
         SELECT s.id
           FROM public.social_accounts AS s
          WHERE s.user_id = a.user_id AND s.platform = 'facebook'
            AND s.platform_user_id = COALESCE(b.verified_facebook_page_id, a.account_metadata ->> 'facebook_page_id')
          ORDER BY s.id LIMIT 1) AS p ON true
  LEFT JOIN public.facebook_user_credential_bindings AS pb
         ON pb.social_account_id = p.id AND pb.user_id = a.user_id
  LEFT JOIN public.facebook_user_credentials AS pg
         ON pg.id = pb.credential_id AND pg.user_id = a.user_id
 WHERE a.id = ANY ('{<candidate-uuids>}'::uuid[]);
```

### 7.3 Per run

The fleet run does **not** pause `refresh-tokens` cron jobs globally (`paused_by_run_jobids`
is for the canary; fleet runs rely on §7.1's `> 8 days` expiry buffer, the
low-activity window outside sweep ticks, and Card 2's §7.5 refresh decision,
including approved `'on'` cadence baselines). Instead, each fleet run executes the
**fleet's own dispatch preflight** (§7.2, baseline settings and
`analytics-legacy-bootstrap-drain` `active = false` checks, each candidate's
`token_expires_at > now() + interval '8 days'`, and Card 2's read-only grant
`token_expires_at` preflight), and reuses **only the shared execution
mechanics** from canary §6.2–§6.4: record the run start time and, with guarded
updates in one transaction (the stored policy still equals the baseline, the
switch is still `false`, `baseline_policy_restored_by_run = false`), set the
allowlist to exactly the run's ids (**at most 5, Instagram ids only, never a
`curemedkw` account**) with `max_accounts_per_run` 5, the SQL ceiling, and
enable the worker (taking §6.2's `safe_abort_pre_enqueue` recovery with the
fleet's run-type-specific cadence check and no `paused_by_run_jobids` unpause if
aborted before confirmed enqueue); then invoke once from inside the database and
keep the request id, followed by §6.4's wait-then-guarded-shutdown and DB
reconciliation.

**The drain is waited for while the run's policy is still enabled** up to the
**75 s enqueue-to-response deadline** (covering up to 30 s of `pg_net` queue
delay plus the 45 s transport timeout of `20261114160100:11`, recognizing that
the handler's 40 s budget starts only when execution begins), and only then is
the worker shut down; a cancellation, a failed enqueue or exceeding the 75 s
enqueue-to-response deadline shuts the worker down immediately and keeps the
no-reenable gate in place until the earlier request is resolved (§6.4).

**The request id of every force refresh in the run is recorded with its
account**, and an account is blocked from revert, retry and progression while
either a force refresh for it is unresolved OR any ambiguous/unresolved drain
whose run allowlist could have dispatched it remains unresolved — even if zero
rows exist for that account (§6.4, §6.8, §9.1).

**Reconcile every run against the database.** Shut down with the guarded
update of §6.4, prove the recorded request has finished, and wait for the
leases to expire. The next run's settings are not written before that. Then
classify **every id of the run** from its rows, not from the response:

| Database state of the id | Meaning | Next |
|---|---|---|
| No job change since the run start | not visited (the worker stopped early or ran out of time) | include in a later run |
| Job `retry` with `retry_at`, `installed = false` | transient refusal before install | later run, after `retry_at` |
| Job `needs_reconnect` or `blocked`, `installed = false` | terminal refusal, nothing installed | reconnect report |
| `installed = true`, job `permission_pending` | **installed, permission read not completed (inconclusive capability read).** The account is already protected | retry after `retry_at` only until the resolution deadline (`min(T + 14 days, token_expires_at - 8 days)`). No refresh yet; if still unresolved at the deadline, follow the inconclusive-read terminal path below |
| `installed = true`, capability `ok` with the publish scope | installed, and the publish permission is granted. **This is not yet Story readiness** | not eligible for the supervised refresh until the per-account Business check below returns `BUSINESS`. If non-Business or inconclusive, follow the terminal path below |
| `installed = true`, capability `ok` without the publish scope | installed, will not gain Stories | no refresh unless the owner approved it for analytics on the card **and** the per-account Business check below returns `BUSINESS`. Otherwise revert if revertible, or report/escalate under the terminal path below |
| `installed = true`, job `needs_reconnect` (`token_invalid`) or `permissions_missing`, capability still `unknown` or `failed` | **installed, then the permission read ended in a failure or inconclusive capability state.** The account is protected and has no authoritative scopes | no refresh. Follow the inconclusive-read terminal path below (revert if revertible under its own card; otherwise owner-approved protected reconnect or documented exception by the resolution deadline). Reported as a separate outcome, "installed, not verified" |
| `installed = true`, job `blocked` | installed, then refused for identity or app reasons | no refresh. Stop the fleet; support looks at it before anything else |

Then check isolation by bootstrap provenance, as in §6.4. Finally compare with
the response: every entry's `account_id` is in the run. Ids of the run that are
missing from the response are unknown outcomes resolved by the table above; an
id outside the run, or an entry without an id, is an isolation failure that
stops the fleet. `busy_or_paused` with no row changed is a deferred dispatch.

**Stop rule, from the response or from the database.** Stop the fleet if
`rate_limited`, `app_mismatch` or `identity_mismatch` appears in the response,
**or** as the `reason_code` of any of the run's jobs or audit rows since the
run start, **or** if `analytics_legacy_bootstrap_run.pause_until` is now in the
future or `app_mismatches` increased. A lost response therefore cannot hide a
stop signal.

**The per-account Business check runs before the irreversible refresh.** The
capability row says the publish permission was granted; it does not say the
account may publish a Story. The runtime reads
`GET <host>/<ig-user-id>?fields=account_type` with the account's operational
token, and only the exact value `BUSINESS` makes the account eligible. A type
Meta names as not Business is a refusal, and a missing or unrecognised value
leaves the account unknown.

The probe of §3.3 establishes that the field is served at all, and the
canary's published Story establishes it for the canary's own account; neither
establishes it for any other account, so a Creator account can pass the fleet
gate above and lose its revert window without gaining Stories. Before each
fleet refresh, the operator therefore makes that one read for that account,
from inside the database so the token never reaches a command line — the same
statement as the probe of §3.3, with that account's id:

```sql
SELECT net.http_get(
  url := 'https://graph.facebook.com/v21.0/' || a.platform_user_id,
  params := jsonb_build_object('fields', 'account_type'),
  headers := jsonb_build_object('Authorization', 'Bearer ' || a.access_token),
  timeout_milliseconds := 15000
) AS request_id
  FROM public.social_accounts AS a
 WHERE a.id = '<account-id>' AND a.user_id = '<owner-id>';
```

Only an exact `BUSINESS` admits the refresh, **for every account, including
one the owner approved for analytics only**. Analytics-only approval waives
the **publish scope** requirement of the reconciliation table above, and
nothing else: it does **not** waive the `BUSINESS` account-type gate, so
every refreshed account satisfies §11.5 with zero contradiction.

**Terminal outcomes, deadline, and owner-approved recovery/exception paths for
confirmed non-Business accounts and inconclusive reads.** A type Meta names as
not Business (`CREATOR`, `MEDIA_CREATOR`, `PERSONAL`), an inconclusive
`account_type` read, and an inconclusive capability/permission read all mean
**no refresh**:

- **(a) Confirmed non-Business account (`CREATOR`, `MEDIA_CREATOR`, `PERSONAL`):**
  Never refreshed. Resolution deadline is immediate (or no later than
  `min(T + 14 days, token_expires_at - 8 days)`). If revertible, **revert**
  via `scripts/ops/revert-instagram-capability-bootstrap.sql` (§9) under its
  own owner card (naming the install receipt id) → terminal outcome
  **`reverted_non_business`** (customer/support informed that Stories require a
  Business account). If not revertible (pre-existing binding, pre-existing
  capability row, shared grant, or already refreshed), escalate on an owner
  card for one of two explicit terminal choices:
  1. **owner-approved recovery (`reconnect_protected_non_business`)** — customer
     switches to Business if Stories are wanted and reconnects on the
     protected branch (`credential_facebook_user_protected_pilot_user_ids` +
     `/profiles`, §7.4 item 5); or
  2. **owner-approved exception (`installed_non_business_exception`)** —
     removing an account from the bootstrap allowlist or recording an exception
     card does **not** exclude an installed account from `refresh-tokens`
     scheduled sweeps once its `token_expires_at` enters the 7-day refresh
     window (or on cadence if `token_expires_at IS NULL` and
     `protected_page_refresh_cadence.mode = 'on'`), and **no per-account
     `refresh-tokens` sweep exclusion exists in `refresh-tokens/index.ts` or
     SQL**. Explicitly document the accurate disposition on the owner card: the
     account stays installed in protected mode, not Story-ready, and is not
     manually force-refreshed by the backfill, **while remaining subject to
     `refresh-tokens` scheduled sweeps** (which will advance it past the revert
     point of no return and advance `credential_generation` when selected) and
     outside legacy health monitoring unless covered, with monitoring owner and
     next review date recorded.
- **(b) Inconclusive reads (inconclusive capability/permission reads where
  `installed = true` and `permission_read_state` remains `unknown` or `failed`,
  and inconclusive `account_type` reads such as HTTP 200 without `account_type`,
  unrecognised value, bare code 100 without field-invalidity diagnostic, 190,
  429, or transport failure):** Never refreshed while inconclusive. Bounded
  retry / re-read is allowed only up to the **resolution deadline
  (`min(T + 14 days, token_expires_at - 8 days)`)** (and an HTTP 200 without
  `account_type` or unrecognised value stops fleet refreshes and is reported to
  the owner immediately). If still inconclusive at or before the deadline: stop
  retries and remove from allowlists; if revertible, **revert** (§9) under an
  owner card → terminal outcome **`reverted_inconclusive_read`**; if not
  revertible, escalate on an owner card for one of two explicit terminal
  choices:
  1. **owner-approved recovery (`reconnect_protected_inconclusive`)** — add the
     owner to `credential_facebook_user_protected_pilot_user_ids` under
     owner-card approval and reconnect Page + Instagram on the protected
     branch from `/profiles`; or
  2. **owner-approved exception (`installed_inconclusive_exception`)** —
     owner exception cards and allowlist removal do **not** prevent
     `refresh-tokens` scheduled sweeps from selecting installed accounts when
     `token_expires_at` reaches 7 days (or on cadence if `NULL` and
     `protected_page_refresh_cadence.mode = 'on'`), and **no per-account
     `refresh-tokens` sweep exclusion exists in `refresh-tokens/index.ts` or
     SQL**. Explicitly document the accurate disposition and sweep constraint
     on the owner card: the account stays installed, unverified/not
     Story-ready, and is not manually force-refreshed by the backfill,
     **while remaining subject to scheduled `refresh-tokens` sweeps** (which can
     move it past the revert point of no return and advance
     `credential_generation`), with monitoring owner and next review date
     recorded.

**Supervised refresh, only for Business-verified accounts.** The refresh is the
point of no return, so it is not triggered on installation alone. An account is
refreshed only when:

1. the reconciliation table above shows an authoritative permission read —
   **`permission_read_state = 'ok'` AND non-null `scopes_read_at`** — required
   for **both** Story-ready and analytics-only paths (never waived),
2. **either** `instagram_content_publish` is present in `granted_scopes` **or**
   the owner explicitly approved the account for analytics-only on the card,
3. the per-account Business check has returned exact `account_type = 'BUSINESS'`
   (required for **both** Story-ready and analytics-only accounts),
4. **mandatory pre-refresh grant-expiry check (manual-coverage runs, §7.5):**
   during reconciliation and **before** invoking the supervised force refresh,
   re-read the actual installed binding's `facebook_user_credentials.token_expires_at`:
   ```sql
   SELECT b.social_account_id, b.credential_id, g.token_expires_at AS grant_token_expires_at
     FROM public.facebook_user_credential_bindings AS b
     JOIN public.facebook_user_credentials AS g
       ON g.id = b.credential_id AND g.user_id = b.user_id
    WHERE b.social_account_id = '<account-id>';
   ```
   The query must return **exact 1 row** with **`grant_token_expires_at IS NOT
   NULL`**. Treat `0` rows (missing binding or credential from the `INNER JOIN`)
   or `> 1` rows as **failed verification** and stop before enqueueing — **do
   NOT force-refresh**. If the returned row has `grant_token_expires_at IS
   NULL`, **do NOT force-refresh**: the installed grant is excluded from the
   manual-coverage exception (§7.5) and must be reverted (if revertible, under
   its card) or escalated to the owner on a card for an immediate protected
   reconnect or fixed calendar reconnect deadline, and
5. the owner did not withhold approval.

An account in `permission_pending`, without the publish scope and not approved,
confirmed non-Business, with an inconclusive read, or with a `NULL`-expiry grant
under manual coverage is resolved, reverted, or escalated via the terminal paths
above — never refreshed. The refresh and its result table are those of §6.8
(**for owner-approved analytics-only Business accounts, §6.8's refresh
verification explicitly waives `instagram_content_publish` while keeping
`permission_read_state = 'ok'`, non-null `scopes_read_at`, and confirmed
`BUSINESS`**); each refresh is a production write per account and is listed on
the card.

**Fleet supervised-refresh attribution & pre-release reconciliation evidence
(for §11 item 5):** because fleet runs do **not** pause `refresh-tokens` cron
jobs globally (`paused_by_run_jobids` is for the canary), an approved scheduled
sweep can run concurrently with or right after a supervised fleet force refresh.
To prevent a sweep from being misattributed to the supervised request (and
because `token_refresh_history` is best-effort/post-refresh only and
`created_at >= attempt_started_at` misses captures opened before
`attempt_started_at`):
1. **Before enqueueing** `{"accountId": "<account-id>", "force": true}`, record
   `attempt_started_at = clock_timestamp()`, `pre_attempt_generation` from
   `instagram_account_capabilities`, and the account's bound grant ID
   (`bound_credential_id` from `facebook_user_credential_bindings`) alongside
   the immediate `request_id`.
2. **After `net._http_response` confirms handler completion**, capture
   `captured_at = clock_timestamp()` together with the reconciled capability
   fields (`credential_generation`, `generation_reason`,
   `permission_read_state`, `scopes_read_at`, `granted_scopes`,
   `has_instagram_content_publish := ('instagram_content_publish' = ANY (granted_scopes))`),
   the bound grant/credential ID (`bound_credential_id`) and its
   `facebook_user_credentials.token_expires_at` (`grant_token_expires_at`), and
   `social_accounts` health fields (`needs_reauth`, `failure_count`,
   `last_refresh_error`, `token_expires_at`), AND inspect BOTH active-interval
   `meta_account_refresh_captures` (for the account **or** its bound grant,
   including captures opened `< attempt_started_at` that were not already
   terminal before `attempt_started_at`) **and** independent sweep non-overlap
   evidence across `[attempt_started_at - 180 s, captured_at]`:
   ```sql
   -- (a) Active-interval captures touching <account-id> OR <bound-credential-id>
   -- (includes captures opened < attempt_started_at not already terminal before attempt_started_at):
   SELECT id, operation, status, captured_at, expires_at, created_at, updated_at,
          capture -> 'credential' ->> 'credential_id' AS captured_credential_id,
          capture -> 'targets' AS captured_targets,
          -- The attempted account's PRE-generation, projected from the VERIFIED capture
          -- schema: capture is a JSON object whose 'targets' array holds one element per
          -- target, and each element carries 'social_account_id' and
          -- 'credential_generation' (public.meta_account_refresh_capture_account,
          -- migration 20261027120000_meta_account_refresh_lifecycle.sql:1658-1673; the
          -- capture root carries 'targets'/'credential'/'members' at :1966-1974).
          (SELECT t ->> 'credential_generation'
             FROM jsonb_array_elements(COALESCE(capture -> 'targets', '[]'::jsonb)) AS t
            WHERE t ->> 'social_account_id' = '<account-id>') AS captured_pre_generation
     FROM public.meta_account_refresh_captures
    WHERE user_id = '<owner-id>'::uuid
      AND created_at <= '<captured_at>'::timestamptz
      AND (status = 'open' OR updated_at >= '<attempt_started_at>'::timestamptz)
      AND (
        capture -> 'targets' @> jsonb_build_array(jsonb_build_object('social_account_id', '<account-id>'))
        OR (capture -> 'credential' ->> 'credential_id') = '<bound-credential-id>'
      )
    ORDER BY created_at ASC;

   -- (b) Independent sweep non-overlap proof across [attempt_started_at - 180 s, captured_at]:
   SELECT key, value
     FROM public.app_settings
    WHERE key = 'protected_page_refresh_cadence';

   SELECT jobid, jobname, active
     FROM cron.job
    WHERE command ILIKE '%refresh-tokens%';

   SELECT runid, jobid, status, start_time, end_time
     FROM cron.job_run_details
    WHERE jobid IN (SELECT jobid FROM cron.job WHERE command ILIKE '%refresh-tokens%')
      AND start_time <= '<captured_at>'::timestamptz
      AND (end_time IS NULL OR status = 'running' OR end_time >= '<attempt_started_at>'::timestamptz - interval '180 seconds')
    ORDER BY start_time ASC;

   -- The queue is inspected IN FULL, with the SAME classification as §6.2 Step 3C:
   -- a row is exempt only when its URL POSITIVELY matches a target verified as
   -- unrelated; every other row (a /functions/v1/refresh-tokens row, a NULL or blank
   -- URL, a malformed or otherwise unclassified nonempty URL) is non-exempt.
   SELECT id, method, url, body
     FROM net.http_request_queue
    WHERE NOT (
            url IS NOT NULL
            AND btrim(url) <> ''
            AND url ILIKE ANY ('{<verified-unrelated-target-urls>}'::text[])
          );

   -- The response table is NOT assumed to carry the destination function, and a
   -- response whose id was never observed in the queue cannot be classified by
   -- exclusion. Every id in the window must be positively attributed through the
   -- request-ID-to-target ledger of §3.2.3.
   SELECT id, created, status_code, timed_out, error_msg
     FROM net._http_response
    WHERE created >= '<attempt_started_at>'::timestamptz - interval '180 seconds'
      AND created <= '<captured_at>'::timestamptz
      AND id <> '<request-id>'::bigint
    ORDER BY created ASC;
   -- For EVERY id above, record the attributed target from the ledger. An id that is
   -- in neither the ledger nor an observed net.http_request_queue row is UNRESOLVED:
   -- it is not "unrelated", and no_overlap_verified stays false.

   -- Corroborating evidence only (best-effort; NEVER sufficient alone to prove no_overlap_verified):
   SELECT id, account_id, status, error_message, trigger_type, cron_category, created_at
     FROM public.token_refresh_history
    WHERE account_id = '<account-id>'::uuid
      AND created_at >= '<attempt_started_at>'::timestamptz
      AND created_at <= '<captured_at>'::timestamptz
    ORDER BY created_at ASC;
   ```
3. **Require BOTH (a) and (b) to set `no_overlap_verified = true`:**
   record `attempt_started_at`, `captured_at`, `pre_attempt_generation`,
   `bound_credential_id`, `grant_token_expires_at`, the matched
   `meta_account_refresh_captures` / `token_refresh_history` references, and
   `no_overlap_verified = true` **ONLY IF**:
   - **(a) Zero other intersecting `meta_account_refresh_captures` for `<account-id>` or `<bound-credential-id>`:**
     `0` captures opened `< attempt_started_at` that were not already terminal
     (`status IN ('completed', 'failed', 'superseded') AND updated_at < attempt_started_at`)
     before `attempt_started_at`, `0` captures on `<bound-credential-id>` touching
     sibling accounts, and at most the single supervised capture created
     `>= attempt_started_at` for `<account-id>` (matching
     `captured_pre_generation = pre_attempt_generation`);
   - **(b) Independent sweep non-overlap proof across `[attempt_started_at - 180 s, captured_at]`:**
     **EITHER (b1)** `protected_page_refresh_cadence` is inert (`'off'`,
     `'report'`, or unset) **OR** the `refresh-tokens` `cron.job`s are explicitly
     paused (`active = false`) for the whole attempt window, **OR (b2)** the fleet
     card explicitly approved the card-approved `'on'` cadence baseline **AND**
     the supervised attempt ran strictly between hourly `0 * * * *` ticks with
     positive evidence of non-overlap across the full window. **(b2) is the
     card-approved between-ticks path and is an explicit alternative to a
     pause** — an operator does not have to take a pause the card may not
     authorise. In **every** case (b1 or b2) require all of:
     - `SHOW cron.log_run;` = `'on'` with `0` overlapping `refresh-tokens` runs
       in `cron.job_run_details` across the window;
     - `0` cron/unattributed `refresh-tokens` rows in `net.http_request_queue`
       and `net._http_response` during `[attempt_started_at - 180 s, captured_at]`;
     - **request-ID accounting across the whole window**: every request id
       enqueued by a `<all-refresh-jobids>` producer inside the window, plus
       every id in the §3.2.3 request-ID-to-target ledger, is **positively
       reconciled** (response written, or capture opened, or cron run matched).
       **Before enqueueing the supervised attempt**, the operator either
       reconciles the outstanding sweep request ids explicitly, or establishes
       a **drained queue plus a verified quiescence window of at least 180 s**
       with `queue_empty_at` recorded — **an empty queue at reconciliation is
       NOT sufficient**, because a request enqueued before the 180-second
       lookback can wait in pg_net and be dequeued during the supervised
       attempt while its cron run has already ended and no response or capture
       exists yet. If neither is available, **attribution stays unresolved**
       (`no_overlap_verified = false`);
     - every response id in the window is **positively attributed** to a target
       through the §3.2.3 ledger — an unattributable id is unresolved, not
       "unrelated";
     - `0` active `refresh-tokens` / `pg_cron` sessions in `pg_stat_activity`
       (visibility gate passing); and
   - **Generation & corroborating history:** **each committed attempt** advances
     `credential_generation` to `pre_attempt_generation + 1`, while an
     **uncommitted deferral leaves it unchanged at `pre_attempt_generation`**.
     The strict `reconciled_refresh_generation > install_receipt.capability_generation`
     comparison applies **only to committed attempts** — on the first supervised
     attempt after installation, a clean, attributable **uncommitted deferral**
     legitimately leaves the generation at `install_receipt.capability_generation`
     and is **attributable, not unresolved**. For a **committed** attempt the
     strict comparison holds, and each committed attempt advances
     `pre_attempt_generation + 1` (so an allowed §7.4 retry after a committed
     failure advances again instead of canary's single-attempt `install + 1`),
     with `0` `trigger_type <> 'force'` rows and at most `1` `'force'` row
     matching handler `status` in `token_refresh_history` (noting
     `token_refresh_history` alone never proves non-overlap).
   **If (a), (b), or the generation check fails or is inconclusive** (including
   any capture opened `< attempt_started_at` still active/closing during the
   window, any overlapping `refresh-tokens` cron run or queue/response row in
   `[attempt_started_at - 180 s, captured_at]`, active cadence without pause
   **and** without the card-approved between-ticks path, multiple
   captures/history rows, a **missing or mismatched `captured_pre_generation`**
   (a NULL `captured_pre_generation` — no target element for `<account-id>`, or
   a NULL `credential_generation` — **cannot establish attribution**), an
   unattributable response id in the window, an unreconciled outstanding sweep
   request id, or generation `<> pre_attempt_generation + 1` on a **committed**
   attempt), set `no_overlap_verified = false` and **treat the receipt's
   attribution as unresolved / unattributable**: do **NOT** pass §11 item 5, and
   escalate immediately to the owner.

Nothing is published on customer accounts.

**Close of each run and of the fleet: one transaction (idempotent via
`baseline_policy_restored_by_run`).** The close is one transaction that locks
both settings rows and does two things at once: it restores
`analytics_legacy_bootstrap_policy` to the baseline value, and it leaves
`analytics_legacy_bootstrap_enabled` at `false`. Both are guarded by
the same condition, so neither row can be restored under a worker that another
rollout has switched back on. Inside `BEGIN;` BEFORE running `UPDATE` or
`COMMIT`, select and record `orig_pid = pg_backend_pid()`, `orig_backend_start`,
and `orig_xid = pg_current_xact_id()` in the operator run notes. The restore
happens only where the stored policy is exactly the value this run wrote **and**
the switch is still `false`. If the policy is not the value this run wrote, or
the switch is not `false`, someone else has taken the worker (or the close
already ran): the transaction changes neither row, the run stops, and the owner
is told.

Record `baseline_policy_restored_by_run = true` **only after confirmed `UPDATE 1`
+ `COMMIT`** (never before `COMMIT`; if `UPDATE` updates 0 rows, escalate
immediately without marking restored), and record `run_closed_at = clock_timestamp()`
once closure checks complete (for the two-week check in §11 item 9).

**Lost-`COMMIT`-acknowledgement reconciliation (unknown commit outcome):** if
the session disconnects or loses the `COMMIT` acknowledgement for the restore
transaction, treat it as an **unknown outcome** — keep the freeze in place
(`paused_by_run_jobids` paused if canary), do **not** assume it rolled back, do
**not** mark `baseline_policy_restored_by_run = true`, and do **not**
blind-retry the `UPDATE` (if PostgreSQL committed, a blind retry will match 0
rows because `<the-policy-this-run-wrote>` is gone). First verify on the new
connection that the original backend and transaction have ended (if `orig_pid`,
`orig_backend_start`, or `orig_xid` were not captured before disconnect, make
no writes and escalate immediately):

```sql
-- Must return 0 rows and pg_xact_status IN ('committed', 'aborted') BEFORE classifying app_settings / cron.job:
SELECT count(*) AS still_live_orig_backend
  FROM pg_stat_activity
 WHERE pid = '<orig_pid>'::int
   AND backend_start = '<orig_backend_start>'::timestamptz;

SELECT pg_xact_status('<orig_xid>'::xid8) AS orig_xact_status;
```

If `still_live_orig_backend > 0` OR `orig_xact_status` is `'in progress'`,
`NULL`, or inconclusive, **make no writes, keep the freeze in place, and
escalate immediately to the owner** (never read and classify a fresh snapshot as
rolled back while the original transaction may still be committing). **Only
AFTER** confirming `0` rows in `pg_stat_activity` for `(orig_pid,
orig_backend_start)` **AND** `pg_xact_status(orig_xid) IN ('committed',
'aborted')`, run the read-only `SELECT` reconciliation query below against BOTH
the Step 1 baseline snapshot and `<the-policy-this-run-wrote>`:
1. **Already restored at baseline (`orig_xact_status = 'committed'`):** if
   `analytics_legacy_bootstrap_policy = <baseline>`,
   `analytics_legacy_bootstrap_enabled = false`, `analytics-legacy-bootstrap-drain`
   `cron.job.active = false`, and `protected_page_refresh_cadence` matches the
   run-type-specific baseline, the original `COMMIT` applied — **do NOT re-run
   the `UPDATE`**, record `baseline_policy_restored_by_run = true` (noting
   read-only `SELECT` reconciliation after lost `COMMIT` ack), and proceed with
   any remaining close checks.
2. **Original transaction aborted (`orig_xact_status = 'aborted'`), still
   holding this run's written policy with `enabled = false`, inactive drain
   cron, AND exact run-type cadence agreement:** retry the guarded one-time
   `UPDATE 1` + `COMMIT` once (again capturing `orig_pid`, `orig_backend_start`,
   `orig_xid` inside `BEGIN` before `UPDATE`/`COMMIT`) and record
   `baseline_policy_restored_by_run = true` only after confirmed `UPDATE 1` +
   `COMMIT` **ONLY IF ALL of the following hold**:
   - `orig_xact_status = 'aborted'`,
   - `analytics_legacy_bootstrap_policy = <the-policy-this-run-wrote>`,
   - `analytics_legacy_bootstrap_enabled = false`,
   - `analytics-legacy-bootstrap-drain` has **`cron.job.active = false`**, **AND**
   - `protected_page_refresh_cadence` is **allowed for the run type** *and*
     **exactly agrees with the saved Step 1 baseline, including whether the row
     exists** — the saved baseline is either a present row with the recorded
     `value`, or an absent row; a present row with a different inert value
     (`'off'` changed to `'report'`) is **drift, not agreement**, and so is a
     row that appeared where the baseline recorded none.
   **The retry revalidates the drain job and the cadence INSIDE the retry
   transaction, under the same lock/guard as the write** (see the guarded
   `SELECT ... FOR SHARE` statements in the close transaction below), so another
   operator activating the drain or changing cadence between the read-only
   reconciliation and the retry cannot let the policy restore succeed in a state
   that was supposed to trigger no-write escalation. **Send any mismatch
   (active/missing drain cron or cadence drift) directly to branch 3 (no-write
   escalation) — do NOT retry `UPDATE` and do NOT record
   `baseline_policy_restored_by_run = true`.**
3. **Any other state (`enabled = true`, active or missing drain cron,
   `protected_page_refresh_cadence` drift/mismatch (including a present row
   whose value differs from the saved Step 1 baseline, and a row that appeared
   where the baseline recorded none), `policy` matching neither
   baseline nor this run's value, or `orig_xact_status` contradicting the
   snapshot):** another actor took the worker or state drifted — make **no
   write**, do **not** record `baseline_policy_restored_by_run = true`, keep
   `paused_by_run_jobids` paused (`active = false`) if in a canary window, and
   escalate immediately to the owner.

Whenever `baseline_policy_restored_by_run = true` is already recorded (for
example, after confirmed `UPDATE 1` + `COMMIT`, or after read-only `SELECT`
reconciliation of a lost `COMMIT` ack, or when resuming closure after an
escalation or abort that already restored the baseline), **do NOT re-run the
one-time `UPDATE` below** — use the `SELECT` verification query instead to
confirm baseline policy, `enabled = false`, `analytics-legacy-bootstrap-drain`
`cron.job.active = false`, and `protected_page_refresh_cadence` — **two
separate checks**: the value must be **allowed for the run type** (for canary
runs and fleet runs without an owner-approved cadence-sweep exception: `'off'`,
`'report'`, or unset — never `'on'`; when a fleet card explicitly accepts
`protected_page_refresh_cadence = 'on'`, the card-approved `'on'` baseline is
allowed) **and** it must **exactly agree with the saved Step 1 baseline,
including whether the row exists** (a present row with a different inert value,
or a row that appeared where the baseline recorded none, is drift and fails
this check) — escalating immediately on any mismatch:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Capture and record orig_pid, orig_backend_start, and orig_xid in run notes BEFORE UPDATE/COMMIT:
SELECT pg_backend_pid() AS orig_pid,
       (SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS orig_backend_start,
       pg_current_xact_id() AS orig_xid;

SELECT key, value
  FROM public.app_settings
 WHERE key IN ('analytics_legacy_bootstrap_enabled','analytics_legacy_bootstrap_policy')
 ORDER BY key FOR UPDATE;

-- Recheck the drain job and the cadence INSIDE the write transaction, under the
-- same guard as the write. A read-only SELECT outside this transaction can go
-- stale between the check and the COMMIT; locking the rows here makes the
-- prerequisite hold through the commit and blocks a concurrent change.
SELECT key, value
  FROM public.app_settings
 WHERE key = 'protected_page_refresh_cadence'
 FOR SHARE;

SELECT jobid, jobname, active
  FROM cron.job
 WHERE jobname = 'analytics-legacy-bootstrap-drain'
 FOR SHARE;

-- The two statements above must show the recorded baseline (drain active = false,
-- and the cadence exactly as the Step 1 baseline recorded it, including whether
-- the row exists). If either drifts, ROLL BACK, make no write, and escalate.

UPDATE public.app_settings
   SET value = '<the-baseline-policy-json>'::jsonb
 WHERE key = 'analytics_legacy_bootstrap_policy'
   AND value = '<the-policy-this-run-wrote>'::jsonb
   AND EXISTS (SELECT 1 FROM public.app_settings
                WHERE key = 'analytics_legacy_bootstrap_enabled' AND value = 'false'::jsonb);

-- One row updated + COMMIT confirmed -> record baseline_policy_restored_by_run = true.
-- Zero rows (when not already restored) -> report/escalate, do not force.
-- Lost COMMIT ack -> run the read-only SELECT reconciliation below before retrying or marking restored.
SELECT key, value
  FROM public.app_settings
 WHERE key IN ('analytics_legacy_bootstrap_enabled','analytics_legacy_bootstrap_policy')
 ORDER BY key;
COMMIT;

-- Read-only verification path when baseline_policy_restored_by_run = true
-- (and for lost-COMMIT-ack reconciliation or pre-release snapshot/cadence verification):
SELECT key, value
  FROM public.app_settings
 WHERE key IN (
   'analytics_legacy_bootstrap_enabled',
   'analytics_legacy_bootstrap_policy',
   'protected_page_refresh_cadence'
 )
 ORDER BY key;

SELECT jobid, jobname, active, database, username, nodename, nodeport, schedule, command
  FROM cron.job
 ORDER BY jobid;

-- The Step 1 wrapper/function definitions are part of the expected paused state:
-- re-read them and compare against the Step 1 snapshot (a wrapper can change
-- without altering cron.job.command).
SELECT p.oid::regprocedure AS wrapper, pg_get_functiondef(p.oid) AS wrapper_definition
  FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
   AND p.proname = ANY ('{<the-wrapper-function-names-from-step-1>}'::text[])
 ORDER BY 1;
```

A policy restore on its own is not enough, because the switch can be re-enabled
between the shutdown and the restore, and a restore under an enabled switch
would park the parked allowlist under a live worker that a manual drain could
pick from. Restoring the baseline after every run is what lets the next run's
guard compare against one known value. The installed accounts do not need to
stay on the allowlist: their authority rests on the binding and its receipt,
not on the policy.

### 7.4 The `curemedkw` accounts, last

The customer named in issue #538 has five Instagram accounts without a row.
They are never the canary and never in the first fleet run. They go last, in
a run of their own, after the canary and the rest of the fleet have succeeded
and after owner card 3.

1. **Pre-write health check (read-only).** For each of their Instagram rows
   and each linked Facebook Page row: `is_active`, `needs_reauth`,
   `token_expires_at`, `failure_count`, `last_refresh_error`,
   `last_refresh_attempt_at`, and the inventory's `page_row_usable`,
   `page_user_token_present`, `publish_scope_hint`, `attaches_shared_grant`
   and revertibility. Any row that is not healthy takes its account out of
   the run and into the reconnect report.
2. **Posting window.** Read their scheduled posts and the hours of their
   recent posts. The run starts when no post is scheduled for at least two
   hours before and after it.
3. **Run** as in §7.3, with only their accounts on the allowlist, including
   the preflight and the reconciliation. The fleet's close left the worker
   disabled and the policy at the baseline, so this run starts with the same
   guarded updates as any other: set the allowlist to exactly their ids **and
   set `analytics_legacy_bootstrap_enabled` back to `true`** (guarded on
   `false`), then shut down with the guarded update of §6.4, and close with the
   one transaction of §7.3.
4. **Supervised force refresh**, one account at a time, only for accounts that
   are installed and Story-ready (§7.3), checking the result before the next.
   **Every result is handled by the reason-specific table of §6.8**, not by a
   blanket rule. A `skipped` or `cooldown` result with a transient reason
   (`refresh_cooldown`, `page_budget_exhausted`, `page_capture_expired`) is a
   deferral: the refresh is tried again later, and the customer is not asked
   to reconnect because of it. A `skipped` with `error_code`
   `page_user_grant_expired` is not a deferral and is not retried: the bound
   grant has expired, so the account is reverted if it is still revertible,
   and otherwise it goes to the recovery path of item 5 — **which needs its
   own owner card before the settings write, because an expired grant is not
   one of the two triggers card 3 approves.** **One-retry exception for
   customer/fleet runs (never for the canary):** if a confirmed `failed` result
   occurs (after verifying the request finished), **one** further hand-invoked
   refresh is allowed for that customer account so a one-off failure can be
   told apart from a repeat; a **second** `failed` result triggers the recovery
   path of item 5. Any other `error_code`, an `error`, and a `needs_reauth` each
   follow the table of §6.8.
5. **Recovery path if a refresh ends `needs_reauth`, or `failed` twice.** The
   account is then protected and cannot refresh, and a reconnect on the legacy
   branch would not repair it. The recovery is a reconnect on the protected
   branch: add the customer's user id to
   `credential_facebook_user_protected_pilot_user_ids` (a settings write,
   pre-approved on **card 3** for these two triggers), then the customer
   reconnects the Facebook Page and the Instagram accounts from `/profiles`.
   Ordinary publishing uses the account's operational token, so it keeps
   working while that token is valid; the recovery is urgent but not
   immediate. **Any other path to this settings write needs its own owner
   card first.**
6. One previously refused Story of theirs is retried with their agreement, as
   the proof for the account the issue was opened for.

### 7.5 The fleet blocker (the refresh decision)

After the first protected refresh, the hourly sweep no longer selects the
account: it selects accounts with a non-null `token_expires_at`, and a
successful Page reconciliation stores NULL. Protected accounts are also outside
the health-monitoring population. So a backfilled account gets **at most one**
scheduled refresh, and after that only an administrator's manual refresh
reaches it.

The fleet and the `curemedkw` run are blocked until one of these is true:

1. the follow-up that makes the scheduled sweep cover protected Page-linked
   accounts with an unknown expiry, and the health check see them, is merged
   and deployed; or
2. the owner accepts the gap on the fleet card, having seen read-only evidence
   from the accounts protected before 2026-11-15 (for each: `token_expires_at`,
   the last refresh attempt, the bound grant expiry, and whether its recent
   posts published) and the canary's result, and names **who** runs a manual
   refresh of the backfilled accounts and **how often** until the fix lands.
   The card also names **who monitors the bound Facebook User grant's expiry**
   for the backfilled accounts and **when that person starts a protected
   reconnect**, with a deadline per account that falls before the bound
   grant's `token_expires_at` (see §5.2). **Unknown grant expiry
   (`token_expires_at IS NULL`):** shared or bound Facebook User grants whose
   `facebook_user_credentials.token_expires_at` is `NULL` are **excluded from
   the manual-coverage exception until reconnected/verified with a known
   expiry** (a `NULL` expiry is not infinite validity and cannot anchor a
   `before token_expires_at` deadline). Under this exception: (1) run the
   read-only grant `token_expires_at` preflight check (§7.2) before admitting
   any candidate to an allowlist and hold out any candidate attached to an
   existing `NULL`-expiry grant; and (2) during §7.3 reconciliation **before**
   invoking any supervised force refresh, re-check the actual installed
   binding's `facebook_user_credentials.token_expires_at` — if a newly
   installed grant records `token_expires_at IS NULL`, **do NOT force-refresh**;
   revert it (if revertible, under its card) or escalate to the owner on a card
   for an immediate protected reconnect or a fixed, owner-approved calendar
   reconnect deadline.

---

## 8. Story jobs that straddle a refresh

A protected refresh advances `credential_generation`. A Story job that captured
the earlier generation then fails its next checkpoint and needs a retry. This
is why the canary publishes its Story **before** the forced refresh, and why
the fleet runs in a window without scheduled posts.

An explicit retry adopts the current generation; the job never adopts it by
itself. `supabase/tests/instagram_story_jobs.sql` pins both halves of this.

---

## 9. The revert

Undoing an installed account is **not** a capability-row delete. The bootstrap
installed a credential, a binding, a fence and a receipt together with the row,
and it moved the account to protected refresh. Deleting only the capability row
would leave a protected account that the refresh path then refuses.

### 9.1 When the revert applies

- **Before the account's first protected refresh:** run the rehearsed script
  below, for that account, under its own owner card, naming the
  owner-approved install receipt id of that install.
- **After the first protected refresh (the point of no return):** the script
  refuses. That refresh may be the supervised one or an earlier scheduled one.
  The account stays protected. If it is unhealthy, the way forward is the
  recovery path of §7.4.
- **While a force refresh request recorded for that account is unresolved — OR
  while any ambiguous/unresolved drain whose run allowlist could have dispatched
  the account remains unresolved (even if zero request or account rows exist
  for that account)** — the revert is blocked: a queued/unresolved request that
  starts after the revert can write to the account (§6.4, §6.8, §7.1).

### 9.2 The script

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v revert_social_account_id='<social-account-id>' \
  -v revert_install_receipt_id='<the-owner-approved-install-receipt-id>' \
  -v revert_run_started_at='<the-run-start-time>' \
  -f scripts/ops/revert-instagram-capability-bootstrap.sql
```

The three inputs answer two different questions and neither replaces the
other:

- `revert_install_receipt_id` says **which** install this is. A run start time
  does not: a second install of the same account produces the same timestamps
  and the same capability generation. The receipt id is recorded for every
  install of the run (§6.4) and approved on the owner card.
- `revert_run_started_at` says **whether a row pre-dated the run**, because the
  install writes its rows with the transaction timestamp of the commit, which
  is not the same clock reading as the receipt's `installed_at`.

Run it as the role that owns the migrations:
`meta_account_refresh_lock_scope` is SECURITY INVOKER and granted only to that
role, so any other role is refused by PostgreSQL before a single row is read.
The audit insert needs the same role.

What it does, in one transaction:

1. Takes the lifecycle locks **first**, for the account, every account bound
   to its credential and the credential itself, in the order the bootstrap and
   the refresh use. A refresh that is already running makes it wait and then
   refuse.
2. Re-reads every row under the locks and proves the rows are **this
   install's, by receipt id**: the named receipt exists and belongs to this
   account, the binding's and the credential's `bootstrap_receipt_id` are
   exactly that receipt, the credential carries the bootstrap provenance and is
   bound to no other account, and the capability row carries the install's
   generation reason and the receipt's generation. A mismatch refuses the
   script and changes nothing.
3. Proves **nothing pre-dates the run**, and that the three rows were
   **inserted together**. The install writes the capability row, the binding
   and the credential in one transaction, so their `created_at` are equal. A
   row that existed before the run was updated in place by the install, and
   the script cannot restore its earlier content, so it refuses instead of
   deleting it. A row another writer created **after** the run started but
   before the install updated it in place keeps its own `created_at`, so it
   cannot match the other two and the script refuses as well: the run start
   proves a row is not older than the run, the equality proves this install
   created it.
4. Proves **no protected refresh has happened**. A refresh advances the
   capability generation and replaces the reason, so the generation and reason
   checks of step 2 fail and the script refuses.
5. **Records the discarded attempt budget before it deletes the job.** The
   job's `attempt_times` array is the rolling budget that dispatch counts. The
   script reads the timestamps inside the 24-hour window and returns the
   latest of them and the moment that last one ages out (the latest timestamp
   plus 24 hours). It writes an audit row with the event `revert` **whether or
   not there was a recent attempt**: a revert with no attempt to age out
   still has to leave a record that the destructive operation happened. The
   reason carries the ageing-out moment, or `none` when there is none. When
   there was a recent attempt, the operator copies that moment into the
   exclusion list of §7.2 and keeps the account off every allowlist until
   then. The script refuses when it cannot read the array.
6. Deletes, in foreign-key order: the binding, the credential, the capability
   row and **the job**. The job is deleted whether or not it existed before the
   run; leaving it would keep a terminal `installed = true` job that the
   dispatcher skips, so the account could never be bootstrapped again. The
   connection fence is **kept**, whoever created it: the unbind trigger has
   already advanced it, and that advance is the burn that stops a later bind
   from handing out a connection version a caller already captured. Deleting
   it would throw the burn away and let the next bind recycle a stale
   capture. The fence holds no secret and the account has no binding left, so
   keeping it costs nothing. The receipt and the install's own audit rows are
   kept as the record of what happened. The script's JSON return reports
   `removed.fence = 0` (zero fence rows deleted), returns the surviving fence's
   `connection_version` in the dedicated top-level field
   `retained_fence_version`, and lists `'connection fence'` alongside
   `'receipt'` and `'install audit rows'` in `kept`.

Refusals (the script changes nothing and raises):

| Reason | Meaning |
|---|---|
| `REVERT_INPUT_INVALID` | a missing or non-finite input |
| `REVERT_ACCOUNT_NOT_FOUND` | no Instagram account with that id |
| `REVERT_NOT_INSTALLED` | the account has no credential binding |
| `REVERT_RECEIPT_MISMATCH` | the named receipt is not this install's |
| `REVERT_NOT_BOOTSTRAP_ROWS` | the rows are not this install's, or they were not inserted together by it |
| `REVERT_SHARED_CREDENTIAL` | the credential is bound to another account |
| `REVERT_GENERATION_MOVED` | the capability generation moved after the install: a protected refresh happened |
| `REVERT_PREDATES_RUN` | a row existed before the run |
| `REVERT_JOB_MISSING` | the install's job row is not there |
| `REVERT_ATTEMPT_BUDGET_UNREADABLE` | the attempt budget could not be read |
| `MAR05` | another session holds the lifecycle lock |

### 9.3 The limits, named on the card

- An account that already had a **binding** before the install cannot be
  reverted: the install replaces that binding and may delete its old
  credential, and the snapshot holds no tokens to restore it from.
- An account that already had a **capability row** before the install (the
  `not_authoritative` class) cannot be reverted: the row is updated in place.
- An account that attaches to an **existing protected grant** cannot be
  reverted: its credential is shared.
- The revert does not restore the allowlist; that is the settings restore of
  §7.3.

---

## 10. Rollback

Stop first: shut down with the guarded update of §6.4 (the switch is set to
`false` only where it is `true` and the stored policy is the one this run
wrote; a policy that is not ours is escalated, not overwritten), confirm the
cron job is still inactive, prove the last pg_net request has finished, and
wait for leases to expire. **A pg_net transport error or a timeout is unknown
delivery, not proof that the request finished**, so the worker stays disabled
and nothing is re-enabled until server-side completion or cancellation is
established for that request id. Reconcile every id of the interrupted run
against its database rows (§7.3) before deciding anything else.

**Restore the settings with the one close transaction of §7.3 (or verify via
`SELECT` if `baseline_policy_restored_by_run = true`)**: it locks both
settings rows, restores `analytics_legacy_bootstrap_policy` to the baseline
only where the stored value is the one this backfill last wrote **and** the
master switch is still `false` (recording `baseline_policy_restored_by_run =
true` only after confirmed `UPDATE 1` + `COMMIT`), and changes neither row when
either condition fails. If `baseline_policy_restored_by_run = true` is already
recorded, use §7.3's `SELECT` verification instead of re-running the one-time
`UPDATE`; if the `COMMIT` acknowledgement was lost, follow §7.3's read-only
`SELECT` reconciliation path before retrying or marking restored; if the policy
is not ours, the switch has been re-enabled, or any unexplained mismatch occurs,
another operator changed the settings — report and escalate instead of
overwriting.

Then, per account, one of:

- **Before the account's first protected refresh (and only after confirming
  zero unresolved force-refresh requests for the account AND zero
  ambiguous/unresolved drains whose run allowlist could have dispatched it,
  even if zero rows exist for the account):** run the rehearsed script of §9,
  naming the owner-approved install receipt id of that install.
- **After the first protected refresh:** the script refuses. The account stays
  protected. If it is unhealthy, take the recovery path of §7.4: a reconnect
  on the protected branch.
- **A pre-existing binding, a pre-existing capability row, or a shared
  grant:** it cannot be reverted at any time (§9.3).

The preferred response to a problem that does not affect an account's health is
to disable the worker and fix forward. Accounts already installed keep working
like the ones installed before 2026-11-15.

---

## 11. Verification

1. **Per-account transitions, from the snapshot to the after-query.** The
   grouped counts are a summary, not the proof. `missing` falls by the number
   of accounts that had no row and were installed, whether or not their
   permission read then succeeded. `not_authoritative` changes by the accounts
   whose read completed. `eligible` rises by the number of accounts, from
   either starting state, that now have an `ok` read with the publish scope.
   Each account that was in a run is listed with its state before and after.
2. **Verified Story-ready and approved analytics-only successes vs. approved
   retained exceptions:**
   - For **verified Story-ready successes**: `permission_read_state = 'ok'`,
     non-null `scopes_read_at`, `login_kind = 'page_linked'`, and
     `instagram_content_publish` in `granted_scopes`.
   - For **owner-approved analytics-only Business successes** (§7.3):
     `permission_read_state = 'ok'`, non-null `scopes_read_at`,
     `login_kind = 'page_linked'`, confirmed `account_type = 'BUSINESS'`, and
     documented owner-card approval (`instagram_content_publish` scope
     assertion is explicitly waived).
   - For **approved retained exceptions** (`installed_inconclusive_exception`
     and `installed_non_business_exception`): do **not** apply the
     authoritative-read (`ok` / non-null `scopes_read_at`) assertion; verify
     each separately against its recorded capability/job state (e.g.
     `permission_read_state IN ('unknown', 'failed')` for
     `installed_inconclusive_exception`, or confirmed non-Business `account_type`
     for `installed_non_business_exception`), its retained install receipt in
     `analytics_legacy_bootstrap_receipts` (matching the account and its
     install `capability_generation`), and its documented owner exception card
     (explicitly recording the owner's acceptance of scheduled `refresh-tokens`
     sweeps, monitoring owner, and next review date). Because the owner
     exception card explicitly accepts scheduled sweeps, **for the same
     `social_account_id` AND the same install receipt (`analytics_legacy_bootstrap_receipts.id
     = receipt.id`, with any active binding/credential `bootstrap_receipt_id =
     receipt.id`), live `instagram_account_capabilities.credential_generation`
     is valid when `credential_generation = receipt.capability_generation`
     (pre-sweep, ONLY with `generation_reason = 'verified_legacy_bootstrap'`)
     OR when `credential_generation > receipt.capability_generation` (strict
     `>`, ONLY with `generation_reason IN ('credential_refreshed',
     'credential_refresh_failed')` after a scheduled sweep)** — do **not**
     require live `credential_generation` to equal the install receipt when a
     scheduled sweep has since advanced it, and never accept `=` with
     `credential_refreshed` / `credential_refresh_failed` or match across a
     different install receipt.
   For every installed row, provenance is established by the retained install
   receipt (scoped strictly to the same `social_account_id` and `receipt.id`,
   matching `receipt.capability_generation` plus install audit rows), not by
   live `generation_reason` or live generation equality: `generation_reason`
   reads `verified_legacy_bootstrap` only between the install and the first
   protected refresh (`credential_generation = receipt.capability_generation`),
   and `credential_refreshed` (on success) or `credential_refresh_failed` (on
   committed failure) afterwards, with strict `credential_generation >
   receipt.capability_generation` against the install receipt (while against
   the reconciled refresh evidence/receipt captured in §6.8 / §7.3, require
   `live.credential_generation = reconciled_refresh_generation` unless an owner
   card explicitly approved scheduled sweeps AND the advance is attributable to
   an approved post-closure sweep, per item 5 below).
3. Every id of every run was reconciled against its database rows and has a
   terminal outcome; each terminal refusal appears in the final reconnect
   report; every response entry belonged to its run. No bootstrap receipt, job
   change or audit row exists for an account that was never in a run; changes
   to other accounts without that provenance are ordinary traffic and are not
   counted against the backfill. Accounts that ended "installed, not verified"
   (inconclusive capability/permission read), confirmed non-Business (`CREATOR` /
   `MEDIA_CREATOR` / `PERSONAL`), or with an inconclusive `account_type`
   Business check are reconciled by the resolution deadline (`min(T + 14 days,
   token_expires_at - 8 days)`) to one of the explicit terminal outcomes of §7.3
   (`reverted_non_business`, `reverted_inconclusive_read`,
   `reconnect_protected_non_business`, `reconnect_protected_inconclusive`,
   `installed_non_business_exception`, or `installed_inconclusive_exception`),
   with zero unresolved installs left open past the cutoff regardless of job
   state.

   **A successful revert is itself a terminal outcome, and the account is not
   expected to have a job afterwards.** The revert deletes the job, so an
   account that was reverted cannot satisfy a "has a terminal job" rule, and
   recreating a job to satisfy it would undo the dispatcher reset the revert
   was for. A reverted account is verified instead by the retained record: the
   install receipt of the reverted install still exists with its
   `capability_generation`, the audit rows for that account and its
   correlation id still exist, the receipt id that the revert named is the
   same one the card approved, and the rows the revert deleted are absent,
   which means no binding row, no credential row and no capability row for
   that account. Every reverted account is listed in the report with the
   receipt id, the date, and the reason it was reverted.
4. **Canary rollback-window closure vs. pre-enqueue abort vs. fleet-progression
   success gate:**
   - **Fleet-progression success gate:** unblocking Card 2 / fleet progression
     requires a **successful refreshed canary** whose Reel and Story are
     `published`, whose supervised force refresh (§6.8) committed and verified,
     whose second ordinary post (§6.9) succeeded after the forced refresh, and
     whose rollback window was closed **strictly before releasing the canary
     `refresh-tokens` sweep pause** and before any earliest eligible scheduled
     sweep tick across both expiry-based and cadence-based selection (closure
     timestamp and method `supervised_refresh` recorded).
   - **Pre-enqueue abort record (positive proof no enqueue occurred):** applies
     **ONLY** when positive proof establishes no `net.http_post` enqueue
     statement was issued in this run (or its client transaction returned an
     explicit `ROLLBACK` before any commit attempt) alongside DB reconciliation
     confirming zero new `analytics-legacy-bootstrap` queue/response rows in
     `net.http_request_queue` / `net._http_response` — with the queue inspected
     **IN FULL** using the §6.2 Step 3C predicate, so **every** row that is
     not positively an unrelated non-bootstrap, non-`refresh-tokens` function
     counts against the abort (a nonempty malformed or otherwise unclassified
     URL is **not** dropped), and every response id in the window is
     **positively attributed** through the §3.2.3 request-ID-to-target ledger
     (an unattributable id is unresolved, not "unrelated") — and zero new
     attributable bootstrap DB rows since `run_started_at` (not failing on
     unrelated `pg_net` traffic such as `process-scheduled-posts`,
     `observability-collector`, etc.).
     Any attempted enqueue whose commit acknowledgement was lost or is unknown
     **NEVER** qualifies as `safe_abort_pre_enqueue` — absence of rows in
     `net.http_request_queue`, `net._http_response`, or install/drain tables is
     **NOT** proof of rollback and **MUST** enter the unknown-delivery branch
     below (keep `paused_by_run_jobids` paused (`active = false`), block revert, and escalate).
     When positive proof holds, verify
     **pre-enqueue restoration** (`analytics_legacy_bootstrap_enabled = false`,
     `analytics_legacy_bootstrap_policy = <baseline>` verified via §7.3
     `SELECT` when `baseline_policy_restored_by_run = true`,
     `analytics-legacy-bootstrap-drain` `active = false`,
     `protected_page_refresh_cadence` **allowed for the run type**
     (`'off'`, `'report'`, or unset for canary runs and non-exception fleet runs,
     or the card-approved `'on'` baseline when a fleet card explicitly accepts
     cadence sweeps) **and exactly agreeing with the saved Step 1 baseline,
     including whether the row exists** (a present row with a different inert
     value, or a row that appeared where the baseline recorded none, is drift)
     — zero attributable bootstrap install/drain rows,
     and, for canary runs with `paused_by_run_jobids`, keeping the canary
     `refresh-tokens` quiescence requirement intact: `track_activities = 'on'`,
     `cron.use_background_workers` / `port` / `pg_control_system().system_identifier`
     + full expected-paused-state `cron.job` **including the Step 1
     wrapper/function definitions** (`pg_get_functiondef(...)` for every SQL
     wrapper a scheduled job calls, unchanged) (`database = current_database()`,
     loopback-only `nodename` / `nodeport` in connection mode) + cadence check,
     `pg_net` worker liveness via `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`,
     and full Step 3 quiescence proof — `queue_empty_at` + matched
     `net._http_response` + `>= 180 s` elapsed bound with zero masked/disabled/unexpected-NULL-state
     `pg_stat_activity` rows, reusing Step 3's completed window ONLY when zero
     new `refresh-tokens` or unparseable/ambiguous `cron.job_run_details`,
     `net.http_request_queue`, or `net._http_response` activity occurred since
     Step 3 passed — **Step 3's reconciled request-id set and completion
     checkpoint are carried forward, so a response Step 3 already reconciled and
     verified is not "new activity", and any response id that is neither in that
     set nor positively attributed through the §3.2.3 ledger is unresolved** —
     completed before restoring `paused_by_run_jobids` to
     baseline `active` state matching the unmodified Step 1 snapshot) and record
     **`safe_abort_pre_enqueue`** **without** demanding a rollback-window
     closure receipt for an unattested/non-enqueued account (**blocks fleet
     progression**).
   - **Safe abort record (no install after enqueue):** if §6.4/§6.5 resolved
     cleanly on the server side with zero install receipt / binding / capability
     row attributable to the run (and no unresolved drain or force refresh), §9
     revert is skipped, baseline policy and `analytics_legacy_bootstrap_enabled =
     false` are restored/verified via §7.3 (`baseline_policy_restored_by_run`,
     `SELECT` verification when already restored) with `cron.job.active = false`,
     `paused_by_run_jobids` are released only after closure and snapshot/baseline
     checks are verified, the closure timestamp and outcome
     **`safe_abort_no_install`** are recorded, and **fleet progression is
     blocked** (a new canary is required before Card 2).
   - **Safe abort record (reverted install):** a timely verified revert (§9)
     after install and before refresh (and strictly before releasing the canary
     `refresh-tokens` sweep pause / earliest eligible scheduled sweep tick)
     closes the canary as a **safe abort** (closure timestamp and method
     `safe_abort_revert` recorded) and **blocks fleet progression** (a new
     canary is required before Card 2).
   - **Committed-refresh failure record:** if the supervised force refresh
     (§6.8) committed a failure (`failed` or `needs_reauth` with
     `generation_reason = 'credential_refresh_failed'`) **or** committed a
     refresh (`generation_reason = 'credential_refreshed'`) and subsequent
     post-refresh verification (§6.8) or the second ordinary post (§6.9) failed,
     revert is **not** called (unavailable after refresh — `REVERT_GENERATION_MOVED`),
     the baseline policy and `analytics_legacy_bootstrap_enabled = false` are
     restored/verified via §7.3 (`SELECT` verification instead of re-running
     `UPDATE` when `baseline_policy_restored_by_run = true`) with
     `cron.job.active = false`, `paused_by_run_jobids` are released only after
     closure and snapshot/baseline checks are verified, the timestamp when the
     committed refresh/failure closed the rollback window is recorded (outcome
     `committed_refresh_failed`, with the observed `generation_reason`),
     recovery is escalated without revert, and **fleet progression is blocked**
     pending recovery (a new healthy canary is required before Card 2).
   - **Unknown delivery / unresolved request:** an unresolved drain or
     unresolved force refresh leaves no closure record, **keeps the canary
     excluded from both scheduled `refresh-tokens` sweep paths** (keeps
     `paused_by_run_jobids` `active = false` and `protected_page_refresh_cadence`
     in `('off', 'report')` or unset — never `'on'`), blocks revert for every
     account that could have been dispatched from the run's allowlist, and
     escalates per §6.10 item 5 until resolved and rollback-window closure is
     verified.
5. **Supervised force-refresh verification (successful refreshes vs. failure
   commits vs. post-refresh failures) + mandatory pre-call `BUSINESS` proof:**
   - **Pre-release reconciliation evidence vs. live health (prevents post-closure
     sweep masking):** verify every supervised force-refresh outcome (`refreshed`
     vs. `committed_refresh_failed` failure commit or post-refresh
     verification/publication failure) against the **pre-release request-linked
     reconciliation evidence captured in §6.8 / §7.3 BEFORE `paused_by_run_jobids`
     release** (`request_id`, handler JSON outcome, `reconciled_refresh_generation`,
     `generation_reason`, `permission_read_state`, `scopes_read_at`,
     `granted_scopes`, `has_instagram_content_publish`, bound grant/credential
     ID `bound_credential_id`, bound grant's `facebook_user_credentials.token_expires_at`
     `grant_token_expires_at`, and pre-release `social_accounts` health fields
     — plus, for fleet runs, `attempt_started_at`, `captured_at`,
     `pre_attempt_generation`, `meta_account_refresh_captures` /
     `token_refresh_history` (`trigger_type`, `created_at`) references, and
     verified `no_overlap_verified = true` requiring BOTH zero other
     intersecting `meta_account_refresh_captures` for the account or its bound
     grant including pre-`attempt_started_at` non-terminal captures AND
     independent sweep non-overlap proof across `[attempt_started_at - 180 s,
     captured_at]`), and **check live account health and live expiry
     separately**. For fleet supervised refreshes, require
     `no_overlap_verified = true` across `[attempt_started_at, captured_at]`
     and `[attempt_started_at - 180 s, captured_at]` per §7.3 (any missing
     sweep non-overlap proof, pre-existing active capture, or interleaved sweep
     generation renders the supervised refresh unresolved/unattributable and
     fails this check). Because scheduled refreshes may resume after closure
     (or run under an owner-approved sweep card), a later authorized sweep can
     advance `credential_generation`, change `generation_reason`, and clear
     `failure_count` / `last_refresh_error` — never let a post-closure sweep
     mask a `committed_refresh_failed` closure or make an approved sweep run
     fail final verification:
     - Against the **install receipt** (`analytics_legacy_bootstrap_receipts`
       scoped to the same `social_account_id` and `receipt.id`), require strict
       `reconciled_refresh_generation > receipt.capability_generation` (and
       monotonic live `credential_generation > receipt.capability_generation`;
       for fleet runs where an allowed §7.4 retry followed a committed failure,
       each committed attempt must satisfy `reconciled_refresh_generation =
       pre_attempt_generation + 1` while keeping strict
       `reconciled_refresh_generation > receipt.capability_generation`).
     - **Common generation gate (per attempt; live state is compared only with
       the LAST reconciled committed attempt):** every attempt is verified
       against **its own** saved pre-release evidence
       (`reconciled_refresh_generation`, `generation_reason`, handler JSON
       outcome) and against the **next** attempt's recorded starting
       generation — an allowed §7.4 retry starts from the previous attempt's
       committed generation, so the earlier attempt's
       `reconciled_refresh_generation` must equal the retry's
       `pre_attempt_generation`. **Only the LAST reconciled committed attempt
       is compared with live state**: require
       `live.credential_generation = reconciled_refresh_generation` of that
       last attempt, unless an owner card explicitly approved scheduled sweeps
       **AND** any advance (`>`) is attributable to an approved post-closure
       sweep. **An EARLIER committed attempt is never re-checked against live
       state** — a later committed attempt advances the generation past it —
       so an earlier failure record stays exactly as reconciled and is **not**
       reclassified as unresolved, and an otherwise valid §7.4 retry does not
       fail final verification.
   - **Pre-call `BUSINESS` proof for EVERY attempted account:** pre-call
     `BUSINESS` evidence is on record for **every account that had a supervised
     force-refresh attempt invoked** (`refresh-tokens` with `force: true` —
     including successful refreshes, committed failures, post-refresh
     verification/publication failures, and deferrals): for the canary, its
     `published` Story (§6.6 / §6.8) is the accepted pre-call Business evidence;
     for every other attempted account — **especially every account attempted
     under an analytics-only approval** — a recorded pre-call `account_type`
     check shows exact `BUSINESS` before the force refresh was invoked (§7.3),
     and any analytics-only approved account is listed with that approval
     (analytics-only approval waives only the publish scope, never `BUSINESS`).
   - **Successful supervised refreshes (reported as `refreshed` and verified):**
     apply the refresh-success assertions only to these accounts (verified from
     §6.8 / §7.3 pre-release reconciliation evidence, with live state and live
     expiry checked separately): `needs_reauth = false`, `failure_count` and
     `last_refresh_error` cleared, strict `reconciled_refresh_generation >
     receipt.capability_generation` (for the same account and install receipt,
     and `pre_attempt_generation + 1` for each committed fleet attempt) with
     pre-release `generation_reason = 'credential_refreshed'` (and satisfying
     the common generation gate above — applied to the **last** reconciled
     committed attempt, while an earlier committed attempt is verified against
     its own saved evidence and the next attempt's starting generation rather
     than against live state: `live.credential_generation =
     reconciled_refresh_generation` unless an owner card explicitly approved
     scheduled sweeps AND the advance is attributable to an approved
     post-closure sweep), `permission_read_state = 'ok'` with non-null
     `scopes_read_at` and **`has_instagram_content_publish = true` (from the
     saved pre-release `granted_scopes` / `has_instagram_content_publish`
     evidence captured in §6.8 / §7.3** for canary and Story-ready accounts;
     waived for owner-approved analytics-only Business accounts per §6.8),
     `social_accounts.token_expires_at IS NULL` at reconciliation, and
     bound grant ID + `facebook_user_credentials.token_expires_at` verified both
     in the saved §6.8 / §7.3 pre-release evidence and separately against live
     `facebook_user_credentials.token_expires_at` (and in manual-coverage runs
     re-checked to return exact 1 non-null row pre-refresh per §7.3), plus
     `no_overlap_verified = true` per §7.3 for fleet runs.
   - **Committed failure (`failure commit` — `failed` or `needs_reauth` from
     `record_meta_refresh_failure`):** do **not** apply success assertions.
     Verify separately from the **§6.8 / §7.3 pre-release reconciliation
     evidence captured before pause release** using its failure record
     (`failed` or `needs_reauth` status, `failure_count` / `last_refresh_error`
     / `needs_reauth` state), strict `reconciled_refresh_generation >
     receipt.capability_generation` (`pre_attempt_generation + 1` per committed
     attempt) with pre-release `generation_reason = 'credential_refresh_failed'`,
     satisfying the common generation gate above — applied to the **last**
     reconciled committed attempt, so an earlier committed failure that a later
     approved §7.4 retry superseded is **not** re-checked against live state
     and is **not** reclassified as unresolved (its own saved evidence and the
     retry's `pre_attempt_generation` are what verify it:
     `live.credential_generation = reconciled_refresh_generation` unless an
     owner card explicitly approved scheduled sweeps AND the advance is
     attributable to an approved post-closure sweep; checking current live health
     and live grant expiry separately so a later sweep does not erase the
     `committed_refresh_failed` closure record), **no revert**
     (`REVERT_GENERATION_MOVED`), and closure/recovery evidence
     (`committed_refresh_failed` on canary + §7.4 protected reconnect recovery,
     never counting toward fleet progression).
   - **Refresh commit followed by post-refresh verification or publication
     failure (`generation_reason = 'credential_refreshed'`, then §6.8
     verification or §6.9 second ordinary post failed):** do **not** apply the
     full success/publication pass. Verify separately from the **§6.8 / §7.3
     pre-release reconciliation evidence captured before pause release** using
     strict `reconciled_refresh_generation > receipt.capability_generation`
     (`pre_attempt_generation + 1` per committed attempt) with pre-release
     `generation_reason = 'credential_refreshed'`, satisfying the common
     generation gate above — applied to the **last** reconciled committed
     attempt, with an earlier committed attempt verified against its own saved
     evidence and the next attempt's starting generation rather than against
     live state (`live.credential_generation =
     reconciled_refresh_generation` unless an owner card explicitly approved
     scheduled sweeps AND the advance is attributable to an approved
     post-closure sweep), recorded failing post-refresh verification or
     publication step, **no revert** (`REVERT_GENERATION_MOVED`), closure
     outcome `committed_refresh_failed`, recovery/investigation escalation, and
     blocked fleet progression (checking current live health and live grant
     expiry separately).
   Accounts installed but deliberately not refreshed (confirmed non-Business,
   inconclusive read, not Story-ready, or deferred) are listed with their
   explicit terminal outcome or deadline and reason. Each force-refresh attempt
   was a production write/invocation and is listed in the report.
6. The log search of §6.7 found zero token-shaped strings.
7. One previously refused `curemedkw` Story retried with their agreement and
   `published`.
8. `analytics_legacy_bootstrap_policy` equals the baseline,
   `analytics_legacy_bootstrap_enabled` is `false`, `protected_page_refresh_cadence`
   is **allowed for the run type** (`'off'`, `'report'`, or unset — never
   `'on'` — for canary runs and fleet runs without an owner-approved
   cadence-sweep exception, or the card-approved `'on'` baseline when a fleet
   card explicitly accepts cadence sweeps) **and exactly agrees with the saved
   Step 1 baseline, including whether the row exists** (a present row with a
   different inert value, or a row that appeared where the baseline recorded
   none, is drift and fails this check), and
   `analytics-legacy-bootstrap-drain` is inactive (`cron.job.active = false`) —
   all verified via §7.3 `SELECT` whenever `baseline_policy_restored_by_run =
   true` rather than re-running the one-time §7.3 `UPDATE`. Any `refresh-tokens`
   cron job(s) paused for the canary (`paused_by_run_jobids`) were confirmed to
   still match the pre-release snapshot and restored to their recorded baseline
   `active` state **only after** pending drain/refresh requests finished, §6.10
   rollback-window closure was verified, and §7.3 close completed/verified —
   **except** for confirmed pre-enqueue aborts (`safe_abort_pre_enqueue`,
   requiring positive proof no `net.http_post` enqueue was issued or its
   transaction returned explicit `ROLLBACK` before commit, never inferred from
   empty queue/response/install tables after an unacknowledged commit), which
   verify pre-enqueue restoration (baseline `policy`, `enabled = false`, drain
   inactive, `protected_page_refresh_cadence` **allowed for the run type**
   (`'off'`, `'report'`, or unset for canary and non-exception fleet runs, or
   the card-approved `'on'` baseline for approved fleet runs) **and exactly
   agreeing with the saved Step 1 baseline, including whether the row exists**
   (a present row with a different inert value, or a row that appeared where
   the baseline recorded none, is drift) —
   zero new `analytics-legacy-bootstrap` queue/response rows — with the queue
   inspected **IN FULL** using the §6.2 Step 3C predicate, so every row that
   is not positively an unrelated function counts against the abort (a
   nonempty malformed or otherwise unclassified URL is **not** dropped), and
   every response id **positively attributed** through the §3.2.3
   request-ID-to-target ledger (an unattributable id is unresolved, not
   "unrelated") — and zero new attributable bootstrap DB rows since
   `run_started_at`, without failing on unrelated `pg_net` traffic, and, for
   canary runs with
   `paused_by_run_jobids`, keeping the canary `refresh-tokens` quiescence
   requirement intact: `track_activities = 'on'`, full expected-paused-state
   `cron.job` **including the Step 1 wrapper/function definitions**
   (`pg_get_functiondef(...)` for every SQL wrapper a scheduled job calls)
   + `cron.use_background_workers` / `port` /
   `pg_control_system().system_identifier` + cadence check, `pg_net` worker
   liveness via `EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type LIKE 'pg_net%')`,
   and full Step 3 quiescence proof — `queue_empty_at` + matched
   `net._http_response` + `>= 180 s` elapsed bound with zero
   masked/disabled/unexpected-NULL-state `pg_stat_activity` rows, reusing Step
   3's completed window ONLY when zero new `refresh-tokens` or
   unparseable/ambiguous `cron.job_run_details`, `net.http_request_queue`, or
   `net._http_response` activity occurred since Step 3 passed — **Step 3's
   reconciled request-id set and completion checkpoint are carried forward, so
   a response Step 3 already reconciled and verified is not "new activity",
   and any response id that is neither in that set nor positively attributed
   through the §3.2.3 ledger is unresolved** — completed
   before restoring `paused_by_run_jobids` matching the unmodified Step 1
   snapshot) **without** demanding a rollback-window closure receipt for a
   non-enqueued account. **The operator's attempt-budget
   exclusion list is empty of the accounts whose moment has passed, and every
   account still on it is listed in the report with the moment it clears.** Any
   backfill-created `/etc/dokploy/postora-edge-deploy.paused` marker was removed
   only after verifying under `/tmp/postora-deploy.lock` that it was not a
   symlink and still belonged to the backfill, and any borrowed marker was left
   untouched.
9. Two weeks later: the after-query again; for **verified successes** (accounts
   verified as Story-ready or owner-approved analytics-only successes whose
   supervised refresh succeeded), confirm they are still `needs_reauth = false`,
   their bound credential has not expired (with zero `NULL`-expiry grants left
   under an unapproved manual-coverage exception), and a refresh attempt has
   been recorded for them strictly after the backfill run's close timestamp
   (`created_at > run_closed_at`, excluding the supervised backfill refresh
   attempt itself). **`token_refresh_history` is best-effort** — the handler
   logs and swallows the insert error
   (`supabase/functions/refresh-tokens/index.ts:270-281`), so a missing history
   row means the attempt is **unverified, not "no attempt happened"**. Accept
   the post-closure attempt when **either** a `token_refresh_history` row with
   `created_at > run_closed_at` exists **or** an **independently verified**
   post-closure attempt evidence exists — a `meta_account_refresh_captures` row
   created after `run_closed_at` for that account or its bound grant, or a
   `net._http_response` row whose request id is in the §3.2.3 request-ID-to-target
   ledger and is attributed to that account's refresh after `run_closed_at`.
   **If neither source is available, record the evidence gap as unresolved**
   and report the account as unverified at the two-week gate — never as "no
   refresh happened"; a healthy account may then miss the gate for want of
   evidence, and that gap is reported, not assumed away; check **committed-failure /
   latched accounts and approved retained exceptions**
   (`installed_non_business_exception`, `installed_inconclusive_exception`)
   separately against their recorded §7.4 recovery plan or owner-approved
   exception plan (monitoring owner, reconnect deadline, or next review date);
   and report a count of active Instagram accounts connected since the
   backfill that have no row, which measures the recurrence of the legacy
   connect branch.

---

## 12. What this runbook does not authorize

- Nothing here starts a run. The owner cards of §5 are the only approval.
- No id from any customer's data appears in this document, in the plan, in the
  PR or in a log line.
- No token, and no snapshot content, appears in the operator notes, the owner
  card, the PR or the final report.
- The fleet and the `curemedkw` run are blocked on the refresh decision of
  §7.5.
