import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { PlatformIcon, type ExtendedPlatform } from "@/components/PlatformIcon";

describe("PlatformIcon", () => {
  it.each<{ platform: ExtendedPlatform; brandClass: string }>([
    { platform: "facebook", brandClass: "text-[#1877F2]" },
    { platform: "instagram", brandClass: "text-[#E4405F]" },
    { platform: "tiktok", brandClass: "text-foreground" },
    { platform: "youtube", brandClass: "text-[#FF0000]" },
  ])("renders $platform with brand color by default and without aria-hidden", ({ platform, brandClass }) => {
    const { container } = render(<PlatformIcon platform={platform} size="sm" />);
    const svg = container.querySelector("svg");

    expect(svg).toBeInTheDocument();
    expect(svg).not.toHaveAttribute("aria-hidden");
    expect(svg?.getAttribute("class")).toContain(brandClass);
    expect(svg?.getAttribute("class")).not.toContain("text-current");
  });

  it("skips brand colors and uses text-current when monochrome is set", () => {
    const { container } = render(<PlatformIcon platform="facebook" size="sm" monochrome />);
    const svg = container.querySelector("svg");

    expect(svg?.getAttribute("class")).toContain("text-current");
    expect(svg?.getAttribute("class")).not.toContain("text-[#1877F2]");
  });

  it("forwards aria-hidden when passed for decorative icon usage", () => {
    const { container } = render(<PlatformIcon platform="youtube" size="sm" aria-hidden />);
    const svg = container.querySelector("svg");

    expect(svg).toHaveAttribute("aria-hidden", "true");
  });
});
