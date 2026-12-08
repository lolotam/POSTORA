import { complete, stream, getModel } from "npm:@mariozechner/pi-ai@0.73.1";
import { redactProviderError, redactSensitiveTokens, sanitizeErrorCode, sanitizeHeaderValue } from "../ai-routing-errors.ts";
import { OAUTH_PROVIDER_CODE, supportsOAuthToolTransport, type OAuthProviderId } from "./clients.ts";
import { CODEX_CLIENT_VERSION, resolveOAuthModelTemplate } from "./models.ts";
import { needsToolTransport, OAuthContinuation, type OAuthCredentialScope, parseArguments, ToolContractError, toolDefinitions, toToolContext, validatedTranscript, type TranscriptMessage } from "./toolTranscript.ts";
import { raceSignal } from "../deadline.ts";
export { raceSignal } from "../deadline.ts";

/** Upstream HTTP failure preserved cleanly across the OAuth tier boundary. */
export class UpstreamHttpError extends Error {
  constructor(
    readonly status: number,
    readonly upstreamCode: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "UpstreamHttpError";
  }
}

export const CODING_PLAN_ENDPOINTS = {
  moonshot: "https://api.kimi.ai/coding/v1/chat/completions",
  "kimi-coding": "https://api.kimi.ai/coding/v1/chat/completions",
  minimax: "https://api.minimax.io/v1/chat/completions",
  "minimax-code": "https://api.minimax.io/v1/chat/completions",
  zai: "https://api.z.ai/api/coding/paas/v4/chat/completions",
  "zai-coding": "https://api.z.ai/api/coding/paas/v4/chat/completions",
} as const;

const OPENAI_COMPAT_ENDPOINTS: Partial<Record<OAuthProviderId, string>> = {
  "kimi-coding": CODING_PLAN_ENDPOINTS["kimi-coding"],
  "minimax-code": CODING_PLAN_ENDPOINTS["minimax-code"],
  "zai-coding": CODING_PLAN_ENDPOINTS["zai-coding"],
};

export function codingPlanOAuthProvider(provider: string): "kimi-coding" | "zai-coding" | "minimax-code" | null {
  if (provider === "moonshot" || provider === "kimi-coding") return "kimi-coding";
  if (provider === "zai" || provider === "zai-coding") return "zai-coding";
  if (provider === "minimax" || provider === "minimax-code") return "minimax-code";
  return null;
}

/**
 * Shared text-only bearer transport for Kimi Code, GLM Coding Plan, and MiniMax
 * Coding Plan so both user API keys and user OAuth credentials share identical
 * fixed endpoints, redirect refusal, MiniMax reasoning_split, and <think> stripping.
 */
export async function callCodingPlanBearer(
  provider: string,
  modelId: string,
  openAiBody: Record<string, unknown>,
  apiKey: string,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const oauthProvider = codingPlanOAuthProvider(provider);
  if (!oauthProvider) {
    throw new Error(`Unsupported coding-plan provider: ${provider}`);
  }
  const deps = defaultPiCallDeps({ allowedModels: { [oauthProvider]: [modelId] } });
  return await callPiOAuth(deps, oauthProvider, modelId, openAiBody, apiKey, timeoutMs, outerSignal, {
    toolsEnabled: false,
    scope: "user",
  });
}

function isOAuthProviderId(value: string): value is OAuthProviderId {
  return Object.hasOwn(OAUTH_PROVIDER_CODE, value);
}

function stripLeadingThinkBlock(content: string): string {
  return content.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "");
}

function extractHttpStatus(message: string): number | undefined {
  const match = /\b(?:HTTP|status)\s*[=:]?\s*(\d{3})\b/i.exec(message);
  if (!match) return undefined;
  const code = Number(match[1]);
  return code >= 400 && code <= 599 ? code : undefined;
}

export function sanitizeHttpStatus(raw: unknown, knownSecrets: string | readonly string[]): number | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 100 || raw > 599) return undefined;
  return sanitizeErrorCode(String(raw), knownSecrets) ? raw : undefined;
}

export function extractStreamErrorInfo(event: unknown, apiKey: string): {
  detail: string;
  upstreamStatus?: number;
  upstreamCode?: string;
} {
  const ev = (event ?? {}) as {
    error?: { errorMessage?: unknown; message?: unknown; type?: unknown; code?: unknown; status?: unknown };
    message?: unknown;
  };
  const errObj = ev.error;
  const rawMessage = typeof errObj?.errorMessage === "string"
    ? errObj.errorMessage
    : typeof errObj?.message === "string"
      ? errObj.message
      : typeof ev.message === "string"
        ? ev.message
        : "upstream stream error";
  const fullRedacted = redactSensitiveTokens(rawMessage, apiKey);
  const rawStatus = typeof errObj?.status === "number"
    ? errObj.status
    : extractHttpStatus(fullRedacted);
  const upstreamStatus = sanitizeHttpStatus(rawStatus, apiKey);
  const upstreamCode = sanitizeErrorCode(
    typeof errObj?.code === "string"
      ? errObj.code
      : typeof errObj?.type === "string"
        ? errObj.type
        : undefined,
    apiKey,
  );
  return {
    detail: fullRedacted.slice(0, 300),
    upstreamStatus,
    upstreamCode,
  };
}

let codexWrapDepth = 0;
let underlyingFetchBeforeCodex: typeof fetch | null = null;
const CODEX_FETCH_PATCHED = Symbol.for("postora.codexOriginatorFetch");

async function runWithCodexOriginator<T>(fn: () => Promise<T>): Promise<T> {
  if (codexWrapDepth === 0) {
    const currentFetch = globalThis.fetch;
    if (!(currentFetch as unknown as Record<symbol, unknown>)[CODEX_FETCH_PATCHED]) {
      underlyingFetchBeforeCodex = currentFetch;
      const wrapped: typeof fetch = (input, init) => {
        const targetUrl = typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
        if (codexWrapDepth > 0 && targetUrl.startsWith("https://chatgpt.com/backend-api/codex")) {
          const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          headers.set("originator", "codex_cli_rs");
          headers.set("user-agent", `codex_cli_rs/${CODEX_CLIENT_VERSION}`);
          return (underlyingFetchBeforeCodex ?? currentFetch)(input, { ...init, headers });
        }
        return (underlyingFetchBeforeCodex ?? currentFetch)(input, init);
      };
      (wrapped as unknown as Record<symbol, unknown>)[CODEX_FETCH_PATCHED] = true;
      globalThis.fetch = wrapped;
    }
  }
  codexWrapDepth++;
  try {
    return await fn();
  } finally {
    codexWrapDepth--;
    if (codexWrapDepth === 0 && underlyingFetchBeforeCodex) {
      globalThis.fetch = underlyingFetchBeforeCodex;
      underlyingFetchBeforeCodex = null;
    }
  }
}

async function completeOpenAICompatible(
  provider: OAuthProviderId,
  endpoint: string,
  modelId: string,
  context: unknown,
  options: { apiKey: string; signal: AbortSignal; temperature?: number; maxTokens?: number },
): Promise<PiAssistant> {
  const ctx = (context ?? {}) as { systemPrompt?: string; messages?: Array<{ role: string; content: unknown }> };
  const messages: Array<{ role: string; content: string }> = [];
  if (typeof ctx.systemPrompt === "string" && ctx.systemPrompt.length > 0) {
    messages.push({ role: "system", content: ctx.systemPrompt });
  }
  for (const msg of ctx.messages ?? []) {
    let text = "";
    if (typeof msg.content === "string") text = msg.content;
    else if (Array.isArray(msg.content)) {
      text = (msg.content as Array<{ type?: string; text?: string }>)
        .filter((p) => p.type === "text")
        .map((p) => p.text ?? "")
        .join("");
    }
    messages.push({ role: msg.role, content: text });
  }

  const body: Record<string, unknown> = {
    model: modelId,
    messages,
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(provider === "minimax-code" ? { reasoning_split: true } : {}),
  };

  const response = await globalThis.fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: options.signal,
  });

  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    let upstreamCode: string | undefined;
    let upstreamMessage = `Upstream HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(rawText) as { error?: { code?: unknown; type?: unknown; message?: unknown }; msg?: unknown };
      if (typeof parsed.error?.code === "string") upstreamCode = sanitizeErrorCode(parsed.error.code, options.apiKey);
      else if (typeof parsed.error?.type === "string") upstreamCode = sanitizeErrorCode(parsed.error.type, options.apiKey);
      if (typeof parsed.error?.message === "string" && parsed.error.message.trim()) {
        upstreamMessage = parsed.error.message.trim();
      } else if (typeof parsed.msg === "string" && parsed.msg.trim()) {
        upstreamMessage = parsed.msg.trim();
      }
    } catch {
      // Unparseable upstream body: retain fixed HTTP status diagnostic rather than raw response text.
    }
    throw new UpstreamHttpError(
      response.status,
      upstreamCode,
      redactProviderError(upstreamMessage, options.apiKey, 300),
    );
  }

  const payload = (await response.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    base_resp?: { status_code?: number; status_msg?: string };
  } | null;

  if (payload?.base_resp?.status_code && payload.base_resp.status_code !== 0) {
    throw new UpstreamHttpError(
      502,
      sanitizeErrorCode(String(payload.base_resp.status_code), options.apiKey),
      redactProviderError(payload.base_resp.status_msg ?? "MiniMax error response", options.apiKey, 300),
    );
  }

  const choice = payload?.choices?.[0];
  let content = typeof choice?.message?.content === "string" ? choice.message.content : "";
  if (provider === "minimax-code") content = stripLeadingThinkBlock(content);
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "stop";
  const input = Number(payload?.usage?.prompt_tokens ?? 0) || 0;
  const output = Number(payload?.usage?.completion_tokens ?? 0) || 0;
  const totalTokens = Number(payload?.usage?.total_tokens ?? input + output) || input + output;

  if (!content.trim()) {
    throw new ToolContractError(
      "response_invalid",
      redactProviderError(`upstream returned empty output (finish_reason=${finishReason})`, options.apiKey, 300),
      200,
    );
  }

  return {
    content: [{ type: "text", text: content }],
    stopReason: finishReason === "length" ? "length" : "stop",
    usage: { input, output, totalTokens },
  };
}

/**
 * The slice of pi-ai's AssistantMessage callPiOAuth depends on. The full type
 * carries provider-internal fields (api, provider, model, cost) this adapter
 * never reads.
 */
export interface PiAssistant {
  content: Array<{ type: string; text?: string; id?: string; name?: string; arguments?: unknown }>;
  stopReason: string;
  errorMessage?: string;
  /** pi-ai reports cached prompt tokens apart from `input`. */
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; totalTokens: number };
}

export interface PiCallDeps {
  getModel: (provider: string, modelId: string) => unknown | undefined;
  complete: (
    model: unknown,
    context: unknown,
    options: { apiKey: string; signal: AbortSignal; temperature?: number; maxTokens?: number; maxRetries?: number },
  ) => Promise<PiAssistant>;
}

export type AllowedOAuthModelEntry = string | { id: string; contextWindow?: number | null };

export interface DefaultPiCallOptions {
  /**
   * Model ids (from synced `ai_models` oauth rows or a live `/models` fetch)
   * permitted to synthesize a provider template when absent from pi-ai's
   * bundled snapshot.
   */
  allowedModels?: Partial<Record<OAuthProviderId, ReadonlyArray<AllowedOAuthModelEntry>>>;
}

function findAllowedModel(
  allowed: ReadonlyArray<AllowedOAuthModelEntry> | undefined,
  modelId: string,
): { contextWindow?: number | null } | null {
  if (!allowed) return null;
  for (const entry of allowed) {
    if (typeof entry === "string") {
      if (entry === modelId) return {};
    } else if (entry.id === modelId) {
      return { contextWindow: entry.contextWindow };
    }
  }
  return null;
}

export function defaultPiCallDeps(options?: DefaultPiCallOptions): PiCallDeps {
  return {
    getModel: (provider, modelId) => {
      const explicitAllowed = options?.allowedModels?.[provider as OAuthProviderId];
      const allowed = findAllowedModel(explicitAllowed, modelId);
      // When the caller supplies an explicit allowlist for this provider, that
      // allowlist is the eligibility decision. pi-ai's bundled snapshot must not
      // resolve an id the catalogue has dropped, so eligibility is checked before
      // the built-in lookup rather than after it.
      if (explicitAllowed !== undefined && !allowed) return undefined;
      try {
        const direct = getModel(provider as never, modelId as never);
        if (direct) return direct;
      } catch {
        // Fall through to allowed OAuth live/synced models.
      }
      if (!isOAuthProviderId(provider)) return undefined;
      return allowed ? resolveOAuthModelTemplate(provider, modelId, allowed) : undefined;
    },
    complete: async (model, context, options) => {
      const m = model as { provider?: string; id?: string };
      const provider = m.provider ?? "";
      const compatEndpoint = isOAuthProviderId(provider) ? OPENAI_COMPAT_ENDPOINTS[provider] : undefined;
      if (compatEndpoint && isOAuthProviderId(provider)) {
        return await completeOpenAICompatible(provider, compatEndpoint, m.id ?? "", context, options);
      }

      const codex = provider === "openai-codex";
      if (provider !== "anthropic" && !codex) {
        return await complete(model as never, context as never, options) as unknown as PiAssistant;
      }

      const work = async () => {
        // Read native events, not repaired final arguments. pi-ai deliberately
        // repairs partial JSON; an executor must never act on that repair.
        const controller = new AbortController();
        const signal = AbortSignal.any([options.signal, controller.signal]);
        const events = stream(model as never, context as never, {
          ...options,
          signal,
          maxRetries: 0,
          ...(codex ? { transport: "sse" as const } : {}),
        });
        try {
          const argumentsByIndex = new Map<number, string>();
          const pendingTools = new Set<number>();
          let bytes = 0;
          let started = false;
          let final: PiAssistant | undefined;
          for await (const event of events) {
            options.signal.throwIfAborted();
            if (event.type === "start") {
              started = true;
              // Pinned Codex emits `done` on EOF even without response.completed.
              // Only its terminal Responses event overwrites this request-local
              // sentinel. Never accept a default `stop` after a partial stream.
              if (codex) event.partial.stopReason = "error";
            }
            if ("delta" in event) {
              bytes += new TextEncoder().encode(event.delta).length;
              if (bytes > 1_048_576) {
                throw new ToolContractError("response_invalid", "upstream stream exceeded 1 MiB limit");
              }
            }
            if (event.type === "toolcall_start") pendingTools.add(event.contentIndex);
            if (event.type === "toolcall_delta") {
              pendingTools.add(event.contentIndex);
              argumentsByIndex.set(event.contentIndex, (argumentsByIndex.get(event.contentIndex) ?? "") + event.delta);
            }
            if (event.type === "toolcall_end") {
              if (!pendingTools.delete(event.contentIndex)) {
                throw new ToolContractError("response_invalid", "unexpected toolcall_end without start");
              }
              const raw = argumentsByIndex.get(event.contentIndex);
              if (codex && raw === undefined) {
                throw new ToolContractError("response_invalid", "codex tool call missing raw arguments");
              }
              if (raw !== undefined) {
                let parsed: unknown;
                try {
                  parsed = JSON.parse(raw);
                } catch {
                  throw new ToolContractError("response_invalid", "tool call arguments are invalid JSON");
                }
                if (JSON.stringify(parsed) !== JSON.stringify(event.toolCall.arguments)) {
                  throw new ToolContractError("response_invalid", "tool call arguments did not match repaired value");
                }
              }
            }
            if (event.type === "error") {
              const info = extractStreamErrorInfo(event, options.apiKey);
              throw new ToolContractError("response_invalid", info.detail, info.upstreamStatus, info.upstreamCode);
            }
            if (event.type === "done") final = event.message as unknown as PiAssistant;
          }
          if (!started) throw new ToolContractError("response_invalid", "upstream stream ended before start event");
          if (!final) throw new ToolContractError("response_invalid", "upstream stream ended without done message");
          if (pendingTools.size > 0) {
            throw new ToolContractError("response_invalid", "upstream stream ended with unclosed tool call");
          }
          if (new TextEncoder().encode(JSON.stringify(final)).byteLength > 1_048_576) {
            throw new ToolContractError("response_invalid", "final assistant message exceeded 1 MiB");
          }
          return final;
        } finally {
          controller.abort();
        }
      };

      return codex ? await runWithCodexOriginator(work) : await work();
    },
  };
}

interface OpenAiMessage {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
}

function flattenContent(content: string | Array<{ type: string; text?: string }>): string {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
}

/** Zero-cost usage for synthesized history turns; pi's Usage requires every field. */
function zeroUsage(): Record<string, number> {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costInput: 0,
    costOutput: 0,
  };
}

/** Converts the OpenAI-shaped chat body into a pi-ai Context. */
function toPiContext(openAiBody: Record<string, unknown>): {
  systemPrompt?: string;
  messages: Array<Record<string, unknown>>;
} {
  const rawMessages = Array.isArray(openAiBody.messages) ? openAiBody.messages as OpenAiMessage[] : [];
  const systemParts: string[] = [];
  const messages: Array<Record<string, unknown>> = [];
  for (const raw of rawMessages) {
    const text = flattenContent(raw.content);
    if (raw.role === "system") {
      systemParts.push(text);
      continue;
    }
    if (raw.role === "assistant") {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason: "stop",
        usage: zeroUsage(),
        timestamp: Date.now(),
      });
      continue;
    }
    messages.push({ role: "user", content: text, timestamp: Date.now() });
  }
  return { systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined, messages };
}

function openAiShape(text: string, usage: PiAssistant["usage"]): string {
  // OpenAI's prompt_tokens counts every prompt token, cached or not.
  const input = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  const output = usage?.output ?? 0;
  return JSON.stringify({
    choices: [{ message: { role: "assistant", content: text } }],
    usage: {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: usage?.totalTokens ?? input + output,
    },
  });
}

/** The request needs something this subscription tier cannot honour; the chain skips the tier. */
type UnsupportedReason = "tools_unsupported" | "max_tokens_unsupported" | "tool_history_unsupported" | "schema_unsupported" | "response_invalid";

function unsupported(
  reason: UnsupportedReason,
  apiKey: string,
  diag?: { detail?: string; upstreamStatus?: number; upstreamCode?: string },
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-oauth-local-refusal": "1",
  };
  if (diag?.detail) {
    const safeDetail = sanitizeHeaderValue(redactProviderError(diag.detail, apiKey, 300), 300);
    if (safeDetail) headers["x-oauth-error-detail"] = safeDetail;
  }
  const safeStatus = sanitizeHttpStatus(diag?.upstreamStatus, apiKey);
  if (safeStatus !== undefined) {
    headers["x-oauth-upstream-status"] = String(safeStatus);
  }
  const safeCode = sanitizeErrorCode(diag?.upstreamCode, apiKey);
  if (safeCode) {
    const headerCode = sanitizeHeaderValue(safeCode, 64);
    if (headerCode) headers["x-oauth-upstream-code"] = headerCode;
  }
  return new Response(JSON.stringify({ error: { code: reason } }), {
    status: 422,
    headers,
  });
}

/** The caller's output cap, under either name chatRequestForTier may have left it. */
function outputTokenLimit(openAiBody: Record<string, unknown>): number | undefined {
  const limit = openAiBody.max_tokens ?? openAiBody.max_completion_tokens;
  return typeof limit === "number" ? limit : undefined;
}

function errorShape(message: string, status: number, upstreamCode?: string, apiKey = ""): Response {
  const safeCode = sanitizeErrorCode(upstreamCode, apiKey);
  return new Response(
    JSON.stringify({
      error: {
        message: redactProviderError(message, apiKey, 500),
        ...(safeCode ? { code: safeCode } : {}),
        status,
      },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * Runs one OAuth-tier chat request through pi-ai and returns an OpenAI-shaped
 * Response, mirroring how callAnthropic keeps the shape at every call site.
 * Never throws: every failure mode becomes a Response, and every message is
 * redacted against the api key.
 */
export async function callPiOAuth(
  deps: PiCallDeps,
  provider: OAuthProviderId,
  modelId: string,
  openAiBody: Record<string, unknown>,
  apiKey: string,
  timeoutMs: number,
  outerSignal?: AbortSignal,
  options: { toolsEnabled?: boolean; continuation?: OAuthContinuation; scope?: OAuthCredentialScope } = {},
): Promise<Response> {
  const scope: OAuthCredentialScope = options.scope ?? "platform";
  // Only a server-authorized subscription transport may carry tool work. Preflight
  // runs before model/provider I/O; callers cannot enable it through the body.
  const toolMode = needsToolTransport(openAiBody) || options.toolsEnabled === true;
  const refusal = preflightPiRequest(provider, openAiBody, options.toolsEnabled === true, toolMode);
  if (refusal) return unsupported(refusal, apiKey);
  const maxTokens = outputTokenLimit(openAiBody);

  const model = deps.getModel(provider, modelId);
  if (!model) return errorShape(`unknown model ${modelId} for ${provider}`, 424, undefined, apiKey);

  try {
    const signal = outerSignal ? AbortSignal.any([outerSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    signal.throwIfAborted();
    const work = deps.complete(model, toolMode ? toToolContext(openAiBody, provider, modelId, options.continuation, scope) : toPiContext(openAiBody), {
      apiKey,
      // The caller's budget and the request's own timeout: the tighter one wins.
      signal,
      temperature: typeof openAiBody.temperature === "number" ? openAiBody.temperature : undefined,
      maxTokens,
      maxRetries: 0,
    });
    const assistant = await raceSignal(work, signal);
    signal.throwIfAborted();

    if (toolMode) {
      const message = validatedAssistant(assistant, openAiBody, { provider, modelId, continuation: options.continuation, scope }, apiKey);
      options.continuation?.remember(provider, modelId, message, assistant as unknown as Record<string, unknown>, scope);
      const shaped = JSON.parse(openAiShape("", assistant.usage));
      shaped.choices = [{ message, finish_reason: assistant.stopReason === "toolUse" ? "tool_calls" : "stop" }];
      return Response.json(shaped);
    }

    if (assistant.stopReason === "error" || assistant.errorMessage) {
      const fullRedacted = redactSensitiveTokens(
        assistant.errorMessage ?? `pi-ai completed with stopReason ${assistant.stopReason}`,
        apiKey,
      );
      const inferredStatus = sanitizeHttpStatus(extractHttpStatus(fullRedacted), apiKey) ?? 502;
      return errorShape(fullRedacted.slice(0, 500), inferredStatus, undefined, apiKey);
    }

    const text = assistant.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");
    if (!text.trim()) {
      return unsupported("response_invalid", apiKey, {
        detail: `upstream returned empty text output (stopReason=${assistant.stopReason})`,
        upstreamStatus: 200,
      });
    }
    return new Response(openAiShape(text, assistant.usage), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (cause) {
    if (cause instanceof ToolContractError) {
      return unsupported(cause.code, apiKey, {
        detail: cause.detail,
        upstreamStatus: cause.upstreamStatus,
        upstreamCode: cause.upstreamCode,
      });
    }
    if (cause instanceof UpstreamHttpError) {
      return errorShape(
        redactProviderError(`${cause.message} (status ${cause.status})`, apiKey),
        cause.status,
        cause.upstreamCode,
        apiKey,
      );
    }
    const name = cause instanceof Error ? cause.name : "";
    const rawMsg = cause instanceof Error ? cause.message : "pi-ai request failed";
    const fullRedacted = redactSensitiveTokens(rawMsg, apiKey);
    const status = name === "TimeoutError" ? 504 : (sanitizeHttpStatus(extractHttpStatus(fullRedacted), apiKey) ?? 502);
    const safeMsg = fullRedacted.slice(0, 500);
    return errorShape(redactProviderError(`${safeMsg} (status ${status})`, apiKey), status, undefined, apiKey);
  }
}

export function preflightPiRequest(provider: OAuthProviderId, body: Record<string, unknown>, enabled: boolean, requireTools = false): UnsupportedReason | null {
  // Pinned Codex never serializes maxTokens. Even an invalid/conflicting cap
  // spelling must not accidentally become an uncapped provider request.
  if (provider === "openai-codex" && (body.max_tokens !== undefined || body.max_completion_tokens !== undefined)) return "max_tokens_unsupported";
  if (!needsToolTransport(body) && !requireTools) return null;
  if (!supportsOAuthToolTransport(provider) || !enabled) return "tools_unsupported";
  if (body.tool_choice !== undefined && body.tool_choice !== "auto") return "tools_unsupported";
  const supported = new Set(["model", "messages", "tools", "tool_choice", "temperature", "max_tokens", "max_completion_tokens"]);
  if (Object.keys(body).some(key => !supported.has(key))) return "schema_unsupported";
  try { toolDefinitions(body, provider); validatedTranscript(body); }
  catch (cause) { return cause instanceof ToolContractError ? cause.code : "schema_unsupported"; }
  return null;
}

function validatedAssistant(
  assistant: PiAssistant,
  body: Record<string, unknown>,
  options: { provider: OAuthProviderId; modelId: string; continuation?: OAuthContinuation; scope?: OAuthCredentialScope },
  apiKey: string,
): TranscriptMessage {
  const { provider, modelId, continuation } = options;
  const scope: OAuthCredentialScope = options.scope ?? "platform";
  if (assistant.errorMessage) {
    const fullRedacted = redactSensitiveTokens(assistant.errorMessage, apiKey);
    throw new ToolContractError(
      "response_invalid",
      fullRedacted.slice(0, 300),
      sanitizeHttpStatus(extractHttpStatus(fullRedacted), apiKey),
    );
  }
  if (!["stop", "toolUse"].includes(assistant.stopReason)) {
    throw new ToolContractError("response_invalid", redactProviderError(`unexpected stopReason: ${assistant.stopReason}`, apiKey, 300));
  }
  if (!Array.isArray(assistant.content)) {
    throw new ToolContractError("response_invalid", "assistant content is missing");
  }
  if (assistant.usage && [assistant.usage.input, assistant.usage.output, assistant.usage.cacheRead, assistant.usage.cacheWrite, assistant.usage.totalTokens].filter(value => value !== undefined).some(value => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new ToolContractError("response_invalid", "assistant usage metadata is invalid");
  }
  const ids = new Set<string>();
  const history = validatedTranscript(body);
  const oldIds = new Set(history.flatMap(m => m.tool_calls?.map(c => c.id) ?? []));
  const allowed = new Set(toolDefinitions(body, provider).map(t => t.function.name));
  const calls = [];
  let text = "";
  for (const part of assistant.content) {
    if (part.type === "text" && typeof part.text === "string") text += part.text;
    else if (part.type === "thinking") continue; // Native only, kept in the sidecar.
    else if (part.type === "toolCall" && typeof part.id === "string" && (provider === "openai-codex" ? /^[a-zA-Z0-9_-]{1,200}\|[a-zA-Z0-9_-]{1,200}$/ : /^[a-zA-Z0-9_-]{1,200}$/).test(part.id) && typeof part.name === "string" && allowed.has(part.name) && !oldIds.has(part.id)) {
      try {
        const identity = provider === "openai-codex" ? part.id.split("|")[0] : part.id;
        if (ids.has(identity) || (provider === "openai-codex" && continuation?.hasCodexCall(modelId, identity, scope))) {
          throw new ToolContractError("response_invalid", "duplicate tool call id");
        }
        const args = JSON.stringify(part.arguments);
        if (!args || args.length > 32_768) {
          throw new ToolContractError("response_invalid", "tool call arguments empty or exceeded 32 KiB");
        }
        parseArguments(args);
        // Responses' call|item identity is private continuation state. Only a
        // neutral, invocation-local pairing ID reaches existing consumers.
        calls.push({ id: provider === "openai-codex" ? `oauth_${crypto.randomUUID()}` : part.id, type: "function" as const, function: { name: part.name, arguments: args } });
        ids.add(identity);
      } catch (err) {
        if (err instanceof ToolContractError) throw err;
        throw new ToolContractError("response_invalid", "tool call failed validation");
      }
    } else {
      throw new ToolContractError("response_invalid", `disallowed or malformed content part (${part.type})`);
    }
  }
  if (calls.length > 16) throw new ToolContractError("response_invalid", "exceeded maximum tool calls per turn");
  if ((assistant.stopReason === "toolUse") !== (calls.length > 0)) {
    throw new ToolContractError("response_invalid", `stopReason=${assistant.stopReason} inconsistent with tool_calls=${calls.length}`);
  }
  if (!calls.length && !text.trim()) throw new ToolContractError("response_invalid", "assistant returned empty output");
  if (text.length > 262_144) throw new ToolContractError("response_invalid", "assistant output exceeded 256 KiB");
  return { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) };
}
