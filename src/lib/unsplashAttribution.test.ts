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

  it("keeps ordinary prose that ends with the credit words (OR-7)", () => {
    const prose = "Find your next photo by searching for sunsets on Unsplash";
    expect(removeAttribution(prose)).toBe(prose);
    // First attachment: the whole sentence survives and one credit follows it.
    expect(appendAttribution(prose, "Ada Lovelace")).toBe(
      prose + "\n\n📷 Photo by Ada Lovelace on Unsplash",
    );
  });
});

describe("removeAttribution takes only an identifiable stale credit (GR2-002)", () => {
  it("removes a CRLF credit above the creator's CTA", () => {
    expect(
      removeAttribution("Words\r\n\r\n📷 Photo by Otto on Unsplash\r\nBook a shoot today!"),
    ).toBe("Words\nBook a shoot today!");
  });

  it("removes a credit carrying horizontal trailing spaces", () => {
    expect(
      removeAttribution("Copy\n\n📷 Photo by Otto on Unsplash   \nCTA line"),
    ).toBe("Copy\nCTA line");
  });

  it("removes a plain credit line above a known attribution link", () => {
    expect(
      removeAttribution("Copy\n\nPhoto by Otto on Unsplash\nhttps://unsplash.com/@otto\nVisit my studio"),
    ).toBe("Copy\nVisit my studio");
  });

  it.each([
    ["an Unsplash community URL", "https://unsplash.community/events"],
    ["an Unsplash collections URL", "https://unsplash.com/collections/42/weekend"],
    ["a lookalike host", "https://unsplash.com.example.com/book"],
  ])("keeps %s under an old credit", (_category, url) => {
    expect(
      removeAttribution(`Copy\n\n📷 Photo by Otto on Unsplash\n${url}\nRead on`),
    ).toBe(`Copy\n${url}\nRead on`);
  });

  it.each([
    ["a path below a profile", "https://unsplash.com/@otto/collections"],
    ["a bare root query", "https://unsplash.com?s=sea"],
    ["a user query that looks like a referral", "https://unsplash.com?ref=myblog"],
    ["a blog subdomain", "https://blog.unsplash.com?p=123"],
    ["the bare host", "https://unsplash.com"],
    ["a root referral with an extra user parameter", "https://unsplash.com?utm_source=postora&utm_medium=referral&s=sea"],
    ["a root referral with a repeated parameter", "https://unsplash.com?utm_source=postora&utm_medium=referral&utm_source=postora"],
    ["a root referral with a fragment", "https://unsplash.com/?utm_source=postora&utm_medium=referral#top"],
  ])("keeps %s under an old credit (OR-8)", (_category, url) => {
    expect(
      removeAttribution(`Copy\n\n📷 Photo by Otto on Unsplash\n${url}\nRead on`),
    ).toBe(`Copy\n${url}\nRead on`);
  });

  it.each([
    ["a profile link", "https://unsplash.com/@otto"],
    ["a photo link", "https://unsplash.com/photos/abc123"],
    ["the referral link", "https://unsplash.com?utm_source=postora&utm_medium=referral"],
  ])("takes the known attribution link %s", (_category, url) => {
    expect(
      removeAttribution(`Copy\n\n📷 Photo by Otto on Unsplash\n${url}\nVisit my studio`),
    ).toBe("Copy\nVisit my studio");
  });

  it.each([
    ["a profile link with app tracking params", "https://unsplash.com/@otto?utm_source=postora&utm_medium=referral"],
    ["a photo link with app tracking params", "https://unsplash.com/photos/abc123?utm_source=postora&utm_medium=referral"],
    ["a www profile link", "https://www.unsplash.com/@otto"],
    ["the referral link with a slash before the query", "https://unsplash.com/?utm_source=postora&utm_medium=referral"],
    ["the referral link with the parameters in the other order", "https://unsplash.com/?utm_medium=referral&utm_source=postora"],
    ["the referral link without a slash in the other order", "https://unsplash.com?utm_medium=referral&utm_source=postora"],
  ])("takes the known attribution link %s (OR-8)", (_category, url) => {
    expect(
      removeAttribution(`Copy\n\n📷 Photo by Otto on Unsplash\n${url}\nVisit my studio`),
    ).toBe("Copy\nVisit my studio");
  });
});

describe("appendAttribution replaces a stale credit once", () => {
  it("swaps the photographer and keeps the creator's line under the old credit", () => {
    const caption = `legacy words${OTTO_CREDIT}\nBook by Friday #weekend`;
    expect(appendAttribution(caption, "Ada Lovelace")).toBe(
      `legacy words\nBook by Friday #weekend${ADA_CREDIT}`,
    );
  });

  it.each([
    ["a profile URL with prose beside it", "https://unsplash.com/@otto Book by Friday #weekend"],
    ["a photo URL with prose beside it", "https://unsplash.com/photos/abc — visit my studio"],
    ["a URL with text after a tab", "https://unsplash.com/@otto\tBook by Friday"],
  ])("keeps a line holding %s whole, with one new credit (GR3-002)", (_category, mixedLine) => {
    const caption = `Words${OTTO_CREDIT}\n${mixedLine}\nSee you`;
    expect(appendAttribution(caption, "Ada Lovelace")).toBe(
      `Words\n${mixedLine}\nSee you${ADA_CREDIT}`,
    );
  });
});
