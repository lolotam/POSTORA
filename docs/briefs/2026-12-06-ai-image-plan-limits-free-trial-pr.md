# PR body — AI image plan limits, Free lifetime trial, AtlasCloud provider, Higgsfield own-account source

**Tier: HEAVY** (migrations + entitlement), no exception. Implementers: Claude Sonnet (chunks 1-2), MiniMax `mcode` M3.1-Flash high (chunks 3-9 and fixes). Plan by Claude Fable 5.2, one debate round by Codex. Merge approved in advance by Waleed once every gate is green. Plan:
`docs/superpowers/plans/2026-12-06-ai-image-plan-limits-free-trial.md` (v2). Rulings D1–D15 live in the
session decisions log. Branch: `feat/ai-image-plan-limits-free-trial`.

## What this PR does

1. **Plan windows for AI images.** Pro 10 images/hour and 20/day, Business 20/hour and 60/day,
   enforced by one SQL admission transaction (`admit_ai_image_request`) instead of the old
   per-call checks. The limits now count admitted requests, not attempts.
2. **Free lifetime trial.** A Free account gets 3 AI images, once, for the life of the account.
   When they are spent the generator stays visible and locked, with an "Upgrade to use" CTA to
   `/pricing`. The server decides; the screen only mirrors it.
3. **AtlasCloud** joins the image providers as a selectable, admin-activated provider
   (`ATLASCLOUD_API_KEY`), with its own outcome-unknown handling: a prediction that never
   confirms stops the chain instead of moving to the next model.
4. **Higgsfield own account** becomes a first-class source. Settings holds the default
   ("Automatic", "Postora plan", "My own Higgsfield account") and the generator holds a per-call
   selector with the user's own model list. Own-account generations never touch the plan windows
   or the trial.

## Behaviour changes a reviewer must know

- **Admins are unlimited.** An admin bypasses every plan window and the trial on Postora-paid
  generation. The worker's two-running-jobs cap is unchanged.
- **D6 — no second quota on the platform Higgsfield path.** The old path charged a
  `reserve_ai_generation_quota` unit on top of the plan window. That reservation is gone, so
  there is no daily cap on platform Higgsfield spend other than the plan windows.
  `generate-video` keeps its own quota call untouched.
- **`past_due` counts as paid for images.** The subscription is picked exactly like
  `effective_user_quotas` (migration `20260823140100`): the winning row is chosen first
  (`active` or `past_due`, then `current_period_end DESC`, then `created_at DESC`, then `id DESC`)
  and classified second, so an older Pro row can never outvote a newer Free row. Captions and
  hashtags still use the old rule — closed in issue #698.
- **Legacy routing survives on purpose.** A caller that sends no `source` keeps today's routing:
  the admin model chain, and a Higgsfield model in that chain uses the user's own connection when
  one exists. The server never reads the saved Settings row, so a saved "own account" cannot
  break the canvas nodes, the YouTube thumbnails, n8n or MCP. Only the ImageGenerator sends an
  explicit source.
- **The Free trial resets on delete-and-re-register**, and a downgraded user gets the 3 images
  once. This is the accepted cost of a lifetime counter.
- **Atlas is unverified against a live key** — the model ids, the missing size field and the probe
  endpoint were written from the documented API, not from a live call. Closed in issue #700.

## Deploy (plan section 10) — each step verified before the next

1. Snapshot the database and keep the receipt. Pre-check: at least one of `default_ai_model_image`,
   its two fallbacks, or `gemini/gemini-2.5-flash-image` resolves to an active model on an active
   provider. Without that, D3 stops every Postora image after the deploy.
2. Migrations, in this order:
   A (`20261206160000`, plan limits and the Free trial), B (`20261206160100`, the AtlasCloud
   provider), C (`20261206160200`, the source settings), D (`20261206160300`, the admission
   job-delete and the own-account refund) and E (`20261206160400`, the own-account request
   de-duplication). A, B, C and D are safe with the old functions: no admissions exist yet, so
   the trigger is a no-op and `enqueue_ai_image_job` is unchanged for untagged params. E adds a
   nullable column and an index, and nothing calls its function until the new handler is live.
3. `ai-image-worker` — source-aware, writes `failure_class`; untagged jobs behave exactly as
   before. Wait at least 150 s (`workerLifetimeMs`) and confirm no job is still `running` under an
   old claim.
4. `higgsfield-oauth`, `ai-config`, `ai-provider-health`.
5. `generate-image` — only now can tagged jobs exist.
6. Frontend.

Edge functions this branch touches: `generate-image`, `ai-image-worker`, `higgsfield-oauth`, and
the shared modules `_shared/higgsfieldImageModels.ts` / `_shared/higgsfield-oauth.ts` /
`_shared/aiProviderTest.ts` / `_shared/aiImageIo.ts` (the shared change is why `ai-provider-health`
is redeployed too). Self-hosted stack: copy the files into the functions volume, verify the
SHA256 hashes, then `docker compose up -d --no-deps functions` — `docs/runbooks/deploy-edge-function.md`.

Rollback, reverse order: frontend → `generate-image` → wait until no `queued`/`running` image job
has `params.image_source` → `ai-image-worker` and the others → migrations E, D, C, B, A — E and D
before A, and A last, after the old handler is live, because the new handler needs its RPCs.
Rolling back A drops the Free trial counter: back `ai_image_trial_usage` up first, or drop only
its functions and triggers and keep the table (see the rollback header of A).

## Gates run

- `npx tsc -b --noEmit`
- `npx vitest run` on the touched frontend suites (limits, trial, source, connection card)
- `npx eslint` on every changed file
- `npm run check:i18n` — the `accounts`, `billing` and `postmedia` namespaces are green; the other
  namespaces carry pre-existing debt that this PR does not touch
- `deno check` and `deno test` for `generate-image`, `ai-image-worker`, `ai-generation-status`,
  `_shared/higgsfieldImageModels` and `_shared/aiProviderTest`
- SQL suites `ai_image_admission`, `ai_image_admission_concurrency`, `ai_image_source_settings`,
  `ai_image_byo_request_dedup`:
  run locally on 2026-12-06 against the real harness (`scripts/db-harness.sh` on
  `supabase/postgres:17.6.1.158`): the baseline restored, all 224 migrations newer than it applied
  cleanly — migrations A, B and C included — and the three AI image suites each printed
  `ALL CHECKS PASSED`. That run then stopped at `meta_owned_analytics_cron.sql`, an unrelated suite
  that requires the container flag `-c cron.launch_active_jobs=off` (see `supabase/tests/README.md`,
  "Running locally"), which the local container did not set. CI's `Postgres baseline plus delta` job
  runs the same harness with that flag set.

## Follow-up issues (not in this PR)

- #697 — D4: atomic BYO reservation shared by image and video, sync and async
- #698 — captions and hashtags: `past_due` and the canonical subscription ordering
- #699 — `PlanComparison` full translation
- #700 — Atlas: edit the models once the input-image field is confirmed

🤖 Generated with [Claude Code](https://claude.com/claude-code)
