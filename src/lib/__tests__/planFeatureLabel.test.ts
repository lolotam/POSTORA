import { describe, expect, it } from "vitest";
import i18next from "i18next";

import billing from "../../i18n/locales/ar/billing.json";
import { isAiImageFeature, planFeatureLabel, previewPlanFeatures } from "../planFeatureLabel";

/**
 * The plan feature text is stored in English by the database
 * (supabase/migrations/20261206160000_ai_image_plan_limits_free_trial.sql,
 * section 12), so the Arabic bundle has to carry those three strings. This
 * suite renders them through a real i18next instance, because the bug it
 * guards against is silent: a missing key renders the English string and
 * nobody notices until an Arabic user reads the pricing page.
 */
async function arabicTranslator() {
  const instance = i18next.createInstance();
  await instance.init({
    lng: "ar",
    fallbackLng: false,
    resources: { ar: { billing } },
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(null, "billing");
}

describe("plan feature label", () => {
  it("renders the Free plan trial in Arabic", async () => {
    const t = await arabicTranslator();

    expect(planFeatureLabel("3 Free AI Images (one-time trial)", t)).toBe(
      "3 صور ذكاء اصطناعي مجانية (تجربة لمرة واحدة)",
    );
  });

  it.each([
    { feature: "AI Image Generation (10/hour, 20/day)", hour: 10, day: 20 },
    { feature: "AI Image Generation (20/hour, 60/day)", hour: 20, day: 60 },
  ])("renders the rate of $feature in Arabic", async ({ feature, hour, day }) => {
    const t = await arabicTranslator();

    expect(planFeatureLabel(feature, t)).toBe(
      `توليد صور بالذكاء الاصطناعي (${hour}/ساعة، ${day}/يوم)`,
    );
  });

  it("leaves a feature it does not know untouched", async () => {
    const t = await arabicTranslator();

    expect(planFeatureLabel("Up to 5 social profiles", t)).toBe("Up to 5 social profiles");
  });

  it("does not translate a lookalike rate string", async () => {
    const t = await arabicTranslator();

    // Only the exact stored shape is a rate. Anything else is an
    // admin-authored feature and must reach the user as written.
    expect(planFeatureLabel("AI Image Generation (unlimited)", t)).toBe(
      "AI Image Generation (unlimited)",
    );
  });

  it("falls back to the English string when the key is missing", async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: "en",
      fallbackLng: false,
      resources: { en: { billing: {} } },
      interpolation: { escapeValue: false },
    });
    const t = instance.getFixedT(null, "billing");

    expect(planFeatureLabel("3 Free AI Images (one-time trial)", t)).toBe(
      "3 Free AI Images (one-time trial)",
    );
    expect(planFeatureLabel("AI Image Generation (10/hour, 20/day)", t)).toBe(
      "AI Image Generation (10/hour, 20/day)",
    );
  });

  it("falls back to the stored text, spacing included", async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: "en",
      fallbackLng: false,
      resources: { en: { billing: {} } },
      interpolation: { escapeValue: false },
    });
    const t = instance.getFixedT(null, "billing");

    // The stored string is the fallback, so an admin-authored rate is shown
    // exactly as it was saved and not rewritten into another spacing.
    expect(planFeatureLabel("AI Image Generation (10 / hour, 20 / day)", t)).toBe(
      "AI Image Generation (10 / hour, 20 / day)",
    );
  });
});

describe("plan feature preview", () => {
  const MANY = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"];

  it("keeps the AI image allowance when it falls outside the preview", () => {
    const features = [...MANY, "AI Image Generation (10/hour, 20/day)"];

    const preview = previewPlanFeatures(features);

    expect(preview).toHaveLength(6);
    expect(preview).toContain("AI Image Generation (10/hour, 20/day)");
  });

  it("keeps the Free trial allowance when it falls outside the preview", () => {
    const features = [...MANY, "3 Free AI Images (one-time trial)"];

    const preview = previewPlanFeatures(features);

    expect(preview).toContain("3 Free AI Images (one-time trial)");
    expect(preview).toHaveLength(6);
  });

  it("shows the first six features when the allowance is already among them", () => {
    const features = ["AI Image Generation (10/hour, 20/day)", ...MANY];

    expect(previewPlanFeatures(features)).toEqual(features.slice(0, 6));
  });

  it("shows the first six features of a plan without an allowance", () => {
    expect(previewPlanFeatures(MANY)).toEqual(MANY.slice(0, 6));
  });

  it("shows every feature of a short list", () => {
    expect(previewPlanFeatures(["One", "Two"])).toEqual(["One", "Two"]);
  });

  it("recognises the two stored allowance labels only", () => {
    expect(isAiImageFeature("3 Free AI Images (one-time trial)")).toBe(true);
    expect(isAiImageFeature("AI Image Generation (20/hour, 60/day)")).toBe(true);
    expect(isAiImageFeature("AI Image Generation")).toBe(false);
    expect(isAiImageFeature("Free Image Tools (Background Removal)")).toBe(false);
  });
});
