import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import {
  OAUTH_PROVIDER_TO_CODE,
  USER_OAUTH_PROVIDERS,
  codeForOAuthProvider,
  type DeviceAttempt,
  type DevicePollResult,
  type ProviderModel,
  type UserAiOAuthGateway,
  type UserOAuthCapabilities,
  type UserOAuthConnection,
  type UserOAuthFlow,
  type UserOAuthProviderId,
} from "../application/ports";

const GENERIC_FAILURE = "USER_AI_OAUTH_REQUEST_FAILED";
export const USER_AI_OAUTH_INVALID_RESPONSE = "USER_AI_OAUTH_INVALID_RESPONSE";

const flowSchema = z.enum(["device_code", "pkce_paste", "pkce_callback"]);

const connectionSchema = z.object({
  status: z.enum(["connected", "reauth_required"]),
  account_label: z.string().nullable(),
  expires_at: z.string().nullable(),
  connected_at: z.string(),
});

const capabilityEntrySchema = z
  .object({
    oauth_provider: z.enum(USER_OAUTH_PROVIDERS),
    provider_code: z.enum(["openai", "claude", "openrouter", "moonshot", "zai", "minimax"]),
    flow: flowSchema,
    fallback_flow: z.literal("pkce_paste").nullable(),
    enabled: z.boolean(),
    supports_tools: z.boolean(),
    connection: connectionSchema.nullable(),
  })
  .refine(
    (entry) => OAUTH_PROVIDER_TO_CODE[entry.oauth_provider] === entry.provider_code,
    { message: "oauth_provider and provider_code do not match" },
  );

const capabilitiesSchema = z.object({
  enabled: z.boolean(),
  providers: z.array(capabilityEntrySchema),
});

const startSchema = z.object({
  authorize_url: z.string().url(),
  flow: flowSchema,
});

const finishSchema = z.object({
  connection: connectionSchema,
});

const startDeviceSchema = z.object({
  attempt: z.string().min(1),
  verification_uri: z.string().url(),
  user_code: z.string().nullable(),
  interval: z.number().positive(),
  expires_at: z.string().min(1),
  flow: flowSchema.optional(),
});

const pollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), interval: z.number().positive() }),
  z.object({ status: z.literal("slow_down") }),
  z.object({ status: z.literal("connected"), connection: connectionSchema }),
  z.object({ status: z.literal("expired"), message: z.string() }),
  z.object({ status: z.literal("denied"), message: z.string() }),
]);

const cancelDeviceSchema = z.object({
  cancelled: z.boolean(),
});

const disconnectSchema = z.object({
  disconnected: z.boolean(),
});

const testSchema = z.object({
  ok: z.boolean(),
  model: z.string().optional(),
  error: z.string().optional(),
});

const listModelsSchema = z.object({
  models: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
    }),
  ),
  source: z.enum(["live", "fallback"]),
});

function failure(code = GENERIC_FAILURE): Error {
  return Object.assign(new Error(code), { code });
}

async function serverErrorCode(error: unknown): Promise<string> {
  const response = (error as { context?: unknown } | null)?.context;
  if (response instanceof Response) {
    if (response.status === 429) return "429";
    const envelope = await response.clone().json().catch(() => null);
    const code = (envelope as { error?: unknown } | null)?.error;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return GENERIC_FAILURE;
}

async function invoke<T>(body: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("user-ai-provider-auth", {
    body,
    timeout: 30_000,
  });
  if (error) {
    throw failure(await serverErrorCode(error));
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw failure(USER_AI_OAUTH_INVALID_RESPONSE);
  }
  return parsed.data;
}

/**
 * Browser gateway for user-scope AI OAuth connections.
 * Tokens never cross this boundary; every read failure throws a coded error.
 */
export function createUserAiOAuthGateway(): UserAiOAuthGateway {
  return {
    async capabilities(): Promise<UserOAuthCapabilities> {
      return await invoke({ action: "capabilities" }, capabilitiesSchema) as UserOAuthCapabilities;
    },
    async start(provider: UserOAuthProviderId): Promise<{ authorize_url: string; flow: UserOAuthFlow }> {
      return await invoke({ action: "start", oauth_provider: provider }, startSchema) as {
        authorize_url: string;
        flow: UserOAuthFlow;
      };
    },
    async finish(provider: UserOAuthProviderId, pasted: string): Promise<{ connection: UserOAuthConnection }> {
      return await invoke({ action: "finish", oauth_provider: provider, pasted }, finishSchema) as {
        connection: UserOAuthConnection;
      };
    },
    async startDevice(provider: UserOAuthProviderId): Promise<DeviceAttempt> {
      return await invoke({ action: "start_device", oauth_provider: provider }, startDeviceSchema) as DeviceAttempt;
    },
    async poll(provider: UserOAuthProviderId, attempt: string): Promise<DevicePollResult> {
      return await invoke({ action: "poll", oauth_provider: provider, attempt }, pollSchema) as DevicePollResult;
    },
    async cancelDevice(provider: UserOAuthProviderId, attempt?: string): Promise<{ cancelled: boolean }> {
      const body: Record<string, unknown> = { action: "cancel_device", oauth_provider: provider };
      if (attempt) body.attempt = attempt;
      return await invoke(body, cancelDeviceSchema) as { cancelled: boolean };
    },
    async disconnect(provider: UserOAuthProviderId): Promise<{ disconnected: boolean }> {
      return await invoke({ action: "disconnect", oauth_provider: provider }, disconnectSchema) as {
        disconnected: boolean;
      };
    },
    async test(provider: UserOAuthProviderId, modelId?: string): Promise<{ ok: boolean; model?: string; error?: string }> {
      const body: Record<string, unknown> = { action: "test", oauth_provider: provider };
      if (modelId) body.model_id = modelId;
      return await invoke(body, testSchema) as { ok: boolean; model?: string; error?: string };
    },
    async listModels(provider: UserOAuthProviderId): Promise<{ models: ProviderModel[]; source: "live" | "fallback" }> {
      const parsed = await invoke({ action: "list_models", oauth_provider: provider }, listModelsSchema);
      const providerCode = codeForOAuthProvider(provider);
      const models: ProviderModel[] = parsed.models
        .map((m) => ({
          id: `${providerCode}:oauth:${m.id}`,
          model_id: m.id,
          name: m.name || m.id,
          provider_code: providerCode,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { models, source: parsed.source };
    },
  };
}
