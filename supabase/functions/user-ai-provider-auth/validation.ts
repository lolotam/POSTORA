import { z } from "npm:zod@3.23.8";
import { USER_MODEL_ID_REGEX } from "../_shared/ai-routing-errors.ts";
import { USER_OAUTH_PROVIDERS, type UserOAuthProviderId } from "../_shared/aiOAuth/clients.ts";

export const USER_AUTH_ACTIONS = [
  "capabilities",
  "start",
  "finish",
  "start_device",
  "poll",
  "cancel_device",
  "disconnect",
  "test",
  "list_models",
] as const;

export type UserAuthAction = typeof USER_AUTH_ACTIONS[number];

export type RefusalReason =
  | "unauthenticated"
  | "service_role_token"
  | "invalid_body"
  | "unknown_provider"
  | "flag_off"
  | "provider_disabled"
  | "flag_read_failed"
  | "rate_limited"
  | "state_mismatch"
  | "state_expired"
  | "exchange_failed"
  | "not_connected"
  | "status_read_failed"
  | "too_many_pending";

const UserOAuthProviderSchema = z.enum(USER_OAUTH_PROVIDERS);

const CapabilitiesSchema = z.object({
  action: z.literal("capabilities"),
  supports_device_code: z.boolean().optional(),
});

const StartSchema = z.object({
  action: z.literal("start"),
  oauth_provider: UserOAuthProviderSchema,
});

const FinishSchema = z.object({
  action: z.literal("finish"),
  oauth_provider: UserOAuthProviderSchema,
  pasted: z.string().trim().min(1).max(4096),
});

const StartDeviceSchema = z.object({
  action: z.literal("start_device"),
  oauth_provider: UserOAuthProviderSchema,
});

const PollSchema = z.object({
  action: z.literal("poll"),
  oauth_provider: UserOAuthProviderSchema,
  attempt: z.string().trim().min(1).max(128).optional(),
  attempt_id: z.string().trim().min(1).max(128).optional(),
}).refine((val) => Boolean(val.attempt || val.attempt_id), {
  message: "attempt is required",
});

const CancelDeviceSchema = z.object({
  action: z.literal("cancel_device"),
  oauth_provider: UserOAuthProviderSchema,
  attempt: z.string().trim().min(1).max(128).optional(),
  attempt_id: z.string().trim().min(1).max(128).optional(),
});

const DisconnectSchema = z.object({
  action: z.literal("disconnect"),
  oauth_provider: UserOAuthProviderSchema,
});

const TestSchema = z.object({
  action: z.literal("test"),
  oauth_provider: UserOAuthProviderSchema,
  model_id: z.string().trim().regex(USER_MODEL_ID_REGEX).optional(),
});

const ListModelsSchema = z.object({
  action: z.literal("list_models"),
  oauth_provider: UserOAuthProviderSchema,
});

export type ParsedUserAuthRequest =
  | { action: "capabilities"; supports_device_code?: boolean }
  | { action: "start"; oauth_provider: UserOAuthProviderId }
  | { action: "finish"; oauth_provider: UserOAuthProviderId; pasted: string }
  | { action: "start_device"; oauth_provider: UserOAuthProviderId }
  | { action: "poll"; oauth_provider: UserOAuthProviderId; attempt: string }
  | { action: "cancel_device"; oauth_provider: UserOAuthProviderId; attempt?: string }
  | { action: "disconnect"; oauth_provider: UserOAuthProviderId }
  | { action: "test"; oauth_provider: UserOAuthProviderId; model_id?: string }
  | { action: "list_models"; oauth_provider: UserOAuthProviderId };

export type ParseUserAuthOutcome =
  | { ok: true; data: ParsedUserAuthRequest }
  | { ok: false; reason: "invalid_body" | "unknown_provider"; action: string };

const ACTIONS_REQUIRING_PROVIDER = new Set<string>([
  "start",
  "finish",
  "start_device",
  "poll",
  "cancel_device",
  "disconnect",
  "test",
  "list_models",
]);

export function isUserOAuthProvider(value: unknown): value is UserOAuthProviderId {
  return typeof value === "string" && (USER_OAUTH_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Validates request payloads before any database or network call.
 * Refuses `xai` and any provider outside USER_OAUTH_PROVIDERS with `unknown_provider`.
 */
export function parseUserAuthRequest(body: unknown): ParseUserAuthOutcome {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, reason: "invalid_body", action: "unknown" };
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.action !== "string" || !(USER_AUTH_ACTIONS as readonly string[]).includes(raw.action)) {
    return { ok: false, reason: "invalid_body", action: "unknown" };
  }
  const action = raw.action as UserAuthAction;

  if (ACTIONS_REQUIRING_PROVIDER.has(action)) {
    if (typeof raw.oauth_provider !== "string") {
      return { ok: false, reason: "invalid_body", action };
    }
    if (!isUserOAuthProvider(raw.oauth_provider)) {
      return { ok: false, reason: "unknown_provider", action };
    }
  }

  switch (action) {
    case "capabilities": {
      const parsed = CapabilitiesSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "start": {
      const parsed = StartSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "finish": {
      const parsed = FinishSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "start_device": {
      const parsed = StartDeviceSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "poll": {
      const parsed = PollSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, reason: "invalid_body", action };
      const attempt = (parsed.data.attempt ?? parsed.data.attempt_id)!;
      return { ok: true, data: { action: "poll", oauth_provider: parsed.data.oauth_provider, attempt } };
    }
    case "cancel_device": {
      const parsed = CancelDeviceSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, reason: "invalid_body", action };
      const attempt = parsed.data.attempt ?? parsed.data.attempt_id;
      return { ok: true, data: { action: "cancel_device", oauth_provider: parsed.data.oauth_provider, ...(attempt ? { attempt } : {}) } };
    }
    case "disconnect": {
      const parsed = DisconnectSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "test": {
      const parsed = TestSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
    case "list_models": {
      const parsed = ListModelsSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, data: parsed.data }
        : { ok: false, reason: "invalid_body", action };
    }
  }
}
