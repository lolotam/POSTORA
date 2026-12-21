/**
 * The credit replacement regression (OR-1 of #738).
 *
 * Replacing a photographer's credit must take only the identifiable credit
 * line — plus the known attribution link it carries — and never the
 * creator's own text that sits under it.
 */
import { describe, expect, it } from "vitest";
import { appendAttribution, removeAttribution } from "./unsplashAttribution";

const OTTO_CREDIT = "\n\n📷 Photo by Otto on Unsplash";
const ADA_CREDIT = "\n\n📷 Photo by Ada Lovelace on Unsplash";

describe("removeAttribution keeps the creator's own text", () => {
  it("removes a trailing credit with the blank lines that introduced it", () => {
    expect(removeAttribution(`Master copy${OTTO_CREDIT}`)).toBe("Master copy");
  });

  it.each([
    ["the words a creator wrote", "Book by Friday #weekend"],
    ["a CTA and hashtags", "Book a shoot today! #weekend #portrait"],
    ["an arbitrary URL", "https://example.com/book"],
  ])("keeps %s under an old credit", (_category, trailingLine) => {
    expect(removeAttribution(`Copy${OTTO_CREDIT}\n${trailingLine}`)).toBe(
      `Copy\n${trailingLine}`,
    );
  });

  it("takes the known attribution link the credit carries", () => {
    expect(
      removeAttribution(`Copy${OTTO_CREDIT}\nhttps://unsplash.com/@otto`),
    ).toBe("Copy");
  });

  it("takes the known attribution link but keeps the text after it", () => {
    expect(
      removeAttribution(`Copy${OTTO_CREDIT}\nhttps://unsplash.com/@otto\nVisit my studio`),
    ).toBe("Copy\nVisit my studio");
  });

  it("removes a credit typed at the very start of the caption", () => {
    expect(removeAttribution("📷 Photo by Otto on Unsplash\nMore words")).toBe(
      "More words",
    );
  });

  it("keeps prose that only ends with the credit words", () => {
    expect(removeAttribution("My favorite Photo by John on Unsplash shot")).toBe(
      "My favorite Photo by John on Unsplash shot",
    );
  });
});

describe("appendAttribution replaces a stale credit once", () => {
  it("swaps the photographer and keeps the creator's line under the old credit", () => {
    const caption = `legacy words${OTTO_CREDIT}\nBook by Friday #weekend`;
    expect(appendAttribution(caption, "Ada Lovelace")).toBe(
      `legacy words\nBook by Friday #weekend${ADA_CREDIT}`,
    );
  });
});
