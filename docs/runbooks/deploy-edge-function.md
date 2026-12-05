# Deploy Edge Function to Self-Hosted Supabase

Dokploy auto-redeploys the **frontend** (`postora` app) on every push. It does **not** touch the edge-functions volume of the self-hosted Supabase stack as part of that build.

**Since 2026-09-09, a merge to `main` deploys the functions on its own** — see [Automatic deploy](#automatic-deploy-dokploy-schedule) below. Reach for the manual steps in this runbook when you need to deploy a **branch before it merges**, when the schedule is **disabled or has parked a failed commit**, or when you are deploying a **server-only hotfix** that is deliberately not in git.

Run on the Contabo VPS (`86.48.2.205`) via `ssh-contabo-mcp` or a normal SSH session.

---

## Automatic deploy (Dokploy Schedule)

A Dokploy Schedule named **`Edge Functions Sync (POSTORA)`** runs every two minutes and deploys
`origin/main` with no further action. It is a `dokploy-server` schedule, so it executes **inside the
Dokploy container**, where `/etc/dokploy` is visible but `/root` is not. Its whole body is one line:

```bash
bash /etc/dokploy/postora-edge-deploy.sh
```

The script is versioned in this repo at [`scripts/deploy/postora-edge-deploy.sh`](../../scripts/deploy/postora-edge-deploy.sh).
It reads its own clone at `/etc/dokploy/postora-runtime` (deploy key `/etc/dokploy/ssh/postora_edge_deploy`),
mirrors `git archive origin/main` into `$VOL`, restarts `functions`, restarts
`ai-knowledge-excel-worker` when `_shared/` changed, health-checks `get-public-config`, and then
sends an `OPTIONS` to **each changed function** to prove it boots. That last step matters because a
function whose module fails to load answers 5xx only on its own path, while `get-public-config` keeps
returning 200 — which is how `generate-caption` stayed broken for ten weeks. A run that fails either
check **rolls the volume back to the previous commit** and exits non-zero so Dokploy flags it red.

**A failed commit is parked, not retried.** The script writes the bad SHA to
`/etc/dokploy/postora-edge-deploy.failed` and every later tick skips it, so a bad merge cannot become
a restart loop. Delete that file to let it try again:

```bash
cat /etc/dokploy/postora-edge-deploy.failed   # which commit is parked
rm /etc/dokploy/postora-edge-deploy.failed    # allow the next tick to retry
```

### Pause it before any server-only hotfix

The reconciler compares the volume against `origin/main` on **every** tick, not only when a new
commit lands. Anything you write straight into `$VOL` that is not in git — the classic
server-only hotfix — is overwritten or deleted within two minutes. Park the schedule first **under
the scheduler's own `/tmp/postora-deploy.lock` inside the Dokploy container** (the same filesystem
and lock `scripts/deploy/postora-edge-deploy.sh` uses), using the same ownership-stamp and inode
protocol as [`instagram-capability-backfill.md`](instagram-capability-backfill.md):

```bash
# Run inside the Dokploy container so /tmp/postora-deploy.lock matches the scheduler's lock.
exec 200>/tmp/postora-deploy.lock
flock -w 180 200 || { echo "ERROR: could not acquire /tmp/postora-deploy.lock; DO NOT PROCEED" >&2; exit 1; }
if [ -L /etc/dokploy/postora-edge-deploy.paused ]; then
  echo "ERROR: symlink exists at /etc/dokploy/postora-edge-deploy.paused (dangling or redirected symlink); stop and investigate; DO NOT PROCEED" >&2
  flock -u 200
  exit 1
elif [ -f /etc/dokploy/postora-edge-deploy.paused ]; then
  echo "EXISTING PAUSE MARKER: coordinate handoff or wait for current owner; DO NOT overwrite or delete" >&2
  cat /etc/dokploy/postora-edge-deploy.paused >&2 || true
  flock -u 200
  exit 2
elif [ -e /etc/dokploy/postora-edge-deploy.paused ]; then
  echo "ERROR: non-regular path exists at /etc/dokploy/postora-edge-deploy.paused (scheduler checks -f); stop and investigate; DO NOT PROCEED" >&2
  flock -u 200
  exit 1
fi
MARKER_STAMP="owner=hotfix window=<incident-or-ticket-id> created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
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

Record the printed `stamp` and `inode`. **Reject symlinks (`-L`) first under `/tmp/postora-deploy.lock`**:
a dangling symlink fails both `-f` and `-e` (and a symlink to a regular file passes `-f`), so checking
`-L` before `-f` and `-e` prevents writing through a symlink. **If a regular-file marker (`-f`) already
exists**, do **not** `touch`, overwrite, or delete it: exit and coordinate with its current owner — either
wait until that owner finishes and removes their marker (then re-acquire your own marker under
`/tmp/postora-deploy.lock`), or obtain that owner's explicit agreement to hold their marker in place
through your hotfix window (leaving removal to that owner). If `-e` exists without `-f` (for example a
directory or non-regular file), `postora-edge-deploy.sh` (`[ -f "$PAUSE_MARKER" ]`) does **not** treat
it as paused — fail and stop to investigate.

Once your fix is merged and you are ready to resume (and **only** if you created the marker):

```bash
exec 200>/tmp/postora-deploy.lock
flock -w 180 200 || { echo "ERROR: could not acquire /tmp/postora-deploy.lock; DO NOT PROCEED" >&2; exit 1; }
if [ -L /etc/dokploy/postora-edge-deploy.paused ] \
   || [ ! -f /etc/dokploy/postora-edge-deploy.paused ] \
   || ! CURRENT_STAMP="$(cat /etc/dokploy/postora-edge-deploy.paused)" \
   || ! CURRENT_INODE="$(stat -c '%i' /etc/dokploy/postora-edge-deploy.paused)" \
   || [ "$CURRENT_STAMP" != "$MARKER_STAMP" ] \
   || [ "$CURRENT_INODE" != "$MARKER_INODE" ]; then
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

**Removing the pause reverts the hotfix.** A pause buys time to land the same fix in git, it does
not preserve anything. Leave the marker in place until the fix is merged, and say so in the incident
notes, because a paused schedule silently stops deploying everyone else's merges too.

Read a run's output in Dokploy under Schedules, or on disk:

```bash
ls -t /etc/dokploy/schedules/*/*.log | head -3
```

**Migrations are not covered, and the schedule will not wait for one.** A merge carrying both a
migration and a function that needs the new schema deploys the function within two minutes, against
the old database. Nothing detects this: the function boots fine and only fails when it touches the
missing column, so the health check and the boot probes both pass.

**Apply the migration before you merge the function**, not after. That ordering is the only thing
standing between a schema change and a live failure window, and it is the same rule the manual path
always had — see the Task Execution Workflow in [`CLAUDE.md`](../../CLAUDE.md). If a migration cannot
be applied ahead of the merge, pause the schedule (below) until it has been.

`/root/postora-runtime` is a **separate** checkout kept for the manual sections below. The schedule
never touches it, so it will fall behind `main`. That is harmless: every path here reads
`git archive`/`git show` from a fetched `origin/main`, never from a working tree.

It is also routinely **dirty** — past deploys have left files staged but uncommitted. Do not
`git reset --hard` to "clean" it. You never need to, because `git show <ref>:<path>` ignores the
working tree entirely, and this box has previously carried a `refresh-tokens` auth path that
existed nowhere in the repo. If you must reset it, prove first that nothing is server-only:

```bash
git fetch origin main -q
git status --porcelain                  # what is staged or modified
git fsck --lost-found | grep dangling   # unreachable objects = genuinely unique content
git log --oneline --all --find-object=<blob>   # which commit a suspicious blob came from
```

Zero dangling blobs means every byte there is reachable from committed history, i.e. someone
ran `git add` during an old deploy and the "local changes" are just older committed states.

---

## Paths (constant)

```bash
VOL=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions
STACK=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code
```

`/root/postora-runtime` is a checkout of `git@github.com:lolotam/POSTORA.git` that can fetch
again as of 2026-08-22: it uses the dedicated **read-only** deploy key
`~/.ssh/postora_edge_deploy_ed25519` (GitHub deploy key "postora-edge-deploy-ro", registered on
the repo), wired in via `git config core.sshCommand`. It cannot push. This makes the preferred
deploy a fetch + copy on the server — see Section 0 — rather than an rsync from a workstation.
(`/root/postora` in earlier versions of this runbook never existed; before 2026-08-22 the
earlier key `postora_runtime_deploy_ed25519` was never registered, which is why fetch failed.)

`$VOL/main/index.ts` is the edge-runtime router. It is server-only: the sync excludes `main`,
and it is not in git. It sets each worker's `memoryLimitMb` (150) and `workerTimeoutMs`, which
is **150 s** since 2026-10-30 (Supabase's default; it was 60 s). A worker serves several
requests within that one lifetime. `process-post` budgets its waits against it
(`WORKER_LIFETIME_MS` in `process-post/deferredPublish.ts`), so change both together. Back up
the file before editing it (a copy is in `/root/backups/`), then run
`docker compose restart functions` from `$STACK`.

---

## 0. Preferred: deploy straight from git (no workstation upload)

```bash
FN=verify-reset-otp          # or several, space-separated
REF=origin/main              # or origin/<branch> to deploy a PR before merging
VOL=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions
STACK=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code

cd /root/postora-runtime
git fetch origin "+refs/heads/${REF#origin/}:refs/remotes/$REF"
for f in $FN; do
  git show "$REF:supabase/functions/$f/index.ts" > "$VOL/$f/index.ts"
done
# shared modules, if the change touched supabase/functions/_shared/*:
# git show "$REF:supabase/functions/_shared/foo.ts" > "$VOL/_shared/foo.ts"

# Verify: the two hashes on each line must match.
for f in $FN; do
  echo "$f git=$(git show "$REF:supabase/functions/$f/index.ts" | sha256sum | cut -d' ' -f1) vol=$(sha256sum "$VOL/$f/index.ts" | cut -d' ' -f1)"
done
cd "$STACK" && docker compose restart functions
```

Files written with `git show` are always LF, so the hashes compare directly with no CRLF
normalisation. (Do not use `"$VOL"/{$FN}/index.ts` — bash brace expansion happens before
variable expansion, so it produces literal `{` paths.)

### Auditing existing drift

That LF guarantee holds only for files this runbook wrote. Earlier deploys copied straight
from a Windows checkout, so a large share of the volume still carries CRLF. **Strip CR from
both sides when comparing**, or a survey reports near-total drift that is purely line endings:

```bash
diff <(tr -d '\r' < "$VOL/_shared/$f") <(tr -d '\r' < "supabase/functions/_shared/$f")
```

A drifted file is not automatically stale. Classify each one before copying anything:

| Class | Meaning | Action |
|---|---|---|
| A — volume behind | git holds the newer, reviewed version | copy git → volume |
| B — volume ahead | a hotfix applied straight to the volume, never committed | **port to git first**, then deploy |
| C — volume missing | file exists in git only | copy git → volume |

Class B is the one that bites: `_shared/cron-auth.ts` carried a `verifyCronOrAdmin` export for
weeks that git did not have, and `cleanup-media/index.ts` imported it. Deploying git over it
would have removed an export a live function imports, which takes the whole `functions` service
into a boot crash-loop — not just that one endpoint. Before copying any `_shared` module, check
who imports what you are about to remove:

```bash
grep -rl "<symbol>" --include=*.ts "$VOL"
```

---

## 1. One-function deploy (common case)

Just changed `supabase/functions/linkedin-oauth/index.ts`? Copy it up from your workstation:

```bash
FN=linkedin-oauth

# From your local repo checkout
rsync -av --delete "supabase/functions/$FN/" "root@86.48.2.205:/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions/$FN/"
```

Then on the server:

```bash
FN=linkedin-oauth
VOL=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions
STACK=/etc/dokploy/compose/postorasupabase-supabase-j8axyh/code

sha256sum "$VOL/$FN/index.ts"

# Reload the function code (see "Why restart, not up -d" below)
cd "$STACK" && docker compose restart functions

# Confirm the runtime came back and the function answers
docker compose logs --tail=40 functions | tail -20
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS "https://api.postora.cloud/functions/v1/$FN"
```

Compare that hash against the local file. On Windows the local copy usually has CRLF line
endings, which changes the hash even when the content is identical — normalise before comparing:

```bash
tr -d '\r' < "supabase/functions/$FN/index.ts" | sha256sum
```

If the hashes still differ, the copy didn't land — re-run the rsync.

### Why restart, not `up -d`

`docker compose up -d --no-deps functions` prints `Container ... Running` and does nothing when
the compose config is unchanged — the container keeps serving the old code, so the deploy looks
successful and isn't. The function sources are a bind mount, so `docker compose restart functions`
is what actually reloads them. Restarting only this service leaves auth, db and storage untouched.

Env-var changes are the exception: `restart` reuses the existing container and its old
environment, so after editing `$STACK/.env` use
`docker compose up -d --force-recreate --no-deps functions`.

### The spreadsheet worker is a second service

`ai-knowledge-excel-worker` runs as its own long-lived container
(`postorasupabase-supabase-j8axyh-supabase-ai-knowledge-excel-worker`) as well as being reachable
over HTTP through `functions`. It loads its code — and its `_shared` imports — once at boot, so
`restart functions` leaves the standalone poller running the previous version. Restart both
whenever the worker or a module it imports changes:

```bash
cd "$STACK" && docker compose restart functions ai-knowledge-excel-worker
```

---

## 2. All-functions deploy (refactor touched many)

```bash
# From your local repo checkout
rsync -av "supabase/functions/" "root@86.48.2.205:/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions/"
```

```bash
cd "$STACK" && docker compose restart functions
docker compose logs --tail=120 functions
```

Add `--delete` to the rsync to remove functions in the volume that no longer exist in the repo.
Leave it off to keep orphaned functions in place.

---

## 3. Smoke tests

Public health (no auth needed):

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.postora.cloud/functions/v1/get-public-config
# expect 200
```

OAuth `authorize` (replace `<FN>` with `linkedin-oauth`, `tiktok-oauth`, etc.) — should be reachable, not 404:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS https://api.postora.cloud/functions/v1/<FN>
# expect 200 (CORS preflight)
```

UI check for OAuth fixes: open `https://postora.cloud/profiles`, click **Connect <Provider>**. Expected: immediate redirect to the provider's authorization URL (e.g. `https://www.linkedin.com/oauth/v2/authorization?...`). If it bounces back with a toast, tail logs:

```bash
cd "$STACK" && docker compose logs -f functions | grep -i <FN>
```

---

## 4. Rollback

Roll back from your local checkout, then re-deploy with Section 1:

```bash
FN=linkedin-oauth
git log --oneline supabase/functions/$FN/        # find the prior good SHA
git checkout <prev-sha> -- supabase/functions/$FN/
rsync -av --delete "supabase/functions/$FN/" "root@86.48.2.205:/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions/$FN/"
```

```bash
cd "$STACK" && docker compose restart functions
```

After verifying the rollback works, restore your checkout with
`git checkout HEAD -- supabase/functions/$FN/` so later edits aren't based on stale code.

---

## 5. Env sanity (only if logs show `X not configured`)

Do **not** echo secret values. Confirm the var exists in the stack `.env`:

```bash
grep -E '^<VAR_NAME>=' "$STACK/.env" >/dev/null && echo present || echo MISSING
```

If missing, add it to `$STACK/.env`, then follow `docs/EDGE_RUNTIME_ENV_RUNBOOK.md`. The
`functions` service uses `env_file: [./.env]`, and a plain `restart` reuses the container's
existing environment, so the container has to be recreated:

```bash
cd "$STACK" && docker compose up -d --force-recreate --no-deps functions
```

Then re-run the server env checker (copy `scripts/check-edge-env-server.sh` up from your
checkout first — the server has no current copy of the repo):

```bash
COMPOSE_DIR="$STACK" bash /tmp/check-edge-env-server.sh
```

---

## 6. Signal in Lovable chat

Whenever Lovable edits anything under `supabase/functions/`, the final report ends with:

```
Manual deploy required:
  FN=<function-name>
  See: docs/runbooks/deploy-edge-function.md
Final status: completed_requires_manual_redeploy
```

That's your trigger to run Section 1 with the named `FN`.

---

## Why the manual path still exists

- Dokploy's `postora` app only rebuilds the frontend container; the Supabase stack (`postorasupabase-supabase-j8axyh`) is a separate Dokploy stack and its `functions` volume is not in the frontend build context. Nothing in the frontend deploy can reach it, which is why the schedule above exists as a separate job.
- Restarting only the `functions` container (not the whole stack) avoids any auth/db/storage downtime. Both the schedule and these steps do that.
- Lovable's sandbox has no SSH access to Contabo.
- The schedule only ever deploys `origin/main`. Deploying a branch before merge, or a server-only hotfix that is deliberately absent from git, still has to be done by hand.

### Why not GitHub Actions

There used to be a `deploy-edge-functions.yml` workflow doing the same sync over SSH. It was removed
in PR #168 along with the rest of the workflows: Actions billing blocks every job on this repo, so
both `Deploy Supabase Edge Functions` and `Tests` failed within about five seconds of starting,
having run no steps (`gh run list` still shows them for 2026-09-09). The schedule replaces it and
depends on nothing outside the VPS.
