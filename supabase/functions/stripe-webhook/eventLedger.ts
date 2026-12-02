import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type ClaimOutcome = "claimed" | "duplicate" | "in_progress";

interface PostgrestErrorLike {
  code?: string;
  message?: string;
}

interface ClaimRpcRow {
  claim_outcome?: unknown;
  claim_attempts?: unknown;
}

function isClaimOutcome(value: unknown): value is ClaimOutcome {
  return value === "claimed" || value === "duplicate" || value === "in_progress";
}

function ledgerError(operation: string, error: PostgrestErrorLike): Error {
  return new Error(`${operation} failed: ${error.code ?? error.message ?? "unknown"}`);
}

export async function claimEvent(
  supabase: SupabaseClient,
  eventId: string,
  eventType: string,
): Promise<{ outcome: ClaimOutcome; attempts: number }> {
  const { data, error } = await supabase.rpc("claim_stripe_webhook_event", {
    p_event_id: eventId,
    p_event_type: eventType,
  });

  if (error) {
    throw ledgerError("claimEvent", error);
  }

  const row = (Array.isArray(data) ? data[0] : data) as ClaimRpcRow | null | undefined;
  if (!row || !isClaimOutcome(row.claim_outcome) || typeof row.claim_attempts !== "number") {
    throw new Error("claimEvent failed: empty or invalid RPC result");
  }

  return { outcome: row.claim_outcome, attempts: row.claim_attempts };
}

/**
 * Updates a claimed ledger row only if this worker still owns the active claim
 * (`status = 'received'` and matching `attempts`). Returns false if another worker
 * reclaimed the stale row after timeout.
 */
async function settleClaimedEvent(
  supabase: SupabaseClient,
  operation: string,
  eventId: string,
  attempts: number,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("stripe_webhook_events")
    .update(payload)
    .eq("event_id", eventId)
    .eq("attempts", attempts)
    .eq("status", "received")
    .select("event_id");

  if (error) {
    throw ledgerError(operation, error);
  }

  return Array.isArray(data) && data.length > 0;
}

export async function completeEvent(
  supabase: SupabaseClient,
  eventId: string,
  attempts: number,
): Promise<void> {
  const updated = await settleClaimedEvent(supabase, "completeEvent", eventId, attempts, {
    status: "processed",
    processed_at: new Date().toISOString(),
  });

  if (!updated) {
    throw new Error("completeEvent failed: claim_lost");
  }
}

export async function ignoreEvent(
  supabase: SupabaseClient,
  eventId: string,
  attempts: number,
  reason: string,
): Promise<void> {
  const updated = await settleClaimedEvent(supabase, "ignoreEvent", eventId, attempts, {
    status: "ignored",
    error: reason.slice(0, 1000),
    processed_at: new Date().toISOString(),
  });

  if (!updated) {
    throw new Error("ignoreEvent failed: claim_lost");
  }
}

export async function failEvent(
  supabase: SupabaseClient,
  eventId: string,
  attempts: number,
  message: string,
): Promise<void> {
  try {
    const updated = await settleClaimedEvent(supabase, "failEvent", eventId, attempts, {
      status: "failed",
      error: message.slice(0, 1000),
    });

    if (!updated) {
      console.warn("Skipped failEvent update because webhook claim ownership changed:", {
        eventId,
        attempts,
      });
    }
  } catch (err) {
    console.error("Error in failEvent:", err instanceof Error ? err.message : String(err));
  }
}
