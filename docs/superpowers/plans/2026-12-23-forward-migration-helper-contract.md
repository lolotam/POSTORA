# The forward-migration helper: contract

23 December 2026 · US3, T227 · a contract, not a procedure. It authorises no production step. It is the delta that [the re-plan of #760](2026-12-23-post-quota-lock-refusal-sqlstate-760.md#11-reconciliation-after-the-plan-challenge) asks for in R3 and R4, and it holds until the runbook of the helper replaces it.

## What it is for

One migration that replaces the bodies of functions that already exist, and does nothing else. It adds no table, column, trigger, function or grant, and changes no setting. The first user is `supabase/migrations/20261223235000_post_quota_lock_refusal_760.sql`. A migration outside this class does not use the helper.

## Read first

[The release helper of #731](../../runbooks/post-quota-pr1-1-migration.md#the-release-helper), in [its runbook](../../runbooks/post-quota-pr1-1-migration.md): the rules, the settings, the steps and their checks, the invocations, [the backup set layout](../../runbooks/post-quota-pr1-1-migration.md#backup-set-layout), [the rehearsal](../../runbooks/post-quota-pr1-1-migration.md#rehearsal-on-an-isolated-restore) and [the outcome classes of `apply`](../../runbooks/post-quota-pr1-1-migration.md#reading-the-outcome-of-apply). Every rule there holds for this helper, except where this document says otherwise. The helper is derived from [the script of #731](../../../scripts/deploy/post-quota-pr1-1-release.sh), so that the difference between the two scripts can be read in one diff. That script is not changed.

## Name and invocation

`scripts/deploy/forward-migration-release.sh <step> [minutes]`. The file is executable in the repository. The six steps are the same: `preflight`, `backup`, `apply`, `verify`, `watch` and `rollback-rehearsal`. The output lines and the exit codes are the same.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELEASE_COMMIT` | none | The commit that holds the migration and the manifest. Required by every step. After `git fetch origin main`, the commit must be an ancestor of `origin/main` in `REPO` |
| `RELEASE_MANIFEST` | none | The path of the manifest inside the repository. It must lie under `scripts/deploy/manifests/` and end in `.manifest`. Required by every step |
| `MANIFEST_SHA256` | none | The SHA-256 of the manifest that the owner card names. Required by every step. The helper hashes `git show $RELEASE_COMMIT:$RELEASE_MANIFEST` and refuses when the two differ |
| `DB_CONTAINER`, `REPO`, `BACKUP_DIR`, `SET_DIR`, `API`, `STACK`, `REHEARSAL`, `APPROVED_ROLLBACK` | as for #731 | The same meaning |

`COMMIT` and the two constants of #731, the path of the migration and its hash, do not exist here. The manifest carries them.

## The manifest

A plain text file with one `KEY=VALUE` on each line. A line that starts with `#` is a comment. A value holds letters, digits and these characters only: `_ - . / ( ) , : = | [ ]` and the space. The brackets are there for an argument type that is an array. The helper reads it line by line. It never runs it as shell and never evaluates a value.

| Key | How often | Value |
| --- | --- | --- |
| `MIGRATION` | once | The path of the migration inside the repository |
| `MIGRATION_SHA256` | once | The SHA-256 of that file at `RELEASE_COMMIT` |
| `OWNER` | once | The owner of every function, `supabase_admin` |
| `SEARCH_PATH` | once | The search path of every function, `public, pg_temp` |
| `SECURITY_DEFINER` | once | `1`. Every function keeps its security definer |
| `STATEMENTS` | once | The only statement kind the migration may hold: `CREATE OR REPLACE FUNCTION` |
| `FUNCTION` | once per function | Six fields separated by the vertical bar: the identity, `schema.name(argument types)` as PostgreSQL prints it for `regprocedure`; `change` or `keep`; the MD5 of the definition before the apply; the MD5 of the definition after the apply, the same value for `keep`; the ACL as the catalog prints it; the volatility of the function, `v` or `s`. The volatility is a field of the line and not a key of the manifest, because one migration can touch functions of different volatility: after #731 the five replaced functions are `v` and the three advisory functions are `s` |

Rules of the manifest, each one a refusal with exit `2`:

- A key that is not in the table, a key other than `FUNCTION` that appears twice, a value with a character outside the set, or an empty value.
- No `FUNCTION` line, or no line with `change`.
- Two lines with the same identity, or an identity that is not of the form `schema.name(…)` with zero or more argument types.
- A `change` line whose two hashes are equal. A hash that is not 32 hexadecimal digits.
- A `keep` line whose two hashes differ.
- A line without six fields, or a last field that is neither `v` nor `s`.

## How the catalog is read

The row is the row of #731: `name|OID|security definer|owner|search path|ACL|volatility|MD5 of the definition|number of definitions`, sorted by name, and the short row without the OID. The read returns exactly one row for each `FUNCTION` line of the manifest. Where the helper of #731 requires eight rows, this helper requires as many rows as the manifest has `FUNCTION` lines, and never zero.

## What counts as the state before, and as the state after

- **The state before.** Every row has the owner, the search path, the security definer, the volatility and the ACL of its `FUNCTION` line, one definition, and the MD5 `before` of that line.
- **The state after.** For a `change` line: the MD5 `after`, which differs from `before`, and every other field equal to the row of `catalog-before.txt`. For a `keep` line: the row equal to the row of `catalog-before.txt`.

A file that is compared with a catalog must show the state after before it is trusted: `catalog-after.expected`, and `catalog-after.txt` wherever a step compares with it. So a rolled-back apply can never read as applied.

## The class check of the migration

The migration is read from `RELEASE_COMMIT`, never from a working tree, and its SHA-256 must equal `MIGRATION_SHA256`. Then its text must hold, outside comments and outside the bodies of the functions:

- exactly as many `CREATE OR REPLACE FUNCTION` statements as there are `change` lines, and each one creates the function of one `change` line. A header is matched to a `change` line by the name of the function and by the number of its arguments, never by the text of the arguments: the migration may write a header on several lines and may name its arguments, and the types are pinned by the hash after the apply;
- no statement of another kind: nothing that begins with `CREATE` without `OR REPLACE`, `ALTER`, `DROP`, `GRANT`, `REVOKE`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE INDEX`, `CREATE TRIGGER`, `CREATE TYPE`, `CREATE EXTENSION` or `DO`;
- one `SET lock_timeout`, and one `NOTIFY pgrst, 'reload schema'` at the end.

Outside line comments (`--`) and dollar-quoted function bodies (`AS $<tag>$ ... <tag>;` or `<tag>` followed by `;`), only those allowed statement forms and PostgreSQL function attribute lines are accepted. PostgreSQL `pg_get_functiondef()` flag/cost/rows attribute clauses (`VOLATILE`/`STABLE`/`IMMUTABLE`, null handling, `LEAKPROOF`/`NOT LEAKPROOF`, `[EXTERNAL] SECURITY DEFINER`/`INVOKER`, `PARALLEL`, `COST`, `ROWS`) may appear combined on a single attribute line (such as `STABLE SECURITY DEFINER`), whereas `RETURNS <type>`, `LANGUAGE <name>`, and `SET search_path` remain strictly isolated single-clause lines. Block comments (`/*`), trailing statements on the same line (including after closing a body tag, `SET lock_timeout`, or `NOTIFY`), `DO$` without whitespace, and unclosed headers or bodies at the end of the file are refused.

The number of arguments of a header is the number of top-level commas inside its parentheses, plus one, and zero for `()`. It is counted the same way for the header and for the identity of the manifest. A header that opens a parenthesis and does not close it on the same line continues on the next lines until the depth returns to zero, and those lines are not statements.

Single-quoted literals and double-quoted identifiers inside a header (such as a quoted `DEFAULT`) are tracked while counting parentheses and commas; each quoted token must close on the same line, multi-line single-quoted literal continuations (a header line ending with `'` before trailing whitespace or a `--` comment, followed by a continuation line starting with `'`, even across blank or comment lines) are refused, `$`, `;`, `\` and standalone `:` (outside `::` casts and `:=` defaults) outside quotes in a header are refused, ambiguous escape-string prefixes (`:`, `.`, `"`, control, or non-ASCII characters immediately before `E'`/`e'`) in a header are refused, bare carriage returns (`\r` outside CRLF line endings) outside function bodies (including after a closing body tag) are refused, and an unclosed quote, header or body is refused.

These rules of 24 December 2026 replace a comparison by text. The 286 tests of the first revision passed, and the first real manifest was refused for its brackets and the first real migration for a header on several lines with argument names. [Suite T](../../runbooks/forward-migration-release.md#what-the-rehearsal-proves-and-what-it-does-not) now reads the real files of the repository.

A migration that fails the class check is refused before any write call, in every mode.

## The steps, and what changes in each

**`preflight`** — read-only, production mode only.

| Check | Expected |
| --- | --- |
| `manifest` | The three settings are present and well formed. After `git fetch origin main`, `RELEASE_COMMIT` is an ancestor of `origin/main`. The manifest read from the commit hashes to `MANIFEST_SHA256` and passes its rules |
| `file` | The migration read from the commit hashes to `MIGRATION_SHA256` |
| `statements` | The migration passes the class check |
| `disk`, `settings` | As for #731 |
| `volatility` | Each row has the volatility of its `FUNCTION` line, and `post_quota_next_local_midnight = s` |
| `catalog` | The rows show the state before |
| `functions gateway`, `rest gateway`, `rpc routing`, `rest log` | As for #731 |

The check `oids` of #731 compared the OIDs with a recorded baseline. There is none here: `backup` records them.

**`backup`** — writes only inside a new directory `$BACKUP_DIR/fwd-<UTC time>` with mode `0700`. Production mode only.

| Check | Expected |
| --- | --- |
| `manifest`, `file`, `statements`, `disk` | As in `preflight`. A failure in `file`, `statements` or `disk` stops `backup` before creating `fwd-*` or running `pg_dump` |
| `migration copy` | `migration.sql` is written from the commit and hashes to `MIGRATION_SHA256`. `manifest.txt` is written from the commit and hashes to `MANIFEST_SHA256`. A mismatch removes the file and fails |
| `dump`, `listing` | As for #731 |
| `definitions` | `functions-before.sql` holds exactly as many statements as there are `change` lines. Each starts with `CREATE OR REPLACE FUNCTION public.` for one `change` line, matched by the name and by the number of arguments as the class check matches them, because PostgreSQL prints a definition with the names of its arguments. Each opens a dollar-quoted body (`AS $<tag>$`) and closes with the matching `<tag>` followed by `;` (on the same line or the next non-blank line), with no leading SQL, non-`public.` functions, or trailing tokens |
| `catalog` | The rows are stored as `catalog-before.txt` and show the state before |
| `receipt` | The path, the byte size and the SHA-256 of every file, `manifest.txt` included |

**`apply`** — the only step that writes to the database. Production and rehearsal mode.

| Check | Expected |
| --- | --- |
| `preconditions` | `SET_DIR` holds a receipt, and every file the receipt lists has the byte size and the SHA-256 it records. `migration.sql` also hashes to `MIGRATION_SHA256` and `manifest.txt` to `MANIFEST_SHA256`. The migration passes the class check against the manifest in the set. `functions-before.sql` holds exactly the `change` statements. `catalog-before.txt` shows the state before that the manifest records, and the current catalog equals `catalog-before.txt`. The rollout and daily-cap settings equal the expected values (`creation_date`, guard off, cap off). In production mode `catalog-after.expected` exists, is readable, holds one non-empty row per `FUNCTION` line and shows the state after. In rehearsal mode it is not needed |
| `apply`, `reconcile` | As for #731 |

**`verify`** — read-only, plus the one rolled-back claim call. Production and rehearsal mode. Before operational calls, `verify` checks that `SET_DIR/manifest.txt` is readable, hashes to `MANIFEST_SHA256`, and passes the manifest rules (refusing with exit `2` when it does not). When `SET_DIR` is not a directory, no manifest is read or trusted, the set-dependent checks fail with no shell error, and the production-only checks still run (preserving #770).

| Check | Expected |
| --- | --- |
| `volatility` | Each row has the volatility of its `FUNCTION` line, and `post_quota_next_local_midnight = s` |
| `identity` | For every function the OID, the security attribute, the owner, the search path and the ACL equal `catalog-before.txt`. In rehearsal mode the OID is not compared |
| `definitions` | The rows are saved as `catalog-after.txt`, on a mismatch too, by a write whose failure fails the check and stops no later check. They show the state after. In production mode they also equal `catalog-after.expected`, which must be readable and must show the state after itself |
| `settings`, `functions gateway`, `rest gateway`, `rpc routing`, `schema cache`, `claim call`, `refusal log` | As for #731 |

**`watch <minutes>`** — read-only, production mode only. The checks of #731, with two additions: `lock errors` also fails when the window holds whole-token `POST_QUOTA_LOCK_UNAVAILABLE` or `POST_QUOTA_MODE_CHANGED` (R11), in addition to `55P03`, `40001`, and a line with whole-token `PT409` and a `POST_QUOTA_` token together. In the mode of this release no quota conflict can occur, so there must be none. A `PT409` of another family is not counted.

**`rollback-rehearsal`** — replays the rollback artifact. Production and rehearsal mode. `preconditions` also checks that `SET_DIR/manifest.txt` hashes to `MANIFEST_SHA256`, `migration.sql` hashes to `MIGRATION_SHA256`, `functions-before.sql` passes the `definitions` check, and the rollout and daily-cap settings equal the expected values (`creation_date`, guard off, cap off) before any write. `guard` and `replay` as for #731. `restored` requires the state before and unchanged settings.

## Included from its first revision

The two findings that the second review round of #774 left open are fixed here from the start: a catalog row that ends with a vertical bar is not a row of the state after ([#775](https://github.com/lolotam/POSTORA/issues/775)), and a write of `apply.exit` or of `replay.exit` that fails is reported by the helper, after which `apply` still runs `verify` and prints its `OUTCOME` line ([#776](https://github.com/lolotam/POSTORA/issues/776)).

## Where the hashes of the manifest come from

- The hash `before` of each function is the MD5 of its definition as #731 leaves it. It is read from a database that holds the chain of `main`, and `preflight` and `backup` prove it against production.
- The hash `after` is read from the same database after the migration. The rehearsal proves it against a restore of the real database: its `verify` requires the rows to show the state after, and a wrong hash in the manifest stops the rehearsal before production is touched.

## Tests and runbook

- `scripts/deploy/forward-migration-release.test.mjs`, with fake commands in the shape of the invocations, written by the independent test author and run with `node --test`. Its last suite, `T. Real shapes`, reads the manifest, the migration and a rollback artifact in the shape PostgreSQL writes, and the tests of that suite were red before the rules above were written.
- `docs/runbooks/forward-migration-release.md`, written with the helper: the order of a release, the content of the two owner cards, the rehearsal and the recovery, and the cards that the first manifest gives.
