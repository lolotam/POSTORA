# AI Health Catalogue Fenced RPC Rollout (Issue #646 / PR #662)

## Rollout Order & Skew Behavior

1. **Snapshot & Apply Migration First (`supabase/migrations/20261205120000_write_ai_health_catalog_fence.sql`):**
   - Take a database snapshot before applying the migration.
   - The migration creates **`public.write_ai_health_catalog_fenced(uuid, jsonb, text, timestamptz)`** returning `jsonb`, revokes `PUBLIC`/`anon`/`authenticated`, grants `EXECUTE` only to `service_role`, and ends with `NOTIFY pgrst, 'reload schema';` inside a single transaction.
   - **Legacy RPC preserved:** `public.write_ai_health_catalog(uuid, jsonb, text, timestamptz)` (`RETURNS void`) is intentionally left untouched.
   - **During the deploy window (typically minutes):** already-deployed Edge Functions (`ai-provider-health`, `ai-config`, `higgsfield-oauth`) continue calling `write_ai_health_catalog` without interruption until the Edge Function deploy lands right after the migration.
   - **Reverse skew safety:** new Edge Function code calls `write_ai_health_catalog_fenced` exclusively, so against an unmigrated database PostgREST returns function-not-found (`PGRST202`) **before any database write occurs** (never writing unfenced via the old void RPC). Introducing a new function name also avoids stale PostgREST schema-cache `void` signature issues.

2. **Deploy Edge Functions Right After Migration:**
   - Merge PR #662 (or deploy `_shared/modelCatalogSyncRun.ts`, `ai-provider-health`, `ai-config`, `higgsfield-oauth` per [`deploy-edge-function.md`](deploy-edge-function.md)).
   - Once the Edge Functions sync completes, all callers exclusively use `write_ai_health_catalog_fenced` with mandatory per-row fence control keys (`expected_new` or `expected_is_active` + `expected_updated_at`).

3. **Follow-up Cleanup (Drop Legacy `write_ai_health_catalog`):**
   - After confirming all production Edge Function containers are running the new code and no caller invokes `public.write_ai_health_catalog`, drop the old `public.write_ai_health_catalog(uuid, jsonb, text, timestamptz)` function in a later follow-up PR (tracked via the follow-up GitHub issue).
