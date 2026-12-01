# Protected Page refresh coverage

Runbook for the protected Page reconciliation cadence (issue #547, plan
`docs/superpowers/plans/2026-12-01-protected-page-refresh-coverage.md`, draft PR
#548). These are operator steps for the approved rollout. Nothing here has been
run: the migration has not been applied to production and no Edge Function has
been redeployed.

> **The OAuth gate is live at Stage 1, not at the migration.** It is NOT
> behind the rollout setting: as soon as the three functions deploy
> (`facebook-oauth`, `instagram-business-oauth`, `instagram-oauth`), a user who
> already owns a protected Meta authority starts `authorize` on the protected
> branch, whatever `protected_page_refresh_cadence` says. The sweep and the
> health block are the parts that stay inert at `mode: "off"`. Verify the gate
> right after the deploy ("The post-merge gate check" below), before anything
> else in this runbook.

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
| 0 | migration applied, `mode: "off"` | Nothing changes anywhere: the old handlers are still deployed, so the OAuth gate too runs exactly as before. The table is empty, the response is unchanged, no capture is begun. |
| 1 | merged and deployed, still `mode: "off"` | The sweep and the health block deploy inert. **The OAuth gate goes live here** — the moment the functions deploy. Run the post-merge gate check in this stage, not a later one. |
| 2 | `mode: "report"` | The cadence and the health classification are computed and reported. No capture is begun, nothing is latched, the old health population still drives the health alert. The standalone grant alert may leave (see "The health alert"). |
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

Switching to `mode: "on"` carries the switch-on stamp. The stamp anchors the
no-row grace: a protected account the cadence has not reconciled within twice
the interval of the stamp is reported stale instead of healthy forever, so an
account the cadence cannot reach cannot hide. Write the stamp at the moment of
the switch:

```sql
UPDATE public.app_settings
   SET value = jsonb_set(
         '{"version":1,"mode":"on","interval_days":7,"max_per_run":1}'::jsonb,
         '{activated_at}',
         to_jsonb(to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       ),
       updated_at = clock_timestamp()
 WHERE key = 'protected_page_refresh_cadence'
   AND value = '{"version":1,"mode":"report","interval_days":7,"max_per_run":1}'::jsonb;
```

A document without a stamp keeps the unconditional pass for its no-row
accounts (the migration's default shape). A stamp that is not a parseable
timestamp makes the whole document read as `off`.

### Turning it off (rollback)

Roll back by comparing against the document that is ACTUALLY there, then
verify that exactly one row moved. The predicate differs per stage — an `on`
document carries the `activated_at` stamp, and matching only a mode-free
document after activation updates zero rows and leaves reconciliation
running.

Read the current document first:

```sql
SELECT value FROM public.app_settings WHERE key = 'protected_page_refresh_cadence';
```

Then write the off document guarded by exactly that value, one statement per
stage:

```sql
-- Roll back from report (the document has no stamp):
UPDATE public.app_settings
   SET value = '{"version":1,"mode":"off","interval_days":7,"max_per_run":1}'::jsonb,
       updated_at = clock_timestamp()
 WHERE key = 'protected_page_refresh_cadence'
   AND value = '{"version":1,"mode":"report","interval_days":7,"max_per_run":1}'::jsonb;

-- Roll back from on (match the stored stamp literally, copied from the read):
UPDATE public.app_settings
   SET value = '{"version":1,"mode":"off","interval_days":7,"max_per_run":1}'::jsonb,
       updated_at = clock_timestamp()
 WHERE key = 'protected_page_refresh_cadence'
   AND value = '{"version":1,"mode":"on","interval_days":7,"max_per_run":1,"activated_at":"<the stored stamp>"}'::jsonb;
```

Either statement must report `UPDATE 1`. If it reports `UPDATE 0`, the
predicate did not match the stored document — re-read the value and correct
the statement before walking away. The table can stay: it is bookkeeping, and
a stale row only makes an account due sooner.

## The post-merge gate check

Run this as soon as the three functions are deployed, before any settings
write. The gate is not behind the setting, so it needs its own evidence that
it works and that it does not widen access. The gate reads TWO authority
tables, so the positive check must cover both kinds of owner: a Facebook
Page linkage (`facebook_user_credential_bindings`) and a direct Instagram
credential (`instagram_account_credentials`).

1. **A user who owns a Facebook Page linkage starts `authorize` on the
   protected branch.** Take one test owner that the read-only queries above
   show holding a `facebook_user_credential_bindings` row and who is NOT on
   the protected pilot list. Start a Facebook connect as that user and confirm
   in the function logs that the flow took the protected branch (the protected
   authorize path, no legacy `facebook_login` attempt).
2. **A user whose only authority is a direct Instagram credential starts on
   the protected branch too.** Pick an owner whose rows live only in
   `instagram_account_credentials`, not on the pilot list, and drive BOTH the
   `instagram-oauth` and `instagram-business-oauth` entry points if the
   account kinds allow; at minimum one Instagram connect per entry point in
   use.
3. **A user who owns nothing keeps the legacy branch.** Repeat with an owner
   that holds no row in either authority table, on every entry point you
   exercised above. The legacy connect must behave exactly as before.
4. **An unreadable authority refuses instead of downgrading.** If the
   authority read fails (`PROTECTED_AUTHORITY_UNAVAILABLE` in the logs), the
   connect is refused with a retryable error — it is never silently sent to
   the legacy writer, which would not renew the protected User grant.
   Reconnect after the read recovers. The behaviour is pinned by
   `protectedPageConnect.test.ts` for all three flows ("a failed authority
   read refuses the authorize instead of downgrading it").
5. **The refusal is per-request and temporary.** Nothing is stored, nothing is
   latched: the next request reads the authority again.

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
  never recorded first, then the oldest recorded **outcome**. An account whose
  bound User grant has already expired is not in the list at all: nothing
  renews that grant, so a reconciliation could only defer again, and the
  account is reported instead of taking a slot. An account that was attempted
  within the last 24 hours (the retry backoff) waits, so a permanently
  deferring account cannot hold a slot on every run.
- `started` is what this run actually started.
- `backlog` is what did not fit this run.
- `oldest_due_days` is the age, in whole days, of the oldest recorded success
  among the due accounts. An account that has never been reconciled
  successfully is measured from the moment its bookkeeping row was created, so
  the accounts that have waited longest are the ones the number reports.

The fragment carries identifiers and counts only. It never carries a token.

### The health alert

The health alert payload carries three new optional counts:

- `protectedStaleCount`: the cadence-ELIGIBLE protected accounts (unknown
  expiry and an owner-matched Page binding) with **no recent evidence** of a
  successful reconciliation. A protected account with no cadence row at all
  stays out of this count only until its grace is over: the grace is anchored
  on the LATER of the `activated_at` stamp and the moment the account became
  Page-linked, and twice the interval past that anchor an account the cadence
  still has not reconciled is counted as stale. An account outside the cadence
  population (a direct Instagram login or a known-expiry account) is never
  counted.
- `protectedUnreconciledCount`: the cadence-eligible protected accounts the
  cadence has never reached — no bookkeeping row. It is the queue the grace
  measures.
- `grantExpiringCount`: the protected accounts whose bound Facebook User grant
  expires within 14 days, **or that has already expired**. A grant is
  reported; it is never latched. Only the owner can renew it, by reconnecting.

**The expired-grant alert is its own alert.** While the rollout is `report` or
`on`, it is sent whenever the count is above zero, independent of the overall
health percentage and independent of the health email's delivery: with the
latch removed, this count is the only signal an owner has that a reconnect is
needed. While the rollout is `off`, it stays silent. It lists the affected
accounts, their owners and the grant expiry, and carries no token.

Its 24-hour cooldown is PERSISTED in `app_settings`
(`protected_grant_alert_last_sent_at`), written only after a confirmed
delivery, and a SHORT-LIVED SEND CLAIM
(`protected_grant_alert_claim_until`, a five-minute lease) closes the
concurrent-sweep window. The claim is one conditional update on the row's own
`updated_at` (the lease clock, stamped by the table's trigger), with an
insert for the very first claim, so two overlapping sweeps cannot both send.
A sweep that crashes between the claim and the send, or whose delivery
fails, lets the lease expire and the alert is retried by a later sweep
rather than suppressed. A receiver that answers 200 with `delivered: false`
(delivery disabled by the admin) is NOT a delivery: no cooldown starts, for
the grant alert and for the health alert alike. Both keys are written by the
service client; if a cooldown write is lost, the next sweep may re-send —
treat a duplicate email as a delivery retry, not a new alert. The whole
alert function (the grant alert, the health alert and the failure alert)
answers only to the service role: a signed-in user is refused before anything renders.

### The log lines

| Event | Meaning |
|---|---|
| `protected_cadence_settings_invalid` | The setting document is not the accepted shape. It read as `off`. |
| `protected_cadence_settings_unavailable` | The setting could not be read. It read as `off`. |
| `protected_cadence_selection` | The per-run selection: mode, due count, population count. |
| `protected_cadence_account_read_failed` | The protected population could not be read. No cadence account is selected. |
| `protected_cadence_binding_read_failed` | The Page-linkage read failed or came back incomplete. The population is an unknown answer: no cadence account is selected, and the protected health data is marked unavailable for that run. |
| `protected_cadence_row_read_failed` | The cadence rows could not be read or came back incomplete. The selection starts nothing, and the health block skips the protected classification instead of judging from missing rows. |
| `protected_cadence_grant_read_failed` | The bound grant expiry could not be read or came back incomplete. No grant alert leaves on partial data. |
| `protected_cadence_population_incomplete` | A population read behind the selection was incomplete. The run starts no cadence account. |
| `protected_health_data_unavailable` | The health block's protected reads were incomplete. The protected accounts stay out of the classification for that run; no grant alert leaves. |
| `protected_cadence_story_guard_unreadable` | The Instagram Story job guard could not be read. **No cadence account is started**: the guard protects a live job, and an unknown answer is not a safe one. |
| `protected_cadence_bootstrap_switch_unreadable` | The legacy analytics bootstrap switch could not be read or carries no readable true/false. **No cadence account is started**: the reconciliation would advance a fence a live bootstrap job reads. |
| `protected_cadence_write_failed` | The cadence outcome could not be written. The account only becomes due sooner. |
| `PROTECTED_AUTHORITY_UNAVAILABLE` | The OAuth gate could not read whether the user owns a protected authority. The authorize is refused with a retryable error instead of falling back to the legacy branch. |
| `protected_health_report` | The protected population: count, stale, unreconciled, grant expiring, data completeness. |
| `protected-grant-alert` | The standalone expired-grant alert left for the admin. |

### The negative checks

After stage 3's first run:

- A legacy account with a null expiry is not selected and is not reclassified.
- A protected account with a **known** expiry is not selected by the cadence,
  so the backfill's revert window is not shortened.
- A protected direct Instagram account (no Facebook User binding) and an
  unbound Meta account are not selected and never counted unreconciled: the
  cadence reconciles Pages.
- A single-platform sweep (`platforms: ["facebook"]`) never reconciles an
  Instagram account, and the reverse.
- An admin or manual request does not start the cadence, whatever it asks for;
  only a cron-authenticated sweep does.
- An expired-grant alert leaves even on a sweep that selected nothing, on its
  own persisted cooldown — while the rollout is `report` or `on`, and never
  while it is `off`.
- A manual or force refresh does not run the cadence and still records its own
  outcome — in `on` mode only. `report` mode records nothing.
- No log line, response or history row contains a token. Search the functions
  log for token-shaped strings by count.

## The cost of a reconciliation

A reconciliation is not free, and this is what it costs per account:

- **Instagram (page-linked).** The capability generation advances once. The
  stored permission observation is **kept**: the advance only moves
  `credential_generation`, `credential_updated_at` and `generation_reason`. An
  Instagram Story job that is in flight fails its next checkpoint and needs a
  retry, which is why the cadence skips an account with a Story job that can
  still reach a checkpoint: `queued`, `creating`, `processing` or `publishing`
  within its `give_up_at`, and an `awaiting_reel` job whatever its
  `give_up_at` — the enqueue trigger resets the bound and keeps the captured
  generation, so an awaiting job is not abandoned past it. A settled
  `published`, `failed` or `uncertain` job, and a live-phase job past its
  deadline (its checkpoint RPC refuses every call past `give_up_at`), never
  block the account.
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
