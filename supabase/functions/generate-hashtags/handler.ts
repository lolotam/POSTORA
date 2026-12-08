import type { SupabaseClient as AiConfigurationAdmin } from "https://esm.sh/@supabase/supabase-js@2";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import { corsHeaders, handleCorsOptions, jsonResponse, errorResponse, unauthorizedResponse } from "../_shared/cors.ts";
import { resolveUserAiRoute, composeAiTiers, invalidateRejectedUserChainTiers, type AiRoutingAdmin } from "../_shared/ai-user-routing.ts";
import {
  AI_CONNECTION_REQUIRED,
  AI_USER_KEY_INVALID,
  AI_USER_OAUTH_REAUTH_REQUIRED,
  AI_USER_PROVIDER_TOOLS_UNSUPPORTED,
} from "../_shared/ai-routing-errors.ts";
import { createLogger } from "../_shared/logging.ts";
import { callAiChain, logAiCall, resolveTextModelConfig, platformChatTiers } from "../_shared/ai-fallback.ts";
import { serviceRoleCallerUserId } from "../_shared/auth-helper.ts";
import { z } from "npm:zod@3.23.8";
import { validateRequestBody, validationErrorResponse } from "../_shared/validate.ts";
import { createSettlementFetch } from "../_shared/providerEndpoint.ts";

const GenerateHashtagsSchema = z.object({
  caption: z.string().trim().min(1).max(10000),
  platform: z.string().max(50).optional(),
  model: z.string().max(100).optional(),
});

interface SubscriptionCheck {
  allowed: boolean;
  isAdmin: boolean;
  planSlug: string | null;
  reason?: string;
}

// Check if user has AI access based on their subscription (using admin client for reliability)
async function checkAIAccess(supabaseAdmin: SupabaseClient, userId: string): Promise<SubscriptionCheck> {
  // Check if user is admin (admins always have access)
  const { data: role } = await supabaseAdmin
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .eq('role', 'admin')
    .maybeSingle();

  if (role) {
    return { allowed: true, isAdmin: true, planSlug: 'admin' };
  }

  // Check user's active subscription using admin client (bypasses RLS)
  const { data: subscription, error: subError } = await supabaseAdmin
    .from('user_subscriptions')
    .select(`
      id,
      status,
      plan_id,
      subscription_plans!inner (
        slug,
        features
      )
    `)
    .eq('user_id', userId)
    .eq('status', 'active')
    .maybeSingle();

  console.log('Subscription lookup for user:', userId, 'result:', subscription, 'error:', subError);

  if (subError) {
    console.error('Error checking subscription:', subError);
    return { allowed: false, isAdmin: false, planSlug: null, reason: 'Error checking subscription' };
  }

  if (!subscription) {
    console.log('No active subscription found for user:', userId);
    return { allowed: false, isAdmin: false, planSlug: 'free', reason: 'AI features require a Pro or Business subscription' };
  }

  const plan = subscription.subscription_plans as unknown as { slug?: string; features?: unknown };
  const planSlug = plan?.slug ?? null;
  const features = plan?.features || [];

  console.log('User plan:', planSlug, 'features:', features);

  // Pro and Business always have access
  if (planSlug === 'pro' || planSlug === 'business') {
    return { allowed: true, isAdmin: false, planSlug };
  }

  // Check if plan has AI features
  const hasAIFeature = Array.isArray(features) && features.some((f: string) =>
    typeof f === 'string' && (
      f.toLowerCase().includes('hashtag suggestion') ||
      f.toLowerCase().includes('ai feature')
    )
  );

  if (!hasAIFeature) {
    return {
      allowed: false,
      isAdmin: false,
      planSlug,
      reason: 'AI Hashtag Suggestions require a Pro or Business subscription'
    };
  }

  return { allowed: true, isAdmin: false, planSlug };
}

export async function handleGenerateHashtagsRequest(req: Request): Promise<Response> {
  const deadlineAt = Date.now() + 50_000;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Request deadline exceeded', 'TimeoutError')), 50_000);
  const signal = AbortSignal.any([req.signal, deadline.signal]);
  try {
    const boundedRequest = req.body ? new Request(req, { body: req.body.pipeThrough(new TransformStream(), { signal }), signal }) : req;
    return await respond(boundedRequest, signal, deadlineAt);
  } finally { clearTimeout(timer); }
}

async function respond(req: Request, signal: AbortSignal, deadlineAt: number): Promise<Response> {
  const boundedFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) });
  if (req.method === 'OPTIONS') {
    return handleCorsOptions();
  }

  try {
    // Manual Auth Verification
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      console.error('Missing Authorization header');
      return unauthorizedResponse('Missing Authorization header');
    }

    const token = authHeader.replace('Bearer ', '');
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader }, fetch: boundedFetch } }
    );

    // Create admin client for subscription checks (bypasses RLS)
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { global: { fetch: boundedFetch } }
    );
    const settlementSupabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: createSettlementFetch() },
      }
    );

    const routingAdmin = supabaseAdmin as unknown as AiRoutingAdmin;
    const settlementRoutingAdmin = settlementSupabaseAdmin as unknown as AiRoutingAdmin;
    const settlementAdmin = settlementSupabaseAdmin as unknown as AiConfigurationAdmin;
    const configurationAdmin = supabaseAdmin as unknown as AiConfigurationAdmin;
    let serviceUserId: string | null;
    try {
      serviceUserId = await serviceRoleCallerUserId(req);
    } catch {
      return unauthorizedResponse();
    }
    let user: { id: string };
    if (serviceUserId) {
      user = { id: serviceUserId };
    } else {
      const { data: { user: authUser }, error: userError } = await supabaseClient.auth.getUser(token);

      if (userError || !authUser) {
        console.error('Auth User Error:', userError);
        return unauthorizedResponse();
      }
      user = authUser;
    }

    console.log('User authenticated:', user.id);

    // Check subscription-based AI access using admin client (bypasses RLS)
    const accessCheck = await checkAIAccess(supabaseAdmin, user.id);
    console.log('AI access check:', accessCheck);

    if (!accessCheck.allowed) {
      return errorResponse(accessCheck.reason || 'AI features require a paid subscription', 403);
    }

    const validation = validateRequestBody(GenerateHashtagsSchema,
      await new Response(req.body?.pipeThrough(new TransformStream(), { signal })).json().catch(() => null));
    if (!validation.success) {
      await createLogger(supabaseAdmin, 'generate-hashtags', 'edge').warn('Hashtag request validation refused', { event: 'invalid_hashtag_input' }, user.id);
      return validationErrorResponse(validation, corsHeaders);
    }
    const { caption, platform, model } = validation.data;

    // Resolve chat-model config: user override → admin /admin/settings Chat → hardcoded last-resort
    const route = await resolveUserAiRoute(routingAdmin, user.id, 'chat');
    if (route.mode === 'user_only' && !route.userTier) {
      const errorCode = route.reason === 'user_oauth_reauth_required'
        ? AI_USER_OAUTH_REAUTH_REQUIRED
        : AI_CONNECTION_REQUIRED;
      await logAiCall(configurationAdmin, 'hashtag_generation', 'generate-hashtags', user.id, false, {
        response: new Response(null, { status: 409 }), tierUsed: 'primary', modelUsed: '', providerUsed: '', tiers: [],
      }, { error_code: errorCode });
      return jsonResponse({
        error: errorCode,
        message: errorCode === AI_USER_OAUTH_REAUTH_REQUIRED
          ? 'Your connected AI subscription requires signing in again. Reconnect it or change your routing mode.'
          : 'Connect an AI provider key or change your routing mode.',
      }, 409);
    }
    const chatCfg = await resolveTextModelConfig(configurationAdmin, user.id, 'hashtags', signal);
    if (model) {
      console.warn('Client-supplied model param ignored — admin Chat config governs hashtag generation. Got:', model);
    }
    console.log('Hashtag chat model config:', chatCfg.source, chatCfg.primaryProvider, chatCfg.primaryModel, 'plan:', accessCheck.planSlug);

    const systemPrompt = `You are a social media expert who suggests relevant, trending hashtags.

Guidelines:
- Suggest 10-15 relevant hashtags
- Mix popular and niche hashtags for better reach
- Ensure hashtags are appropriate for the platform
- Include hashtags that are currently trending when relevant
- Format each hashtag with # prefix
- Return only the hashtags, one per line, no explanations

Platform-specific guidelines:
- Instagram: Mix of popular (1M+ posts) and niche (10K-100K posts) hashtags
- TikTok: Focus on trending and challenge-related hashtags
- Twitter/X: Use 2-3 trending hashtags max, keep it minimal
- Facebook: Use broad, descriptive hashtags
- LinkedIn: Use professional, industry-specific hashtags`;

    const userPrompt = `Generate relevant hashtags for this ${platform || 'social media'} post:

Caption: "${caption}"

Return only the hashtags, one per line.`;

    const requestBody = {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
    };

    // 3-tier AI call with fallback chain
    const aiResult = await callAiChain(
      routingAdmin,
      requestBody,
      composeAiTiers(route, platformChatTiers(chatCfg)),
      {
        deadlineAt,
        enforceOutputCap: chatCfg.categoryEnabled,
        capability: 'chat',
        logSource: 'generate-hashtags',
        userId: user.id,
        settlementAdmin,
      },
    );
    if (
      route.reason === 'user_key_missing' ||
      route.reason === 'user_oauth_missing' ||
      route.reason === 'user_oauth_reauth_required' ||
      route.reason === 'user_oauth_disabled'
    ) {
      aiResult.fallbackReason = route.reason;
    }
    await invalidateRejectedUserChainTiers(settlementRoutingAdmin, user.id, route, aiResult.tiers);

    const aiSuccess = aiResult.response.ok;

    // Log AI call to system_logs
    await logAiCall(configurationAdmin, 'hashtag_generation', 'generate-hashtags', user.id, aiSuccess, aiResult, {
      platform,
    });

    if (aiResult.errorCode === 'ai_output_cap_unsupported') return jsonResponse({ error: 'ai_output_cap_unsupported', message: 'Configure a text tier that supports the required output cap.' }, 409);
    if (aiResult.errorCode === AI_USER_KEY_INVALID) {
      return jsonResponse({ error: AI_USER_KEY_INVALID, message: 'Your saved API key was rejected by the provider. Update it or change your routing mode.' }, 409);
    }
    if (aiResult.errorCode === AI_USER_OAUTH_REAUTH_REQUIRED) {
      return jsonResponse({ error: AI_USER_OAUTH_REAUTH_REQUIRED, message: 'Your connected AI subscription requires signing in again. Reconnect it or change your routing mode.' }, 409);
    }
    if (aiResult.errorCode === AI_USER_PROVIDER_TOOLS_UNSUPPORTED) {
      return jsonResponse({ error: AI_USER_PROVIDER_TOOLS_UNSUPPORTED, message: 'Your selected AI provider does not support tool calls. Choose a different provider or change your routing mode.' }, 409);
    }
    if (!aiSuccess) {
      const errorText = await aiResult.response.text();
      console.error('All AI tiers failed for hashtag generation:', errorText);
      throw new Error(`AI hashtag generation failed after all fallbacks`);
    }

    const data = await aiResult.response.json();
    const content = data.choices?.[0]?.message?.content || '';
    console.log(`Hashtags generated using ${aiResult.tierUsed} tier (${aiResult.modelUsed})`);

    // Parse hashtags from response
    const hashtags = content
      .split('\n')
      .map((line: string) => line.trim())
      .filter((line: string) => line.startsWith('#'))
      .slice(0, 15);

    console.log('Generated hashtags:', hashtags.length);

    // Log successful hashtag generation
    const logger = createLogger(supabaseAdmin, 'generate-hashtags', 'edge');
    await logger.info('Hashtags generated successfully', {
      platform,
      hashtag_count: hashtags.length,
      model: aiResult.modelUsed,
      provider: aiResult.providerUsed,
      tier: aiResult.tierUsed,
      config_source: chatCfg.source,
    }, user.id);

    return jsonResponse({ hashtags });

  } catch (error: unknown) {
    console.error('Error generating hashtags:', error);
    return errorResponse('Failed to generate hashtags. Please try again.');
  }
}
