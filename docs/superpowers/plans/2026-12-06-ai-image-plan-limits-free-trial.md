# AI image plan limits, Free lifetime trial, AtlasCloud provider, Higgsfield own-account source — implementation plan (v2)

Date: 2026-12-06. Tier: HEAVY (migrations + entitlement). Branch `feat/ai-image-plan-limits-free-trial`.
v2 = v1 after one Codex debate round. Rulings D1–D15 are in the session decisions log; every ACCEPT is
implemented below and marked `[Dn]`. D4 is deferred to a follow-up issue (section 12).

## 0. Owner decisions (fixed)

- Pro 10/hour, 20/day. Business 20/hour, 60/day.
- Free: 3 AI images per account, lifetime; then the generator stays visible, locked, with an
  "Upgrade to use" CTA to `/pricing`. Enforced server-side.
- AtlasCloud becomes a selectable image provider (key: env `ATLASCLOUD_API_KEY`).
- Higgsfield own account works on every plan, never counts against plan windows or the trial;
  default in Settings plus per-generation selector; Postora source = admin-activated models only,
  own source = any Higgsfield image model.
- `feature_ai_image` untouched. No landing-page files. Credits out of scope. Admins bypass all
  subscription limits (CLAUDE.md "Admin User").

## 1. Vocabulary

- **source**: what the request body says. `"platform"` (Postora subscription), `"byo"` (own Higgsfield
  account), or absent = **legacy** routing: today's behaviour — admin chain, and a Higgsfield model
  in that chain uses the user's own connection when one exists. `[D5][D12]`
- **access mode** (from SQL): `admin` | `paid` | `trial`.
- **admission**: the one SQL transaction that decides and records whether a Postora-paid generation
  may start.

The server reads the source from the request body only. The saved Settings default is a UI
preference: `ImageGenerator` reads it and sends an explicit `source`. Canvas nodes, YouTube
thumbnails, n8n-api and MCP send nothing and therefore keep legacy routing whatever is saved. `[D12]`

| source | plan windows + trial | Higgsfield credential | models |
|---|---|---|---|
| `platform` | admission RPC | platform, forced | admin-active chain |
| absent (legacy) | admission RPC | own if connected, else platform (as today) | admin-active chain |
| `byo` | skipped | own, required | one requested Higgsfield image model |

## 2. Rulings that needed a correction on the code facts

- **D5 vs D12.** D5 says "saved choice wins"; D12 says callers that send no source keep legacy
  routing. Both hold only if the server never reads the saved row (otherwise a saved `byo` breaks
  `CaptionNode.tsx:116`, `MediaNode.tsx:160`, `useYouTubeThumbnails.tsx:120` and
  `n8n-api/serviceProxy.ts:588`, none of which send a usable model). So: saved choice wins **inside
  ImageGenerator**; the server trusts only `body.source`. This also removes Codex's "settings read
  error before billing" case from the server; in the UI a failed settings read disables Generate.
- **D3.** Only the hardcoded floor is unconditional (`runImageGeneration.ts:162`). The requested model
  already requires an active provider (`modelChoice.ts:4`) and the three admin settings go through
  `lookupModelByProviderAndId` (`runImageGeneration.ts:83–87`, active model and provider). The fix is
  one line plus the typed empty-chain error. Deploy risk: if production has been living on the
  hardcoded floor, images stop after deploy — hence the pre-deploy check in section 10.
- **D8.** `ai_payload_missing` is written with no regard to dispatch
  (`20261107120000_ai_image_jobs_worker.sql:65–71`), so no error-code list is safe on its own. The
  predicate below keys on `dispatched_at` plus an explicit worker marker instead of codes.
- **D13.** No non-billable Atlas endpoint is confirmed by the docs read on 2026-12-06. The plan names a
  candidate probe; the implementer must confirm it against the docs and, if none exists, ship the
  provider with "Test" reporting `unsupported` rather than a billable call.
- **D2.** The migration forces `is_active = true` once; the admin page (`AdminRateLimits.tsx`) can
  still switch a tier row off afterwards, which keeps its existing meaning (no windows for that
  plan). It never disables the lifetime trial.

## 3. Migration A — `supabase/migrations/20261206120000_ai_image_plan_limits_free_trial.sql`

Idempotent, no `BEGIN/COMMIT` (the suite applies it twice). All functions `SECURITY DEFINER`,
`SET search_path = public, pg_temp`. Rollback notes in the header.

```sql
-- 1. Limits, correct whatever is live, and enforced again if someone switched them off. [D2]
INSERT INTO public.tier_rate_limits (plan_slug, endpoint, max_requests_per_hour, max_requests_per_day, is_active)
VALUES ('free','generate-image',3,6,true), ('pro','generate-image',10,20,true), ('business','generate-image',20,60,true)
ON CONFLICT (plan_slug, endpoint) DO UPDATE SET max_requests_per_hour = EXCLUDED.max_requests_per_hour,
  max_requests_per_day = EXCLUDED.max_requests_per_day, is_active = true, updated_at = now();

-- 2. Lifetime counter (no client grants; RLS on).
CREATE TABLE IF NOT EXISTS public.ai_image_trial_usage (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  images_used integer NOT NULL DEFAULT 0 CHECK (images_used >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

-- 3. Admission ledger: the original charge lives here, not in mutable job params. [D8][D9]
CREATE TABLE IF NOT EXISTS public.ai_image_admissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 8 AND 100),
  access_mode text NOT NULL CHECK (access_mode IN ('admin','paid','trial')),
  plan_slug text NOT NULL,
  trial_charged boolean NOT NULL DEFAULT false,
  job_id uuid REFERENCES public.ai_generation_jobs(id) ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled','refunded')),
  created_at timestamptz NOT NULL DEFAULT now(), settled_at timestamptz,
  UNIQUE (user_id, request_id));
CREATE INDEX IF NOT EXISTS ai_image_admissions_job_idx ON public.ai_image_admissions (job_id) WHERE job_id IS NOT NULL;
-- both tables: ENABLE RLS; REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT ALL TO service_role.
```

Functions:

```sql
ai_image_trial_limit() RETURNS integer IMMUTABLE              -- 3

-- Canonical plan, same rule as effective_user_quotas (20260823140100:44-49). [D14]
ai_image_access(p_user_id uuid) RETURNS TABLE (mode text, plan_slug text, trial_limit int, trial_used int, trial_remaining int)
  -- admin: EXISTS user_roles(role='admin')                                   -> ('admin','admin',...)
  -- plan row: SELECT sp.slug FROM user_subscriptions us JOIN subscription_plans sp ON sp.id = us.plan_id
  --   WHERE us.user_id = p_user_id AND us.status IN ('active','past_due')
  --   ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC LIMIT 1
  --   -> the winning row is chosen first, its slug classified second:
  --   slug IN ('pro','business') -> 'paid'; anything else or no row -> ('trial','free',...)

-- Windows for one user; used by admission and by the UI wrapper so they cannot disagree.
ai_image_window_state(p_user_id uuid, p_rate_plan text)
  RETURNS TABLE (enforced boolean, limit_hour int, limit_day int, used_hour int, used_day int,
                 block_reason text, retry_after_seconds int)
  -- limits: user_rate_limits row for 'generate-image' not expired (same hourly/daily conversion as
  --   handler.ts:93-97) -> else tier_rate_limits(p_rate_plan,'generate-image') -> else literals
  --   free 3/6, pro 10/20, business 20/60. enforced = false only when the tier row is_active = false.
  -- used_*: count(api_logs) WHERE user_id AND endpoint='generate-image' AND created_at >= now()-1h / 24h
  -- block_reason: 'hourly' when used_hour >= limit_hour, else 'daily' when used_day >= limit_day
  -- retry_after_seconds: ceil(epoch(oldest created_at in the blocking window + its interval - now())), min 1 [D15]

get_my_ai_image_access() RETURNS TABLE (mode, plan_slug, trial_limit, trial_used, trial_remaining,
  limit_hour, limit_day, used_hour, used_day, block_reason, retry_after_seconds)
  -- ai_image_access(auth.uid()) joined to ai_image_window_state; admin -> window columns NULL;
  -- auth.uid() IS NULL -> empty set. GRANT EXECUTE TO authenticated only.
```

The admission RPC `[D2][D7][D9]`:

```sql
CREATE OR REPLACE FUNCTION public.admit_ai_image_request(
  p_user_id uuid, p_request_id text, p_async boolean,
  p_model_id text, p_params jsonb, p_references jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; w record; adm public.ai_image_admissions; v_rate_plan text; v_job uuid; v_used int;
BEGIN
  IF p_user_id IS NULL OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 8 AND 100
     OR (p_async AND (p_params IS NULL OR jsonb_typeof(p_params) <> 'object')) THEN
    RAISE EXCEPTION 'admit_ai_image_request: bad arguments' USING ERRCODE = '22023';
  END IF;
  -- One admission at a time per user: count, log, trial and enqueue see a stable picture.
  PERFORM pg_advisory_xact_lock(hashtextextended('ai_image_admission:' || p_user_id::text, 0));

  SELECT * INTO adm FROM public.ai_image_admissions WHERE user_id = p_user_id AND request_id = p_request_id;
  IF FOUND THEN                                           -- retry of an admitted request: charge nothing
    RETURN jsonb_build_object('outcome','replayed','admission_id',adm.id,'job_id',adm.job_id,
                              'access_mode',adm.access_mode,'state',adm.state);
  END IF;

  SELECT * INTO STRICT a FROM public.ai_image_access(p_user_id);
  IF a.mode = 'trial' AND a.trial_remaining <= 0 THEN
    RETURN jsonb_build_object('outcome','trial_exhausted','trial_limit',a.trial_limit,'trial_used',a.trial_used);
  END IF;

  IF a.mode <> 'admin' THEN                               -- admins: no windows, no trial [D7]
    v_rate_plan := CASE WHEN a.mode = 'trial' THEN 'free' ELSE a.plan_slug END;
    SELECT * INTO STRICT w FROM public.ai_image_window_state(p_user_id, v_rate_plan);
    IF w.enforced AND w.block_reason IS NOT NULL THEN
      RETURN jsonb_build_object('outcome','rate_limited','block_reason',w.block_reason,
        'limit_hour',w.limit_hour,'limit_day',w.limit_day,
        'remaining_hour',GREATEST(0,w.limit_hour-w.used_hour),'remaining_day',GREATEST(0,w.limit_day-w.used_day),
        'retry_after_seconds',w.retry_after_seconds);
    END IF;
  END IF;

  INSERT INTO public.api_logs (user_id, endpoint, method, status_code, ip_address)
  VALUES (p_user_id, 'generate-image', 'POST', 200, '0.0.0.0');

  IF a.mode = 'trial' THEN
    INSERT INTO public.ai_image_trial_usage AS t (user_id, images_used) VALUES (p_user_id, 1)
    ON CONFLICT (user_id) DO UPDATE SET images_used = t.images_used + 1, updated_at = now()
      WHERE t.images_used < public.ai_image_trial_limit()
    RETURNING t.images_used INTO v_used;
    IF v_used IS NULL THEN RAISE EXCEPTION 'admit_ai_image_request: trial changed under lock'; END IF;
  END IF;

  IF p_async THEN
    v_job := public.enqueue_ai_image_job(p_user_id, p_model_id, p_params, p_references);  -- UUID kept [D9]
  END IF;

  INSERT INTO public.ai_image_admissions (user_id, request_id, access_mode, plan_slug, trial_charged, job_id)
  VALUES (p_user_id, p_request_id, a.mode, a.plan_slug, a.mode = 'trial', v_job) RETURNING * INTO adm;

  RETURN jsonb_build_object('outcome','admitted','admission_id',adm.id,'job_id',v_job,
    'access_mode',a.mode,'plan_slug',a.plan_slug,
    'limit_hour',w.limit_hour,'limit_day',w.limit_day,          -- NULL for admins
    'remaining_hour',GREATEST(0,w.limit_hour-w.used_hour-1),'remaining_day',GREATEST(0,w.limit_day-w.used_day-1),
    'trial', CASE WHEN a.mode='trial' THEN jsonb_build_object('limit',a.trial_limit,'used',v_used,
                                                              'remaining',a.trial_limit-v_used) END);
END $$;
-- No EXCEPTION block: any error aborts the whole transaction (nothing logged, charged or queued) and
-- reaches the handler as an RPC error -> fail closed. (`w` is unassigned for admins: initialise it
-- to a NULL row before use so the final jsonb_build_object does not raise.)
```

Settlement and refund `[D8]`:

```sql
settle_ai_image_admission(p_admission_id uuid, p_refund boolean) RETURNS boolean
  -- UPDATE ai_image_admissions SET state = CASE WHEN p_refund AND trial_charged THEN 'refunded' ELSE 'settled' END,
  --   settled_at = now() WHERE id = p_admission_id AND state = 'reserved' RETURNING user_id, state;
  -- not found -> false (already settled: exactly once). state = 'refunded' ->
  --   UPDATE ai_image_trial_usage SET images_used = images_used - 1 WHERE user_id = ... AND images_used > 0.

settle_ai_image_admission_on_job_end() RETURNS trigger   -- AFTER UPDATE ON public.ai_generation_jobs FOR EACH ROW
  WHEN (OLD.status IN ('queued','running') AND NEW.status IN ('succeeded','failed','timeout')
        AND NEW.modality = 'image')
  -- adm := the 'reserved' admission with job_id = NEW.id; none -> return.
  -- refund := NEW.status <> 'succeeded'
  --           AND (NEW.dispatched_at IS NULL                                    -- nothing billable ever started
  --                OR COALESCE(NEW.params->>'failure_class','') = 'definite');  -- worker says so
  -- PERFORM settle_ai_image_admission(adm.id, refund);
```

Resulting table: `ai_queue_timeout`, `ai_attempts_exhausted`, undispatched `ai_payload_missing`,
worker `refused` → refund. `ai_interrupted`, dispatched `ai_payload_missing`, `ai_outcome_unknown`,
a dispatched failure with no marker (old worker, or a throw) → no refund. COALESCE makes a missing
marker "no". The `state = 'reserved'` guard makes a second completion a no-op.

Also in Migration A: grants (`REVOKE ALL ... FROM PUBLIC, anon, authenticated`; `service_role` gets
`ai_image_access`, `ai_image_window_state`, `admit_ai_image_request`, `settle_ai_image_admission`;
`authenticated` gets only `get_my_ai_image_access`); a pg_cron purge of settled/refunded admissions
older than 30 days (guarded by the pg_cron check used in `20261107120000`); plan feature text
(pro/business `AI Image Generation (10/hour, 20/day)` / `(20/hour, 60/day)`, free
`3 Free AI Images (one-time trial)`, idempotent jsonb rewrite; first check how `features` strings
are rendered and translated, and add Arabic keys if they are keyed on the English string).

Rollback: drop trigger, functions, both tables, the cron job; restore the three `tier_rate_limits`
rows and `subscription_plans.features` from the snapshot. Only after the old `generate-image` is back.

## 4. Migration B — `20261206120100_atlascloud_image_provider.sql`

Provider row `('atlascloud','AtlasCloud','https://api.atlascloud.ai/api/v1','ATLASCLOUD_API_KEY','atlascloud',false,true)`
with `ON CONFLICT (provider_code) DO UPDATE`; five `ai_models` rows (`capabilities ARRAY['image']`,
`ON CONFLICT (provider_id, model_id, auth_method) DO NOTHING`): `google/nano-banana-2/text-to-image`,
`google/nano-banana-pro/text-to-image`, `openai/gpt-image-2/text-to-image`,
`bytedance/seedream-v5.0-pro/text-to-image`, `black-forest-labs/flux-2-pro/text-to-image`.
No key in the migration; `default_ai_model_image` unchanged. Rollback: delete models, then provider.

## 5. Migration C — `20261206120200_ai_image_source_settings.sql`

```sql
-- UI preference only; the server never reads it. Owner-only RLS. [D5]
CREATE TABLE IF NOT EXISTS public.ai_image_user_settings (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  image_source text NOT NULL CHECK (image_source IN ('platform','byo')),
  byo_model_id text CHECK (byo_model_id IS NULL OR length(byo_model_id) <= 200),
  updated_at timestamptz NOT NULL DEFAULT now());
-- RLS on; GRANT SELECT, INSERT, UPDATE, DELETE TO authenticated; four policies, each auth.uid() = user_id
-- (USING and WITH CHECK). No row = the user has not chosen (legacy).

-- Per-user cache of the connected account's image models; service role only. [D11]
CREATE TABLE IF NOT EXISTS public.higgsfield_user_model_cache (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  models jsonb NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now());
-- RLS on, REVOKE ALL from clients.

-- CREATE OR REPLACE enqueue_ai_image_job, same signature and grants: only change is
--   credential_source = CASE WHEN p_params->>'image_source' = 'byo' THEN 'byo' ELSE 'platform' END
-- so checkByoGenerationLimits (higgsfield-rate-limit.ts:25-36) sees a queued own-account job.
```
Rollback: restore the `enqueue_ai_image_job` body from `20261107120000`, drop both tables.
`src/integrations/supabase/types.ts` gains all new tables and functions from A and C.

## 6. Edge functions

### 6.1 `generate-image/runImageGeneration.ts` and `ai-image-worker`

- `ImageJobInput` gains `source?: "platform" | "byo"`, `byoLimitsChecked?: boolean`,
  `byoModel?: { modelId: string; metadata: unknown }`.
- **Active models only `[D3]`:** `resolveModelChain` step 5 becomes
  `push(await lookupModelByProviderAndId(admin, 'gemini', 'gemini-2.5-flash-image', 'hardcoded'))`.
  Empty chain → `{ kind: "refused", status: 503, errorCode: "ai_no_active_image_model" }` (extend
  the union's `status` and `errorCode`). Nothing was dispatched, so the trigger refunds.
- **No second quota `[D6]`:** remove `reserveQuota`/`releaseQuota` from `ImageRunDeps` and the
  `cred.source === "platform"` block (`:567–572`, `:585`); `recordHiggsfieldSuccess` drops
  `reserved`. `generate-video/index.ts` keeps its own `reserve_ai_generation_quota` call untouched.
- **Credential by source:** `resolveHiggsfieldCredential(admin, userId, opts?: { require?: "platform" | "byo" })`
  in `_shared/higgsfield-oauth.ts`; no option = today's behaviour (video and legacy).
  `platform` → `require: "platform"` (a connected user's own account is not touched).
  `byo` → `require: "byo"`; anything else comes back → `refused`, `errorCode: "ai_byo_not_connected"`.
- **`byo` chain:** exactly `[byoModel]` built as a Higgsfield `ResolvedModel` (`source: 'requested'`),
  no other provider ever tried; `generateWithHiggsfield` uses `byoModel.metadata` when the model has
  no `ai_models` row (`:655` reads the catalogue today); in-run `checkByoLimits` skipped when
  `byoLimitsChecked`. Legacy + own credential keeps the in-run check as today.
- **Outcome unknown stops the chain `[D10]`:** the generic branch catch (`:611–613`) returns
  `{ kind: "outcome_unknown", usedModel: m, credentialSource: "platform" }` when the error is a
  `ProviderOutcomeUnknownError`, instead of recording and moving on.
- `ai-image-worker/worker.ts`: `completionFor` adds `failure_class: "definite"` to `params` for
  `refused` and `failed` only (not `threw`, not `outcome_unknown`); the input literal (`:98–102`)
  passes `source` from `job.params.image_source` (absent = legacy), `byoLimitsChecked: true` and
  `byoModel` for own-account jobs (model metadata re-read through `_shared/higgsfieldImageModels.ts`).
  **Untagged jobs behave exactly as before** `[D1]`.

### 6.2 AtlasCloud branch (`runImageGeneration.ts`, `_shared`)

- `PROVIDER_MIN_MS.atlascloud = 30_000`; branch for `api_type === "atlascloud"`:
  references → `throw new Error("cannot take a reference image")`; `assertTimeLeft`; one
  `submitAtlasJob({ body: { model, prompt, aspect_ratio?, output_format: "png",
  enable_sync_mode: false, enable_base64_output: false } })`, never retried.
- Submit result: `timeout` → `ProviderOutcomeUnknownError` (may have been accepted);
  `provider_rejected` / `rate_limited` / `failed` / `unreachable` / `bad_response` → ordinary error
  (definite, chain continues) with text `describeImageFailure` maps to the credits / rate-limit codes
  (extend `imageFailure.ts` if needed).
- After an accepted prediction: `pollAtlasJob` until the budget deadline minus a download reserve.
  Still pending, or `bad_response` (completed without output) → `ProviderOutcomeUnknownError`; the
  prediction id goes to the log (`event: atlas_outcome_unknown`, `prediction_id`, `user_id`).
  `failed` → ordinary error. `[D10]`
- Output: `fetchImage` in `_shared/aiImageIo.ts` gets an optional `redirect?: RequestRedirect`
  (default unchanged for existing callers); Atlas passes `"error"` `[D13]`, with the size cap, and
  returns a `data:` URL. If the download itself fails, return the validated https URL (the image
  exists and was billed; the browser can still load it) — never a refundable failure.
- `atlasAspectRatio(ui)`: pass the ten supported ratios, omit otherwise.
- **One key policy `[D13]`:** for `atlascloud`, `getApiKey` delegates to
  `resolveProviderKey(admin, "atlascloud")` (`_shared/providerKeys.ts:15`), the resolver the admin
  test and health check already use, so test, health and dispatch read the same key.
- **Probe `[D13]`:** `_shared/aiProviderTest.ts` gets kind `"atlascloud"` (`providerTestKind`
  currently falls through to `"openai"` at `:41`). Candidate: authenticated `GET
  /api/v1/model/prediction/<zero uuid>` — 401/403 = bad key, 404 = key accepted. Confirm against the
  Atlas docs before use; if no non-billable call exists, the kind answers `unsupported` and health
  skips it. Consumers: `ai-config/handler.ts`, `ai-provider-health/deps.ts`. Verify `sync-models`
  leaves the seeded rows alone for a provider with no listing.

### 6.3 Own-account model list `[D11]` — new `_shared/higgsfieldImageModels.ts`

```ts
export interface HiggsfieldImageModel { id: string; name: string; aspectRatios: string[]; metadata: Record<string, unknown> }
export async function listOwnHiggsfieldImageModels(admin, userId, cred, opts?: { maxAgeMs?: number }): Promise<HiggsfieldImageModel[]>
export async function findOwnHiggsfieldImageModel(admin, userId, cred, modelId): Promise<HiggsfieldImageModel | null>
```
1. `higgsfield_user_model_cache` row younger than 1 h → use it.
2. Else live: `HiggsfieldMcpClient.fromCredential(cred, admin)` → `models_explore { action: "list",
   type: "image", limit: 100 }`, 15 s deadline; if the tool accepts a cursor/offset, page until a
   short page, at most 5 pages (check the tool schema; `syncCatalog.ts:46` asks for 100 only). Keep
   the metadata keys `syncCatalog.ts` keeps. Upsert the cache.
3. Live call fails → stale cache if any → else the shared catalogue (`ai_models`, provider
   `higgsfield`, `auth_method = 'api_key'`, `'image' = ANY(capabilities)`, ignoring `is_active`).
4. Listing and validation both call this module, so they cannot drift.

`higgsfield-oauth/index.ts`: new user-scope action `list_image_models` → 409 `ai_byo_not_connected`
without a live connection, else `{ models: [{ id, name, aspect_ratios }] }`.

### 6.4 `generate-image/handler.ts` (new pure `imageAccess.ts`, `imageSource.ts`)

Schema adds `source: z.enum(["platform","byo"]).optional()` and
`request_id: z.string().min(8).max(100).optional()` (server generates a UUID when absent — no dedupe).

Order: CORS → auth → **body validation** → branch.

**`source === "byo"`** (no admission, no `api_logs` row):
1. `resolveHiggsfieldCredential(admin, user.id, { require: "byo" })` fails → 409 `ai_byo_not_connected`.
2. `body.model` missing → 400 `ai_model_required`; `findOwnHiggsfieldImageModel` null → 400
   `ai_model_not_available`.
3. `checkByoGenerationLimits` → 429 `ai_rate_limited` (D4: still non-atomic, follow-up).
4. Async: `enqueue_ai_image_job` with `p_params.image_source = "byo"`. Sync: `runImageGeneration`
   with `source: "byo"`. `system_logs` info row with `source: "byo"`.

Invariant: plan limits are skipped only on the branch that can spend nothing but the user's own
Higgsfield token. A client claiming `byo` without a live connection gets 409; a connected one gets a
job that cannot reach a platform key (6.1).

**`platform` or absent:**
1. `admin.rpc("admit_ai_image_request", { p_user_id, p_request_id, p_async, p_model_id, p_params,
   p_references })`; `p_params.image_source = "platform"` only when the body said so.
2. RPC error or unparseable result → **503** `{ success:false, error_code:"ai_admission_unavailable" }`;
   nothing runs. `[D2]`
3. `trial_exhausted` → **403** `{ success:false, error_code:"ai_image_trial_exhausted", message,
   upgrade_url:"/pricing", trial:{limit,used,remaining:0} }`.
4. `rate_limited` → **429** `{ error:"Rate limit exceeded", error_code:"ai_rate_limited",
   block_reason, retry_after_seconds, remainingHour, remainingDay }` + today's headers, `Retry-After`
   = the real value `[D15]`. Never carries the upgrade CTA.
5. `replayed` → async: 202 with the stored `jobId` and `replayed:true`; sync: 409
   `ai_duplicate_request`.
6. `admitted` → async: kick worker, 202 `{ success, jobId, status:"queued", trial? }`. Sync: run with
   `onDispatch: async () => (dispatched = true)`; afterwards
   `settle_ai_image_admission(admission_id, refundsTrial(kind, dispatched))` in `finally`; a settle
   failure is logged (`event: ai_image_admission_settle_failed`), never surfaced.

`imageAccess.ts`: `parseAdmission(json)` (discriminated union, null = fail closed),
`refundsTrial(kind, dispatched)` = `kind !== "succeeded" && (!dispatched || kind === "refused" || kind === "failed")`,
response builders. `imageSource.ts`: `routeFor(bodySource)`.
Deleted from the handler: `checkAIAccess`, `getUserPlan`, `getTierRateLimitConfig`, `checkRateLimit`,
`logApiRequest` (all now inside the RPC). Logs print `mode`, `plan`, `outcome`, never whole rows.
Align the stale `generate-image` fallback in `n8n-api/rateLimitConfig.ts` if one exists.

## 7. Frontend

- `src/lib/aiImageErrors.ts`: `readAiImageInvokeError(error)` → `{ status, code, message, body }`
  from `FunctionsHttpError.context` (a `Response`; the `context.body` string check in
  `ImageGenerator.tsx:293` never matches).
- `src/hooks/useAiImageAccess.ts`: `get_my_ai_image_access` → `{ mode, trial, window, isTrialLocked,
  retryAt, refresh }`. RPC error → nothing locked (server decides).
- `src/hooks/useAiImageSource.ts`: own `ai_image_user_settings` row + connection status →
  `{ connected, saved, save, loadError }`.
- `ImageGenerator.tsx`:
  - image limits come from `useAiImageAccess`, not `useAIRateLimit` (which stays for captions and
    hashtags); `mode === "admin"` → no limit display, no counter, no lock `[D7]`;
  - trial: "{{remaining}} of {{limit}} free images left"; lifetime exhausted → form visible, inputs
    and Generate disabled, "Upgrade to use" → `/pricing`; when a Higgsfield account is connected the
    selector stays usable, otherwise a secondary line links to Settings;
  - a window block (hourly **or** daily) shows "Try again at {{time}}" from `retry_after_seconds`
    and no upgrade CTA `[D15]`;
  - `request_id`: `crypto.randomUUID()` per attempt; kept and resent when the call ended without an
    HTTP response (network error/timeout), replaced after any response or when the form changes `[D9]`;
  - source selector, rendered only when connected: saved row → that value; no row → "Automatic —
    Higgsfield models use your account" and no `source` is sent `[D5]`. Choosing a value saves it.
    Not connected → no selector, nothing sent. `loadError` → Generate disabled with a retry;
  - `byo`: model `<Select>` from `list_image_models`, remembered in `byo_model_id`; sends `source`
    and `model`; no trial or plan display;
  - `ai_byo_not_connected` → toast with a Settings link; the selector is not changed silently;
  - `refresh()` after every finished generation.
- `HiggsfieldConnectionCard.tsx`: "Default image source" radio when connected; disconnect deletes
  the saved row.
- Other interactive callers `[D12]` — `CaptionNode.tsx`, `MediaNode.tsx`, `useYouTubeThumbnails.tsx`,
  `supabaseYouTubeThumbnailAiGateway.ts`: no request change; on error use `readAiImageInvokeError`
  and for `ai_image_trial_exhausted` show the message with an upgrade action to `/pricing`.
- `PlanComparison.tsx`: AI image row through `useTranslation("billing")`; free cell
  "3 free images (one-time)".
- i18n: only `src/i18n/locales/ar/` exists (English = inline defaults). New keys in
  `ar/postmedia.json`, `ar/billing.json`, and the namespace the Higgsfield card uses.

## 8. Tests

**SQL — `supabase/tests/ai_image_admission.sql`** (register in the harness list):
migration twice; limits upserted over other values and over `is_active = false`; `ai_image_access`
for admin, active pro, past_due business, cancelled, none, two overlapping subscriptions (later
`current_period_end` wins), tie on period end (created_at, then id); admission: admitted / windows
at 10/20 and 20/60 / free 3/6 / trial 4th → `trial_exhausted` with no `api_logs` row / admin 100
calls all admitted with no trial row / `user_rate_limits` override honoured / inactive tier row →
no windows but trial still enforced; replay returns the same job and adds no `api_logs`, trial or
job row; enqueue failure (bad params) rolls back log, trial and admission; `retry_after_seconds`
matches the oldest row in the window; settle exactly once; trigger: refund for undispatched
`failed`/`timeout`, for dispatched `failed` with `failure_class = definite`; no refund for
`ai_interrupted`, dispatched orphan `ai_payload_missing`, `ai_outcome_unknown`, dispatched failure
with no marker, `succeeded`, video rows, jobs without an admission; second completion no-op; grants:
`authenticated` cannot read either table or run the service functions; `get_my_ai_image_access`
returns only the caller.

**Concurrency — `supabase/tests/ai_image_admission_concurrency.sh`** run by `scripts/db-harness.sh`
(parallel `psql` sessions against the harness database; a single-transaction suite cannot prove
locking):
(a) session 1 holds the user's advisory lock in an open transaction, session 2's admission blocks
(`pg_stat_activity.wait_event_type = 'Lock'`) and, after commit, sees session 1's row;
(b) 30 parallel admissions for one Pro user with distinct request ids → exactly 10 `admitted`,
20 `rate_limited`, 10 `api_logs` rows; same at Business for the 20/hour cap;
(c) 10 parallel admissions for a Free user → exactly 3 `admitted`, `images_used = 3`;
(d) 10 parallel admissions with the **same** request id → 1 `admitted`, 9 `replayed`, one job;
(e) two users in parallel do not block each other.

**SQL — `supabase/tests/ai_image_source_settings.sql`:** owner insert/select/update/delete; user B
cannot select, insert-as, update or delete A's row; `anon` nothing; CHECK rejects other values;
model cache unreadable by clients; `enqueue_ai_image_job` writes `byo` only for
`image_source = 'byo'`; an own-account job never creates an admission or touches the trial.

**Deno:**
- `imageAccess.test.ts`, `imageSource.test.ts`: parse, fail-closed on malformed JSON, `refundsTrial`
  truth table, routing.
- `handler.test.ts`: each admission outcome → status/body above; RPC error → 503 and no fetch;
  sync trial success settles without refund, sync provider failure refunds, sync outcome-unknown
  does not; Free + `byo` + connected → 202 with no admission RPC and no `api_logs` insert; `byo`
  without a connection → 409, nothing enqueued; `byo` unknown model → 400; `byo` over cap → 429;
  absent source → admission called without `image_source`; `platform` → tagged `platform`.
- `runImageGeneration.test.ts`: hardcoded floor skipped when inactive, empty chain →
  `ai_no_active_image_model`; no `reserve_ai_generation_quota` call on the platform Higgsfield path
  (Business image 21 and a user without a `user_quotas` row both proceed); `platform` requests
  `require: "platform"` while connected; legacy keeps own credential; `byo` single model, no second
  provider, platform credential → `ai_byo_not_connected`; Atlas: success, references refused with no
  fetch, 402 on submit → definite and exactly one submit, submit timeout → outcome_unknown and the
  chain stops, pending at deadline → outcome_unknown and the next model is **not** called, redirect
  on output not followed, download failure returns the https URL.
- `higgsfieldImageModels.test.ts`: fresh cache hit makes no call; stale → live with the user's
  token; paging; live failure → stale cache → catalogue; validation uses the same list.
- `ai-image-worker/worker.test.ts`: `failure_class` only for refused/failed; `source`,
  `byoLimitsChecked`, `byoModel` reach the run input; untagged job input unchanged.
- `_shared/aiProviderTest` test: `atlascloud` kind, never the OpenAI probe.
- `generate-video`: existing tests stay green (quota path untouched).

**Vitest:** `ImageGenerator` — trial counter; lifetime lock with upgrade link; hourly and daily block
show the retry time and no upgrade CTA; admin sees no limits; 403 body switches to locked; same
`request_id` resent after a network error, new one after a response; selector hidden when not
connected, "Automatic" sends no source, saved value sends it, `byo` hides trial UI and lists models;
settings load error disables Generate. `useAiImageAccess`, `useAiImageSource`, `aiImageErrors`,
`HiggsfieldConnectionCard` (save default, delete on disconnect), `PlanComparison`, and one test per
other caller for the trial-exhausted toast.

Gates: `npm run lint`, `npm run typecheck`, `npm run test`, `npm run build`, Deno suites (add new
files to the explicit lists in `.github/workflows/ci.yml`), DB harness + concurrency script.

## 9. Risks

- **Advisory lock held across enqueue:** one user's admissions serialise; cross-user unaffected (test e).
- **Sync path:** an isolate crash between admission and settle leaves the trial unit charged
  (conservative). The UI path is async.
- **`api_logs` windows count attempts, not images** (D15), by design.
- **Admins are unlimited on Postora-paid generation**; the worker's two-running-jobs cap remains.
- **D6 removes the only daily cap on platform Higgsfield spend other than the plan windows.**
- **Legacy routing persists** for connected users who never choose, and for all non-ImageGenerator
  callers: there a Free connected user still passes the trial even though their own account pays for
  Higgsfield models. Accepted under D5/D12; the selector is the way out.
- **Trial resets** on delete-and-re-register; a downgraded user gets the 3 images once.
- **Atlas** ids, missing size field and the probe endpoint are unverified against a live key.
- **Purge** removes old admissions, so a replay after 30 days is a new request.

## 10. Deploy and rollback `[D1]`

Deploy, in this order, each step verified before the next:
1. Snapshot the database (keep the receipt). Pre-check: at least one of `default_ai_model_image`,
   its two fallbacks, or `gemini/gemini-2.5-flash-image` resolves to an active model on an active
   provider — otherwise fix admin config first (D3 would stop all Postora images).
2. Migrations A, B, C. Safe with the old functions: no admissions exist, so the trigger is a no-op;
   `enqueue_ai_image_job` is unchanged for untagged params. (The new Pro/Business numbers start
   applying to the old handler at once.)
3. `ai-image-worker` (source-aware, writes `failure_class`, untagged jobs unchanged). Wait at least
   150 s (`workerLifetimeMs`) and confirm no job is still `running` under an old claim.
4. `higgsfield-oauth`, `ai-config`, `ai-provider-health`.
5. `generate-image` — only now can tagged jobs exist.
6. Frontend.

Rollback, reverse order: frontend → `generate-image` → wait until no `queued`/`running` image job
has `params.image_source` → `ai-image-worker` and the others → migrations C, B, A (A last, after the
old handler is live, because the new handler needs its RPCs).

## 11. Implementation chunks (one implementer pass each)

1. **Migration A + suites.** `20261206120000_...sql`, `supabase/tests/ai_image_admission.sql`,
   `ai_image_admission_concurrency.sh`, harness registration, `types.ts`.
2. **Migration C + suite.** `20261206120200_...sql`, `supabase/tests/ai_image_source_settings.sql`, `types.ts`.
3. **Generation core + worker.** `runImageGeneration.ts` (D3, D6, source/credential, byo chain,
   outcome-unknown stop), `_shared/higgsfield-oauth.ts` (`require`), `ai-image-worker/worker.ts`;
   their tests; `generate-video` tests green.
4. **AtlasCloud.** Migration B, Atlas branch, `aiImageIo.ts` redirect option, `imageFailure.ts`,
   `aiProviderTest.ts` probe, key policy; tests.
5. **Own-account model list.** `_shared/higgsfieldImageModels.ts`, `higgsfield-oauth/index.ts`
   action, worker `byoModel` wiring; tests.
6. **Handler.** `imageAccess.ts`, `imageSource.ts`, `handler.ts` rewrite, `n8n-api/rateLimitConfig.ts`
   alignment; handler tests. Needs 1, 3, 5.
7. **Frontend — limits and trial.** `aiImageErrors.ts`, `useAiImageAccess.ts`, `ImageGenerator.tsx`
   (limits, lock, retry time, request_id), the four other callers, `PlanComparison.tsx`, i18n; tests.
8. **Frontend — source.** `useAiImageSource.ts`, `HiggsfieldConnectionCard.tsx`, selector and model
   picker in `ImageGenerator.tsx`, i18n; tests. Needs 5, 7.
9. **Close-out.** CI lists, PR body (tier, behaviour changes: admin unlimited, D6, past_due for
   images, Atlas unverified items), follow-up issues, deploy per section 10.

## 12. Follow-up issues (not in this PR)

- **D4:** atomic BYO reservation shared by image and video, sync and async (`higgsfield-rate-limit.ts:25`,
  `generate-video/index.ts:110`).
- Captions and hashtags: `past_due` and the canonical subscription ordering (`useAIRateLimit.tsx:111`,
  `generate-caption/handler.ts:704`, `generate-hashtags/handler.ts:64`).
- `PlanComparison` full translation; Atlas edit models once the input-image field is confirmed.

## 13. Open questions

None blocking.
