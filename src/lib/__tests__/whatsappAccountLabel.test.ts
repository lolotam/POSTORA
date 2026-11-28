import { describe, expect, it } from "vitest";
import { whatsappAccountLabel, whatsappAccountParts } from "../whatsappAccountLabel";

describe("whatsappAccountLabel", () => {
  it.each([
    ["a name and an identifier", "Support", "96597950350", "Support (96597950350)"],
    ["two numbers with the same name still differ", "Support", "96597950351", "Support (96597950351)"],
    ["no name", null, "96597950350", "96597950350"],
    ["a blank name", "   ", "96597950350", "96597950350"],
    ["a name that is the identifier", "96597950350", "96597950350", "96597950350"],
    ["a name with stray spaces", "  Support  ", "96597950350", "Support (96597950350)"],
  ])("labels %s", (_case, platform_username, platform_user_id, expected) => {
    expect(whatsappAccountLabel({ platform_username, platform_user_id })).toBe(expected);
  });
});

describe("whatsappAccountParts", () => {
  it.each([
    ["a name and an identifier", "Support", "96597950350", { name: "Support", identifier: "96597950350" }],
    ["no name", null, "96597950350", { name: null, identifier: "96597950350" }],
    ["a name that is the identifier", "96597950350", "96597950350", { name: null, identifier: "96597950350" }],
  ])("splits %s", (_case, platform_username, platform_user_id, expected) => {
    expect(whatsappAccountParts({ platform_username, platform_user_id })).toEqual(expected);
  });
});
