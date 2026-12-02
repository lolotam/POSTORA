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

export async function completeEvent(supabase: SupabaseClient, eventId: string): Promise<void> {
  const { error } = await supabase
    .from("stripe_webhook_events")
    .update({ status: "processed", processed_at: new Date().toISOString() })
    .eq("event_id", eventId);

  if (error) {
    throw ledgerError("completeEvent", error);
  }
}

export async function ignoreEvent(
  supabase: SupabaseClient,
  eventId: string,
  reason: string,
): Promise<void> {
  const { error } = await supabase
    .from("stripe_webhook_events")
    .update({
      status: "ignored",
      error: reason.slice(0, 1000),
      processed_at: new Date().toISOString(),
    })
    .eq("event_id", eventId);

  if (error) {
    throw ledgerError("ignoreEvent", error);
  }
}

export async function failEvent(
  supabase: SupabaseClient,
  eventId: string,
  message: string,
): Promise<void> {
  try {
    const { error } = await supabase
      .from("stripe_webhook_events")
      .update({ status: "failed", error: message.slice(0, 1000) })
      .eq("event_id", eventId);

    if (error) {
      console.error("Failed to mark webhook event failed:", error.code ?? error.message);
    }
  } catch (err) {
    console.error("Error in failEvent:", err instanceof Error ? err.message : String(err));
  }
}
