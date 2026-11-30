# Protected Page refresh coverage

Runbook for the protected Page reconciliation cadence (issue #547, plan
`docs/superpowers/plans/2026-12-01-protected-page-refresh-coverage.md`, draft PR
#548). These are operator steps for the approved rollout. Nothing here has been
run: the migration has not been applied to production and no Edge Function has
been redeployed.

## What this changes and what it does not

A protected Facebook Page or Page-linked Instagram account is refreshed by the
Page reconciliation. On success that writer stores an **explicit NULL**
`token_expires_at`, because a Page token derived from a Facebook User grant has
no expiry of its own.

The scheduled sweep selects accounts with a non-null expiry, and
`tokenNeedsRefresh` answers "not due" for a null expiry on every platform. So a
reconciled protected account was never selected again, and it was filtered out
of the health population as well. Nothing refreshed it and nothing watched it.

This change adds:

- a **second selection** in the same sweep. A protected Meta account with an
  unknown expiry is reconciled on its own interval, measured from its last
  **successful** reconciliation. It is appended **after** the expiry-driven
  list, at most one account per run;
- the **health population** for protected accounts, with their own definition
  of healthy. A null expiry is never "expired" and never trips the alert;
- the **OAuth gate** change: a user who already owns a protected Meta account
  starts `authorize` on the protected branch, so a reconnect can renew the
  protected User grant.

It does **not** change `tokenNeedsRefresh`, and it does **not** change the rule
for a protected account with a **known** expiry: those stay on the existing
7-day path, because the capability backfill (PR #540) depends on it.

## The three stages of the rollout

One setting drives everything: `protected_page_refresh_cadence` in
`app_settings`.

| Stage | Setting | What happens |
|---|---|---|
| 0 | migration applied, `mode: "off"` | Nothing changes. The table is empty, the response is unchanged, no capture is begun. |
| 1 | merged and deployed, still `mode: "off"` | The new code is deployed and inert. |
| 2 | `mode: "report"` | The cadence and the health classification are computed and reported. No capture is begun, nothing is latched, the old health population still drives the alert. |
| 3 | `mode: "on"` | Due accounts are reconciled, one batch per run. The protected accounts join the health population. |

The setting document is parsed strictly. An unknown key, a wrong type, an
`interval_days` outside 1..30 or a `max_per_run` outside 1..3 all read as
`off`, and the sweep logs `protected_cadence_settings_invalid`. The document
that ships with the migration is:

```json
{"version": 1, "mode": "off", "interval_days": 7, "max_per_run": 1}
```

There is deliberately **no `latch_expired_grant` key**. The owner decision of
2026-12-01 removed the latch path entirely: an expired Facebook User grant on
a protected account is **reported** to the admin and never latches
`needs_reauth`. A flag that no code reads would be a trap for whoever set it
later.

### Turning it on and off

Each change is a production write under its own approval, made against the
value read just before:

```sql
UPDATE public.app_settings
   SET value = '{"version":1,"mode":"report","interval_days":7,"max_per_run":1}'::jsonb,
       updated_at = clock_timestamp()
 WHERE key = 'protected_page_refresh_cadence'
   AND value = '{"version":1,"mode":"off","interval_days":7,"max_per_run":1}'::jsonb;
```

Turning it off is the same write with `"mode":"off"`. The table can stay: it is
bookkeeping, and a stale row only makes an account due sooner.

## Before anything is applied (read-only)

Every query below selects no token column and no cron command text.

1. **The real schedule.** The repository does not show what production
   schedules.

   ```sql
   SELECT jobname, schedule, active,
          (command ILIKE '%refresh-tokens%') AS mentions_refresh,
          (command ILIKE '%instagram%')     AS mentions_instagram
     FROM cron.job;
   ```

   This fixes the runs-per-day figure: at one cadence account per run, four
   runs a day reconcile 28 accounts a week.

2. **The population.**

   ```sql
   SELECT a.platform,
          count(*) FILTER (WHERE a.token_expires_at IS NULL) AS unknown_expiry,
          count(*) FILTER (WHERE a.token_expires_at IS NOT NULL) AS known_expiry,
          min(a.last_refresh_attempt_at) FILTER (WHERE a.token_expires_at IS NULL) AS oldest_attempt
     FROM public.social_accounts a
     JOIN public.facebook_user_credential_bindings b
       ON b.social_account_id = a.id AND b.user_id = a.user_id
    WHERE a.is_active AND a.platform IN ('facebook','instagram')
    GROUP BY a.platform;
   ```

3. **The grant expiry distribution.** For each protected Page-linked account,
   the bound credential's expiry, in buckets. `unknown` is the bucket that
   matters: a grant with no known expiry can neither be reported nor renewed.

   ```sql
   SELECT CASE
            WHEN c.token_expires_at IS NULL THEN 'unknown'
            WHEN c.token_expires_at <= clock_timestamp() THEN 'already_passed'
            WHEN c.token_expires_at <= clock_timestamp() + interval '14 days' THEN 'within_14_days'
            WHEN c.token_expires_at <= clock_timestamp() + interval '60 days' THEN 'within_60_days'
            ELSE 'later'
          END AS bucket,
          count(DISTINCT b.social_account_id) AS accounts,
          count(DISTINCT b.user_id) AS owners
     FROM public.facebook_user_credential_bindings b
     JOIN public.facebook_user_credentials c ON c.id = b.credential_id AND c.user_id = b.user_id
    GROUP BY 1;
   ```

4. **The reconnect branch.** How many owners of a protected account are
   outside the pilot list. After the OAuth gate change these users reconnect on
   the protected branch too, so this number is the size of the behaviour
   change, not a blocker.

   ```sql
   SELECT count(DISTINCT b.user_id) AS owners_outside_the_pilot_list
     FROM public.facebook_user_credential_bindings b
    WHERE NOT (b.user_id::text = ANY (
            SELECT jsonb_array_elements_text(value)
              FROM public.app_settings
             WHERE key = 'credential_facebook_user_protected_pilot_user_ids'));
   ```

## What to watch

### The sweep response

The sweep response carries a `cadence` object while the rollout is not `off`:

```json
{
  "cadence": {
    "mode": "on",
    "due": ["<account id>"],
    "started": ["<account id>"],
    "backlog": 0,
    "oldest_due_days": 0
  }
}
```

- `due` is every account that is due, in the order they are worked through:
  never recorded first, then the oldest recorded success.
- `started` is what this run actually started.
- `backlog` is what did not fit this run.
- `oldest_due_days` is the age, in whole days, of the oldest recorded success
  among the due accounts. An account that was never reconciled contributes
  nothing: it is due, but nothing about it is overdue yet.

The fragment carries identifiers and counts only. It never carries a token.

### The health alert

The health alert payload carries two new optional counts:

- `protectedStaleCount`: the protected accounts with an unknown expiry that
  have **no recent evidence** of a successful reconciliation. A protected
  account with no cadence row at all is not counted: it was reconciled before
  this feature existed, so there is no evidence that it is stale.
- `grantExpiringCount`: the protected accounts whose bound Facebook User grant
  expires within 14 days, **or that has already expired**. A grant is
  reported; it is never latched. Only the owner can renew it, by reconnecting.

### The log lines

| Event | Meaning |
|---|---|
| `protected_cadence_settings_invalid` | The setting document is not the accepted shape. It read as `off`. |
| `protected_cadence_settings_unavailable` | The setting could not be read. It read as `off`. |
| `protected_cadence_selection` | The per-run selection: mode, due, selected, backlog. |
| `protected_cadence_account_read_failed` | The protected population could not be read. No cadence account is selected. |
| `protected_cadence_row_read_failed` | The cadence rows could not be read. Every account is treated as never recorded, so every account is due. |
| `protected_cadence_grant_read_failed` | The bound grant expiry could not be read. `grantExpiringCount` is 0 for that run. |
| `protected_cadence_story_guard_unreadable` | The Instagram Story job guard could not be read. **No cadence account is started**: the guard protects a live job, and an unknown answer is not a safe one. |
| `protected_cadence_write_failed` | The cadence outcome could not be written. The account only becomes due sooner. |
| `protected_health_report` | The protected population: count, stale, grant expiring. |

### The negative checks

After stage 3's first run:

- A legacy account with a null expiry is not selected and is not reclassified.
- A protected account with a **known** expiry is not selected by the cadence,
  so the backfill's revert window is not shortened.
- A manual or force refresh does not run the cadence and still records its own
  outcome.
- No log line, response or history row contains a token. Search the functions
  log for token-shaped strings by count.

## The cost of a reconciliation

A reconciliation is not free, and this is what it costs per account:

- **Instagram (page-linked).** The capability generation advances once. The
  stored permission observation is **kept**: the advance only moves
  `credential_generation`, `credential_updated_at` and `generation_reason`. An
  Instagram Story job that is in flight fails its next checkpoint and needs a
  retry, which is why the cadence skips an account with a Story job in a
  non-terminal phase.
- **Facebook (a Page).** The connection version advances once, and the binding
  and the connection fence advance **together in the same transaction**, so the
  Facebook analytics authority still resolves: `meta_analytics_current_authority`
  joins the binding to the fence on the connection version, and both moved.
  The null expiry does not trip its reauth guard either, because
  `NULL <= clock_timestamp()` is unknown, not true.

  What the advance **does** invalidate is the stored permission observation:
  `fb_analytics_permission_observations.authority` holds the authority
  document, which carries the connection version, and
  `fb_analytics_require_permission` compares it with the current authority.
  So Facebook analytics collection for that account is refused
  (`META_ANALYTICS_PERMISSION_REQUIRED`) until the collector observes the
  permissions again, which it does on its next cycle. **The window is one
  collector cycle, not a permanent break.** If that window is not acceptable,
  raise `interval_days` for the Facebook Pages, or teach the collector to
  re-observe.

## Turning it off

One settings write to `mode: "off"`. The merged code then selects nothing,
records nothing, and leaves the health population exactly as it was. The table
can stay.

## Follow-ups

1. **Renew the Facebook User grant on a schedule.** The grant is reported, not
   renewed. Without a renewal, every protected customer has to reconnect about
   every two months, because a long-lived User token expires while the Page
   token keeps publishing.
2. **A truthful label on `/connection-health`** for a protected account with an
   unknown expiry. The page still shows "Unknown — No expiry info". It needs
   the cadence data exposed to the browser through a secure read.
3. **The capability backfill's bootstrap lane and grant age.** Tokens stored
   at a legacy connect more than about 60 days ago are likely to fail the
   bootstrap's verification against Meta. That belongs to PR #540.
