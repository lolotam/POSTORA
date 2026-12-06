import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";

/**
 * Plan feature text lives in `subscription_plans.features`, which is plain
 * English written by a migration (see
 * `supabase/migrations/20261206120000_ai_image_plan_limits_free_trial.sql`,
 * section 12). Those strings are rendered as stored, so an Arabic visitor read
 * English in the pricing cards and in the subscription card.
 *
 * The three strings that migration writes are translated here; every other
 * feature string is returned untouched, because the plan features are also
 * editable by an admin from /admin/plans and an unknown string must never be
 * swallowed or half-translated.
 */

/** The Free plan's lifetime trial, as stored. */
const AI_IMAGE_TRIAL_FEATURE = "3 Free AI Images (one-time trial)";

/**
 * The paid plans' rate, as stored: "AI Image Generation (10/hour, 20/day)".
 * The numbers are parsed instead of matched literally, because the migration
 * writes a different pair per plan (Pro 10/20, Business 20/60) and one key
 * with {{hour}}/{{day}} covers all of them.
 */
const AI_IMAGE_RATE_PATTERN =
  /^AI Image Generation \(\s*(\d+)\s*\/\s*hour\s*,\s*(\d+)\s*\/\s*day\s*\)$/;

/**
 * Translates one stored plan feature into the active language.
 *
 * Pure: the translator is passed in, so the caller owns the namespace and the
 * function stays testable without booting i18next. The namespace is pinned to
 * "billing" so the same stored string reads the same way whatever translator
 * the caller happens to hold.
 */
export function planFeatureLabel(feature: string, t: TFunction): string {
  if (feature === AI_IMAGE_TRIAL_FEATURE) {
    return t("pricing.features.aiImageTrial", {
      ns: "billing",
      defaultValue: "3 Free AI Images (one-time trial)",
    });
  }

  const rate = AI_IMAGE_RATE_PATTERN.exec(feature);
  if (rate) {
    return t("pricing.features.aiImageRate", {
      ns: "billing",
      defaultValue: "AI Image Generation ({{hour}}/hour, {{day}}/day)",
      hour: rate[1],
      day: rate[2],
    });
  }

  return feature;
}

/**
 * The billing-namespace translator for plan feature text, for a component that
 * renders a plan feature list without holding a translator of its own.
 */
export function usePlanFeatureLabel(): (feature: string) => string {
  const { t } = useTranslation("billing");
  return (feature: string) => planFeatureLabel(feature, t);
}