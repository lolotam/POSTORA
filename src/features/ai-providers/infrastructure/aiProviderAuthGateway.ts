import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";

/**
 * The OAuth provider ids that own a subscription login.
 */
export type OAuthProviderId =
  | "anthropic"
  | "openai-codex"
  | "openrouter"
  | "kimi-coding"
  | "minimax-code"
  | "zai-coding";

/**
 * How the authorization result comes back: a paste box, a redirect to our
 * own callback route, or a server-polled device/browser-approval session.
 */
export type OAuthFlow = "pkce_paste" | "pkce_callback" | "device_code";
export type CapabilityOAuthFlow = OAuthFlow | "unknown";

const KNOWN_FLOWS: readonly OAuthFlow[] = ["pkce_paste", "pkce_callback", "device_code"];
function parseKnownFlow(value: unknown): OAuthFlow | null {
  return typeof value === "string" && (KNOWN_FLOWS as readonly string[]).includes(value)
    ? (value as OAuthFlow)
    : null;
}

// The edge function's responses are validated at this boundary, so a contract
// drift fails here with one stable code instead of deep inside a component.
const capabilityFields = z.object({
  provider_code: z.enum(["claude", "openai", "openrouter", "moonshot", "minimax", "zai"]),
  oauth_provider: z.enum([
    "anthropic",
    "openai-codex",
    "openrouter",
    "kimi-coding",
    "minimax-code",
    "zai-coding",
  ]),
  /** Null when the ai_providers row has no name. */
  name: z.string().nullable(),
  /** The admin's ai_providers.is_active switch for this provider. */
  active: z.boolean(),
  status: z.enum(["not_connected", "connected", "reauth_required"]),
  account_label: z.string().nullable(),
  expires_at: z.string().nullable(),
  models: z.array(z.string()),
  models_synced_at: z.string().nullable().optional(),
  models_error: z.string().nullable().optional(),
  // An edge function deployed before this field existed sends none; every
  // provider it knew then was a paste flow. Unknown future flows resolve to
  // "unknown" instead of breaking capabilities for every other provider.
  flow: z.string().optional(),
  preferred_flow: z.string().optional(),
  supports_paste_fallback: z.boolean().optional(),
  /**
   * Whether the provider also carries an API key. Null when the status could
   * not be read, and optional so a function that predates the field still
   * parses: an unknown answer keeps the provider in the API-key group.
   */
  has_api_key: z.boolean().nullable().optional(),
});
// The pairs are fixed: the UI finds a capability by oauth_provider, so a row
// that names the wrong one would show one provider's login under another.
const OAUTH_PROVIDER_OF: Record<z.infer<typeof capabilityFields>["provider_code"], OAuthProviderId> = {
  claude: "anthropic",
  openai: "openai-codex",
  openrouter: "openrouter",
  moonshot: "kimi-coding",
  minimax: "minimax-code",
  zai: "zai-coding",
};
const capabilitySchema = capabilityFields
  .refine(
    (row) => OAUTH_PROVIDER_OF[row.provider_code] === row.oauth_provider,
    { message: "provider_code and oauth_provider do not belong together" },
  )
  .transform(({ preferred_flow, flow, ...rest }): Omit<typeof rest, never> & { flow: CapabilityOAuthFlow } => {
    const resolved: CapabilityOAuthFlow =
      preferred_flow === undefined && flow === undefined
        ? "pkce_paste"
        : parseKnownFlow(preferred_flow) ?? parseKnownFlow(flow) ?? "unknown";
    return { ...rest, flow: resolved };
  });
const KNOWN_PROVIDER_CODES: readonly unknown[] = capabilityFields.shape.provider_code.options;

const capabilitiesSchema = z.object({
  enabled: z.boolean(),
  // The edge function and this bundle deploy separately. A provider this
  // bundle does not know yet is dropped on its own instead of failing the
  // whole list and hiding every other subscription. A known provider that
  // breaks the contract still fails the read: that is drift, not an absence.
  providers: z.array(z.unknown()).transform((rows, ctx) =>
    rows.flatMap((row) => {
      const parsed = capabilitySchema.safeParse(row);
      if (parsed.success) return [parsed.data];
      const code = (row as { provider_code?: unknown } | null)?.provider_code;
      if (KNOWN_PROVIDER_CODES.includes(code)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "malformed capability" });
      }
      return [];
    }),
  ),
});
const startSchema = z.object({
  authorize_url: z.string().url(),
  // Same rolling-deploy default as the capability's flow.
  flow: z.enum(["pkce_paste", "pkce_callback", "device_code"]).default("pkce_paste"),
});
const startDeviceSchema = z.object({
  attempt_id: z.string().min(1),
  verification_uri: z.string().url(),
  user_code: z.string().nullable(),
  interval_sec: z.number().positive(),
  expires_at: z.string(),
  expires_in_sec: z.number().nonnegative().optional(),
});
const pollDeviceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), interval_sec: z.number().positive() }),
  z.object({ status: z.literal("slow_down"), interval_sec: z.number().positive() }),
  z.object({ status: z.literal("expired"), message: z.string() }),
  z.object({ status: z.literal("denied"), message: z.string() }),
  z.object({ status: z.literal("connected"), account_label: z.string().nullable() }),
]);
const finishSchema = z.object({ status: z.literal("connected"), account_label: z.string().nullable() });
const cancelDeviceSchema = z.object({ status: z.literal("cancelled") });
const disconnectSchema = z.object({ status: z.literal("not_connected") });
const testSchema = z.object({ ok: z.boolean(), latency_ms: z.number(), error: z.string().optional() });
const syncModelsSchema = z.object({
  models: z.number().default(0),
  synced_at: z.string().nullable().optional(),
  // A failed refresh answers with its stable code and no catalogue.
  error: z.string().nullable().optional(),
  // A read problem the refresh absorbed: the catalogue was written anyway.
  warning: z.string().nullable().optional(),
});

/** One provider's subscription-login state, as the admin UI needs it. */
export type AiOAuthCapability = z.infer<typeof capabilitySchema>;
export type AiOAuthCapabilities = z.infer<typeof capabilitiesSchema>;
export type AiOAuthStartResult = z.infer<typeof startSchema>;
export type AiOAuthStartDeviceResult = z.infer<typeof startDeviceSchema>;
export type AiOAuthPollDeviceResult = z.infer<typeof pollDeviceSchema>;
export type AiOAuthFinishResult = z.infer<typeof finishSchema>;
export type AiOAuthTestResult = z.infer<typeof testSchema>;
export type AiOAuthSyncModelsResult = z.infer<typeof syncModelsSchema>;

const GENERIC_FAILURE = "AI_PROVIDER_AUTH_REQUEST_FAILED";
export const INVALID_RESPONSE = "AI_PROVIDER_AUTH_INVALID_RESPONSE";

/**
 * The function answers a refusal with `{ error: "<stable code>" }` and a
 * non-2xx status. supabase-js hands the HTTP failures back as a generic
 * FunctionsHttpError, so the code is read out of the response envelope
 * instead of the error message.
 */
async function serverErrorCode(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    const envelope = await context.clone().json().catch(() => null);
    const code = (envelope as { error?: unknown } | null)?.error;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return GENERIC_FAILURE;
}

async function invoke<T>(body: Record<string, unknown>, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("ai-provider-auth", { body });
  if (error) throw new Error(await serverErrorCode(error));
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(INVALID_RESPONSE);
  return parsed.data;
}

/**
 * The admin AI subscription gateway. Tokens never cross this boundary: the
 * edge function keeps them in Vault and returns only status, labels and model
 * ids (spec §8).
 */
export const aiProviderAuthGateway: {
  capabilities(options?: { refreshModels?: boolean }): Promise<AiOAuthCapabilities>;
  start(provider: OAuthProviderId): Promise<AiOAuthStartResult>;
  finish(provider: OAuthProviderId, pasted: string): Promise<AiOAuthFinishResult>;
  startDevice(provider: OAuthProviderId): Promise<AiOAuthStartDeviceResult>;
  poll(provider: OAuthProviderId, attemptId: string): Promise<AiOAuthPollDeviceResult>;
  cancelDevice(provider: OAuthProviderId, attemptId?: string): Promise<void>;
  disconnect(provider: OAuthProviderId): Promise<void>;
  test(provider: OAuthProviderId, modelId: string): Promise<AiOAuthTestResult>;
  syncModels(provider: OAuthProviderId): Promise<AiOAuthSyncModelsResult>;
} = {
  capabilities(options) {
    return invoke(
      options?.refreshModels
        ? { action: "capabilities", refresh_models: true, supports_device_code: true }
        : { action: "capabilities", supports_device_code: true },
      capabilitiesSchema,
    );
  },
  start(provider) {
    return invoke({ action: "start", oauth_provider: provider }, startSchema);
  },
  finish(provider, pasted) {
    return invoke({ action: "finish", oauth_provider: provider, pasted }, finishSchema);
  },
  startDevice(provider) {
    return invoke({ action: "start_device", oauth_provider: provider }, startDeviceSchema);
  },
  poll(provider, attemptId) {
    return invoke({ action: "poll", oauth_provider: provider, attempt_id: attemptId }, pollDeviceSchema);
  },
  async cancelDevice(provider, attemptId) {
    await invoke(
      attemptId
        ? { action: "cancel_device", oauth_provider: provider, attempt_id: attemptId }
        : { action: "cancel_device", oauth_provider: provider },
      cancelDeviceSchema,
    );
  },
  async disconnect(provider) {
    await invoke({ action: "disconnect", oauth_provider: provider }, disconnectSchema);
  },
  test(provider, modelId) {
    return invoke({ action: "test", oauth_provider: provider, model_id: modelId }, testSchema);
  },
  async syncModels(provider) {
    const result = await invoke({ action: "sync_models", oauth_provider: provider }, syncModelsSchema);
    // The function answers 200 with the stable code when the refresh failed.
    // A warning is not a failure, so it travels with the result instead.
    if (result.error) throw new Error(result.error);
    return result;
  },
};
