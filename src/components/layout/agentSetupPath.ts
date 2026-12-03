import type { FeatureFlags } from "@/hooks/useFeatureFlags";

const AGENT_PLATFORM_PRIORITY: ReadonlyArray<{
  platform: "facebook" | "instagram" | "whatsapp" | "threads" | "youtube";
  flag: keyof FeatureFlags;
}> = [
  { platform: "facebook", flag: "msgFacebook" },
  { platform: "instagram", flag: "msgInstagram" },
  { platform: "whatsapp", flag: "msgWhatsapp" },
  { platform: "threads", flag: "msgThreads" },
  { platform: "youtube", flag: "youtubeComments" },
];

const AGENT_PLATFORM_IDS: ReadonlySet<string> = new Set(AGENT_PLATFORM_PRIORITY.map((item) => item.platform));

/**
 * Spec §3: AI agent setup links to `/automation/agents?platform=` for the first
 * enabled agent platform in priority order, or `null` when none is enabled.
 */
export function resolveAgentSetupPath(flags: FeatureFlags): string | null {
  const match = AGENT_PLATFORM_PRIORITY.find((item) => Boolean(flags[item.flag]));
  return match ? `/automation/agents?platform=${match.platform}` : null;
}

/** Resolve an owning account's AI agent setup link to its locked platform page when supported. */
export function resolvePlatformAgentSetupPath(platform: string, params?: Record<string, string>): string {
  if (AGENT_PLATFORM_IDS.has(platform)) {
    const search = params ? `?${new URLSearchParams(params).toString()}` : "";
    return `/platforms/${platform}/agent${search}`;
  }
  return `/automation/agents?${new URLSearchParams({ platform, ...params }).toString()}`;
}
