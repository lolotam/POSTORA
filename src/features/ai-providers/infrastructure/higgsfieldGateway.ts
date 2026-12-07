import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";

/**
 * The Higgsfield gateway.
 *
 * The admin UI reads the platform-wide Higgsfield connection from the
 * `higgsfield-oauth` edge function, so this is the one place that knows how
 * to ask for it and how to read its answer.
 *
 * A Higgsfield that is not connected is a normal state, not a failure: the
 * function answers it with a refusal, and the caller has to tell that refusal
 * apart from a real error. The refusal lives in the body of the response,
 * because supabase-js hands a non-2xx answer back as a generic error whose
 * body sits on the response itself.
 */

const statusSchema = z.object({
  connected: z.boolean().optional(),
  account_id: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  scope: z.string().nullable().optional(),
  platform: z
    .object({
      connected: z.boolean().optional(),
      account_id: z.string().nullable().optional(),
      expires_at: z.string().nullable().optional(),
      scope: z.string().nullable().optional(),
    })
    .nullish(),
});

export const INVALID_RESPONSE = "HIGGSFIELD_INVALID_RESPONSE";

/** The platform connection, as the admin UI shows it. */
export interface HiggsfieldPlatformStatus {
  connected: boolean;
  account_id: string | null;
  expires_at: string | null;
  scope: string | null;
}

/** What a catalogue sync ended with. */
export type HiggsfieldSyncOutcome = { status: "synced" } | { status: "not_connected" };

/**
 * The refusal a non-2xx answer carries: its status and the code the function
 * sent. supabase-js puts the original response on the error, so the body is
 * read from there.
 */
async function readRefusal(error: unknown): Promise<{
  status: number | null;
  code: string | null;
  message: string | null;
}> {
  const context = (error as { context?: unknown } | null)?.context as
    | { status?: number; json?: () => Promise<unknown> }
    | undefined;
  if (!context || typeof context.status !== "number" || typeof context.json !== "function") {
    return { status: null, code: null, message: null };
  }
  let body: { error?: unknown; code?: unknown } | null = null;
  try {
    // The body is read from a clone: the original response stays readable for
    // whoever handles the error next.
    const source = typeof (context as { clone?: unknown }).clone === "function"
      ? (context as { clone: () => { json: () => Promise<unknown> } }).clone()
      : context;
    body = (await source.json()) as { error?: unknown; code?: unknown } | null;
  } catch {
    // A body that is not JSON carries no code.
    body = null;
  }
  return {
    status: context.status,
    code: typeof body?.code === "string" ? body.code : null,
    message: typeof body?.error === "string" ? body.error : null,
  };
}

export const higgsfieldGateway = {
  /**
   * The platform-wide connection: the account the admin connected for every
   * user, not a user's own key.
   */
  async platformStatus(): Promise<HiggsfieldPlatformStatus> {
    const { data, error } = await supabase.functions.invoke("higgsfield-oauth", {
      body: { action: "status", scope_kind: "platform" },
    });
    if (error) {
      const refusal = await readRefusal(error);
      throw new Error(refusal.message ?? "Could not read the Higgsfield connection.");
    }
    const parsed = statusSchema.safeParse(data);
    if (!parsed.success) throw new Error(INVALID_RESPONSE);
    const platform = parsed.data.platform;
    const connected = parsed.data.connected ?? platform?.connected;
    if (connected === undefined) throw new Error(INVALID_RESPONSE);
    return {
      connected,
      account_id: parsed.data.account_id ?? platform?.account_id ?? null,
      expires_at: parsed.data.expires_at ?? platform?.expires_at ?? null,
      scope: parsed.data.scope ?? platform?.scope ?? null,
    };
  },

  /**
   * Syncs the catalogue behind the platform connection.
   *
   * A refusal because there is no usable connection is a skip, not a failure:
   * there is simply nothing to sync, and the admin reconnects in the
   * Higgsfield card.
   */
  async syncModels(): Promise<HiggsfieldSyncOutcome> {
    const { data, error } = await supabase.functions.invoke("higgsfield-oauth", {
      body: { action: "sync_models" },
    });
    if (error) {
      const refusal = await readRefusal(error);
      // 409 is the function's auth refusal: the platform connection is missing
      // or has to be renewed. Both are the same state the status read reports
      // as disconnected, and neither is a failure of the sync: there is
      // nothing to sync, so the row is skipped.
      if (refusal.status === 409) return { status: "not_connected" };
      throw new Error(refusal.message ?? "Higgsfield sync failed.");
    }
    const payload = (data ?? {}) as { error?: unknown };
    if (typeof payload.error === "string" && payload.error) throw new Error(payload.error);
    return { status: "synced" };
  },
};
