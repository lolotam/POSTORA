import { createInstance } from "i18next";
import history from "@/i18n/locales/ar/history.json";
import { describe, expect, it } from "vitest";
import { getErrorExplanation } from "../errorExplanations";

describe("Instagram Story refusals", () => {
  it("tells an unverified permission apart from a non-Business account", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    const notBusiness = getErrorExplanation("story_account_not_business", "instagram");
    expect(unverified).not.toBeNull();
    expect(notBusiness).not.toBeNull();
    expect(unverified?.title).not.toBe(notBusiness?.title);
    expect(unverified?.explanation).not.toBe(notBusiness?.explanation);
  });

  it("asks the owner to reconnect the account when the permission could not be read", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    expect(unverified?.recommendation).toContain("reconnect the Instagram account");
    expect(unverified?.explanation).not.toContain("not a Business account");
  });

  it("tells a verified non-Business account that reconnecting does not help", () => {
    const notBusiness = getErrorExplanation("story_account_not_business", "instagram");
    expect(notBusiness?.explanation).toContain("not a Business account");
    expect(notBusiness?.recommendation).not.toMatch(/reconnect the instagram account/i);
  });

  it("keeps neutral advice for refusals recorded before the reasons were told apart", () => {
    const legacy = getErrorExplanation("story_account_not_eligible", "instagram");
    expect(legacy?.explanation).not.toContain("not a Business account");
    expect(legacy?.recommendation).toContain("reconnect the Instagram account");
  });

  it("asks the owner to check for a live Story before retrying, since a refusal can follow a dispatch", () => {
    for (const code of ["story_account_capability_unverified", "story_account_not_eligible"]) {
      expect(getErrorExplanation(code, "instagram")?.recommendation).toContain("if the Story is already there, do nothing");
    }
  });

  it("does not let the unverified code fall back to a generic explanation", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    expect(unverified?.icon).toBe("permission");
    expect(unverified?.title).toBe("Story permission not confirmed");
  });

  it("tells an unconfirmed account type apart from both other refusals", () => {
    const type = getErrorExplanation("story_account_type_unverified", "instagram");
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    const notBusiness = getErrorExplanation("story_account_not_business", "instagram");
    expect(type).not.toBeNull();
    expect(type?.title).not.toBe(unverified?.title);
    expect(type?.title).not.toBe(notBusiness?.title);
    expect(type?.explanation).not.toBe(unverified?.explanation);
    expect(type?.explanation).not.toBe(notBusiness?.explanation);
  });

  it("treats an unconfirmed account type as unknown, with the Business setting as the fix", () => {
    const type = getErrorExplanation("story_account_type_unverified", "instagram");
    expect(type?.explanation).not.toContain("not a Business account");
    expect(type?.recommendation).not.toMatch(/reconnect the instagram account/i);
    expect(type?.recommendation).toContain("if the Story is already there, do nothing");
    expect(type?.icon).toBe("permission");
  });
});

it("translates every Instagram Story refusal without changing the icon or the default language", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "ar", fallbackLng: false, resources: { ar: { history } } });
  const t = i18n.getFixedT("ar", "history");
  for (const code of [
    "story_worker_gave_up", "story_media_not_eligible", "story_account_capability_unverified",
    "story_account_type_unverified", "story_account_not_business", "story_account_not_eligible",
    "story_publish_unconfirmed", "story_worker_exhausted",
  ]) {
    const english = getErrorExplanation(code, "instagram");
    const arabic = getErrorExplanation(code, "instagram", t);
    expect(arabic?.icon).toBe(english?.icon);
    for (const field of ["title", "explanation", "recommendation"] as const) {
      expect(arabic?.[field]).toMatch(/\p{Script=Arabic}/u);
      expect(english?.[field]).not.toMatch(/\p{Script=Arabic}/u);
    }
  }
  expect(getErrorExplanation("story_publish_unconfirmed", "instagram", t)?.recommendation).toContain("لا تنشئ نسخة أخرى");
});
