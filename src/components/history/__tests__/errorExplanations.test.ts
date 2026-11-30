import { describe, expect, it } from "vitest";
import { getErrorExplanation } from "../errorExplanations";

describe("Instagram Story refusals", () => {
  it("tells an unverified permission apart from a non-Business account", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    const ineligible = getErrorExplanation("story_account_not_eligible", "instagram");
    expect(unverified).not.toBeNull();
    expect(ineligible).not.toBeNull();
    expect(unverified?.title).not.toBe(ineligible?.title);
    expect(unverified?.explanation).not.toBe(ineligible?.explanation);
  });

  it("asks the owner to reconnect the account when the permission could not be read", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    expect(unverified?.recommendation).toContain("Reconnect the Instagram account");
    expect(unverified?.explanation).not.toContain("not a Business account");
  });

  it("keeps the ineligible code for an account that is not a Business account", () => {
    const ineligible = getErrorExplanation("story_account_not_eligible", "instagram");
    expect(ineligible?.explanation).toContain("Business account");
    expect(ineligible?.recommendation).not.toContain("Reconnect the Instagram account");
  });

  it("does not let the unverified code fall back to a generic explanation", () => {
    const unverified = getErrorExplanation("story_account_capability_unverified", "instagram");
    expect(unverified?.icon).toBe("permission");
    expect(unverified?.title).toBe("Story permission not confirmed");
  });
});
