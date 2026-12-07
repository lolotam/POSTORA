import {
  type InstagramAccountCapability, parseInstagramAccountCapability, type ServiceRpcCaller,
} from "../_shared/facebookUserCredentialStore.ts";
import type { MetaOAuthReceipt } from "../_shared/metaOAuthAttemptStore.ts";
import {
  describePermissionEvidenceShape,
  parseDirectGrantedPermissions,
  type PermissionEvidenceShape,
  readServiceEnvelope,
} from "../_shared/metaOAuthProtectedBoundary.ts";
import type { InstagramPermissionEvidence } from "../_shared/instagramCapabilityLifecycle.ts";

export type DirectPermissionOutcome =
  | { status: "ok"; insights_granted: boolean }
  | { status: "unknown" | "unconfirmed" | "stale" };

/** What the token exchange of THIS callback reported, bound to the identity it returned. */
export interface DirectPermissionEvidence {
  canonicalId: string;
  grantedPermissions: string[] | null;
}

/**
 * What a token exchange carried about the permissions it granted.
 *
 * `grantedScopes` is what Meta actually granted, or null when the exchange
 * carried no permission evidence at all. `permissionEvidenceShape` is the JSON
 * type of the raw field, never its values. `evidence` is the capability
 * evidence the same facts produce.
 */
export interface DirectExchangePermissions {
  grantedScopes: string[] | null;
  permissionEvidenceShape: PermissionEvidenceShape;
  evidence: InstagramPermissionEvidence;
}

export interface DirectProviderIdentity {
  kind: "ok" | "personal" | "error";
  canonicalId: string | null;
  igid: string | null;
  username: string | null;
  profilePictureUrl: string | null;
  token: string | null;
  expiresIn: number | null;
  /**
   * The permissions Meta actually granted, or null when Meta did not answer
   * with a permission list. An empty list and "no answer" are different
   * facts, so they are not the same value.
   */
  grantedScopes: string[] | null;
  /** The JSON type the exchange carried in `permissions`, never its values. */
  permissionEvidenceShape: PermissionEvidenceShape;
  /** The capability permission evidence derived once from the exchange response. */
  evidence: InstagramPermissionEvidence;
  message: string | null;
}

interface InstagramProfileResponse {
  id?: string;
  user_id?: string;
  username?: string;
  account_type?: string;
  profile_picture_url?: string;
  error?: unknown;
}

export interface DirectIdentityExchangeInput {
  code: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
  fetcher?: typeof fetch;
}

type RecordInput = {
  userId: string;
  receipt: MetaOAuthReceipt;
  evidence: DirectPermissionEvidence;
  rpc: ServiceRpcCaller;
  now?: () => Date;
};

const WRITE_RPC = "write_instagram_account_capability";
const DIRECT_INSIGHTS_SCOPE = "instagram_business_manage_insights";
// ICG01: the capability generation moved on. ICG02: the evidence predates the live generation.
const STALE_CODES = new Set(["ICG01", "ICG02"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The raw `permissions` field of a token exchange response.
 *
 * Meta documents the field on the token response itself. Some responses carry
 * the token inside a `data` array instead, so the first entry is read too.
 */
function readExchangePermissions(tokenData: unknown): unknown {
  if (!isRecord(tokenData)) return undefined;
  if (tokenData.permissions !== undefined) return tokenData.permissions;
  const data = tokenData.data;
  if (!Array.isArray(data) || data.length === 0 || !isRecord(data[0])) return undefined;
  return data[0].permissions;
}

/**
 * The permission evidence a direct token exchange carries.
 *
 * The exchange is the only source of truth here. A response without a
 * permission list is NOT a denial and NOT a failed read: Meta simply did not
 * answer, so the capability stays in its unknown state instead of being told
 * that the grant failed. That is the difference between "we do not know" and
 * "nothing was granted", and only one of them may be published.
 */
export function extractDirectExchangePermissions(tokenData: unknown): DirectExchangePermissions {
  const raw = readExchangePermissions(tokenData);
  const grantedScopes = parseDirectGrantedPermissions(raw);
  return {
    grantedScopes,
    permissionEvidenceShape: describePermissionEvidenceShape(raw),
    evidence: grantedScopes === null ? { state: "unknown" } : { state: "ok", grantedScopes },
  };
}

/**
 * Exchanges a legacy direct Instagram OAuth code for token, profile, and
 * single-source permission evidence read strictly from the exchange response.
 */
export async function exchangeDirectIdentity(input: DirectIdentityExchangeInput): Promise<DirectProviderIdentity> {
  const transport = input.fetcher ?? fetch;
  const tokenResp = await transport("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: input.appId,
      client_secret: input.appSecret,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
      code: input.code,
    }),
  });
  const tokenData = await tokenResp.json();
  if (tokenData.error_message || tokenData.error) {
    return {
      kind: "error",
      canonicalId: null,
      igid: null,
      username: null,
      profilePictureUrl: null,
      token: null,
      expiresIn: null,
      grantedScopes: null,
      permissionEvidenceShape: "missing",
      evidence: { state: "unknown" },
      message: "Instagram rejected the authorization code.",
    };
  }

  const shortLivedToken = tokenData.access_token as string;
  const longLivedUrl = new URL("https://graph.instagram.com/v22.0/access_token");
  longLivedUrl.searchParams.set("grant_type", "ig_exchange_token");
  longLivedUrl.searchParams.set("client_secret", input.appSecret);
  longLivedUrl.searchParams.set("access_token", shortLivedToken);
  const longLivedResp = await transport(longLivedUrl.toString());
  const longLivedData = await longLivedResp.json();
  const finalAccessToken = (longLivedData.access_token as string) || shortLivedToken;
  const expiresIn = (longLivedData.expires_in as number) || 5184000;

  // Read permissions strictly from the token exchange response: graph.instagram.com
  // exposes no `/me/permissions` endpoint, and omitting `permissions` is `unknown`, never `failed`.
  const { grantedScopes, permissionEvidenceShape, evidence } = extractDirectExchangePermissions(tokenData);

  const profileUrl = new URL("https://graph.instagram.com/v22.0/me");
  profileUrl.searchParams.set("fields", "id,user_id,username,account_type,profile_picture_url");
  profileUrl.searchParams.set("access_token", finalAccessToken);
  const profileResp = await transport(profileUrl.toString());
  const profileData = (await profileResp.json()) as InstagramProfileResponse;

  if (profileData.account_type === "PERSONAL") {
    return {
      kind: "personal",
      canonicalId: null,
      igid: null,
      username: null,
      profilePictureUrl: null,
      token: finalAccessToken,
      expiresIn,
      grantedScopes,
      permissionEvidenceShape,
      evidence,
      message: null,
    };
  }

  return {
    kind: "ok",
    canonicalId: profileData.id ? String(profileData.id) : null,
    igid: profileData.user_id ? String(profileData.user_id) : null,
    username: profileData.username ?? null,
    profilePictureUrl: profileData.profile_picture_url ?? null,
    token: finalAccessToken,
    expiresIn,
    grantedScopes,
    permissionEvidenceShape,
    evidence,
    message: null,
  };
}

/** The evidence came from this callback's exchange, for the direct account its commit named. */
function belongsToDirectCommit(receipt: MetaOAuthReceipt, evidence: DirectPermissionEvidence): boolean {
  return receipt.platform === "instagram" && receipt.flow === "instagram_direct"
    && receipt.loginKind === "direct" && !!receipt.socialAccountId
    && receipt.capabilityGeneration !== null && receipt.platformUserId === evidence.canonicalId;
}

function isStaleRefusal(envelope: unknown): boolean {
  return isRecord(envelope) && isRecord(envelope.error) && typeof envelope.error.code === "string"
    && STALE_CODES.has(envelope.error.code);
}

/** The projection the write returned is exactly the evidence that was sent, on the committed generation. */
function provesEvidenceLanded(
  capability: InstagramAccountCapability,
  receipt: MetaOAuthReceipt,
  grantedScopes: string[],
  scopesReadAt: string,
): boolean {
  return capability.socialAccountId === receipt.socialAccountId && capability.loginKind === "direct"
    && capability.credentialGeneration === receipt.capabilityGeneration
    && capability.permissionReadState === "ok" && capability.scopesAuthoritative
    && Date.parse(capability.scopesReadAt ?? "") === Date.parse(scopesReadAt)
    && [...capability.grantedScopes].sort().join(",") === grantedScopes.join(",");
}

/**
 * Records the permissions a direct Instagram Login exchange reported as granted.
 *
 * The write is fenced on the capability generation the commit receipt names,
 * so evidence from this callback can never land on a later reconnect. The
 * evidence time is taken after the commit: the commit itself opens the
 * generation, and the database refuses evidence older than that boundary.
 * No evidence leaves the capability unknown; nothing here ever writes a denial.
 */
export async function recordDirectInstagramPermissions(input: RecordInput): Promise<DirectPermissionOutcome> {
  const { receipt, evidence } = input;
  if (!belongsToDirectCommit(receipt, evidence)) return { status: "unconfirmed" };
  const grantedScopes = evidence.grantedPermissions;
  if (grantedScopes === null) return { status: "unknown" };
  const scopesReadAt = (input.now?.() ?? new Date()).toISOString();
  try {
    const envelope = await input.rpc(WRITE_RPC, {
      p_user_id: input.userId,
      p_social_account_id: receipt.socialAccountId,
      p_payload: {
        login_kind: "direct",
        permission_read_state: "ok",
        granted_scopes: grantedScopes,
        scopes_read_at: scopesReadAt,
        expected_credential_generation: receipt.capabilityGeneration,
      },
    });
    if (isStaleRefusal(envelope)) return { status: "stale" };
    const written = readServiceEnvelope(envelope);
    if (written.status !== "row") return { status: "unconfirmed" };
    const capability = parseInstagramAccountCapability(WRITE_RPC, written.row);
    if (!provesEvidenceLanded(capability, receipt, grantedScopes, scopesReadAt)) return { status: "unconfirmed" };
    return { status: "ok", insights_granted: capability.grantedScopes.includes(DIRECT_INSIGHTS_SCOPE) };
  } catch {
    // The account commit is already durable. An uncertain write is never replayed.
    return { status: "unconfirmed" };
  }
}
