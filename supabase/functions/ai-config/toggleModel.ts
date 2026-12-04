import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const MAX_TOGGLE_CAS_ATTEMPTS = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ModelToggleRefusalReason =
  | "invalid_model_toggle"
  | "model_not_found"
  | "configuration_changed_retry"
  | "not_admin";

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
 * Records a bounded, sanitized operational warning when a model toggle is refused.
 * Never alters the HTTP response if logging fails or throws.
 */
export async function logModelToggleRefusal(
  supabase: SupabaseClient,
  reason: ModelToggleRefusalReason,
  options: { actorUserId?: string; modelId?: string } = {},
): Promise<void> {
  const metadata: Record<string, string> = { reason };
  if (options.modelId && UUID_RE.test(options.modelId)) {
    metadata.model_id = options.modelId;
  }
  const row: Record<string, unknown> = {
    level: "warn",
    category: "ai",
    source: "ai-config",
    message: "Model toggle refused",
    metadata,
  };
  if (options.actorUserId) {
    row.user_id = options.actorUserId;
  }
  try {
    // The request may have exhausted its budget; logging gets only 250ms more.
    const query = supabase.from("system_logs").insert(row);
    const { error } = await ("abortSignal" in query ? query.abortSignal(AbortSignal.timeout(250)) : query);
    if (error) console.warn({ event: "ai_model_toggle_refusal_log_failed", reason });
  } catch {
    console.warn({ event: "ai_model_toggle_refusal_log_failed", reason });
  }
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
  actorUserId?: string,
): Promise<Response> {
  const input = (body && typeof body === "object" ? body : {}) as { model_id?: unknown; is_active?: unknown };
  const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
  if (!UUID_RE.test(modelId) || typeof input.is_active !== "boolean") {
    await logModelToggleRefusal(supabase, "invalid_model_toggle", { actorUserId });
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
      await logModelToggleRefusal(supabase, "model_not_found", { actorUserId, modelId });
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

  await logModelToggleRefusal(supabase, "configuration_changed_retry", { actorUserId, modelId });
  return Response.json({ error: "configuration_changed_retry" }, { status: 409 });
}
