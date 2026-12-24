# Forward migration release: the helper and the order of a release

24 December 2026 · US3, T226 · a procedure for the owner and the manager. Nothing here applies a migration by itself: every production step waits for its owner card.

## What the helper is for

`scripts/deploy/forward-migration-release.sh` applies one reviewed forward migration to production, or rehearses it on an isolated restore of the production dump. A forward migration, here, replaces the bodies of functions that already exist and does nothing else. The first one is `supabase/migrations/20261223235000_post_quota_lock_refusal_760.sql`. A migration outside that class does not use the helper.

## Read first

- [The contract of the helper](../superpowers/plans/2026-12-23-forward-migration-helper-contract.md): the settings, the manifest, the steps and what each check expects.
- [The release helper of #731](post-quota-pr1-1-migration.md): the rules this helper inherits, unchanged. Its [backup set layout](post-quota-pr1-1-migration.md#backup-set-layout), its [rehearsal on an isolated restore](post-quota-pr1-1-migration.md#rehearsal-on-an-isolated-restore), [the four outcome classes of `apply`](post-quota-pr1-1-migration.md#reading-the-outcome-of-apply) and its [log watch and stop conditions](post-quota-pr1-1-migration.md#log-watch-and-stop-conditions) hold here as they are written there. The set of this helper is named `fwd-<UTC time>` and holds one file more, `manifest.txt`.
- [The plan of #760](../superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md#9-rollout-and-recovery), which this page follows and does not replace.

## Order of a release

1. **Merged.** The migration, its manifest, the helper and this runbook are on `main`. A merge applies nothing.
2. **On the host.** The helper is read from the fetched commit with `git show` into `/root/postora-tools/`, with mode `0700`, and its SHA-256 is compared with the one on the card before it is run by path. It is never run from a working tree.
3. **`preflight`.** Read-only, on production. Every check answers `PASS`. The check `catalog` proves here that production holds the eight functions with the hashes the manifest names as the state before. For the first manifest that state is the catalog after the apply of #731, so `preflight` fails `catalog` while #731 is not applied.
4. **Owner card C, the preparation.** It names the commit, the path of the manifest and the SHA-256 of the manifest, of the migration and of the helper, the answers of `preflight`, and the host impact: the disk of the backup set and the memory of the rehearsal container. It asks for the approval of two things: the backup set, and the rehearsal on an isolated restore. No host write happens before it.
5. **On approval of card C.** Wait for a quiet host: at least 3 GB of memory available and a load under 4. Run `backup`. Then run the rehearsal as the runbook of #731 describes it, with the commands of this page: a temporary container from `supabase/postgres:17.6.1.138`, `--network none`, no published port, a restore of the dump, `apply` and `rollback-rehearsal` there. Record the result on the issue. Remove the container and its data directory: the copy holds customer data and stays on the host until then.
6. **Owner card D, the apply.** It names the same commit and hashes, the backup set, the result of the rehearsal, the SHA-256 of `catalog-after.expected`, the window of the apply and the recovery path. It covers one apply that starts within 24 hours while the catalog still matches.
7. **On approval of card D.** Run `apply` and read its one `OUTCOME` line. `verify` runs inside it. Then run `watch 30`. Record both on the issue.

A retry of `apply` needs a new card D, with the log and the exit of the attempt before it. The rehearsal flag alone relaxes no check on production.

## Commands

`<release>` stands for the three settings of the card: `RELEASE_COMMIT`, `RELEASE_MANIFEST` and `MANIFEST_SHA256`. On the host the helper is `/root/postora-tools/forward-migration-release.sh`.

| Step | Command | Mode |
| --- | --- | --- |
| Survey | `<release> /root/postora-tools/forward-migration-release.sh preflight` | production only |
| Backup | `<release> /root/postora-tools/forward-migration-release.sh backup` | production only |
| Rehearse the apply | `<release> REHEARSAL=1 DB_CONTAINER=<isolated restore> SET_DIR=<set> /root/postora-tools/forward-migration-release.sh apply` | rehearsal |
| Rehearse the rollback | `<release> REHEARSAL=1 DB_CONTAINER=<isolated restore> SET_DIR=<set> /root/postora-tools/forward-migration-release.sh rollback-rehearsal` | rehearsal |
| Apply | `<release> SET_DIR=<set> /root/postora-tools/forward-migration-release.sh apply` | production, after card D |
| Verify again | `<release> SET_DIR=<set> /root/postora-tools/forward-migration-release.sh verify` (add `REHEARSAL=1 DB_CONTAINER=<isolated restore>` in rehearsal mode) | both |
| Watch | `<release> /root/postora-tools/forward-migration-release.sh watch 30` | production only |

The backup set is `/root/postora-backups/fwd-<UTC time>`. Before the production `apply`, `catalog-after.txt` of the rehearsal is copied into the set as `catalog-after.expected`, and its SHA-256 goes on card D.

## What the rehearsal proves, and what it does not

Four things, as for #731 and one more. The apply works on a copy of the real database. The rollback artifact restores the state before. The catalog after the apply is known. The real database produces the `after` hash of every `change` line of the manifest, so a manifest whose hashes do not match what the real database produces stops the rehearsal before production is touched. And the definitions before the apply, read from the real database, are the two functions the manifest names.

The rehearsal does not prove what a caller receives. That is the transport proof of CI, [below](#the-transport-proof), and the probes of `verify` after the production apply.

## Recovery

First reconcile the catalog. A confirmed rollback of the apply needs no replay. If the apply holds, prefer a reviewed forward correction. To restore the state before, the owner approves it separately.

The rollback artifact is `functions-before.sql`: the definitions of the `change` functions as they were before the apply, each ended with `;`. In production mode run `rollback-rehearsal` with `APPROVED_ROLLBACK=1`: its `restored` check requires the state before afterwards. The replay replaces the bodies and nothing else. A new body changes no signature, so PostgREST needs no schema reload for it. The migration of #760 asks for one anyway, and the replay asks for none.

For #760 the replay brings back the refusals under `40001`, which PostgREST 12.2.11 does not return. That is the state production is in today, with the mode `creation_date` and both switches off. Keep them off after a replay: neither #759 nor a switch to reservation mode may follow until a verified fix is applied again.

## The first release: the migration of #760

- It follows the apply of #731. Its manifest names the state before as the catalog after #731.
- It precedes #759, PR 3a and every switch to reservation mode. [The plan](../superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md#2-root-cause-with-evidence) says why: in reservation mode a refused admission raised with `40001` loops inside PostgREST 12.2.11, and the transport proof of CI reproduces it.
- The migration changes two function bodies and nothing else. The other six functions of the manifest must not change. [The plan asks for a comparison of the two bodies](../superpowers/plans/2026-12-23-post-quota-lock-refusal-sqlstate-760.md#11-reconciliation-after-the-plan-challenge), and the description of the pull request that adds the migration records it: three `USING ERRCODE = 'PT409';` lines and three corrected comments.
- The Edge half of #760 is merged and deployed only after the apply is verified, on the branch of PR #777. Until then the mode is still `creation_date` with both switches off, so no admission can refuse for the quota.
- The commit, the SHA-256 of the manifest and the SHA-256 of the helper are read on the host at the release and are on card C. The SHA-256 of the migration is the key `MIGRATION_SHA256` of the manifest.

## The transport proof

`.github/workflows/post-quota-transport-proof.yml` runs `scripts/test-post-quota-lock-refusal.mjs` in CI against `postgrest/postgrest:v12.2.11` on a disposable database. It holds the quota row of a user, sends three requests that need that row, and counts the transactions of each request with a sequence that a pre-request function advances. The result it expects is derived from the catalog of the two admission functions, so the same proof runs on a chain without the migration and on a chain with it.

| Chain | Result | What the requests did |
| --- | --- | --- |
| Without the migration | `PROOF RESULT retry retry` | Each request began a second transaction while the holder still held the row and did not answer. In the first runs of the proof, before it drained the connections of an abandoned request, the retried transaction committed after the caller gave up and the holder ended |
| With the migration | `PROOF RESULT conflict conflict` | Each request answered `409` with the code `PT409` in one transaction, before the holder ended. Nothing changed after the release |

The proof is green on `main` for the first row once #779 merges. The second row must be green on the chain that holds the migration, which the same workflow gives on the pull request that adds it. The proof runs on a disposable database in CI and says nothing about the gateways of production: the `rest gateway`, `rpc routing` and `schema cache` checks of the helper read those.

## What was and was not exercised

- The tests of the helper, `scripts/deploy/forward-migration-release.test.mjs`, run with fake commands in the shapes the helper calls them. Its last suite reads the real manifest, the real migration and a rollback artifact in the shape PostgreSQL writes. Those tests were red on the first revision of the helper, which passed its other 286 tests: the first real manifest was refused for its brackets and the first real migration for a header on several lines.
- The transport proof ran in CI in both modes, with the receipts on #779, #781 and #782.
- The first run of the helper against a real database is the rehearsal of card C. The container bring-up and the restore are exercised for the first time there, as for #731.
- No step of this helper has run on production.
