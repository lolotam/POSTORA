import { supabase } from "@/integrations/supabase/client";

/**
 * What the server currently knows about one WhatsApp QR account.
 *
 * `active` is only reported when a fresh, error-free, owner-scoped read proved that
 * the row is active. `inactive` means the read succeeded and the row is not active.
 * `unknown` means the read failed, found no row, or was aborted, so nothing is known
 * about the account and nothing may be concluded from it.
 */
export type WhatsAppQrAccountState = "active" | "inactive" | "unknown";

/**
 * Reads one WhatsApp QR account back from the server, scoped to its owner.
 *
 * The owner is part of the query itself, not a filter applied afterwards, so a row
 * that belongs to somebody else can never be answered for. The read is bound to the
 * caller's abort signal, so a reconciliation that runs out of its budget stops
 * reading instead of holding the request open.
 */
export async function readOwnedWhatsAppQrAccountState(
  accountId: string,
  ownerId: string,
  signal: AbortSignal,
): Promise<WhatsAppQrAccountState> {
  try {
    const { data, error } = await supabase
      .from("social_accounts")
      .select("id, is_active")
      .eq("user_id", ownerId)
      .eq("id", accountId)
      .eq("platform", "whatsapp")
      .eq("connection_mode", "evolution_qr")
      .abortSignal(signal)
      .maybeSingle();
    if (error || !data) return "unknown";
    if (data.is_active === true) return "active";
    if (data.is_active === false) return "inactive";
    return "unknown";
  } catch {
    // A failed or aborted read proves nothing about the account, so it fails closed.
    return "unknown";
  }
}

/** What the bridge answered about a WhatsApp QR account. */
export interface WhatsAppQrStatusAnswer {
  /** The QR code the bridge holds for the account, when it holds one. */
  qr: string | null;
  /** The provider state the bridge observed, when it observed one. */
  state: string | null;
  /** True when the bridge refused or the request failed, so nothing is known. */
  failed: boolean;
}

/**
 * Reads the QR the bridge holds for an account.
 *
 * The refresh is off on purpose: the bridge already stored the code it issued, and
 * asking for a new one would replace a code the owner may already be scanning.
 */
export async function readBridgeWhatsAppQrStatus(
  accountId: string,
  signal: AbortSignal,
): Promise<WhatsAppQrStatusAnswer> {
  try {
    const { data, error } = await supabase.functions.invoke("whatsapp-evolution-bridge", {
      body: { action: "get_qr_status", social_account_id: accountId, refresh_qr: false },
      signal,
    });
    if (error) return { qr: null, state: null, failed: true };
    const payload = (data ?? {}) as { qr?: unknown; state?: unknown; error?: unknown };
    if (payload.error) return { qr: null, state: null, failed: true };
    return {
      qr: typeof payload.qr === "string" ? payload.qr : null,
      state: typeof payload.state === "string" ? payload.state : null,
      failed: false,
    };
  } catch {
    return { qr: null, state: null, failed: true };
  }
}
