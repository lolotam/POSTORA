import { MEDIA_QUOTA_CODE } from "../_shared/mediaQuotaError.ts";

/**
 * Thin client for the durable keyed-upload ledger (#621 item 4):
 * `public.media_upload_key_621`, service_role-only. Every result is reduced to
 * a discriminated `kind`; raw database errors, provider payloads and URLs are
 * never returned or logged from here.
 *
 * The RPC is called with a direct single-attempt POST rather than the shared
 * supabase-js client: that client retries a thrown network failure, which would
 * multiply service-role calls to a non-idempotent action and re-run lookups.
 */
export const MEDIA_UPLOAD_KEY_RPC = "media_upload_key_621";

export type LedgerAction = "lookup" | "bind" | "claim" | "finish";

export interface LedgerReceipt {
  kind: "replay" | "completed";
  mediaFileId: string;
  objectVersion: number;
  url: string;
  publicId: string | null;
  storedIn: string[];
  partial: boolean;
}

export type LedgerOutcome =
  | { kind: "miss" }
  | { kind: "replay"; receipt: LedgerReceipt }
  | { kind: "completed"; receipt: LedgerReceipt }
  | { kind: "claimed"; claimId: string }
  | { kind: "object_changed" }
  | { kind: "conflict" }
  | { kind: "busy" }
  | { kind: "stale" }
  | { kind: "invalid_association" }
  | { kind: "invalid_input" }
  | { kind: "quota"; message: string }
  | { kind: "unavailable" };

export interface LedgerGateway {
  supabaseUrl: string;
  serviceRoleKey: string;
}

const LEDGER_TIMEOUT_MS = 15_000;

function asRecord(data: unknown): Record<string, unknown> | null {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseReceipt(raw: Record<string, unknown>): LedgerReceipt | null {
  const { kind, mediaFileId, objectVersion, url, publicId, storedIn, partial } = raw;
  if (kind !== "replay" && kind !== "completed") return null;
  if (typeof mediaFileId !== "string" || !mediaFileId) return null;
  if (typeof objectVersion !== "number" || !Number.isInteger(objectVersion) || objectVersion < 1) return null;
  if (typeof url !== "string" || !url) return null;
  if (publicId !== null && typeof publicId !== "string") return null;
  if (!Array.isArray(storedIn) || !storedIn.every((item) => typeof item === "string")) return null;
  if (typeof partial !== "boolean") return null;
  return {
    kind,
    mediaFileId,
    objectVersion,
    url,
    publicId: publicId as string | null,
    storedIn: [...storedIn] as string[],
    partial,
  };
}

/** Malformed or unexpected RPC results are retryable `unavailable`, never a fallback. */
export function parseLedgerOutcome(action: LedgerAction, data: unknown): LedgerOutcome {
  const raw = asRecord(data);
  if (!raw) return { kind: "unavailable" };
  const kind = raw.kind;
  if (kind === "conflict") return { kind: "conflict" };
  if (kind === "busy") return { kind: "busy" };
  if (kind === "stale") return { kind: "stale" };
  if (kind === "miss") return action === "lookup" ? { kind: "miss" } : { kind: "unavailable" };
  if (kind === "object_changed") return action === "bind" ? { kind: "object_changed" } : { kind: "unavailable" };
  if (kind === "claimed") {
    if (action !== "claim" || typeof raw.claimId !== "string" || !raw.claimId) {
      return { kind: "unavailable" };
    }
    return { kind: "claimed", claimId: raw.claimId };
  }
  if (kind === "replay") {
    const receipt = parseReceipt(raw);
    return receipt && receipt.kind === "replay" ? { kind: "replay", receipt } : { kind: "unavailable" };
  }
  if (kind === "completed") {
    if (action !== "finish") return { kind: "unavailable" };
    const receipt = parseReceipt(raw);
    return receipt && receipt.kind === "completed" ? { kind: "completed", receipt } : { kind: "unavailable" };
  }
  return { kind: "unavailable" };
}

function mapErrorBody(status: number, body: unknown, action: LedgerAction): LedgerOutcome {
  const raw = asRecord(body);
  const message = typeof raw?.message === "string" ? raw.message : "";
  // A quota refusal is recognised only from the explicit 23514 trigger code with the
  // stable prefix, and only for finish, where the insert (and its quota trigger) runs.
  if (action === "finish" && raw?.code === "23514" && message.startsWith(MEDIA_QUOTA_CODE)) {
    return { kind: "quota", message };
  }
  if (message.includes("MEDIA_UPLOAD_KEY_INVALID_ASSOCIATION")) return { kind: "invalid_association" };
  if (message.includes("MEDIA_UPLOAD_KEY_INVALID_INPUT")) return { kind: "invalid_input" };
  if (status === 409) return { kind: "conflict" };
  return { kind: "unavailable" };
}

export async function callMediaUploadKeyLedger(
  gateway: LedgerGateway,
  args: {
    userId: string;
    key: string;
    fingerprint: string;
    action: LedgerAction;
    payload: Record<string, unknown>;
  },
): Promise<LedgerOutcome> {
  const url = `${gateway.supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/${MEDIA_UPLOAD_KEY_RPC}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: gateway.serviceRoleKey,
        Authorization: `Bearer ${gateway.serviceRoleKey}`,
      },
      body: JSON.stringify({
        p_user_id: args.userId,
        p_key: args.key,
        p_fingerprint: args.fingerprint,
        p_action: args.action,
        p_payload: args.payload,
      }),
      signal: AbortSignal.timeout(LEDGER_TIMEOUT_MS),
    });
  } catch {
    return { kind: "unavailable" };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { kind: "unavailable" };
  }
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    return { kind: "unavailable" };
  }
  if (!response.ok) return mapErrorBody(response.status, parsed, args.action);
  return parseLedgerOutcome(args.action, parsed);
}
