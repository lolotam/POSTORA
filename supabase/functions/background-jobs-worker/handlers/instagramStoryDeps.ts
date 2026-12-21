import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import {
  createInstagramAccountCapabilityStore,
  createServiceRpcCaller,
  type InstagramAccountCapability,
} from "../../_shared/facebookUserCredentialStore.ts";
import { readStoryWork, type InstagramStoryPorts, type StoryContext, type StoryIneligibility } from "./instagramStory.ts";

/** Fetch and body decoding share one deadline. Neither raw provider errors nor tokens escape. */
export async function storyJson(url: string, init: RequestInit, timeoutMs: number, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  if (timeoutMs < 1) throw new Error("story_deadline");
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(url, { ...init, signal: abort.signal });
        if (!response.ok) throw new Error("story_provider_refused");
        const body: unknown = await response.json();
        if (!body || typeof body !== "object" || Array.isArray(body) || "error" in body) throw new Error("story_provider_refused");
        return body as Record<string, unknown>;
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error("story_deadline")); }, timeoutMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export function validStoryMedia(file: Record<string, unknown>): boolean {
  const m = file.metadata;
  if (!m || typeof m !== "object" || Array.isArray(m) || file.scan_state !== "available") return false;
  const meta = m as Record<string, unknown>;
  const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!positive(meta.width) || !positive(meta.height) || !positive(file.file_size)) return false;
  // Conservative supported subset. No transform or inferred dimensions/duration.
  // Meta's container processing must still accept the video's actual encoding before publish.
  if (meta.width > 1920 || Math.abs(meta.width / meta.height - 9 / 16) > 0.01) return false;
  if (file.mime_type === "image/jpeg") return file.file_size <= 8 * 1024 * 1024;
  return ["video/mp4", "video/quicktime"].includes(String(file.mime_type)) && file.file_size <= 100 * 1024 * 1024 &&
    positive(meta.duration) && meta.duration >= 3 && meta.duration <= 60;
}

/** Account types Meta reports for an Instagram account that is definitely not a Business account. */
const NON_BUSINESS_ACCOUNT_TYPES = new Set(["MEDIA_CREATOR", "CREATOR", "PERSONAL"]);

/**
 * The Story permission Postora may act on, or the reason it may not.
 *
 * A Story is only dispatched to an account whose Story permission was read
 * back authoritatively. Every other state — a missing capability row, scopes
 * that are not authoritative, a permission read that did not finish, a publish
 * scope that was not granted, a login kind that was not recorded, a
 * credential that is not usable — leaves the account's eligibility UNKNOWN
 * rather than refused, so the owner is told to reconnect the connection
 * instead of being told the account cannot publish Stories.
 *
 * Null confirms the permission. A `direct` login is then gated on the
 * account type; a `page_linked` login is eligible without that probe.
 */
function storyCapabilityRefusal(
  capability: InstagramAccountCapability,
  account: { access_token: string | null; platform_user_id: string | null },
): StoryIneligibility | null {
  const scope = capability.loginKind === "direct" ? "instagram_business_content_publish" : "instagram_content_publish";
  if (!capability.capabilityPresent || !capability.scopesAuthoritative || capability.permissionReadState !== "ok") return "capability_unverified";
  if (!capability.loginKind || !capability.grantedScopes.includes(scope)) return "capability_unverified";
  if (!account.access_token || !/^\d+$/.test(account.platform_user_id ?? "")) return "capability_unverified";
  return null;
}

export function createInstagramStoryPorts(admin: SupabaseClient, fetcher: typeof fetch = fetch, now = Date.now): InstagramStoryPorts {
  let endpoint = "";
  let token = "";
  let account = "";
  let mediaUrl = "";
  let video = false;
  let deadline = Infinity;
  const signal = () => AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - now())));
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const { data, error } = await admin.rpc(name, args).abortSignal(signal());
    if (error) throw new Error("story_storage_unavailable");
    return data;
  };
  const request = (path: string, timeout: number, body?: Record<string, unknown>) => storyJson(`${endpoint}/${path}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, timeout, fetcher);
  return {
    now,
    async load(job, deadlineMs) {
      deadline = deadlineMs;
      const row = await rpc("read_instagram_story_job", { p_job_id: job.id, p_token: job.claim_token });
      const work = row && readStoryWork(row);
      if (!work) throw new Error("story_claim_or_state_unavailable");
      const context: StoryContext = {
        authorized: row.authorized === true,
        primarySucceeded: row.primarySucceeded === true,
        eligible: false,
        ineligibleReason: null,
        mediaValid: false,
      };
      if (["published", "failed", "uncertain"].includes(work.phase) || !context.authorized) return { work, context };
      const { data: a, error: ae } = await admin.from("social_accounts")
        .select("id,platform_user_id,access_token").eq("id", work.accountId).eq("user_id", job.user_id).eq("platform", "instagram").eq("is_active", true).abortSignal(signal()).maybeSingle();
      if (ae) throw new Error("story_account_read_failed");
      if (!a) return { work, context: { ...context, authorized: false } };
      const capability = await createInstagramAccountCapabilityStore(createServiceRpcCaller({
        rpc: (name, args) => admin.rpc(name, args).abortSignal(signal()),
      })).readCapability({ userId: job.user_id, socialAccountId: work.accountId });
      const refusal = storyCapabilityRefusal(capability, a);
      if (refusal) {
        context.ineligibleReason = refusal;
        return { work, context };
      }
      endpoint = capability.loginKind === "direct" ? "https://graph.instagram.com/v21.0" : "https://graph.facebook.com/v21.0";
      token = a.access_token; account = a.platform_user_id;
      context.eligible = true;
      const { data: file, error: fe } = await admin.from("media_files").select("*").eq("id", row.mediaFileId).eq("user_id", job.user_id).abortSignal(signal()).maybeSingle();
      if (fe) throw new Error("story_media_read_failed");
      context.mediaValid = !!file && validStoryMedia(file);
      if (!context.mediaValid) return { work, context };
      // Resolve the current object version; a stale CDN URL must never substitute for this file.
      const { data: providers, error: pe } = await admin.from("media_file_providers")
        .select("delivery_url,provider").eq("media_file_id", file.id).eq("object_version", file.current_object_version ?? 1).eq("status", "ready").abortSignal(signal());
      if (pe) throw new Error("story_media_read_failed");
      mediaUrl = providers?.find((p: { provider: string }) => p.provider === "openinary")?.delivery_url ?? providers?.[0]?.delivery_url ?? "";
      if (!mediaUrl && /^https:\/\//.test(file.file_path)) mediaUrl = file.file_path;
      if (!mediaUrl && !["openinary", "cloudinary"].includes(file.storage_bucket)) {
        const { data, error } = await admin.storage.from(file.storage_bucket).createSignedUrl(file.file_path, 3600);
        if (error) throw new Error("story_media_read_failed");
        mediaUrl = data?.signedUrl ?? "";
      }
      context.mediaValid = /^https:\/\//.test(mediaUrl);
      video = file.mime_type.startsWith("video/");
      // Meta answers account_type only on graph.instagram.com (direct). The
      // IGUser node on graph.facebook.com (page_linked) has no account_type
      // field and refuses it with HTTP 400 (#100 nonexisting field), so asking
      // there failed every Page-linked Story. For page_linked the capability
      // read above is the whole eligibility check and eligibility stays
      // confirmed without any provider round trip.
      if (capability.loginKind === "direct") {
        if (deadline - now() < 6000) throw new Error("story_deadline");
        const identity = await request(`${account}?fields=account_type`, Math.min(10_000, deadline - now() - 5000));
        // The permission is confirmed now, so the account type decides. Only a
        // type Meta names as not Business is a definite refusal; a missing or
        // unrecognised answer stays unknown, never a confirmed "no".
        // Eligibility needs Meta's exact value; case folding is used only to
        // recognise a refusal, never to admit an account.
        context.eligible = identity.account_type === "BUSINESS";
        if (!context.eligible) {
          // ASCII only: Unicode case folding (a dotless i) must not turn an
          // unknown value into a recognised refusal.
          const raw = identity.account_type;
          const accountType = typeof raw === "string" && /^[A-Za-z_]+$/.test(raw) ? raw.toUpperCase() : "";
          context.ineligibleReason = NON_BUSINESS_ACCOUNT_TYPES.has(accountType) ? "account_not_business" : "account_type_unverified";
        }
      }
      return { work, context };
    },
    async checkpoint(job, work) {
      return await rpc("checkpoint_instagram_story", { p_job_id: job.id, p_token: job.claim_token, p_generation: work.generation,
        p_phase: work.phase, p_container_id: work.containerId ?? null, p_media_id: work.mediaId ?? null }) === true;
    },
    async create(_work, timeout) {
      const body = await request(`${account}/media`, timeout, { media_type: "STORIES", [video ? "video_url" : "image_url"]: mediaUrl });
      if (typeof body.id !== "string" || !/^\d+$/.test(body.id)) throw new Error("story_invalid_container");
      return { id: body.id };
    },
    async status(work, timeout) {
      const body = await request(`${encodeURIComponent(work.containerId!)}?fields=status_code`, timeout);
      switch (body.status_code) {
        case "PUBLISHED": return "published";
        case "FINISHED": return "finished";
        case "ERROR": case "EXPIRED": return "failed";
        case "IN_PROGRESS": return "waiting";
        default: throw new Error("story_unknown_status");
      }
    },
    async publish(work, timeout) {
      const body = await request(`${account}/media_publish`, timeout, { creation_id: work.containerId });
      if (typeof body.id !== "string" || !/^\d+$/.test(body.id)) throw new Error("story_invalid_media");
      return { id: body.id };
    },
    async settle(job, work, result) {
      return await rpc("settle_instagram_story", { p_job_id: job.id, p_token: job.claim_token, p_generation: work.generation,
        p_published: result.published, p_error: result.error ?? null, p_uncertain: result.uncertain ?? false }) === true;
    },
  };
}
