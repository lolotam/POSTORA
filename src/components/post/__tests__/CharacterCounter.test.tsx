import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { CharacterCounter } from "../CharacterCounter";

/**
 * Issue #736: a Twitter thread or long tweet is not bound by the 280
 * characters of a single tweet. Only Twitter is exempt, and only when the
 * composer says the copy is unlimited.
 */
const pillOf = (label: string) => screen.getByText(label).closest("div")!;

describe("CharacterCounter twitterUnlimited (#736)", () => {
  it("flags a Twitter caption over 280 characters", () => {
    render(<CharacterCounter caption={"a".repeat(300)} selectedPlatforms={["twitter"]} />);

    expect(screen.getByText("300/280")).toBeInTheDocument();
    expect(pillOf("300/280").className).toContain("text-destructive");
  });

  it("does not flag a Twitter caption over 280 characters when Twitter is unlimited", () => {
    render(
      <CharacterCounter caption={"a".repeat(300)} selectedPlatforms={["twitter"]} twitterUnlimited />,
    );

    expect(screen.getByText("300/280")).toBeInTheDocument();
    expect(pillOf("300/280").className).not.toContain("text-destructive");
  });

  it("still flags the other platforms when Twitter is unlimited", () => {
    render(
      <CharacterCounter
        caption={"a".repeat(350)}
        selectedPlatforms={["twitter", "bluesky"]}
        twitterUnlimited
      />,
    );

    expect(pillOf("350/300").className).toContain("text-destructive");
    expect(pillOf("350/280").className).not.toContain("text-destructive");
  });
});
