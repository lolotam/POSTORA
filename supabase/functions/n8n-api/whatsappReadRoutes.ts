import { fetchTextWithDeadline } from "../_shared/request-timeout.ts";
import {
  extractGraphNextCursor,
  GRAPH_CURSOR_MAX_LENGTH,
  GRAPH_CURSOR_RE,
  GRAPH_OBJECT_ID_RE,
  listTemplatesPage,
  WhatsAppOpError,
  type WhatsAppOpsContext,
} from "../_shared/whatsappPartnerOps.ts";
import {
  accountNeedsReauth,
  errorRead,
  fetchAllPaged,
  okRead,
  refuseRead,
  resolveOwnedSingleAccount,
  toReadResponse,
  type OwnedPlatformAccount,
  type ReadResult,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";

const GRAPH_API = "https://graph.facebook.com/v22.0";
const CATALOG_TIMEOUT_MS = 20_000;
const MAX_CATALOG_PAGES = 20;
const CATALOG_PRODUCTS_DEFAULT_LIMIT = 100;
const CATALOG_PRODUCTS_MAX_LIMIT = 100;
const TEMPLATES_DEFAULT_LIMIT = 100;
const TEMPLATES_MAX_LIMIT = 100;
const CURSOR_MAX_LENGTH = GRAPH_CURSOR_MAX_LENGTH;
const CURSOR_RE = GRAPH_CURSOR_RE;
const CATALOG_ID_RE = GRAPH_OBJECT_ID_RE;
const WABA_ID_RE = GRAPH_OBJECT_ID_RE;
const UNREAD_PAGE_SIZE = 500;
const MAX_UNREAD_PAGES = 100;

const ALLOWED_TEMPLATE_STATUSES = new Set([
  "APPROVED",
  "PENDING",
  "REJECTED",
  "PAUSED",
  "DISABLED",
  "IN_APPEAL",
  "PENDING_DELETION",
  "DELETED",
  "LIMIT_EXCEEDED",
  "ARCHIVED",
]);
const ALLOWED_TEMPLATE_CATEGORIES = new Set([
  "AUTHENTICATION",
  "MARKETING",
  "UTILITY",
]);
const ALLOWED_TEMPLATE_COMPONENT_TYPES = new Set([
  "HEADER",
  "BODY",
  "FOOTER",
  "BUTTONS",
  "CAROUSEL",
  "LIMITED_TIME_OFFER",
]);
const ALLOWED_TEMPLATE_HEADER_FORMATS = new Set([
  "TEXT",
  "IMAGE",
  "VIDEO",
  "DOCUMENT",
  "LOCATION",
]);
const ALLOWED_TEMPLATE_BUTTON_TYPES = new Set([
  "QUICK_REPLY",
  "URL",
  "PHONE_NUMBER",
  "COPY_CODE",
  "OTP",
  "FLOW",
  "MPM",
  "CATALOG",
  "VOICE_CALL",
]);
const ALLOWED_CATALOG_AVAILABILITIES = new Set([
  "in stock",
  "out of stock",
  "preorder",
  "available for order",
  "discontinued",
  "pending",
  "mark_as_sold",
]);
const ALLOWED_CATALOG_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

export interface WhatsAppReadDeps {
  supabase: ReadSupabaseClient;
  fetcher?: typeof fetch;
  now?: () => Date;
}

interface ProjectedTemplateButton {
  type: string;
  text: string;
  url?: string;
  phone_number?: string;
}

interface ProjectedTemplateComponent {
  type: string;
  format?: string;
  text?: string;
  buttons?: ProjectedTemplateButton[];
}

function normalizeAllowedUpper(value: unknown, allowed: ReadonlySet<string>): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return allowed.has(normalized) ? normalized : null;
}

function normalizeCatalogCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return ALLOWED_CATALOG_CURRENCIES.has(normalized) ? normalized : null;
}

function normalizeCatalogAvailability(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return ALLOWED_CATALOG_AVAILABILITIES.has(normalized) ? normalized : null;
}

function projectTemplateButtons(rawButtons: unknown): ProjectedTemplateButton[] {
  if (!Array.isArray(rawButtons)) return [];
  const buttons: ProjectedTemplateButton[] = [];
  for (const item of rawButtons) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const type = normalizeAllowedUpper(raw.type, ALLOWED_TEMPLATE_BUTTON_TYPES);
    if (!type || typeof raw.text !== "string") continue;
    const projected: ProjectedTemplateButton = {
      type,
      text: raw.text,
    };
    if (typeof raw.url === "string") projected.url = raw.url;
    if (typeof raw.phone_number === "string") projected.phone_number = raw.phone_number;
    buttons.push(projected);
  }
  return buttons;
}

function projectTemplateComponents(rawComponents: unknown): ProjectedTemplateComponent[] {
  if (!Array.isArray(rawComponents)) return [];
  const components: ProjectedTemplateComponent[] = [];
  for (const item of rawComponents) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const type = normalizeAllowedUpper(raw.type, ALLOWED_TEMPLATE_COMPONENT_TYPES);
    if (!type) continue;
    const projected: ProjectedTemplateComponent = { type };
    const format = normalizeAllowedUpper(raw.format, ALLOWED_TEMPLATE_HEADER_FORMATS);
    if (format) projected.format = format;
    if (typeof raw.text === "string") projected.text = raw.text;
    const buttons = projectTemplateButtons(raw.buttons);
    if (buttons.length > 0) projected.buttons = buttons;
    components.push(projected);
  }
  return components;
}

function wabaIdOf(account: OwnedPlatformAccount): string | null {
  const raw = account.account_metadata?.waba_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return WABA_ID_RE.test(trimmed) ? trimmed : null;
}

function mapWhatsAppOpError(err: WhatsAppOpError): ReadResult {
  if (err.code === "account_needs_reauth" || err.status === 401) {
    return errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "WhatsApp access token is invalid or expired.");
  }
  return errorRead(502, "PROVIDER_UNAVAILABLE", "WhatsApp provider request failed. Please try again.");
}

function resolveWhatsAppOpsContext(
  supabase: ReadSupabaseClient,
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
    workspaceId: account.workspace_id ?? "",
    phoneNumberId: "",
    accessToken: account.access_token ?? "",
    connectionMode,
  };
}

function parsePositiveLimit(
  url: URL,
  defaultLimit: number,
  maxLimit: number,
): { ok: true; limit: number } | { ok: false; result: ReadResult } {
  let limit = defaultLimit;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (
      rawLimit.trim() === "" ||
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > maxLimit
    ) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_REQUEST", `limit must be an integer between 1 and ${maxLimit}.`),
      };
    }
    limit = parsed;
  }
  return { ok: true, limit };
}

function parseCursorAfter(
  url: URL,
): { ok: true; after: string | null } | { ok: false; result: ReadResult } {
  const rawAfter = url.searchParams.get("after");
  if (rawAfter === null) {
    return { ok: true, after: null };
  }
  if (!CURSOR_RE.test(rawAfter)) {
    return {
      ok: false,
      result: errorRead(
        400,
        "INVALID_REQUEST",
        `after must be 1-${CURSOR_MAX_LENGTH} non-whitespace characters.`,
      ),
    };
  }
  return { ok: true, after: rawAfter };
}

export async function listWhatsAppTemplatesForOwner(
  deps: WhatsAppReadDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/whatsapp/templates";
  const limitRes = parsePositiveLimit(url, TEMPLATES_DEFAULT_LIMIT, TEMPLATES_MAX_LIMIT);
  if (!limitRes.ok) {
    return await refuseRead(deps.supabase, route, { userId }, limitRes.result);
  }
  const afterRes = parseCursorAfter(url);
  if (!afterRes.ok) {
    return await refuseRead(deps.supabase, route, { userId }, afterRes.result);
  }

  // Ownership check runs first without credential gating so Direct QR and missing-WABA
  // accounts receive deterministic 400/409 errors before 401 token checks.
  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: false, checkExpiry: false, checkNeedsReauth: false },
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

  if (accountNeedsReauth(account, { requireToken: true, checkExpiry: true, checkNeedsReauth: true })) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "Your whatsapp connection needs to be re-authenticated in Postora."),
    );
  }

  try {
    const page = await listTemplatesPage(
      resolveWhatsAppOpsContext(deps.supabase, account),
      wabaId,
      { limit: limitRes.limit, after: afterRes.after },
      deps.fetcher ?? fetch,
    );
    return okRead({
      social_account_id: account.id,
      templates: page.templates.map((tpl) => ({
        name: tpl.name,
        language: tpl.language,
        status: normalizeAllowedUpper(tpl.status, ALLOWED_TEMPLATE_STATUSES),
        category: normalizeAllowedUpper(tpl.category, ALLOWED_TEMPLATE_CATEGORIES),
        components: projectTemplateComponents(tpl.components),
      })),
      next_cursor: page.nextCursor,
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

  // Local analytics reads Postgres tables only and must succeed even when Graph needs_reauth is true.
  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: false, checkExpiry: false, checkNeedsReauth: false },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;

  // Read only counts and unread_count from messaging_cache so customer names
  // and message previews never enter a `read` tool result (Rule 2).
  const { count: conversationCount, error: countError } = await deps.supabase
    .from("messaging_cache")
    .select("id", { count: "exact", head: true })
    .eq("social_account_id", account.id)
    .eq("user_id", userId)
    .eq("platform", "whatsapp");

  if (countError) {
    console.error("[n8n-api] whatsapp/analytics conversation count failed:", countError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary.");
  }

  const buildUnreadQuery = (afterId: string, limit: number) => {
    let unreadQuery = deps.supabase
      .from("messaging_cache")
      .select("id, unread_count")
      .eq("social_account_id", account.id)
      .eq("user_id", userId)
      .eq("platform", "whatsapp")
      .gt("unread_count", 0)
      .order("id", { ascending: true })
      .limit(limit);
    if (afterId) {
      unreadQuery = unreadQuery.gt("id", afterId);
    }
    return unreadQuery;
  };

  let totalUnread = 0;
  let lastUnreadId = "";
  let reachedUnreadEnd = false;
  for (let page = 0; page < MAX_UNREAD_PAGES; page++) {
    const { data: unreadRows, error: unreadError } = await buildUnreadQuery(lastUnreadId, UNREAD_PAGE_SIZE);
    if (unreadError) {
      console.error("[n8n-api] whatsapp/analytics unread read failed:", unreadError.message);
      return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary.");
    }

    const rows = Array.isArray(unreadRows) ? unreadRows : [];
    if (rows.length === 0) {
      reachedUnreadEnd = true;
      break;
    }

    for (const row of rows) {
      totalUnread += Number(row.unread_count) || 0;
    }

    const nextLastId = typeof rows[rows.length - 1]?.id === "string"
      ? String(rows[rows.length - 1].id)
      : "";
    if (!nextLastId || nextLastId === lastUnreadId) {
      console.error("[n8n-api] whatsapp/analytics unread cursor failed to advance");
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary."),
      );
    }
    lastUnreadId = nextLastId;
  }

  if (!reachedUnreadEnd) {
    const { data: probeRows, error: probeError } = await buildUnreadQuery(lastUnreadId, 1);
    if (probeError || (Array.isArray(probeRows) && probeRows.length > 0)) {
      console.error("[n8n-api] whatsapp/analytics unread scan budget exceeded or probe failed");
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary."),
      );
    }
  }

  const now = (deps.now ?? (() => new Date()))();
  const maxDate = now.toISOString().slice(0, 10);
  const sinceDate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)),
  ).toISOString().slice(0, 10);

  const { rows: analyticsRows, error: analyticsError } = await fetchAllPaged(() =>
    deps.supabase
      .from("whatsapp_message_analytics")
      .select("date, conversations_opened, messages_sent, messages_received, templates_sent, avg_response_time_minutes")
      .eq("social_account_id", account.id)
      .eq("user_id", userId)
      .gte("date", sinceDate)
      .lte("date", maxDate)
      .order("date", { ascending: false })
      .order("id", { ascending: false })
  );

  if (analyticsError) {
    console.error("[n8n-api] whatsapp/analytics read failed:", analyticsError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp analytics.");
  }

  const analytics = analyticsRows.map((row: Record<string, unknown>) => ({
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
      total_conversations: Number(conversationCount ?? 0),
      total_unread: totalUnread,
    },
    analytics,
  });
}

async function fetchCatalogGraphJson(
  fetcher: typeof fetch,
  url: string,
  accessToken: string,
  timeoutMs: number,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; authFailed: boolean }> {
  if (timeoutMs <= 0) {
    return { ok: false, authFailed: false };
  }

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await fetchTextWithDeadline(
      url,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      timeoutMs,
      fetcher,
    ));
  } catch {
    return { ok: false, authFailed: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, authFailed: response.status === 401 };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, authFailed: response.status === 401 };
  }

  const body = parsed as Record<string, unknown>;
  const err = body.error && typeof body.error === "object" && !Array.isArray(body.error)
    ? (body.error as { code?: unknown })
    : undefined;
  if (!response.ok || err) {
    return { ok: false, authFailed: response.status === 401 || err?.code === 190 };
  }

  if (!Array.isArray(body.data)) {
    return { ok: false, authFailed: false };
  }

  return { ok: true, data: body };
}

function extractGraphPaging(
  body: Record<string, unknown>,
  seenCursors?: Set<string>,
  currentCursor?: string | null,
): { ok: true; nextCursor: string | null } | { ok: false } {
  const res = extractGraphNextCursor(body.paging, currentCursor, seenCursors);
  return res.ok ? { ok: true, nextCursor: res.nextCursor } : { ok: false };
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

  const limitRes = parsePositiveLimit(url, CATALOG_PRODUCTS_DEFAULT_LIMIT, CATALOG_PRODUCTS_MAX_LIMIT);
  if (!limitRes.ok) {
    return await refuseRead(deps.supabase, route, { userId }, limitRes.result);
  }
  const limit = limitRes.limit;

  const afterRes = parseCursorAfter(url);
  if (!afterRes.ok) {
    return await refuseRead(deps.supabase, route, { userId }, afterRes.result);
  }
  const after = afterRes.after;

  if (after && !requestedCatalogId) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "catalog_id is required when after cursor is supplied."),
    );
  }

  // Ownership check runs first without credential gating so Direct QR and missing-WABA
  // accounts receive deterministic 400/409 errors before 401 token checks.
  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "whatsapp",
    url.searchParams.get("social_account_id"),
    { requireToken: false, checkExpiry: false, checkNeedsReauth: false },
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

  if (accountNeedsReauth(account, { requireToken: true, checkExpiry: true, checkNeedsReauth: true })) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "Your whatsapp connection needs to be re-authenticated in Postora."),
    );
  }

  const fetcher = deps.fetcher ?? fetch;
  const deadlineMs = Date.now() + CATALOG_TIMEOUT_MS;
  const seenCatalogCursors = new Set<string>();
  const catalogs: Array<{ id: string; name: string }> = [];
  let catalogAfter: string | null = null;
  let ownershipConfirmed = false;

  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const catalogUrl = `${GRAPH_API}/${encodeURIComponent(wabaId)}/product_catalogs?fields=id,name&limit=100` +
      (catalogAfter ? `&after=${encodeURIComponent(catalogAfter)}` : "");
    const catalogsResp = await fetchCatalogGraphJson(
      fetcher,
      catalogUrl,
      account.access_token!,
      deadlineMs - Date.now(),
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
    for (const entry of rawCatalogs) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== "string") continue;
      catalogs.push({
        id: obj.id,
        name: typeof obj.name === "string" ? obj.name : "",
      });
    }

    if (requestedCatalogId && catalogs.some((c) => c.id === requestedCatalogId)) {
      ownershipConfirmed = true;
      break;
    }

    const pagingState = extractGraphPaging(catalogsResp.data, seenCatalogCursors, catalogAfter);
    if (!pagingState.ok) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(502, "PROVIDER_UNAVAILABLE", "Unable to retrieve WhatsApp product catalogs right now."),
      );
    }

    if (!pagingState.nextCursor) {
      break;
    }

    if (page === MAX_CATALOG_PAGES - 1) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(502, "PROVIDER_UNAVAILABLE", "WhatsApp catalog list exceeded maximum page limit."),
      );
    }

    catalogAfter = pagingState.nextCursor;
  }

  if (requestedCatalogId) {
    // Verify the requested catalog belongs to this WABA before querying its products.
    if (!ownershipConfirmed) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(404, "CATALOG_NOT_FOUND", "Catalog not found on this WhatsApp Business Account."),
      );
    }

    const productsUrl = `${GRAPH_API}/${encodeURIComponent(requestedCatalogId)}/products` +
      `?fields=id,price,currency,retailer_id,availability&limit=${limit}` +
      (after ? `&after=${encodeURIComponent(after)}` : "");
    const productsResp = await fetchCatalogGraphJson(
      fetcher,
      productsUrl,
      account.access_token!,
      deadlineMs - Date.now(),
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

    const productsPaging = extractGraphPaging(productsResp.data, undefined, after);
    if (!productsPaging.ok) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(502, "PROVIDER_UNAVAILABLE", "Unable to retrieve catalog products right now."),
      );
    }

    const rawProducts = Array.isArray(productsResp.data.data) ? productsResp.data.data : [];
    const products = rawProducts
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).id === "string")
      )
      .map((entry) => ({
        id: String(entry.id),
        retailer_id: typeof entry.retailer_id === "string" ? entry.retailer_id : null,
        price: typeof entry.price === "string" ? entry.price : null,
        currency: normalizeCatalogCurrency(entry.currency),
        availability: normalizeCatalogAvailability(entry.availability),
      }));

    return okRead({
      social_account_id: account.id,
      catalog_id: requestedCatalogId,
      catalogs,
      products,
      next_cursor: productsPaging.nextCursor,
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
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await listWhatsAppTemplatesForOwner({ supabase, fetcher }, userId, url));
}

export async function handleGetWhatsAppAnalytics(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getWhatsAppAnalyticsForOwner({ supabase }, userId, url));
}

export async function handleGetWhatsAppCatalog(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await getWhatsAppCatalogForOwner({ supabase, fetcher }, userId, url));
}
