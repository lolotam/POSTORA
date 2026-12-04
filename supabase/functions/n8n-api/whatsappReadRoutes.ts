import { fetchTextWithDeadline } from "../_shared/request-timeout.ts";
import { listTemplates, WhatsAppOpError, type WhatsAppOpsContext } from "../_shared/whatsappPartnerOps.ts";
import {
  errorRead,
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
const CURSOR_MAX_LENGTH = 512;
const CATALOG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UNREAD_PAGE_SIZE = 500;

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

function projectTemplateButtons(rawButtons: unknown): ProjectedTemplateButton[] {
  if (!Array.isArray(rawButtons)) return [];
  const buttons: ProjectedTemplateButton[] = [];
  for (const item of rawButtons) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.type !== "string" || typeof raw.text !== "string") continue;
    const projected: ProjectedTemplateButton = {
      type: raw.type,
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
    if (typeof raw.type !== "string" || raw.type.length === 0) continue;
    const projected: ProjectedTemplateComponent = { type: raw.type };
    if (typeof raw.format === "string") projected.format = raw.format;
    if (typeof raw.text === "string") projected.text = raw.text;
    const buttons = projectTemplateButtons(raw.buttons);
    if (buttons.length > 0) projected.buttons = buttons;
    components.push(projected);
  }
  return components;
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
        components: projectTemplateComponents(tpl.components),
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

  let totalUnread = 0;
  let lastUnreadId = "";
  while (true) {
    let unreadQuery = deps.supabase
      .from("messaging_cache")
      .select("id, unread_count")
      .eq("social_account_id", account.id)
      .eq("user_id", userId)
      .eq("platform", "whatsapp")
      .gt("unread_count", 0)
      .order("id", { ascending: true })
      .limit(UNREAD_PAGE_SIZE);
    if (lastUnreadId) {
      unreadQuery = unreadQuery.gt("id", lastUnreadId);
    }

    const { data: unreadRows, error: unreadError } = await unreadQuery;
    if (unreadError) {
      console.error("[n8n-api] whatsapp/analytics unread read failed:", unreadError.message);
      return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp conversation summary.");
    }

    const rows = Array.isArray(unreadRows) ? unreadRows : [];
    if (rows.length === 0) break;

    for (const row of rows) {
      totalUnread += Number(row.unread_count) || 0;
    }

    const nextLastId = typeof rows[rows.length - 1]?.id === "string"
      ? String(rows[rows.length - 1].id)
      : "";
    if (!nextLastId || nextLastId === lastUnreadId) break;
    lastUnreadId = nextLastId;
  }

  const now = (deps.now ?? (() => new Date()))();
  const maxDate = now.toISOString().slice(0, 10);
  const sinceDate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)),
  ).toISOString().slice(0, 10);

  const { data: analyticsRows, error: analyticsError } = await deps.supabase
    .from("whatsapp_message_analytics")
    .select("date, conversations_opened, messages_sent, messages_received, templates_sent, avg_response_time_minutes")
    .eq("social_account_id", account.id)
    .eq("user_id", userId)
    .gte("date", sinceDate)
    .lte("date", maxDate)
    .order("date", { ascending: false })
    .limit(days);

  if (analyticsError) {
    console.error("[n8n-api] whatsapp/analytics read failed:", analyticsError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to read WhatsApp analytics.");
  }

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
  const paging = body.paging;
  if (paging === undefined || paging === null) {
    return { ok: true, nextCursor: null };
  }
  if (typeof paging !== "object" || Array.isArray(paging)) {
    return { ok: false };
  }
  const pagingObj = paging as Record<string, unknown>;
  if (pagingObj.next === undefined || pagingObj.next === null) {
    return { ok: true, nextCursor: null };
  }
  if (typeof pagingObj.next !== "string" || pagingObj.next.trim().length === 0) {
    return { ok: true, nextCursor: null };
  }
  const cursors = pagingObj.cursors;
  const afterRaw = cursors && typeof cursors === "object" && !Array.isArray(cursors)
    ? (cursors as Record<string, unknown>).after
    : undefined;
  const after = typeof afterRaw === "string" && afterRaw.trim().length > 0 ? afterRaw.trim() : null;
  if (!after || !/^\S{1,512}$/.test(after)) {
    return { ok: false };
  }
  if (seenCursors?.has(after) || (currentCursor && after === currentCursor)) {
    return { ok: false };
  }
  seenCursors?.add(after);
  return { ok: true, nextCursor: after };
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

  let limit = CATALOG_PRODUCTS_DEFAULT_LIMIT;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (
      rawLimit.trim() === "" ||
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > CATALOG_PRODUCTS_MAX_LIMIT
    ) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId },
        errorRead(400, "INVALID_REQUEST", `limit must be an integer between 1 and ${CATALOG_PRODUCTS_MAX_LIMIT}.`),
      );
    }
    limit = parsed;
  }

  const rawAfter = url.searchParams.get("after");
  let after: string | null = null;
  if (rawAfter !== null) {
    const trimmedAfter = rawAfter.trim();
    if (!trimmedAfter || trimmedAfter !== rawAfter || trimmedAfter.length > CURSOR_MAX_LENGTH || !/^\S+$/.test(trimmedAfter)) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId },
        errorRead(400, "INVALID_REQUEST", "after must be a valid non-empty cursor without spaces."),
      );
    }
    after = trimmedAfter;
  }

  if (after && !requestedCatalogId) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "catalog_id is required when after cursor is supplied."),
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
      `?fields=id,name,description,price,currency,retailer_id,availability&limit=${limit}` +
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
