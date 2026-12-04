import { fetchWithTimeout } from "../_shared/request-timeout.ts";
import { listTemplates, WhatsAppOpError, type WhatsAppOpsContext } from "../_shared/whatsappPartnerOps.ts";
import {
  errorRead,
  okRead,
  refuseRead,
  resolveOwnedSingleAccount,
  toReadResponse,
  type OwnedPlatformAccount,
  type ReadResult,
} from "./readRouteHelpers.ts";

const GRAPH_API = "https://graph.facebook.com/v22.0";
const CATALOG_TIMEOUT_MS = 20_000;
const CATALOG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface WhatsAppReadDeps {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  fetcher?: typeof fetch;
}

function wabaIdOf(account: OwnedPlatformAccount): string | null {
  const raw = account.account_metadata?.waba_id;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function mapWhatsAppOpError(err: WhatsAppOpError): ReadResult {
  if (err.code === "account_needs_reauth" || err.status === 401) {
    return errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "WhatsApp access token is invalid or expired.");
  }
  return errorRead(502, "PROVIDER_UNAVAILABLE", "WhatsApp provider request failed. Please try again.");
}

function resolveWhatsAppOpsContext(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  account: OwnedPlatformAccount,
): WhatsAppOpsContext {
  const mode = account.connection_mode;
  const connectionMode = mode === "cloud_api" || mode === "coexistence" || mode === "evolution_qr"
    ? mode
    : null;
  return {
    admin: supabase,
    accountId: account.id,
    ownerId: account.user_id,
    workspaceId: "",
    phoneNumberId: "",
    accessToken: account.access_token ?? "",
    connectionMode,
  };
}

export async function listWhatsAppTemplatesForOwner(
  deps: WhatsAppReadDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/whatsapp/templates";
  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: true, checkExpiry: true },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;
  if (account.connection_mode === "evolution_qr") {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(400, "UNSUPPORTED_CONNECTION_MODE", "Message templates are not available for Direct QR accounts."),
    );
  }

  const wabaId = wabaIdOf(account);
  if (!wabaId) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(409, "ACCOUNT_NOT_CONNECTED", "No WhatsApp Business Account ID is recorded for this account."),
    );
  }

  try {
    const templates = await listTemplates(
      resolveWhatsAppOpsContext(deps.supabase, account),
      wabaId,
      deps.fetcher ?? fetch,
    );
    return okRead({
      social_account_id: account.id,
      templates: templates.map((tpl) => ({
        name: tpl.name,
        language: tpl.language,
        status: tpl.status,
        category: tpl.category,
        components: tpl.components,
      })),
    });
  } catch (err) {
    if (err instanceof WhatsAppOpError) {
      return await refuseRead(deps.supabase, route, { userId, accountId: account.id }, mapWhatsAppOpError(err));
    }
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(502, "PROVIDER_UNAVAILABLE", "Unable to retrieve WhatsApp templates right now."),
    );
  }
}

export async function getWhatsAppAnalyticsForOwner(
  deps: WhatsAppReadDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/whatsapp/analytics";
  let days = 30;
  const rawDays = url.searchParams.get("days");
  if (rawDays !== null) {
    const parsed = Number(rawDays);
    if (rawDays.trim() === "" || !Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId },
        errorRead(400, "INVALID_REQUEST", "days must be an integer between 1 and 90."),
      );
    }
    days = parsed;
  }

  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: false, checkExpiry: false },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;

  // Read only unread_count from messaging_cache so customer names and message
  // previews never enter a `read` tool result (Rule 2).
  const { data: cacheRows, error: cacheError } = await deps.supabase
    .from("messaging_cache")
    .select("unread_count")
    .eq("social_account_id", account.id)
    .eq("user_id", userId)
    .eq("platform", "whatsapp");

  if (cacheError) {
    console.error("[n8n-api] whatsapp/analytics cache read failed:", cacheError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary.");
  }

  const { data: analyticsRows, error: analyticsError } = await deps.supabase
    .from("whatsapp_message_analytics")
    .select("date, conversations_opened, messages_sent, messages_received, templates_sent, avg_response_time_minutes")
    .eq("social_account_id", account.id)
    .eq("user_id", userId)
    .order("date", { ascending: false })
    .limit(days);

  if (analyticsError) {
    console.error("[n8n-api] whatsapp/analytics read failed:", analyticsError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp analytics.");
  }

  const conversations = Array.isArray(cacheRows) ? cacheRows as Array<{ unread_count?: number | null }> : [];
  const totalUnread = conversations.reduce((sum, row) => sum + (Number(row.unread_count) || 0), 0);
  const analytics = (Array.isArray(analyticsRows) ? analyticsRows : []).map((row: Record<string, unknown>) => ({
    date: String(row.date ?? ""),
    conversations_opened: Number(row.conversations_opened ?? 0),
    messages_sent: Number(row.messages_sent ?? 0),
    messages_received: Number(row.messages_received ?? 0),
    templates_sent: Number(row.templates_sent ?? 0),
    avg_response_time_minutes: row.avg_response_time_minutes === null || row.avg_response_time_minutes === undefined
      ? null
      : Number(row.avg_response_time_minutes),
  }));

  return okRead({
    social_account_id: account.id,
    days,
    summary: {
      total_conversations: conversations.length,
      total_unread: totalUnread,
    },
    analytics,
  });
}

async function fetchCatalogGraphJson(
  fetcher: typeof fetch,
  url: string,
  accessToken: string,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; authFailed: boolean }> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      url,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      CATALOG_TIMEOUT_MS,
      fetcher,
    );
  } catch {
    return { ok: false, authFailed: false };
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  const err = body?.error as { code?: unknown } | undefined;
  if (!response.ok || err) {
    return { ok: false, authFailed: response.status === 401 || err?.code === 190 };
  }
  return { ok: true, data: body };
}

export async function getWhatsAppCatalogForOwner(
  deps: WhatsAppReadDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/whatsapp/catalog";
  const rawCatalogId = url.searchParams.get("catalog_id");
  const requestedCatalogId = typeof rawCatalogId === "string" ? rawCatalogId.trim() : "";
  if (rawCatalogId !== null && (!requestedCatalogId || !CATALOG_ID_RE.test(requestedCatalogId))) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "catalog_id must be a valid catalog identifier."),
    );
  }

  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: true, checkExpiry: true },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;
  if (account.connection_mode === "evolution_qr") {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(400, "UNSUPPORTED_CONNECTION_MODE", "Product catalogs are not available for Direct QR accounts."),
    );
  }

  const wabaId = wabaIdOf(account);
  if (!wabaId) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(409, "ACCOUNT_NOT_CONNECTED", "No WhatsApp Business Account ID is recorded for this account."),
    );
  }

  const fetcher = deps.fetcher ?? fetch;
  const catalogsResp = await fetchCatalogGraphJson(
    fetcher,
    `${GRAPH_API}/${encodeURIComponent(wabaId)}/product_catalogs?fields=id,name`,
    account.access_token!,
  );
  if (!catalogsResp.ok) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      catalogsResp.authFailed
        ? errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "WhatsApp access token is invalid or expired.")
        : errorRead(502, "PROVIDER_UNAVAILABLE", "Unable to retrieve WhatsApp product catalogs right now."),
    );
  }

  const rawCatalogs = Array.isArray(catalogsResp.data.data) ? catalogsResp.data.data : [];
  const catalogs = rawCatalogs
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).id === "string"))
    .map((entry) => ({
      id: String(entry.id),
      name: typeof entry.name === "string" ? entry.name : "",
    }));

  if (requestedCatalogId) {
    // Verify the requested catalog belongs to this WABA before querying its products.
    if (!catalogs.some((c) => c.id === requestedCatalogId)) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(404, "CATALOG_NOT_FOUND", "Catalog not found on this WhatsApp Business Account."),
      );
    }

    const productsResp = await fetchCatalogGraphJson(
      fetcher,
      `${GRAPH_API}/${encodeURIComponent(requestedCatalogId)}/products?fields=id,name,description,price,currency,retailer_id,availability&limit=100`,
      account.access_token!,
    );
    if (!productsResp.ok) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        productsResp.authFailed
          ? errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "WhatsApp access token is invalid or expired.")
          : errorRead(502, "PROVIDER_UNAVAILABLE", "Unable to retrieve catalog products right now."),
      );
    }

    const rawProducts = Array.isArray(productsResp.data.data) ? productsResp.data.data : [];
    const products = rawProducts
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).id === "string"))
      .map((entry) => ({
        id: String(entry.id),
        retailer_id: typeof entry.retailer_id === "string" ? entry.retailer_id : null,
        name: typeof entry.name === "string" ? entry.name : "",
        description: typeof entry.description === "string" ? entry.description : null,
        price: typeof entry.price === "string" ? entry.price : null,
        currency: typeof entry.currency === "string" ? entry.currency : null,
        availability: typeof entry.availability === "string" ? entry.availability : null,
      }));

    return okRead({
      social_account_id: account.id,
      catalog_id: requestedCatalogId,
      catalogs,
      products,
    });
  }

  return okRead({
    social_account_id: account.id,
    catalog_id: catalogs[0]?.id ?? null,
    catalogs,
  });
}

export async function handleListWhatsAppTemplates(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await listWhatsAppTemplatesForOwner({ supabase, fetcher }, userId, url));
}

export async function handleGetWhatsAppAnalytics(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getWhatsAppAnalyticsForOwner({ supabase }, userId, url));
}

export async function handleGetWhatsAppCatalog(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await getWhatsAppCatalogForOwner({ supabase, fetcher }, userId, url));
}
