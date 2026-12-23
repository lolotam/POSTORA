# Post-quota PR 1.1: apply the #731 migration

Migration `supabase/migrations/20261219185000_post_quota_reservation_races_731.sql`, merged in [#757](https://github.com/lolotam/POSTORA/pull/757) as `add2b18b7ebbbdd83da355ffeb356724beac8f82`. [PR 1.1 specification](../specs/2026-12-19-post-quota-races-731.md) · [PR 1.1 plan](../superpowers/plans/2026-12-19-post-quota-races-731.md) · [track specification](../specs/2026-12-23-publish-stabilization-track.md).

This runbook is for whoever applies the migration to production. It authorises nothing. The preparation on the host needs the owner's card, and the production migration needs a second one under the [delivery policy](../delivery-pipeline.md#review-and-merge). Production is touched only through the release helper `scripts/deploy/post-quota-pr1-1-release.sh`, never through commands typed ad hoc.

## What the migration does

| Item | Change |
| --- | --- |
| Bodies | Replaces the bodies of five existing functions: `post_quota_usage`, `post_tiktok_daily_usage`, `posts_admit_reservations`, `post_admit_retry_targets`, `claim_post_processing` |
| Volatility | The two usage counters change from `STABLE` to `VOLATILE`. `post_quota_next_local_midnight` is not touched and stays `STABLE` |
| Unchanged | No table, column, trigger, function signature, owner, search path or privilege. `CREATE OR REPLACE` keeps the ownership and the ACL of an existing function |
| Rollout | Enables nothing. `post_quota_rollout` stays `{"mode": "creation_date", "public_guard": false}` and `tiktok_daily_post_cap` stays `{"limit": 10, "enabled": false}`. PR 3a and PR 3b stay on HOLD |
| Ending | `NOTIFY pgrst, 'reload schema'`, so PostgREST reloads its schema cache when the transaction commits |

The file has 1733 lines of catalog-only statements and sets `lock_timeout = '3s'` near the top. It contains no `BEGIN` or `COMMIT`, so the apply supplies the transaction. `claim_post_processing` is one of the five replaced functions, and the publisher calls it for every post it publishes.

## Order of the release

There are two owner cards. The first authorises the preparation on the host. The second authorises the production migration and carries the result of the rehearsal.

1. The helper passes its tests, its review and CI, and is merged to `main`.
2. `preflight` on production. It is read-only. Any `FAIL` stops the release.
3. **Owner card A, the preparation.** It names the migration file and its SHA-256, the helper's commit and its SHA-256, the pre-flight answers and the rollback path. It states what steps 4 and 5 do on the host: a `pg_dump` of the production database into a new backup set, and a temporary container with no network and at most 1.5 GB of memory that holds a copy of the database until the rehearsal ends.
4. `backup` on production. It writes only inside a new backup set and ends with a receipt.
5. Rehearsal on an isolated restore of that snapshot: `apply` and `rollback-rehearsal` there. Nothing from the rehearsal reaches production except the catalog the rehearsal recorded.
6. The manager records the receipt, the rehearsal answers and the SHA-256 of the expected catalog on [#731](https://github.com/lolotam/POSTORA/issues/731), and reports them.
7. **Owner card B, the production migration.** It carries the result of step 6 and the rollback path.
8. `apply` on production. It refuses to run without the catalog the rehearsal recorded, and it reconciles the catalog whatever its exit code was.
9. `verify`, then `watch` for 30 minutes.
10. Record the apply time, exit code and verification answers on #731 and close it.

Card B covers one apply that starts within 24 hours of it and while the catalog still equals the backup. A rolled-back attempt has used the card. A retry is a new apply and needs a new Card B, which carries `apply.log` and the exit code of the earlier attempt. Anything else goes back to the owner.

## The release helper

`scripts/deploy/post-quota-pr1-1-release.sh <step> [minutes]`. The file is executable in the repository. On the host, read it from the fetched commit behind a hash gate, as the migration is read, and run it by path. Its commit and its SHA-256 are on both cards.

### Rules

- `set -Eeuo pipefail` and `umask 077`. No step runs unless it is named.
- **Two modes exist, and nothing else runs.** Production mode: `REHEARSAL` is unset and `DB_CONTAINER` is the production container. Rehearsal mode: `REHEARSAL=1`, `DB_CONTAINER` is named and is not the production container, and the container is identified as the isolated restore: `docker inspect` answers the network mode `none` and the image `supabase/postgres:17.6.1.138`. Every other combination exits `2` before any database call. The production container is attached to the compose network, so it can never pass that identification. Docker also accepts the start of a container ID as a reference, and a name must match in full. On production a 12-character ID prefix resolved to the production container, whose network mode is the compose network, so such a reference fails the same identification. The rehearsal flag alone relaxes no check on production.
- Every database read runs in a session that PostgreSQL keeps read-only (`default_transaction_read_only = on`). Only `apply` and one claim call use a read-write session. The claim call runs inside a transaction that is rolled back.
- **One daemon and one compose project.** The helper refuses, with exit `2` before any call, when its environment holds a variable named `DOCKER_*` or `COMPOSE_*`. Such a variable can send every `docker` and `docker compose` call to another daemon or to the logs of another project. The operator's shell on production holds none of them, checked on 23 December 2026.
- **Every catalog read holds eight rows.** A read that returns fewer rows, or empty rows, fails the check that asked for it. Two empty answers are never a match. The same holds for the files a catalog is compared with: `catalog-before.txt`, `catalog-after.expected` and `catalog-after.txt`.
- **The expected catalog shows an applied state.** `catalog-after.expected`, and `catalog-after.txt` wherever a step compares with it, must show an applied state: eight rows sorted by name, each with exactly nine columns, or eight once the OID is dropped; each of the five replaced functions with the security definer, the owner, the search path, the ACL and the definition count of the baseline, the volatility `v`, and a definition hash of 32 hexadecimal digits that differs from the baseline; and each of the three advisory functions equal to the baseline. A file that shows the baseline is refused before a write and fails `definitions` in `verify`. So a rolled-back apply can never read as applied, whatever file it is compared with.
- A file that cannot be read counts as missing. The helper reports it with its own line and never with an error of the shell. A line of the receipt that does not hold a path, a byte size and a hash makes the receipt unreadable.
- `SET_DIR` and `BACKUP_DIR` hold no whitespace. The receipt separates its columns with spaces, so any other value exits `2` before any call.
- Every check prints `PASS <name>` or `FAIL <name>: <detail>`. A check that the current mode does not have prints `SKIP <name>: <reason>`. A refusal prints `REFUSED <reason>`. A failed precondition is a refusal and prints `REFUSED preconditions: <detail>`. `apply` ends with one line `OUTCOME <class>: <detail>`.
- Exit code `0`: every check passed. `1`: a check failed. `2`: refused, and nothing was executed.
- A secret is never printed and never written to a file. The publishable key is read into a variable and is sent as a header only. It travels as an argument of each probe, so the process list of the host shows it while that probe runs. It is the publishable key, which every browser receives. No service key is ever read.

### Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `DB_CONTAINER` | `postorasupabase-supabase-j8axyh-supabase-db` | The database container every step talks to. Another name is accepted in rehearsal mode only |
| `REPO` | `/root/postora-runtime` | Checkout used only for `git fetch` and `git show` |
| `BACKUP_DIR` | `/root/postora-backups` | Parent of the backup sets |
| `SET_DIR` | none | The backup set a step works on. `apply`, `verify` and `rollback-rehearsal` exit `2` without it |
| `COMMIT` | `add2b18b7ebbbdd83da355ffeb356724beac8f82` | The commit the migration is read from |
| `API` | `https://api.postora.cloud` | The gateway the probes call |
| `STACK` | `/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code` | Compose directory, for the logs and the `ANON_KEY` read |
| `REHEARSAL` | unset | `1` selects the rehearsal mode. `preflight`, `backup` and `watch` refuse it |
| `APPROVED_ROLLBACK` | unset | `1` allows `rollback-rehearsal` in production mode, after an owner approval |

### Steps and checks

A catalog row is `name|OID|security definer|owner|search path|ACL|volatility|MD5 of the definition|number of definitions`, in that order and sorted by name. A short row omits the OID, which a restore can renumber. The rows are sorted by name.

**`preflight`** — read-only, production mode only.

| Check | Expected |
| --- | --- |
| `file` | After `git fetch origin main`, the SHA-256 of `git show $COMMIT:supabase/migrations/20261219185000_post_quota_reservation_races_731.sql` equals `5a991a56b2261a51652f0144c40939ba626f3de50f8f12e4fde14437a1b29145` |
| `disk` | At least 10000000000 bytes available on `/` |
| `volatility` | `post_quota_usage = s`, `post_tiktok_daily_usage = s`, `post_quota_next_local_midnight = s` |
| `settings` | `post_quota_rollout = {"mode": "creation_date", "public_guard": false}` and `tiktok_daily_post_cap = {"limit": 10, "enabled": false}` |
| `catalog` | The eight short rows equal the baseline below |
| `oids` | The eight production OIDs equal the baseline |
| `functions gateway` | `GET $API/functions/v1/get-public-config` returns `200` |
| `rest gateway` | `GET $API/rest/v1/` with the `ANON_KEY` of `$STACK/.env` as the `apikey` header returns `200`. Without the key the gateway answers `401`. This is availability only. It says nothing about the schema cache of PostgREST |
| `rpc routing` | The two RPC probes below each answer `401` with the body code `42501`, the refusal of a function that is not granted to the publishable role. `404` or `PGRST202` means that PostgREST does not serve the function from its schema cache |
| `rest log` | From `$STACK`, `docker compose logs --since 168h --no-log-prefix rest` exits `0` and holds a line with `Schema cache loaded`. `verify` reads the reload from this log, so it is read once before anything depends on it |

The RPC probes are `POST $API/rest/v1/rpc/post_quota_status` with the body `{}`, and `POST $API/rest/v1/rpc/claim_post_processing` with its four arguments `p_post_id`, `p_expected_scheduled_at`, `p_expect_unscheduled` and `p_expected_publish_requested_at`, each `null`. PostgreSQL refuses both functions before it executes them, so the probes write nothing. Production answered exactly this on 23 December 2026, with `permission denied for function` in the body. Should a later change ever grant the claim RPC to the publishable role, the probe with a `null` post would be refused as a missing post, which writes one `system_logs` row and changes nothing else. The claim RPC needs its four names: with no argument, PostgREST answers `PGRST202` for a function it serves.

**`backup`** — writes only inside a new directory `$BACKUP_DIR/pr1-1-<UTC time>` with mode `0700`. Production mode only. The step does not create `$BACKUP_DIR`. On production it exists with mode `0700`, checked on 23 December 2026. If it is missing, the step fails at `backup set` and writes nothing.

| Check | Expected |
| --- | --- |
| `disk` | At least 10000000000 bytes available on `/`, before anything is written |
| `migration copy` | `migration.sql` is written from the commit, and the SHA-256 of the written file equals the constant. A mismatch removes the file and fails |
| `dump` | `pg_dump -U postgres -Fc -d postgres` into `db.dump`. A failed dump removes the partial file and fails |
| `listing` | `pg_restore -l` exits `0` and lists at least one entry. The listing is kept as `db.dump.toc` |
| `definitions` | `functions-before.sql` holds exactly 5 statements that start with `CREATE OR REPLACE FUNCTION public.`, and each ends with `;` |
| `catalog` | The eight rows are stored as `catalog-before.txt` and equal the baseline |
| `receipt` | `receipt.txt` holds the path, the byte size and the SHA-256 of every file. It is written last, only when every check passed |

**`apply`** — the only step that writes to the database. Production and rehearsal mode.

| Check | Expected |
| --- | --- |
| `preconditions` | Exits `2`, prints `REFUSED preconditions: <detail>` and makes no write call unless all of this holds. `SET_DIR` holds a receipt, and `migration.sql`, `functions-before.sql` and `catalog-before.txt` have the byte size and the SHA-256 the receipt records. The hash of `migration.sql` also equals the constant. `functions-before.sql` holds exactly 5 statements that start with `CREATE OR REPLACE FUNCTION public.` and end with `;`. The current catalog equals `catalog-before.txt`, so nothing changed since the backup: full rows in production mode, short rows in rehearsal mode. In production mode `catalog-after.expected` exists, is readable, holds exactly eight non-empty rows and shows an applied state. In rehearsal mode it is not needed |
| `apply` | `psql -U supabase_admin -d postgres -X --single-transaction -v ON_ERROR_STOP=1 -f -` reads `migration.sql`, the one complete copy whose hash was verified. The output goes to `apply.log` and the exit code to `apply.exit`. Before the write call, the UTC time goes to `apply.start` |
| `reconcile` | `verify` runs afterwards, whatever the exit code was, and saves the catalog it read as `catalog-after.txt`. The step ends with one `OUTCOME <class>: <detail>` line from the table under "Reading the outcome of `apply`". It exits `0` only for the class `applied` with every check passed |

**`verify`** — read-only, plus the one rolled-back claim call. Production and rehearsal mode. The three gateway checks run in production mode only. The rehearsal prints `SKIP <name>: rehearsal` for each of them and makes no call to production.

| Check | Expected |
| --- | --- |
| `volatility` | `post_quota_usage = v`, `post_tiktok_daily_usage = v`, `post_quota_next_local_midnight = s` |
| `identity` | For each of the five functions the OID, security attribute, owner, search path, ACL and definition count equal `catalog-before.txt`. In rehearsal mode the OID is not compared, because a restore renumbers it |
| `definitions` | The eight rows are saved as `catalog-after.txt`, on a mismatch too. A write of that file that fails fails the check, and the checks after it still run. In production mode they equal `catalog-after.expected`, which must be readable, hold exactly eight non-empty rows and show an applied state. In rehearsal mode there is no expected file, and the rows themselves must show the applied state: the five hashes differ from the baseline, the three advisory rows equal it |
| `settings` | Equal to the two values of `preflight` |
| `functions gateway`, `rest gateway` | `200` and `200`. Both gateways are available |
| `rpc routing` | Both RPC probes answer `401` with `42501`, as in `preflight` |
| `schema cache` | Production mode only. `apply.start` is readable and holds a UTC stamp of the form `YYYY-MM-DDTHH:MM:SSZ`; anything else fails the check. From `$STACK`, `docker compose logs --since <apply.start> --no-log-prefix rest` is read up to 10 times, `sleep 3` apart, until it holds a line with `Schema cache loaded`. PostgREST writes this line whenever it finishes loading its schema cache. A line after `apply.start` proves that a load finished after the apply started. It does not prove that the migration caused that load, because production loads the cache several times a day: the commit asks for a load, and `rpc routing` with the `watch` window show whether the gateway serves the publisher afterwards. Rehearsal mode prints `SKIP schema cache: rehearsal` |
| `claim call` | For a random UUID the answer has `status = refused` and `reason = not_found`. The function writes one `system_logs` row per refusal. The rollback discards it. The three statements travel in one `-c` string, and `psql` 17.6 prints the answer of the middle statement there. That was checked on production on 23 December 2026, and the rehearsal container runs the same image |
| `refusal log` | Per reason, the number of claim refusals in `system_logs` for the last 30 minutes and for the 30 minutes before. A reason that appears after and not before fails the check. The two counts are the last two columns of a row and are read from the right, so a reason may hold the vertical bar. A row without a reason column fails the check. So does a row whose two counts are not whole numbers without a leading zero |

**`watch <minutes>`** — read-only, production mode only. The default window is 30 minutes. `<minutes>` is a whole number of at least 1 without a leading zero, and anything else exits `2`. Every check of this step runs and reports. Only a failed read of the logs stops it.

| Check | Expected |
| --- | --- |
| `function logs` | Lines matching `claim_`, `POST_QUOTA_`, `PGRST20`, `40001`, `55P03` or `not_claimable` are counted per pattern in the window and in the window before it. The counts are printed. The matching lines are not. The survey counts `40001` and `55P03` with the rule of the two verdicts below. It counts the other four patterns as plain substrings, because `PGRST20` is the start of three codes |
| `heartbeat` | At least one line containing `background-jobs-worker] tick` in each window |
| `refusal log` | The same two counts as `verify`, for this window and the window before it. No new reason |
| `lock errors` | No `55P03` and no `40001` in the window. For this verdict, and for the next one, a code counts only when the characters on both sides of it are not letters or digits, so an id that happens to hold the digits does not count. The counts of the window before it are printed with `function logs` and are no verdict |
| `schema cache errors` | No `PGRST202`, `PGRST204` and `PGRST205` in the window. These are the answers of a gateway whose schema cache lacks a function, a column or a table. Production logged none in the 24 hours to 23 December 2026, 14:15 UTC, in 94127 lines |

**`rollback-rehearsal`** — replays the rollback artifact. Production and rehearsal mode.

| Check | Expected |
| --- | --- |
| `guard` | Exits `2` in production mode when `APPROVED_ROLLBACK` is not `1` |
| `preconditions` | Exits `2`, prints `REFUSED preconditions: <detail>` and makes no write call unless all of this holds. `SET_DIR` holds a receipt, and every file the receipt lists has the byte size and the SHA-256 it records, `functions-before.sql` included. The current catalog shows the applied state: the eight short rows equal `catalog-after.expected` in production mode, or `catalog-after.txt` in rehearsal mode. That file must be readable, hold exactly eight non-empty rows and show an applied state. A rehearsal whose apply rolled back leaves the baseline in `catalog-after.txt`, and that file is refused here. A database in any other state is not the one this artifact restores |
| `replay` | `functions-before.sql` is applied as `supabase_admin`, in one transaction, with `ON_ERROR_STOP=1` and a lock wait bounded to 3 seconds, as the PR 1.1 rollback procedure requires. The artifact is the file the receipt verified. The output goes to `replay.log` and the exit code to `replay.exit` in the set |
| `restored` | The eight short rows equal the baseline, both counters back to `s`, and the settings are unchanged. The catalog is compared whatever the exit code of the replay was |

### Invocations

The tests fake these commands on the path, so the helper calls them in exactly this shape. `<bar>` is the vertical bar character, passed as the argument of `-F`.

| Purpose | Invocation |
| --- | --- |
| Read | `docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60000' $DB_CONTAINER psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -At -F <bar> -c "<one statement>"` |
| Apply | `docker exec -i $DB_CONTAINER psql -U supabase_admin -d postgres -X --single-transaction -v ON_ERROR_STOP=1 -f -`, with `migration.sql` on standard input and nothing else |
| Rollback replay | `docker exec -i -e PGOPTIONS='-c lock_timeout=3s -c statement_timeout=60000' $DB_CONTAINER psql -U supabase_admin -d postgres -X --single-transaction -v ON_ERROR_STOP=1 -f -`, with `functions-before.sql` on standard input and nothing else |
| Claim call | `docker exec -i $DB_CONTAINER psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -At -c "begin; <select>; rollback"`, without the read-only option |
| Dump | `docker exec $DB_CONTAINER pg_dump -U postgres -Fc -d postgres`, standard output to `db.dump` |
| Listing | `docker exec -i $DB_CONTAINER pg_restore -l`, `db.dump` on standard input, standard output to `db.dump.toc` |
| Rehearsal identification | `docker inspect -f '{{.HostConfig.NetworkMode}} {{.Config.Image}}' $DB_CONTAINER` |
| Function logs | From `$STACK`: `docker compose logs --since <time> --until <time> --no-log-prefix functions`. The window is the last `<minutes>`, the window before it the `<minutes>` up to then |
| PostgREST log | From `$STACK`: `docker compose logs --since <time> --no-log-prefix rest`. `preflight` passes `168h` and `verify` the content of `apply.start` |
| Probes | `curl -s -o /dev/null -w '%{http_code}' --max-time 20 [-H "apikey: <key>"] <url>` |
| RPC probes | `curl -s -w '\n%{http_code}' --max-time 20 -X POST -H "apikey: <key>" -H 'Content-Type: application/json' -d '<json>' $API/rest/v1/rpc/<function>`. The last line of the output is the status and the rest is the body, whose `code` is read with `jq -r` |
| Disk | `df --output=avail -B1 /` |
| Commit | `git -C $REPO fetch origin main`, then `git -C $REPO show $COMMIT:$MIGRATION` |
| Clock | `date -u +%Y-%m-%dT%H:%M:%SZ` for a stamp. `watch` also reads `date -u +%s` and turns an epoch second into a stamp with `date -u -d @<epoch> +%Y-%m-%dT%H:%M:%SZ` |
| Pause | `sleep 3` |

### Baseline before the apply

All eight rows: security definer on, owner `supabase_admin`, `search_path = public, pg_temp`, one definition each.

| Function | OID | ACL | Volatility | MD5 of the definition |
| --- | --- | --- | --- | --- |
| `claim_post_processing` | 1040196 | `supabase_admin=X/supabase_admin,postgres=X/supabase_admin,service_role=X/supabase_admin` | `v` | `39fffb10eed233f964fcfb1311622b38` |
| `post_admit_retry_targets` | 1040175 | the same | `v` | `3a4a4d7d96fa7f65babc95c6d5476c4c` |
| `posts_admit_reservations` | 1040172 | the same | `v` | `68dd8e25f91d265ef8ec4ada69a1d39b` |
| `post_quota_usage` | 1040155 | the same | `s` | `f237c6771b3278c192b109ef4abec4f9` |
| `post_tiktok_daily_usage` | 1040157 | the same | `s` | `0b2ec1f2b0d63989596697b7bda44035` |
| `post_quota_check_service` | 1040159 | the same | `s` | `fd5c0fccbd685cbde1e7021837be9f9f` |
| `post_quota_check_self` | 1040163 | the same plus `authenticated=X/supabase_admin` | `s` | `02f08c3de365cb0d42bacd9ace30d23c` |
| `post_quota_status` | 1040164 | the same plus `authenticated=X/supabase_admin` | `s` | `4a4f7147ff2d5f0157a39c57565e6461` |

The migration replaces the first five. The last three are the advisory RPCs, which it does not touch. Their rows prove afterwards that exactly five definitions changed. The baseline was recorded read-only on 23 December 2026. A production row that differs from it means production drifted since, and the owner decides whether to continue.

## Backup set layout

`$BACKUP_DIR/pr1-1-<UTC time>/`, mode `0700`, every file mode `0600`.

| File | Written by | Content |
| --- | --- | --- |
| `migration.sql` | `backup` | The one complete copy of the migration that `apply` runs |
| `db.dump` | `backup` | The `pg_dump -Fc` snapshot |
| `db.dump.toc` | `backup` | The listing of the snapshot |
| `functions-before.sql` | `backup` | The five current definitions, each terminated with `;`. The rollback artifact |
| `catalog-before.txt` | `backup` | The eight catalog rows before the apply |
| `receipt.txt` | `backup` | Path, byte size and SHA-256 of every file above |
| `catalog-after.txt` | `verify` | The eight rows as they are now |
| `catalog-after.expected` | the operator, from the rehearsal | The copy of `catalog-after.txt`: the eight rows the rehearsal measured after its apply, with the OIDs of the restore. The helper compares them as short rows. In rehearsal mode its role is taken by `catalog-after.txt` |
| `apply.start` | `apply` | The UTC time the write call started. `verify` reads the PostgREST log from this time |
| `apply.log`, `apply.exit` | `apply` | The output and the exit code of the apply |
| `replay.log`, `replay.exit` | `rollback-rehearsal` | The output and the exit code of the rollback replay |

No receipt means no apply. A file that no longer matches its receipt means no apply and no rollback replay.

## Rehearsal on an isolated restore

The rehearsal proves three things before production is touched: the apply works on a copy of the real database, the rollback artifact restores the baseline, and the expected catalog after the apply is known.

1. Start a temporary container from `supabase/postgres:17.6.1.138`, the image production runs, which is already on the host. Give it `--network none`, no published port, `--memory 1500m`, and a data directory under `$BACKUP_DIR`. The host has about 2.9 GB of memory available. The helper accepts the container only with that network mode and that image.
2. Restore `db.dump` into it. The roles and owners of the dump must exist. A restore that cannot reproduce them is a stop, not a reason to skip a comparison. The same holds for a restore whose catalog differs from `catalog-before.txt`, for example in the order of the ACL elements: the rehearsal refuses to apply, and nothing is edited to make it pass.
3. Run `REHEARSAL=1 DB_CONTAINER=<container> SET_DIR=<set> … apply`. Its `verify` checks that the five hashes changed and the three advisory rows did not, and writes `catalog-after.txt`.
4. Run `REHEARSAL=1 DB_CONTAINER=<container> SET_DIR=<set> … rollback-rehearsal`. Its `restored` check proves the rollback artifact.
5. Copy `catalog-after.txt` to the set as `catalog-after.expected`, and record its SHA-256 on #731. Keep both outputs as `rehearsal.log` in the set. The production `apply` refuses a copy that does not show the applied state.
6. Remove the container and its data directory. The copy holds customer data and stays on the host until then.

The production `apply` exits `2` while `catalog-after.expected` is missing. The production container in rehearsal mode is refused by every step. The container bring-up and the restore are exercised for the first time at the rehearsal. Nothing from the rehearsal reaches production except `catalog-after.expected`.

## Reading the outcome of `apply`

`apply` always runs `verify` afterwards, so the catalog is reconciled before anything is retried. A nonzero exit alone does not say whether the transaction committed. The helper therefore reads the catalog after the attempt, compares it with the catalog before and with the catalog the rehearsal recorded, and ends with one line `OUTCOME <class>: <detail>`. The operator reads that line and never the exit code alone.

| Class | How the helper recognises it | Meaning | Exit code | Action |
| --- | --- | --- | --- | --- |
| `applied` | The write call exited `0` and the catalog equals the expected catalog | Applied | `0`, when every check passed | Continue to `watch` |
| `rolled_back` | The write call exited nonzero and the catalog equals `catalog-before.txt`. The detail says whether `apply.log` names a lock timeout | The transaction rolled back. A lock timeout means that the three-second `lock_timeout` of the migration was hit | `1` | Stop and report `apply.log`. A retry needs a new Card B. After a lock timeout, find the blocking session in `pg_stat_activity` first |
| `applied_acknowledgement_lost` | The write call exited nonzero and the catalog equals the expected catalog | The commit happened and its acknowledgement was lost | `1` | Treat as applied and never run `apply` again. Continue to `watch` when every other check passed |
| `unexpected` | Anything else: the catalog equals neither, or the write call exited `0` and the catalog does not equal the expected catalog | A state nobody expected | `1` | Stop. Do not retry. The rollback decision goes to the owner |

In production mode the expected catalog is `catalog-after.expected`. In rehearsal mode it is the state `verify` accepts there: five hashes that differ from the baseline and three advisory rows that equal it. In both modes the expected catalog must show that applied state before it is trusted. A catalog read that fails after the attempt, or that does not hold eight rows, gives `unexpected`.

`apply.log` names a lock timeout with its message, `canceling statement due to lock timeout`. At its default verbosity `psql` prints the message of an error and not its SQLSTATE, here `55P03`. That was checked on production on 23 December 2026.

## Log watch and stop conditions

Run `watch 30` thirty minutes after the apply. In `creation_date` mode the admission functions take no quota lock, so a `40001` is not expected at all.

| Finding | Meaning | Action |
| --- | --- | --- |
| No `background-jobs-worker` tick in the window | The worker stopped | Stop and escalate |
| A `55P03` after the apply | A lock wait timed out at runtime | Stop and escalate |
| A `40001` after the apply | An admission lock refusal or a mode change, neither expected in this mode | Stop and escalate |
| A new claim-refusal reason | The replaced claim RPC refuses something it did not refuse before | Stop and escalate |
| The `schema cache` check failed | No `Schema cache loaded` line after `apply.start` in the ten reads of the check. A missing line is a missing proof, and not proof that no load happened | Stop and escalate |
| A `PGRST202`, `PGRST204` or `PGRST205` in the window | The schema cache lacks a function, a column or a table | Stop and escalate |
| An RPC probe answers something other than `401` with `42501` | An RPC is no longer served the way it was before the apply | Stop and escalate |
| `functions gateway` or `rest gateway` not `200` | A gateway is unavailable. This alone says nothing about the schema cache | Stop and escalate |
| A post still `pending` or `scheduled` one sweep after its time | A due post was not claimed | Stop and escalate |

Stop means: retry nothing, change nothing, and report the two windows and the catalog to the owner. A rollback is a separate owner decision. A due scheduled post must publish normally inside the window. When none is due, the report says so.

## Rolling back PR 1.1 alone

A rollback needs its own owner approval and follows the [function-restoration procedure](../superpowers/plans/2026-12-19-post-quota-races-731.md#rollout-and-rollback) of the PR 1.1 plan in full: a reviewed correction, a dependency check on the catalog, a fresh snapshot, both rules disabled in one serialized transaction, a comparison of effective privileges, and the prior release's creation-date, retry and claim tests.

1. Keep PR 1 installed. Its down script removes `claim_post_processing` and other functions the publisher needs, and is reserved for full removal under [§8](../superpowers/plans/2026-12-04-post-quota-by-publish-date.md#8-rollback).
2. `functions-before.sql` is the candidate artifact. It holds the exact definitions production had, each terminated with `;`. `CREATE OR REPLACE` restores the bodies and the volatility and keeps the owner and the ACL of the existing functions.
3. Rely on it only after `rollback-rehearsal` reproduced the baseline. The comparison is by signature and attributes, never by OID, because a restore renumbers them.
4. Rehearse on an isolated restore again before a real rollback. Then run `rollback-rehearsal` on production with `APPROVED_ROLLBACK=1`. It refuses unless the files still match the receipt and the catalog still shows the applied state, and it replays with a lock wait bounded to 3 seconds.
5. Verify the catalog, the settings and the publisher afterwards. PR 3a and PR 3b stay on HOLD.

## What was and was not exercised

On 23 December 2026, read-only, on production: the catalog and volatility rows, the settings, the disk space, both gateway probes (`200` and `200`), the three RPC probe answers of `rpc routing`, the PostgREST log (the service is `rest`, on `postgrest/postgrest:v12.2.11`; six `Schema cache loaded` loads in 72 hours; an absolute `--since` time is honoured), the production container's network mode and image, and that a 12-character ID prefix of it resolves to it while a name prefix does not, zero `PGRST` lines in 24 hours of function logs, the `system_logs` refusal query, five worker ticks in five minutes of function logs, no lock or claim pattern in sixty minutes of function logs, and the PR 1 operator verification `supabase/manual-sql/20261209124000_post_quota_verify.sql`, which passed with 8 unproven-target rows and 0 of them in the enabling scope of PR 3b.

Also checked that day, read-only, with `psql` 17.6 inside the production database container: a `-c` string of three statements prints the answer of its middle `SELECT`, and an error is printed with its message and without its SQLSTATE.

Not exercised, because the session was kept read-only: the helper itself until its first `preflight`, `backup`, `apply`, the claim call, `rollback-rehearsal`, and the bring-up and restore of the rehearsal container. They run for the first time in the rehearsal or in the approved window.
