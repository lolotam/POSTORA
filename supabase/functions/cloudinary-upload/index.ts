import { inspectVideoContainerTrack } from "../_shared/base64Media.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isServiceRoleBearer } from "./serviceCaller.ts";
import { getOpeninaryConfig, openinaryTarget, openinaryDeliveryUrl, uploadBytesToOpeninary, uploadStreamToOpeninary } from "../_shared/openinary.ts";
import { mediaQuotaBody } from "../_shared/mediaQuotaError.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { MEDIA_DECODED_BYTE_CAP, dedupeEligible, formatUploadLimit, originalBasename, type UploadLimits } from "../_shared/mediaTypes.ts";
import { readUploadLimits } from "../_shared/uploadLimitsSetting.ts";
import {
  BodyTooLargeError,
  estimateBase64DecodedBytes,
  isAcceptedFileType,
  isAdvertisedBodyTooLarge,
  limitProvidersForKind,
  matchingDuplicateId,
  readJsonBodyCapped,
  resolveUpload,
} from "./uploadPolicy.ts";
import { getCdnPolicy, orderWriteProviders } from "./providerPolicy.ts";
import { getTodayFolder, mediaPublicId, sanitizeEmailForFolder } from "./objectNaming.ts";
import { commitMediaReplace, parseReplaceMediaFileId, prepareMediaReplace, type ReplaceTargetRow, type ReplaceUploadFacts } from "./replace.ts";
import { deleteJustUploaded, mediaQuotaPreflight, quotaInsertRefusal } from "./mediaQuota.ts";
import { type ExternalFetchSession, openExternalFetch, prefixedStream, readCappedBytes, readPrefix, streamedSourceLength, streamFailureMessage, streamIngestCap, streamProviders } from "./urlIngest.ts";
import { cancelStreamBestEffort, type DnsResolver, type MediaFetcher, MediaUrlSecurityError, redactUrlsInMessage } from "../_shared/mediaUrlSecurity.ts";
import { mergeDuplicateAssociations } from "./dedupeMerge.ts";
import { callMediaUploadKeyLedger, type LedgerAction, type LedgerOutcome, type LedgerReceipt } from "./uploadLedger.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS, PUT, DELETE",
};

interface UploadRequest {
  fileData?: string; // base64 encoded file (required if no externalUrl)
  externalUrl?: string; // External URL to upload (for stock media)
  fileName: string;
  fileType: "image" | "video" | "gif" | "raw" | "document" | "audio";
  platforms?: string[]; // Platforms this media is being posted to
  socialAccountIds?: string[]; // Social account IDs involved
  subfolder?: string; // Override daily folder with a custom subfolder
  skipMediaFiles?: boolean; // Skip media_files DB insert (for non-media assets like avatars)
  replaceMediaFileId?: string; // Swap this owned media_files row instead of inserting one
  /**
   * Durable keyed upload ledger (#621 item 4): keyed library uploads (no replace, no
   * skipMediaFiles) are resolved through `media_upload_key_621`, which claims before any
   * provider write and commits the media row, its providers and the receipt atomically.
   * Unkeyed, replace and skip-library requests keep the legacy path below.
   */
  idempotencyKey?: string;
}

/** Test seams. Production leaves both undefined and uses the pinned SSRF transport. */
export interface CloudinaryUploadDeps {
  externalFetcher?: MediaFetcher;
  resolveDns?: DnsResolver;
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** Requested `fileType` values and the stored `file_type` values they may correspond to. */
const STORED_TYPES_FOR_REQUEST: Readonly<Record<string, readonly string[]>> = {
  image: ["image", "gif"],
  gif: ["gif", "image"],
  video: ["video"],
  audio: ["audio"],
  document: ["document"],
  raw: ["raw"],
};

interface IdempotentMediaRow {
  id: string;
  file_path: string | null;
  cloudinary_public_id: string | null;
  file_type?: string | null;
  platforms?: unknown;
  social_account_ids?: unknown;
  current_object_version?: unknown;
  retention_state?: unknown;
  metadata?: Record<string, unknown> | null;
}

/** Narrow view of the PostgREST builder this lookup needs, so no `any` is required. */
interface IdempotentRowQuery {
  select(columns: string): IdempotentRowQuery;
  eq(column: string, value: unknown): IdempotentRowQuery;
  gt(column: string, value: unknown): IdempotentRowQuery;
  order(column: string, options: { ascending: boolean }): IdempotentRowQuery;
  retry(enabled: boolean): IdempotentRowQuery;
  limit(count: number): Promise<{ data: unknown; error: unknown }>;
}

interface IdempotencyLookupClient {
  from(table: string): IdempotentRowQuery;
}

/**
 * Looks up a recent row by its stored idempotency key. The key is caller-controlled, so it
 * is only ever bound with `.eq(...)` — never interpolated into an `.or(...)` filter string.
 */
async function findIdempotentMediaRow(
  rawClient: unknown,
  userId: string,
  idempotencyKey: string,
  windowStart: string,
): Promise<{ ok: true; row: IdempotentMediaRow | null } | { ok: false }> {
  const dbClient = rawClient as IdempotencyLookupClient;
  const { data, error } = await dbClient
    .from("media_files")
    .select("id, file_path, cloudinary_public_id, file_type, platforms, social_account_ids, metadata, current_object_version, retention_state")
    .eq("user_id", userId)
    .eq("metadata->>idempotency_key", idempotencyKey)
    .gt("created_at", windowStart)
    .order("created_at", { ascending: false })
    // One bounded attempt: a rejected keyed lookup is answered as retryable 503 at
    // once instead of being retried inside the client before the origin fetch gate.
    .retry(false)
    .limit(5);
  if (error || !Array.isArray(data)) return { ok: false };
  let candidate: IdempotentMediaRow | null = null;
  for (const row of data as IdempotentMediaRow[]) {
    if (!row || typeof row.id !== "string" || !row.id ||
      typeof row.file_path !== "string" || !row.file_path ||
      (row.cloudinary_public_id !== null && typeof row.cloudinary_public_id !== "string") ||
      typeof row.file_type !== "string" ||
      (row.platforms !== null && (!Array.isArray(row.platforms) || !row.platforms.every((item) => typeof item === "string"))) ||
      (row.social_account_ids !== null && (!Array.isArray(row.social_account_ids) || !row.social_account_ids.every((item) => typeof item === "string"))) ||
      (row.current_object_version !== null && !Number.isInteger(row.current_object_version)) ||
      (row.retention_state !== null && typeof row.retention_state !== "string") ||
      !row.metadata || typeof row.metadata !== "object" || Array.isArray(row.metadata) ||
      row.metadata.idempotency_key !== idempotencyKey ||
      ("idempotency_fingerprint" in row.metadata &&
        (typeof row.metadata.idempotency_fingerprint !== "string" || !row.metadata.idempotency_fingerprint))) {
      return { ok: false };
    }
    if (!candidate && row.retention_state !== "deleting") candidate = row;
  }
  return { ok: true, row: candidate };
}

/**
 * A key may only be replayed for the same request. Rows written before fingerprints
 * existed fall back to the declared inputs they do record.
 */
function idempotencyRowMatches(
  row: IdempotentMediaRow,
  fingerprint: string,
  requested: { originalFilename: string; fileType: string; contentSha256: string | null },
): boolean {
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const storedFingerprint = typeof meta.idempotency_fingerprint === "string"
    ? meta.idempotency_fingerprint
    : null;
  if (storedFingerprint) return storedFingerprint === fingerprint;

  const rowName = typeof meta.original_filename === "string" ? meta.original_filename : null;
  if (rowName !== requested.originalFilename) return false;
  if (
    typeof row.file_type === "string" &&
    !(STORED_TYPES_FOR_REQUEST[requested.fileType] ?? []).includes(row.file_type)
  ) {
    return false;
  }
  // Legacy rows record no fingerprint, so identity rests on both content digests being
  // present and equal. A missing digest on either side cannot prove the bytes match.
  const rowHash = normalizeContentDigest(meta.content_sha256);
  const requestedHash = normalizeContentDigest(requested.contentSha256);
  return !!rowHash && !!requestedHash && rowHash === requestedHash;
}

function normalizeContentDigest(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

/** An explicit custom subfolder, normalized once for both the upload and the fingerprint. */
function normalizeSubfolder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

interface SocialAccountScopeQuery {
  select(columns: string): SocialAccountScopeQuery;
  eq(column: string, value: unknown): SocialAccountScopeQuery;
  in(column: string, values: unknown[]): Promise<{ data: unknown; error: unknown }>;
}

const SOCIAL_ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SocialAccountOwnership =
  | { ok: true }
  | { ok: false; kind: "refused" | "unavailable"; reason: string };

/**
 * Every social account attached to a media row must belong to the effective media owner.
 * The service-key path bypasses row policies, so ownership is checked with a server-scoped
 * read; a failed lookup is a refusal, never an empty result.
 */
async function checkSocialAccountOwnership(
  dbClient: unknown,
  ownerId: string,
  accountIds: readonly unknown[],
): Promise<SocialAccountOwnership> {
  const uniqueIds = [...new Set(accountIds)];
  if (uniqueIds.some((id) => typeof id !== "string" || !SOCIAL_ACCOUNT_ID_RE.test(id))) {
    return { ok: false, kind: "refused", reason: "social_account_invalid_id" };
  }
  let data: unknown;
  try {
    const result = await (dbClient as { from(table: string): SocialAccountScopeQuery })
      .from("social_accounts")
      .select("id, user_id")
      .eq("user_id", ownerId)
      .in("id", uniqueIds);
    if (result.error) {
      return { ok: false, kind: "unavailable", reason: "social_account_lookup_failed" };
    }
    data = result.data;
  } catch {
    return { ok: false, kind: "unavailable", reason: "social_account_lookup_failed" };
  }
  if (!Array.isArray(data)) {
    return { ok: false, kind: "unavailable", reason: "social_account_lookup_malformed" };
  }
  const owned = new Set<string>();
  for (const row of data) {
    if (!row || typeof row !== "object") {
      return { ok: false, kind: "unavailable", reason: "social_account_lookup_malformed" };
    }
    const record = row as { id?: unknown; user_id?: unknown };
    if (typeof record.id === "string" && record.user_id === ownerId) owned.add(record.id);
  }
  if (uniqueIds.some((id) => !owned.has(id as string))) {
    return { ok: false, kind: "refused", reason: "social_account_not_owned" };
  }
  return { ok: true };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface UploadResponse {
  success: boolean;
  url?: string;
  publicId?: string;
  cloudName?: string; // Cloudinary cloud name for building URLs
  mediaFileId?: string; // Database record ID
  width?: number;
  height?: number;
  format?: string;
  bytes?: number;
  duration?: number;
  error?: string;
  isDuplicate?: boolean; // Indicates if existing file was reused
  storedIn?: string[];
  partial?: boolean;
  errors?: string[];
}

const STATELESS_AUTH_OPTIONS = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
} as const;

/** Client status mapping for a non-success ledger result. Never carries raw DB details. */
function ledgerRefusalResponse(outcome: LedgerOutcome): Response {
  const headers = { ...corsHeaders, "Content-Type": "application/json" };
  const body = (payload: Record<string, unknown>, status: number) =>
    new Response(JSON.stringify(payload), { status, headers });
  switch (outcome.kind) {
    case "conflict":
      return body({ success: false, error: "This idempotencyKey was already used for a different upload" }, 409);
    case "stale":
      return body({ success: false, error: "This idempotencyKey no longer refers to the uploaded media" }, 409);
    case "busy":
      return body({ success: false, error: "This upload is already in progress. Please try again.", retryable: true }, 503);
    case "invalid_association":
      return body({ success: false, error: "One or more social accounts do not belong to this user" }, 403);
    case "invalid_input":
      return body({ success: false, error: "Invalid upload request" }, 400);
    default:
      return body({
        success: false,
        code: "idempotency_lookup_unavailable",
        error: "Uploads are temporarily unavailable. Please try again.",
        retryable: true,
      }, 503);
  }
}

/** One replay response for every replay outcome: lookup, bind, claim and finish. */
function keyedReplayResponse(receipt: LedgerReceipt, cloudName: string | undefined): Response {
  const keyedResponse: UploadResponse = {
    success: true,
    url: receipt.url,
    publicId: receipt.publicId ?? undefined,
    cloudName,
    mediaFileId: receipt.mediaFileId,
    storedIn: receipt.storedIn,
    partial: receipt.partial,
    isDuplicate: true,
  };
  return new Response(JSON.stringify(keyedResponse), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Fixed refusal labels for transport or malformed ledger unavailability only. */
const LEDGER_UNAVAILABLE_REASONS: Record<LedgerAction, string> = {
  lookup: "idempotency_lookup_unavailable",
  bind: "idempotency_bind_unavailable",
  claim: "idempotency_claim_unavailable",
  finish: "idempotency_finish_unavailable",
};

function logLedgerUnavailable(userId: string, action: LedgerAction): Promise<void> {
  return logUploadRefusal(userId, "Keyed upload ledger unavailable", { reason: LEDGER_UNAVAILABLE_REASONS[action] });
}

async function logUploadRefusal(userId: string | undefined, message: string, metadata: Record<string, unknown>) {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) return;
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: STATELESS_AUTH_OPTIONS });
    await logToDatabase(admin, {
      level: "warn",
      category: "system",
      source: "cloudinary-upload",
      message,
      user_id: userId,
      metadata,
    });
  } catch {
    console.error("[cloudinary-upload] refusal log failed");
  }
}

// SSRF hardening for externalUrl fetching: URLs are validated per hop, bound to
// their resolved public IP(s) on the transport, and downloaded once in this runtime
// before forwarding bytes to storage providers.
const MAX_EXTERNAL_BYTES = MEDIA_DECODED_BYTE_CAP;

export async function handleCloudinaryUpload(
  req: Request,
  deps?: CloudinaryUploadDeps,
): Promise<Response> {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (isAdvertisedBodyTooLarge(req.headers.get("content-length"))) {
    await logUploadRefusal(undefined, "Rejected oversized upload body", { reason: "content_length" });
    return new Response(
      JSON.stringify({ success: false, error: "Upload body exceeds the 14 MB limit" }),
      { status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  try {
    // Verify authentication
    const authHeader = req.headers.get("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      console.error("Auth failed: missing or malformed Authorization header");
      return new Response(
        JSON.stringify({ success: false, error: "Missing or invalid authorization header. Please refresh the page and try again." }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: STATELESS_AUTH_OPTIONS,
    });

    let userId: string;
    let userEmail: string;
    let serviceAdminClient: typeof supabase | null = null;

    // Try JWT claims validation first (no session lookup needed)
    const token = authHeader.replace('Bearer ', '');
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(token);
    
    if (claimsData?.claims?.sub) {
      // Normal frontend flow — JWT is valid
      userId = claimsData.claims.sub as string;
      userEmail = (claimsData.claims.email as string) || userId;
    } else if (claimsError && ['bad_jwt', 'invalid_jwt'].includes((claimsError as any).code)) {
      // Service-role caller (e.g. n8n-api) — accept userId from body, but only for the service key.
      if (!isServiceRoleBearer(token, serviceRoleKey)) {
        console.error("Rejected unparseable bearer that is not the service-role key");
        try {
          const { error: logError } = await createClient(supabaseUrl, serviceRoleKey, {
            auth: STATELESS_AUTH_OPTIONS,
          }).from("system_logs").insert({
            source: "cloudinary-upload",
            category: "auth",
            level: "warn",
            message: "Upload refused: unparseable bearer is not the service-role key",
            metadata: { reason: "non_service_bearer", claims_error: (claimsError as any).code ?? null },
          });
          if (logError) console.error("Auth refusal log insert failed");
        } catch {
          console.error("Auth refusal log insert failed");
        }
        return new Response(
          JSON.stringify({ success: false, error: "Unauthorized" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      console.log("Service-role caller, reading userId from body...");

      // Same byte cap as the user path: a service caller must not be able to exhaust the isolate.
      let bodyJson: any;
      try {
        bodyJson = await readJsonBodyCapped(req);
      } catch (parseError) {
        const tooLarge = parseError instanceof BodyTooLargeError;
        await logUploadRefusal(undefined, tooLarge ? "Rejected oversized upload body" : "Rejected malformed upload body", { reason: tooLarge ? "body_cap" : "invalid_json", caller: "service_role" });
        return new Response(
          JSON.stringify({ success: false, error: tooLarge ? (parseError as Error).message : "Invalid JSON body" }),
          { status: tooLarge ? 413 : 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      
      if (!bodyJson.userId) {
        console.error("Service-role caller did not provide userId in body");
        return new Response(
          JSON.stringify({ success: false, error: "Unauthorized: missing userId for service-role call" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      
      // Verify userId exists using admin client
      const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, { auth: STATELESS_AUTH_OPTIONS });
      const { data: profile, error: profileError } = await supabaseAdmin
        .from("profiles")
        .select("id, email")
        .eq("id", bodyJson.userId)
        .single();
      
      if (profileError || !profile) {
        console.error("Service-role caller provided invalid userId:", bodyJson.userId);
        return new Response(
          JSON.stringify({ success: false, error: "Unauthorized: invalid userId" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      
      userId = profile.id;
      userEmail = profile.email || profile.id;
      
      (req as any)._parsedBody = bodyJson;
      serviceAdminClient = supabaseAdmin;
      
      console.log(`Service-role auth successful for user ${userId} (${userEmail})`);
    } else {
      const errorCode = (claimsError as any)?.code || 'unknown';
      const errorMsg = claimsError?.message || 'Unknown auth error';
      console.error(`Auth error [code=${errorCode}]: ${errorMsg}`);
      
      return new Response(
        JSON.stringify({ success: false, error: "Authentication failed. Please refresh the page and try again." }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Use admin client for DB ops if service-role caller, otherwise normal client
    const dbClient = serviceAdminClient || supabase;
    // Provider-state writes (media_file_providers) always go through the admin client:
    // RLS on that table must never be able to fail an upload after bytes are stored.
    const dbAdmin = serviceAdminClient || createClient(supabaseUrl, serviceRoleKey, {
      auth: STATELESS_AUTH_OPTIONS,
    });
    const userFolder = sanitizeEmailForFolder(userEmail);
    const dailyFolder = getTodayFolder();
    const todayDate = dailyFolder; // For database
    
    console.log(`User ${userId} (${userEmail}) requesting Cloudinary upload to folder: ${userFolder}/${dailyFolder}`);

    // Get Cloudinary credentials (optional when Openinary can serve the upload)
    const cloudName = Deno.env.get("CLOUDINARY_CLOUD_NAME");
    const apiKey = Deno.env.get("CLOUDINARY_API_KEY");
    const apiSecret = Deno.env.get("CLOUDINARY_API_SECRET");
    const cloudinaryUsable = !!(cloudName && apiKey && apiSecret);
    const openinaryReadyForGate = !!getOpeninaryConfig();

    if (!cloudinaryUsable && !openinaryReadyForGate) {
      console.error("No storage provider available: missing Cloudinary credentials and Openinary config");
      return new Response(
        JSON.stringify({ success: false, error: "Storage temporarily unavailable", retryable: true }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // The service-role branch parses its own body with the same cap. This read is the user path:
    // cap the bytes while reading, before JSON.parse.
    let parsedBody: UploadRequest;
    if ((req as any)._parsedBody) {
      parsedBody = (req as any)._parsedBody;
    } else {
      try {
        parsedBody = await readJsonBodyCapped(req) as UploadRequest;
      } catch (parseError) {
        if (parseError instanceof BodyTooLargeError) {
          await logUploadRefusal(userId, "Rejected oversized upload body", { reason: "body_cap" });
          return new Response(
            JSON.stringify({ success: false, error: parseError.message }),
            { status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        await logUploadRefusal(userId, "Rejected malformed upload body", { reason: "invalid_json" });
        return new Response(
          JSON.stringify({ success: false, error: "Invalid JSON body" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }
    const { fileData, externalUrl, fileName, fileType, platforms = [], socialAccountIds = [], subfolder, skipMediaFiles = false }: UploadRequest = parsedBody;
    const rawIdempotencyKey = typeof parsedBody.idempotencyKey === "string"
      ? parsedBody.idempotencyKey
      : req.headers.get("Idempotency-Key") ?? "";
    const idempotencyKey = rawIdempotencyKey.trim() || null;
    if (idempotencyKey && idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      await logUploadRefusal(userId, "Rejected upload", { reason: "idempotency_key_too_long" });
      return new Response(
        JSON.stringify({ success: false, error: `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters` }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    const replaceRequest = parseReplaceMediaFileId(parsedBody);
    if (replaceRequest.error) {
      await logUploadRefusal(userId, "Rejected replace", { reason: "replace_invalid_id" });
      return new Response(JSON.stringify({ success: false, error: replaceRequest.error }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const hasFileData = typeof fileData === "string" && fileData.trim().length > 0;
    const hasExternalUrl = typeof externalUrl === "string" && externalUrl.trim().length > 0;

    if ((!hasFileData && !hasExternalUrl) || !fileName || !fileType) {
      return new Response(
        JSON.stringify({ success: false, error: "Missing required fields: (fileData or externalUrl), fileName, fileType" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    if (hasFileData && hasExternalUrl) {
      await logUploadRefusal(userId, "Rejected upload with ambiguous sources", {
        reason: "conflicting_upload_sources",
      });
      return new Response(
        JSON.stringify({ success: false, error: "Provide either fileData or externalUrl, not both" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    if (!isAcceptedFileType(fileType)) {
      await logUploadRefusal(userId, "Rejected upload file type", { fileType });
      return new Response(
        JSON.stringify({ success: false, error: "Unsupported fileType" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    if (socialAccountIds.length > 0) {
      const ownership = await checkSocialAccountOwnership(dbClient, userId, socialAccountIds);
      if (!ownership.ok) {
        await logUploadRefusal(userId, "Rejected upload with an unavailable social account", {
          reason: ownership.reason,
        });
        if (ownership.kind === "unavailable") {
          return new Response(
            JSON.stringify({ success: false, error: "Uploads are temporarily unavailable. Please try again.", retryable: true }),
            { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ success: false, error: "One or more social accounts do not belong to this user" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    // External URL validation and DNS resolution run once inside openExternalFetch below
    // so every hop shares one DNS lookup, connection-bound IP pin, and timeout budget.

    const explicitSubfolder = normalizeSubfolder(subfolder);
    const folder = explicitSubfolder
      ? `media/${userFolder}/${explicitSubfolder}`
      : `media/${userFolder}/${dailyFolder}`;
    const timestamp = Math.floor(Date.now() / 1000);

    let payloadBytes: Uint8Array | null = null;
    // A URL over the in-memory cap: only its first bytes are held; the rest streams to Openinary.
    let externalStream: {
      prefix: Uint8Array;
      reader: ReadableStreamDefaultReader<Uint8Array>;
      byteCount: number;
      limits: UploadLimits;
    } | null = null;
    let externalContentType: string | null = null;
    const trimmedFileData = hasFileData ? fileData!.trim() : "";
    const trimmedExternalUrl = hasExternalUrl ? externalUrl!.trim() : "";
    let uploadSource = trimmedExternalUrl;
    let incomingFileSize: number | null = null;
    let contentSha256: string | null = null;
    let idempotencyFingerprint: string | null = null;
    let keyedLedgerCall: ((action: LedgerAction, payload: Record<string, unknown>) => Promise<LedgerOutcome>) | null = null;
    let keyedClaimId: string | null = null;
    const dedupeWindowStart = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    let externalSession: ExternalFetchSession | null = null;
    let unconsumedReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let externalStreamConsumed = false;
    let resolved: ReturnType<typeof resolveUpload>;
    let originalFilename: string;
    let replaceRow: ReplaceTargetRow | null = null;
    let uniquePublicId: string;
    let objectExt: string;
    let uploadMime: string;
    let effectiveProviders: string[];
    let requiredProviders: string[];
    let cdnPolicy: Awaited<ReturnType<typeof getCdnPolicy>>;
    let openinaryConfig: ReturnType<typeof getOpeninaryConfig>;
    let openinaryBaseName: string;
    let openinaryFallbackKey: string;
    const storedIn: string[] = [];
    const errors: string[] = [];
    let cloudinaryResult: {
      video?: { codec?: string };
      secure_url?: string;
      public_id?: string;
      bytes?: number;
      width?: number;
      height?: number;
      format?: string;
      duration?: number;
    } | null = null;
    let openinaryPath: string | null = null;
    let openinaryUrl: string | null = null;
    let openinaryAdopted = false;

    try {
      if (hasFileData) {
        if (estimateBase64DecodedBytes(trimmedFileData) > MEDIA_DECODED_BYTE_CAP) {
          await logUploadRefusal(userId, "Rejected oversized upload", { reason: "encoded_length" });
          return new Response(
            JSON.stringify({ success: false, error: "File exceeds the 10 MB limit" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        const b64Part = trimmedFileData.includes(",") ? trimmedFileData.split(",")[1] : trimmedFileData;
        uploadSource = trimmedFileData.startsWith("data:") ? trimmedFileData : `data:application/octet-stream;base64,${b64Part}`;
        try {
          payloadBytes = Uint8Array.from(atob(b64Part), (c) => c.charCodeAt(0));
        } catch {
          await logUploadRefusal(userId, "Rejected upload payload", { reason: "invalid_base64" });
          return new Response(
            JSON.stringify({ success: false, error: "Invalid file data" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        incomingFileSize = payloadBytes.length;
        if (incomingFileSize > MEDIA_DECODED_BYTE_CAP) {
          await logUploadRefusal(userId, "Rejected oversized upload", { reason: "decoded_length" });
          return new Response(
            JSON.stringify({ success: false, error: "File exceeds the 10 MB limit" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        contentSha256 = await sha256Hex(payloadBytes);
      }

      // Pre-fetch keyed lookup. A retry carrying the same idempotencyKey must be answered
      // from storage, never by re-opening a single-use or expiring source URL.
      if (idempotencyKey && !replaceRequest.id && !skipMediaFiles) {
        // An explicit subfolder is part of the request's identity; the default daily
        // folder is not, so a retry after midnight still replays the same upload.
        const subfolderBinding = explicitSubfolder ? `\0sub:${explicitSubfolder}` : "";
        const fingerprintSource = hasExternalUrl
          ? `url:${fileType}\0${originalBasename(fileName)}\0${trimmedExternalUrl}${subfolderBinding}`
          : hasFileData && contentSha256
            ? `b64:${fileType}\0${originalBasename(fileName)}\0${contentSha256}${subfolderBinding}`
            : null;
        if (fingerprintSource) {
          idempotencyFingerprint = await sha256Hex(new TextEncoder().encode(fingerprintSource));
          // Keyed uploads refer to the durable ledger. Any non-miss outcome is final:
          // only a miss falls through to the legacy scalar-key lookup and fresh upload.
          const keyedAssociations = { platforms, socialAccountIds };
          // The RPC raises the invalid-input and invalid-association refusals before
          // its own log, so the boundary records them once here; the outcome is
          // returned unchanged for the existing status mapping.
          const ledgerCall = async (
            action: LedgerAction,
            payload: Record<string, unknown>,
          ): Promise<LedgerOutcome> => {
            const outcome = await callMediaUploadKeyLedger(
              { supabaseUrl, serviceRoleKey },
              { userId, key: idempotencyKey, fingerprint: idempotencyFingerprint!, action, payload },
            );
            if (outcome.kind === "invalid_input") {
              await logUploadRefusal(userId, "Rejected invalid keyed upload request", { reason: outcome.kind, action });
            } else if (outcome.kind === "invalid_association") {
              await logUploadRefusal(userId, "Rejected keyed upload with an invalid association", { reason: outcome.kind, action });
            }
            return outcome;
          };
          keyedLedgerCall = ledgerCall;
          const lookupOutcome = await ledgerCall("lookup", keyedAssociations);
          if (lookupOutcome.kind === "replay") return keyedReplayResponse(lookupOutcome.receipt, cloudName);
          if (lookupOutcome.kind === "unavailable") await logLedgerUnavailable(userId, "lookup");
          if (lookupOutcome.kind !== "miss") return ledgerRefusalResponse(lookupOutcome);
          const lookup = await findIdempotentMediaRow(dbClient, userId, idempotencyKey, dedupeWindowStart)
            .catch(() => ({ ok: false } as const));
          if (!lookup.ok) {
            await logUploadRefusal(userId, "Rejected idempotent retry", { reason: "idempotency_lookup_unavailable" });
            return new Response(
              JSON.stringify({ success: false, code: "idempotency_lookup_unavailable", error: "Uploads are temporarily unavailable. Please try again.", retryable: true }),
              { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
            );
          }
          const candidate = lookup.row;
          if (candidate) {
            const matches = idempotencyRowMatches(candidate, idempotencyFingerprint, {
              originalFilename: originalBasename(fileName),
              fileType,
              contentSha256,
            });
            if (!matches) {
              await logUploadRefusal(userId, "Rejected idempotent retry", {
                reason: "idempotency_key_conflict",
                mediaFileId: candidate.id,
              });
              return new Response(
                JSON.stringify({ success: false, error: "This idempotencyKey was already used for a different upload" }),
                { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
              );
            }
            // Bind the verified legacy row under the ledger lock; it merges associations
            // itself, so no direct update happens here.
            const bindOutcome = await ledgerCall("bind", {
              mediaFileId: candidate.id,
              objectVersion: candidate.current_object_version,
              allowObjectChanged: true,
              ...keyedAssociations,
            });
            if (bindOutcome.kind === "replay") return keyedReplayResponse(bindOutcome.receipt, cloudName);
            if (bindOutcome.kind !== "object_changed") {
              if (bindOutcome.kind === "unavailable") await logLedgerUnavailable(userId, "bind");
              return ledgerRefusalResponse(bindOutcome);
            }
            // The row was replaced or deleted concurrently on a never-bound key:
            // fall through to a fresh upload.
          }
        }
      }

      if (!hasFileData && hasExternalUrl) {
        try {
          const session = await openExternalFetch(trimmedExternalUrl, {
            fetcher: deps?.externalFetcher,
            resolveDns: deps?.resolveDns,
          });
          externalSession = session;
          const res = session.response;
          if (!res.ok) {
            await cancelStreamBestEffort(() => res.body?.cancel());
            await logUploadRefusal(userId, "Rejected external upload", { reason: "external_fetch", status: res.status });
            return new Response(
              JSON.stringify({ success: false, error: "Could not fetch the external file" }),
              { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
            );
          }
          externalContentType = res.headers.get("content-type");
          const streamedLength = streamedSourceLength(res.headers.get("content-length"));
          if (streamedLength !== null && res.body) {
            const limits = await readUploadLimits(dbAdmin);
            if (!limits) {
              await cancelStreamBestEffort(() => res.body?.cancel());
              await logUploadRefusal(userId, "Rejected external upload", { reason: "limits_unavailable" });
              return new Response(
                JSON.stringify({ success: false, error: "Uploads are temporarily unavailable. Please try again.", retryable: true }),
                { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
              );
            }
            const reader = res.body.getReader();
            unconsumedReader = reader;
            externalStream = {
              prefix: await readPrefix(reader, undefined, session),
              reader,
              byteCount: streamedLength,
              limits,
            };
            incomingFileSize = streamedLength;
          } else {
            payloadBytes = await readCappedBytes(res, MAX_EXTERNAL_BYTES, session);
            incomingFileSize = payloadBytes.length;
            session.dispose();
            externalSession = null;
          }
        } catch (fetchError) {
          const tooLarge = fetchError instanceof Error && fetchError.message.includes("byte limit");
          const securityCode = fetchError instanceof MediaUrlSecurityError ? fetchError.code : undefined;
          await logUploadRefusal(
            userId,
            tooLarge ? "Rejected oversized external upload" : "Rejected external upload",
            { reason: tooLarge ? "external_length" : securityCode ?? "external_fetch" },
          );
          return new Response(
            JSON.stringify({
              success: false,
              error: tooLarge
                ? "File exceeds the 10 MB limit"
                : fetchError instanceof MediaUrlSecurityError
                  ? `External URL rejected: ${redactUrlsInMessage(fetchError.message)}`
                  : "Could not fetch the external file",
              ...(securityCode ? { code: securityCode } : {}),
            }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
      }

      resolved = resolveUpload({
        fileName,
        fileType,
        bytes: payloadBytes ?? externalStream?.prefix,
        contentType: externalContentType,
        isExternalUrl: hasExternalUrl,
        // Only the head of a >10 MB stream was read, so its container track table may be
        // cut short; that must answer "unknown", never "audio-only video".
        isPrefixBytes: Boolean(externalStream),
      });
      if (!resolved.ok) {
        await logUploadRefusal(userId, "Rejected upload type", { extension: resolved.extension, fileType });
        return new Response(
          JSON.stringify({ success: false, error: resolved.error }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      if ((payloadBytes?.byteLength ?? 0) > resolved.upload.entry.maxBytes) {
        await logUploadRefusal(userId, "Rejected oversized upload", { reason: "kind_cap", extension: resolved.upload.ext });
        return new Response(
          JSON.stringify({ success: false, error: "File exceeds the 10 MB limit" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      if (externalStream) {
        const cap = streamIngestCap(resolved.upload.entry.kind, externalStream.limits);
        // Only Openinary takes a stream, and a streamed upload uses nothing else (streamProviders).
        const openinaryWrites = orderWriteProviders(await getCdnPolicy(dbAdmin), {
          cloudinary: cloudinaryUsable,
          openinaryConfigured: !!getOpeninaryConfig(),
        }).includes("openinary");
        const refusal = cap === null
          ? { reason: "kind_cap", error: "Only images and videos can be uploaded over 10 MB" }
          : externalStream.byteCount > cap
            ? { reason: "external_length", error: `File exceeds the ${formatUploadLimit(cap)} limit` }
            : !openinaryWrites
              ? { reason: "no_stream_provider", error: "Files over 10 MB need Openinary storage, which is not enabled" }
              : null;
        if (refusal) {
          await logUploadRefusal(userId, "Rejected oversized external upload", { reason: refusal.reason, bytes: externalStream.byteCount, extension: resolved.upload.ext });
          return new Response(
            JSON.stringify({ success: false, error: refusal.error }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
      }

      originalFilename = resolved.upload.originalFilename;
      if (replaceRequest.id) {
        const prepared = await prepareMediaReplace(dbAdmin, replaceRequest.id, userId, resolved.upload.entry.kind);
        if (!prepared.ok) {
          if (prepared.refusal) await logUploadRefusal(userId, prepared.refusal.message, prepared.refusal.metadata);
          return new Response(JSON.stringify(prepared.body), { status: prepared.status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        replaceRow = prepared.row;
      }
      contentSha256 = contentSha256 ?? (payloadBytes ? await sha256Hex(payloadBytes) : null);
      let existingFile: {
        id: string;
        file_path: string | null;
        cloudinary_public_id: string | null;
        file_size: number | null;
        file_type?: string | null;
        mime_type?: string | null;
        platforms?: unknown;
        social_account_ids?: unknown;
        current_object_version?: unknown;
        retention_state?: unknown;
        metadata?: { content_sha256?: unknown; idempotency_key?: unknown } | null;
      } | null = null;
      if (
        !replaceRow &&
        dedupeEligible(resolved.upload.entry.kind) &&
        incomingFileSize !== null &&
        (contentSha256 !== null || idempotencyKey !== null)
      ) {
        let candidateQuery = dbClient
          .from("media_files")
          .select("id, file_path, cloudinary_public_id, file_size, file_type, mime_type, platforms, social_account_ids, metadata, current_object_version, retention_state")
          .eq("user_id", userId)
          .eq("metadata->>original_filename", originalFilename)
          .eq("file_type", resolved.upload.entry.storedFileType)
          .eq("mime_type", resolved.upload.entry.mime);
        // Narrow in PostgREST rather than after `.limit(5)`: unrelated same-name files
        // must not crowd the digest row out of the window.
        if (contentSha256 !== null) {
          candidateQuery = candidateQuery
            .eq("file_size", incomingFileSize)
            .eq("metadata->>content_sha256", contentSha256);
        }
        const { data: recentCandidates, error: dedupeError } = await candidateQuery
          .gt("created_at", dedupeWindowStart)
          .order("created_at", { ascending: false })
          .limit(5);
        if (dedupeError) {
          console.error("[cloudinary-upload] dedupe lookup failed");
        } else {
          const duplicateId = matchingDuplicateId(
            {
              kind: resolved.upload.entry.kind,
              size: incomingFileSize,
              mimeType: resolved.upload.entry.mime,
              storedFileType: resolved.upload.entry.storedFileType,
              contentSha256,
              idempotencyKey,
            },
            recentCandidates || [],
          );
          existingFile = (recentCandidates || []).find((candidate: { id: string }) => candidate.id === duplicateId) || null;
        }
      }

      if (existingFile) {
        console.log(`Found matching recent file (size=${incomingFileSize}), reusing: ${existingFile.id}`);

        if (keyedLedgerCall) {
          // A keyed digest hit is bound under the ledger lock; the RPC merges the
          // associations itself, so no direct media update happens here.
          const bindOutcome = await keyedLedgerCall("bind", {
            mediaFileId: existingFile.id,
            objectVersion: existingFile.current_object_version,
            allowObjectChanged: true,
            platforms,
            socialAccountIds,
          });
          if (bindOutcome.kind === "replay") return keyedReplayResponse(bindOutcome.receipt, cloudName);
          if (bindOutcome.kind !== "object_changed") {
            if (bindOutcome.kind === "unavailable") await logLedgerUnavailable(userId, "bind");
            return ledgerRefusalResponse(bindOutcome);
          }
          // The row was replaced concurrently on a never-bound key: upload fresh below.
          existingFile = null;
        }
      }

      if (existingFile && !keyedLedgerCall) {
        const mergeOutcome = await mergeDuplicateAssociations(
          dbClient as unknown as Parameters<typeof mergeDuplicateAssociations>[0],
          userId,
          existingFile,
          platforms,
          socialAccountIds,
        );
        if (!mergeOutcome.ok && mergeOutcome.reason === "object_changed") {
          // The row was replaced or is being deleted: this upload is innocent, so store it
          // as a new file instead of failing it.
          console.warn("[cloudinary-upload] duplicate row changed concurrently; uploading as new");
          existingFile = null;
        } else if (!mergeOutcome.ok) {
          await logUploadRefusal(userId, "Failed to merge duplicate media associations", {
            reason: "dedupe_merge_conflict",
            status: mergeOutcome.status,
          });
          return new Response(
            JSON.stringify({ success: false, error: mergeOutcome.error }),
            { status: mergeOutcome.status, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
      }

      if (existingFile) {
        const response: UploadResponse = {
          success: true,
          url: existingFile.file_path ?? undefined,
          publicId: existingFile.cloudinary_public_id ?? undefined,
          cloudName: cloudName,
          mediaFileId: existingFile.id,
          isDuplicate: true,
        };

        return new Response(JSON.stringify(response), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // A new library row is the only upload that counts. Replace updates the
      // existing row, and skipMediaFiles (avatars, contacts) never inserts one.
      // Checked before any provider so a full quota does not store bytes.
      if (!replaceRow && !skipMediaFiles) {
        const blocked = await mediaQuotaPreflight(
          dbAdmin as unknown as Parameters<typeof mediaQuotaPreflight>[0],
          userId,
        );
        if (blocked) {
          await logUploadRefusal(userId, "Daily upload limit reached", { reason: "media_quota" });
          return new Response(JSON.stringify(mediaQuotaBody(blocked.limit)), {
            status: 429,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      // Postora naming convention: postora_<date>_<userId>_<seq>
      // Sequence numbers are allocated atomically per user per day, so concurrent
      // uploads never collide (and Cloudinary runs with overwrite=false, so one never replaces another).
      const { data: seq, error: seqError } = await dbClient.rpc("next_media_seq", {
        p_user_id: userId,
        p_upload_date: todayDate,
      });
      if (seqError || seq == null) {
        console.warn(`[cloudinary-upload] next_media_seq failed (${seqError?.message}); falling back to timestamp suffix`);
      }
      const sequencePart = seqError || seq == null ? Date.now() : seq;
      uniquePublicId = mediaPublicId(dailyFolder, userId, sequencePart);
      objectExt = resolved.upload.ext;
      uploadMime = resolved.upload.entry.mime;

      // cdn_storage is admin-only under RLS. Read through the user client, a non-admin got an
      // empty policy, Openinary counted as disabled, and every upload fell back to Cloudinary.
      cdnPolicy = await getCdnPolicy(dbAdmin);
      openinaryConfig = getOpeninaryConfig();
      const orderedUnique = orderWriteProviders(cdnPolicy, { cloudinary: cloudinaryUsable, openinaryConfigured: !!openinaryConfig });
      const kindProviders = limitProvidersForKind(resolved.upload.entry.kind, orderedUnique, cdnPolicy.required);
      // A streamed URL goes to Openinary alone (see streamProviders): its failure fails the upload.
      const limitedProviders = externalStream ? streamProviders(kindProviders) : kindProviders;
      effectiveProviders = limitedProviders.attempted;
      requiredProviders = limitedProviders.required;
      if (effectiveProviders.length === 0) {
        await logUploadRefusal(userId, "No provider for this file type", { extension: objectExt });
        return new Response(
          JSON.stringify({ success: false, error: "Storage temporarily unavailable", retryable: true }),
          { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // Keyed uploads claim the ledger after every input check, provider selection
      // and quota preflight, and before the first provider write. A non-winner
      // never reaches a provider.
      if (keyedLedgerCall) {
        const claimOutcome = await keyedLedgerCall("claim", { platforms, socialAccountIds });
        if (claimOutcome.kind === "replay") return keyedReplayResponse(claimOutcome.receipt, cloudName);
        if (claimOutcome.kind !== "claimed") {
          if (claimOutcome.kind === "unavailable") await logLedgerUnavailable(userId, "claim");
          return ledgerRefusalResponse(claimOutcome);
        }
        keyedClaimId = claimOutcome.claimId;
      }

      console.log(`Uploading ${resolved.upload.entry.storedFileType}: .${objectExt} to folder: ${folder}/${uniquePublicId} via providers: [${effectiveProviders.join(", ")}]`);

      openinaryBaseName = uniquePublicId;
      openinaryFallbackKey = `${openinaryConfig?.folderPrefix || "postora.cloud"}/${folder}/${uniquePublicId}.${objectExt}`;

      for (const provider of effectiveProviders) {
        try {
          if (provider === "openinary" && openinaryConfig && (payloadBytes || externalStream)) {
            const target = openinaryTarget(`${folder}/${uniquePublicId}`, openinaryConfig.folderPrefix);
            let openResult;
            if (payloadBytes) {
              openResult = await uploadBytesToOpeninary(openinaryConfig, payloadBytes, target.folder, openinaryBaseName, objectExt, uploadMime, payloadBytes.length);
            } else {
              openResult = await uploadStreamToOpeninary(openinaryConfig, prefixedStream(externalStream!.prefix, externalStream!.reader), {
                folder: target.folder,
                baseName: openinaryBaseName,
                extension: objectExt,
                mimeType: uploadMime,
                byteCount: externalStream!.byteCount,
              });
            }
            if (openResult.success && openResult.path) {
              openinaryAdopted = openResult.adopted === true;
              if (externalStream) {
                // On adoption Openinary stored nothing and never read the stream, so the
                // origin connection is still open: `finally` must still abort it.
                externalStreamConsumed = !openinaryAdopted;
                unconsumedReader = openinaryAdopted ? unconsumedReader : null;
              }
              openinaryPath = openResult.path;
              openinaryUrl = openResult.url || openinaryDeliveryUrl(openinaryConfig, openResult.path);
              storedIn.push("openinary");
              console.log(`Openinary upload successful: ${openinaryPath}`);
            } else {
              errors.push(`openinary: ${openResult.error || "unknown error"}`);
              console.error("Openinary upload failed:", openResult.error);
            }
          } else if (provider === "cloudinary") {
            // Signed with overwrite=false, as the browser-direct path is: an object already
            // stored under this public id is kept, never replaced.
            const signatureParams = [
              `folder=${folder}`,
              `overwrite=false`,
              `public_id=${uniquePublicId}`,
              `timestamp=${timestamp}`,
            ].sort().join("&");

            // Create SHA-1 signature
            const encoder = new TextEncoder();
            const data = encoder.encode(signatureParams + apiSecret);
            const hashBuffer = await crypto.subtle.digest("SHA-1", data);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            const signature = hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");

            // Determine upload endpoint
            const resourceType = resolved.upload.entry.kind === "video" ? "video" : "image";
            const uploadUrl = `https://api.cloudinary.com/v1_1/${cloudName}/${resourceType}/upload`;

            // Upload already-fetched bytes for externalUrl so Cloudinary never issues a second unguarded GET.
            const formData = new FormData();
            if (hasExternalUrl && payloadBytes !== null) {
              const uploadFileName = `${uniquePublicId}.${objectExt}`;
              formData.append(
                "file",
                new Blob([payloadBytes.slice().buffer as ArrayBuffer], { type: uploadMime }),
                uploadFileName,
              );
            } else {
              formData.append("file", uploadSource!);
            }
            // Non-null: the cloudinary branch is only reached when cloudinaryUsable was true.
            formData.append("api_key", apiKey!);
            formData.append("timestamp", timestamp.toString());
            formData.append("signature", signature);
            formData.append("folder", folder);
            formData.append("public_id", uniquePublicId);
            formData.append("overwrite", "false");

            console.log(`Uploading to Cloudinary: ${uploadUrl}`);
            // Bounded: Cloudinary fetches a URL source itself, and a stalled one must not
            // run the worker out of time.
            const uploadResponse = await fetch(uploadUrl, { method: "POST", body: formData, signal: AbortSignal.timeout(60_000) });
            if (uploadResponse.ok) {
              const uploaded = await uploadResponse.json();
              // Every call allocates a fresh public id, so an existing object is a collision,
              // not this upload: report it rather than register someone else's bytes.
              if (uploaded?.existing === true) {
                errors.push("cloudinary: an object with this name already exists");
                console.error(`Cloudinary refused to overwrite ${uniquePublicId}`);
                continue;
              }
              cloudinaryResult = uploaded;
              storedIn.push("cloudinary");
              console.log(`Cloudinary upload successful: ${uploaded?.secure_url}`);
            } else {
              const errorText = await uploadResponse.text();
              errors.push(`cloudinary: HTTP ${uploadResponse.status} ${errorText.slice(0, 200)}`);
              console.error("Cloudinary upload failed:", errorText);
            }
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          errors.push(`${provider}: ${msg}`);
          console.error(`${provider} upload error:`, e);
        }
      }
    } finally {
      if (unconsumedReader) {
        externalSession?.abort?.();
        await cancelStreamBestEffort(() => unconsumedReader!.cancel());
      } else if (externalStream && !externalStreamConsumed) {
        externalSession?.abort?.();
        await cancelStreamBestEffort(() => externalStream!.reader.cancel());
      }
      externalSession?.dispose();
    }

    // Resilient contract: success when at least one provider stored the bytes.
    if (storedIn.length === 0) {
      if (externalStream) {
        await logUploadRefusal(userId, "Streamed upload failed", { reason: "stream_failed", bytes: externalStream.byteCount, errors: errors.map((e) => e.slice(0, 200)) });
      }
      return new Response(JSON.stringify({ success: false, partial: false, storedIn, errors, error: externalStream ? streamFailureMessage(errors) : errors.join("; ") }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const preferOpeninaryRead = cdnPolicy.readPreference === "openinary";
    const primaryUrl = preferOpeninaryRead
      ? (openinaryUrl || cloudinaryResult?.secure_url)
      : (cloudinaryResult?.secure_url || openinaryUrl);
    const primaryPublicId: string | undefined = cloudinaryResult?.public_id ?? undefined;
    const bytesOut: number | undefined = cloudinaryResult?.bytes ?? payloadBytes?.length ?? incomingFileSize ?? undefined;

    // Store reference in database with platform/account tracking.
    // A replace swaps the loaded row instead of inserting, and ignores skipMediaFiles.
    let mediaFileId: string | null = null;
    const inspected = payloadBytes ?? externalStream?.prefix;
    const providerCodec = cloudinaryResult?.video?.codec;
    // A path-and-size match does not bind the adopted delivery object to the inspected bytes.
    const videoTrackConfirmed = resolved.upload.entry.kind === "video" && !openinaryAdopted && (
      (typeof providerCodec === "string" && providerCodec.trim().length > 0) ||
      (!!inspected && inspectVideoContainerTrack(inspected, { isPrefix: !!externalStream }) === "video")
    );
    if (replaceRow) {
      const facts: ReplaceUploadFacts = {
        userId, primaryUrl: primaryUrl ?? null, bytes: bytesOut ?? null, mimeType: uploadMime,
        storedFileType: resolved.upload.entry.storedFileType, kind: resolved.upload.entry.kind,
        width: cloudinaryResult?.width ?? null, height: cloudinaryResult?.height ?? null,
        format: cloudinaryResult?.format || objectExt, duration: cloudinaryResult?.duration ?? null,
        contentSha256, videoTrackConfirmed,
        storageBucket: cloudinaryResult ? "cloudinary" : "openinary", storedIn, errors,
        providersAttempted: effectiveProviders, cloudinaryPublicId: cloudinaryResult?.public_id ?? null,
        cloudinaryDeliveryUrl: cloudinaryResult?.secure_url ?? null, cloudinaryFallbackKey: `${folder}/${uniquePublicId}`,
        openinaryPath, openinaryUrl, openinaryFallbackKey, openinaryAdopted,
      };
      const outcome = await commitMediaReplace(dbAdmin, replaceRow, facts);
      return new Response(JSON.stringify(outcome.body), { status: outcome.status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    if (!skipMediaFiles && keyedLedgerCall) {
      // Keyed upload: commit media row, final provider rows and the receipt
      // atomically through the ledger RPC. No direct inserts and no repeated
      // quota charge; a failed finish leaves the pending claim blocked, so the
      // bytes are never deleted on an uncertain result.
      const writesVideoEvidence = resolved.upload.entry.kind === "video";
      const videoEvidence = writesVideoEvidence ? {
        video_track_version: 1,
        video_track_confirmed: videoTrackConfirmed,
      } : {};
      const finishProviders = effectiveProviders.map((provider) => {
        const ready = storedIn.includes(provider);
        return {
          provider,
          object_key: provider === "cloudinary"
            ? (cloudinaryResult?.public_id ?? `${folder}/${uniquePublicId}`)
            : (openinaryPath ?? openinaryFallbackKey),
          status: ready ? "ready" : "failed",
          delivery_url: provider === "cloudinary"
            ? (ready ? cloudinaryResult?.secure_url ?? null : null)
            : (ready ? openinaryUrl : null),
          bytes: bytesOut ?? null,
          mime_type: uploadMime,
        };
      });
      const requiredSatisfiedByFinish = requiredProviders.every((provider) => storedIn.includes(provider));
      const partialByFinish = !requiredSatisfiedByFinish || errors.length > 0;
      const finishOutcome = await keyedLedgerCall("finish", {
        claimId: keyedClaimId,
        media: {
          file_path: primaryUrl,
          file_type: resolved.upload.entry.storedFileType,
          file_size: bytesOut ?? null,
          mime_type: uploadMime,
          storage_bucket: cloudinaryResult ? "cloudinary" : "openinary",
          cloudinary_public_id: primaryPublicId ?? null,
          upload_date: todayDate,
          metadata: {
            width: cloudinaryResult?.width || null,
            height: cloudinaryResult?.height || null,
            format: cloudinaryResult?.format || objectExt,
            duration: cloudinaryResult?.duration || null,
            original_filename: originalFilename,
            kind: resolved.upload.entry.kind,
            ...videoEvidence,
            ...(contentSha256 ? { content_sha256: contentSha256 } : {}),
            ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
            ...(idempotencyKey && idempotencyFingerprint ? { idempotency_fingerprint: idempotencyFingerprint } : {}),
          },
        },
        providers: finishProviders,
        partial: partialByFinish,
        platforms,
        socialAccountIds,
      });
      if (finishOutcome.kind === "completed") {
        const response: UploadResponse = {
          success: true,
          url: finishOutcome.receipt.url,
          publicId: finishOutcome.receipt.publicId ?? undefined,
          cloudName: cloudName,
          mediaFileId: finishOutcome.receipt.mediaFileId,
          width: cloudinaryResult?.width,
          height: cloudinaryResult?.height,
          format: cloudinaryResult?.format || objectExt,
          bytes: bytesOut,
          duration: cloudinaryResult?.duration,
          isDuplicate: false,
          storedIn: finishOutcome.receipt.storedIn,
          partial: finishOutcome.receipt.partial,
          errors: errors.length ? errors : undefined,
        };
        return new Response(JSON.stringify(response), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (finishOutcome.kind === "replay") return keyedReplayResponse(finishOutcome.receipt, cloudName);
      const headerObject = { ...corsHeaders, "Content-Type": "application/json" };
      if (finishOutcome.kind === "quota") {
        // Only an explicit 23514 quota refusal from finish reaches here. The RPC rolled
        // back, so remove the bytes this request stored with the original cleanup guard
        // (an adopted Openinary object is never removed).
        const quotaRefusal = await quotaInsertRefusal(finishOutcome.message, () => deleteJustUploaded({
          storedIn,
          openinaryPath: openinaryAdopted ? null : openinaryPath,
          cloudinaryPublicId: cloudinaryResult?.public_id ?? null,
          kind: resolved.upload.entry.kind,
        }));
        if (quotaRefusal) {
          await logUploadRefusal(userId, "Daily upload limit reached", { reason: "media_quota" });
          return new Response(JSON.stringify(quotaRefusal.body), { status: quotaRefusal.status, headers: headerObject });
        }
      }
      if (finishOutcome.kind === "unavailable") {
        await logLedgerUnavailable(userId, "finish");
        return new Response(
          JSON.stringify({ success: false, code: "idempotency_lookup_unavailable", error: "Uploads are temporarily unavailable. Please try again.", retryable: true }),
          { status: 503, headers: headerObject },
        );
      }
      return ledgerRefusalResponse(finishOutcome);
    }
    if (!skipMediaFiles) {
      const writesVideoEvidence = resolved.upload.entry.kind === "video";
      const videoEvidence = writesVideoEvidence ? {
        video_track_version: 1,
        video_track_confirmed: videoTrackConfirmed,
      } : {};
      const { data: mediaRecord, error: dbError } = await (writesVideoEvidence ? dbAdmin : dbClient)
        .from("media_files")
        .insert({
          user_id: userId,
          file_path: primaryUrl,
          file_type: resolved.upload.entry.storedFileType,
          file_size: bytesOut ?? null,
          mime_type: uploadMime,
          storage_bucket: cloudinaryResult ? "cloudinary" : "openinary",
          cloudinary_public_id: primaryPublicId ?? null,
          // Stored de-duplicated: a legacy row may already hold repeats.
          platforms: [...new Set(platforms)],
          social_account_ids: [...new Set(socialAccountIds)],
          upload_date: todayDate,
          metadata: {
            width: cloudinaryResult?.width || null,
            height: cloudinaryResult?.height || null,
            format: cloudinaryResult?.format || objectExt,
            duration: cloudinaryResult?.duration || null,
            original_filename: originalFilename,
            kind: resolved.upload.entry.kind,
            ...videoEvidence,
            ...(contentSha256 ? { content_sha256: contentSha256 } : {}),
            ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
            // Binds the key to this exact request, so a later reuse for different inputs is
            // refused instead of silently serving these bytes.
            ...(idempotencyKey && idempotencyFingerprint ? { idempotency_fingerprint: idempotencyFingerprint } : {}),
          },
        })
        .select("id")
        .single();

      if (dbError) {
        const quotaRace = await quotaInsertRefusal(dbError.message ?? "", () => deleteJustUploaded({
          storedIn,
          openinaryPath: openinaryAdopted ? null : openinaryPath,
          cloudinaryPublicId: cloudinaryResult?.public_id ?? null,
          kind: resolved.upload.entry.kind,
        }));
        if (quotaRace) {
          await logUploadRefusal(userId, "Daily upload limit reached", { reason: "media_quota" });
          return new Response(JSON.stringify(quotaRace.body), {
            status: quotaRace.status,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        console.error("Database insert error:", dbError);
        return new Response(
          JSON.stringify({ success: false, error: `Database error: ${dbError.message}` }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      mediaFileId = mediaRecord.id;
      console.log(`Media file record created with ID: ${mediaFileId}`);

      const objectVersion = 1;
      const providerRows = effectiveProviders.map((provider) => ({
        media_file_id: mediaFileId,
        provider,
        object_version: objectVersion,
        object_key: provider === "cloudinary"
          ? (cloudinaryResult?.public_id ?? `${folder}/${uniquePublicId}`)
          : (openinaryPath ?? openinaryFallbackKey),
        status: "pending",
        bytes: bytesOut ?? null,
        mime_type: uploadMime,
      }));
      const { error: providerInsertError } = await dbAdmin.from("media_file_providers").insert(providerRows);
      if (providerInsertError) return new Response(JSON.stringify({ success: false, error: `Provider state error: ${providerInsertError.message}` }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      if (cloudinaryResult) {
        const { error: cloudinaryStatusError } = await dbAdmin.from("media_file_providers").update({ status: "ready", delivery_url: cloudinaryResult.secure_url }).eq("media_file_id", mediaFileId).eq("provider", "cloudinary").eq("object_version", objectVersion);
        if (cloudinaryStatusError) errors.push(`cloudinary status update: ${cloudinaryStatusError.message}`);
      }
      if (openinaryPath && openinaryUrl) {
        const { error: openinaryStatusError } = await dbAdmin.from("media_file_providers").update({ status: "ready", object_key: openinaryPath, delivery_url: openinaryUrl }).eq("media_file_id", mediaFileId).eq("provider", "openinary").eq("object_version", objectVersion);
        if (openinaryStatusError) errors.push(`openinary status update: ${openinaryStatusError.message}`);
      }
      // Durable retry record for any attempted-but-failed provider.
      for (const provider of effectiveProviders) {
        if (storedIn.includes(provider)) continue;
        const providerError = errors.find((e) => e.startsWith(`${provider}:`)) || "upload failed";
        await dbAdmin.from("media_file_providers").update({ status: "failed", error: providerError }).eq("media_file_id", mediaFileId).eq("provider", provider).eq("object_version", objectVersion);
      }
    }

    const requiredSatisfied = requiredProviders.every((provider) => storedIn.includes(provider));
    const response: UploadResponse = {
      success: true,
      url: primaryUrl ?? undefined,
      publicId: primaryPublicId,
      cloudName: cloudName,
      mediaFileId: mediaFileId ?? undefined, // Database UUID (omitted if skipped)
      width: cloudinaryResult?.width,
      height: cloudinaryResult?.height,
      format: cloudinaryResult?.format || objectExt,
      bytes: bytesOut,
      duration: cloudinaryResult?.duration, // For videos
      isDuplicate: false,
      storedIn,
      partial: !requiredSatisfied || errors.length > 0,
      errors: errors.length ? errors : undefined,
    };

    return new Response(JSON.stringify(response), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error) {
    console.error("Cloudinary upload error:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return new Response(
      JSON.stringify({ success: false, error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
}

// Production passes no deps, so the handler uses the pinned SSRF transport and real DNS.
// Tests call the exported `handleCloudinaryUpload` directly to inject both.
Deno.serve((req: Request) => handleCloudinaryUpload(req));
