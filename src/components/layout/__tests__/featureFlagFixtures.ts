import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";

/** Return a FeatureFlags object with every flag enabled. */
export function allFlagsEnabled(): FeatureFlags {
  const enabled = { ...DEFAULT_FLAGS };
  for (const key of Object.keys(DEFAULT_FLAGS) as Array<keyof FeatureFlags>) {
    enabled[key] = true;
  }
  return enabled;
}
