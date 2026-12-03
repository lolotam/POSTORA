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

/**
 * Spec §3: AI agent setup links to `/automation/agents?platform=` for the first
 * enabled agent platform in priority order, or `null` when none is enabled.
 */
export function resolveAgentSetupPath(flags: FeatureFlags): string | null {
  const match = AGENT_PLATFORM_PRIORITY.find((item) => Boolean(flags[item.flag]));
  return match ? `/automation/agents?platform=${match.platform}` : null;
}
