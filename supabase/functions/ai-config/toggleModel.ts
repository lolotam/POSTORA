import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const MAX_TOGGLE_CAS_ATTEMPTS = 3;

interface AiModelRowSnapshot {
  id?: unknown;
  is_active?: unknown;
  metadata?: unknown;
  updated_at?: unknown;
}

function clearSyncDeactivated(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {};
  }
  const { sync_deactivated: _cleared, ...rest } = metadata as Record<string, unknown>;
  return rest;
}

/**
 * Toggles an `ai_models` row's active state while clearing `metadata.sync_deactivated`
 * atomically under optimistic concurrency control so manually managed rows are never
 * re-treated as sync-deactivated by later catalogue syncs or health probes.
 */
export async function toggleAiModel(
  supabase: SupabaseClient,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const input = (body && typeof body === "object" ? body : {}) as { model_id?: unknown; is_active?: unknown };
  const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
  if (!modelId || typeof input.is_active !== "boolean") {
    return Response.json({ error: "model_id and boolean is_active required" }, { status: 400 });
  }
  const isActive = input.is_active;

  for (let attempt = 0; attempt < MAX_TOGGLE_CAS_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const readQuery = supabase
      .from("ai_models")
      .select("id, is_active, metadata, updated_at")
      .eq("id", modelId);
    const { data: current, error: readError } = await (
      signal && "abortSignal" in readQuery ? readQuery.abortSignal(signal) : readQuery
    ).maybeSingle();
    if (readError) throw new Error("Model toggle read failed");
    if (!current) {
      return Response.json({ error: "Model not found" }, { status: 404 });
    }

    const row = current as AiModelRowSnapshot;
    const nextMetadata = clearSyncDeactivated(row.metadata);
    let updateQuery = supabase
      .from("ai_models")
      .update({
        is_active: isActive,
        metadata: nextMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq("id", modelId);
    if (typeof row.is_active === "boolean") {
      updateQuery = updateQuery.eq("is_active", row.is_active);
    }
    if (typeof row.updated_at === "string" && row.updated_at.length > 0) {
      updateQuery = updateQuery.eq("updated_at", row.updated_at);
    }
    const boundedUpdate = signal && "abortSignal" in updateQuery
      ? updateQuery.abortSignal(signal)
      : updateQuery;
    const { data: updated, error: updateError } = await boundedUpdate.select("id").maybeSingle();
    if (updateError) throw new Error("Model toggle update failed");
    if (updated) {
      return Response.json({ success: true });
    }
  }

  return Response.json({ error: "configuration_changed_retry" }, { status: 409 });
}
