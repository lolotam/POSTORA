import { z } from "https://esm.sh/zod@3.25.76";
import { awaitWithAbort } from "../_shared/abort.ts";
import { readJsonBodyCapped } from "../_shared/cappedJsonBody.ts";
import { handleRestrictedCorsOptions, restrictedJsonResponse } from "../_shared/cors.ts";
import { persistedOwnedAnalyticsReport } from "./report.ts";
import { PersistedReportRefused, type StoredAnalyticsRpc } from "./store.ts";

const requestSchema = z.object({ platform: z.enum(["facebook", "threads"]), accountId: z.string().uuid(), analyticsContractVersion: z.unknown(),
  periodDays: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]).default(7),
  cursor: z.string().min(1).max(16384).nullable().optional(), user_id: z.string().uuid().optional() }).strict();
export type StoredReportAudit = { event: "persisted_report_read" | "persisted_report_refused"; reason: string | null; status: number;
  ownerId: string | null; platform: "facebook" | "threads" | null; accountId: string | null; correlationId?: string | null };
export type StoredReportHandlerDeps = { authenticate: (req: Request, actingUserId: string | undefined) => Promise<{ userId: string }>;
  rpc: StoredAnalyticsRpc; secret: string; audit: (event: StoredReportAudit, signal: AbortSignal) => PromiseLike<boolean>;
  now?: () => string };

const SAFE_ERROR_KINDS = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "URIError", "EvalError", "ReferenceError", "DOMException"]);
function classifyErrorKind(error: unknown): string {
  try {
    const name = error instanceof Error ? error.name : "";
    return SAFE_ERROR_KINDS.has(name) ? name : "UnknownError";
  } catch {
    return "UnknownError";
  }
}

function refusalMessage(reason: PersistedReportRefused["reason"]): string {
  switch (reason) {
    case "account_not_found":
      return "Account not found.";
    case "history_expired":
      return "Saved analytics history for this cursor has expired. Request the first page without a cursor.";
    case "history_revision_changed":
      return "Saved analytics history was updated while paging. Request the first page without a cursor.";
    case "invalid_cursor":
      return "Invalid saved analytics pagination cursor.";
    case "invalid_contract":
      return "Saved analytics storage returned an invalid contract.";
    case "storage_unavailable":
      return "Saved analytics could not be read. Please retry.";
  }
}

export function createStoredReportHandler(deps: StoredReportHandlerDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);
    // Reserve audit time inside the same overall request deadline.
    const deadline = AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]);
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(20_000)]);
    let ownerId: string | null = null;
    let platform: "facebook" | "threads" | null = null;
    let accountId: string | null = null;
    const finish = async (status: number, body: unknown, reason: string | null) => {
      let stored = false;
      const collection = body && typeof body === "object" && "collection" in body ? body.collection : null;
      const correlationId = collection && typeof collection === "object" && "support_correlation_id" in collection
        && typeof collection.support_correlation_id === "string" ? collection.support_correlation_id : null;
      const auditSignal = AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
      try { stored = await awaitWithAbort(() => deps.audit({ event: status === 200 ? "persisted_report_read" : "persisted_report_refused",
        status, reason, ownerId, platform, accountId, correlationId }, auditSignal), auditSignal); } catch { stored = false; }
      return restrictedJsonResponse(req, stored ? body : { ok: false, reason: "audit_unavailable", message: "The analytics read could not be recorded. Please retry." }, stored ? status : 503);
    };
    try {
      if (req.method !== "POST") return await finish(405, { ok: false, reason: "method_not_allowed", message: "Use POST for saved analytics." }, "method_not_allowed");
      const body = await awaitWithAbort(() => readJsonBodyCapped(req, 8192, signal), signal);
      const parsed = requestSchema.safeParse(body.ok ? body.value : null);
      if (!parsed.success) return await finish(400, { ok: false, reason: "invalid_request", message: "Invalid saved analytics request." }, "invalid_request");
      let auth: { userId: string };
      try { auth = await awaitWithAbort(() => deps.authenticate(req, parsed.data.user_id), signal); }
      catch (error) {
        if (error instanceof PersistedReportRefused) throw error;
        if (signal.aborted) throw new PersistedReportRefused("storage_unavailable", 503);
        return await finish(401, { ok: false, reason: "unauthorized", message: "Unauthorized." }, "unauthorized");
      }
      const owner = z.string().uuid().safeParse(auth.userId);
      if (!owner.success) return await finish(401, { ok: false, reason: "unauthorized", message: "Unauthorized." }, "unauthorized");
      ownerId = owner.data.toLowerCase(); platform = parsed.data.platform; accountId = parsed.data.accountId.toLowerCase();
      if (parsed.data.analyticsContractVersion !== 1) return await finish(400, { ok: false, reason: "unsupported_contract_version", message: "Unsupported analytics contract version." }, "unsupported_contract_version");
      const report = await persistedOwnedAnalyticsReport({ scope: { platform, ownerId, accountId, days: parsed.data.periodDays },
        cursor: parsed.data.cursor ?? null, secret: deps.secret, now: deps.now ? deps.now() : new Date().toISOString(), rpc: deps.rpc, signal });
      return await finish(200, report, null);
    } catch (error) {
      if (!(error instanceof PersistedReportRefused)) {
        console.error(JSON.stringify({ event: "persisted_report_unexpected_error", ownerId, platform, accountId,
          errorKind: classifyErrorKind(error) }));
      }
      const refused = error instanceof PersistedReportRefused ? error : new PersistedReportRefused("storage_unavailable", 503);
      return await finish(refused.status, { ok: false, reason: refused.reason, message: refusalMessage(refused.reason) }, refused.reason);
    }
  };
}
