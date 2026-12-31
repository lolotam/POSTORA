import type { ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PostCard } from "../PostCard";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const instagramUrl = "https://instagram.example.invalid/p/history-fixture/";
const facebookUrl = "https://facebook.example.invalid/posts/history-fixture/";
const post: ComponentProps<typeof PostCard>["post"] = {
  id: "post-1",
  caption: "History fixture caption",
  platforms: ["instagram", "facebook"],
  status: "completed",
  created_at: "2023-01-01T10:00:00Z",
  platformResults: [
    { id: "pr-1", platform: "instagram", status: "success", platform_post_url: instagramUrl },
    { id: "pr-2", platform: "facebook", status: "success", platform_post_url: facebookUrl },
  ],
};

function renderCard(overrides: Partial<ComponentProps<typeof PostCard>> = {}) {
  render(
    <PostCard
      post={post}
      isSelected={false}
      isRetrying={false}
      accountsCache={{}}
      onToggleSelection={vi.fn()}
      onViewDetails={vi.fn()}
      onRetryFailed={vi.fn()}
      onRetryWithMedia={vi.fn()}
      onDelete={vi.fn()}
      hasTikTokMediaError={false}
      {...overrides}
    />,
  );
  return within(screen.getByTestId("post-card"));
}

describe("PostCard", () => {
  it("renders the post caption and completion status", () => {
    const card = renderCard();
    expect(card.getByText(post.caption!)).toBeVisible();
    expect(card.getByText("Success")).toBeVisible();
  });

  it("shows both platform names and their icons", () => {
    const card = renderCard();
    for (const [platform, colorClass] of [["Instagram", "text-[#E4405F]"], ["Facebook", "text-[#1877F2]"]]) {
      const label = card.getByText(platform);
      expect(label).toBeVisible();
      expect(label.parentElement?.querySelector("svg")).toHaveClass(colorClass);
    }
  });

  it("links to a successful result but not a failed result with a stored URL", () => {
    const [instagram, facebook] = post.platformResults;
    const card = renderCard({ post: { ...post, platformResults: [instagram, { ...facebook, status: "failed" }] } });
    const link = card.getByRole("link");
    expect(link).toHaveAttribute("href", instagramUrl);
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("calls onDelete with the post when Delete is selected from the menu", async () => {
    const onDelete = vi.fn();
    const card = renderCard({ onDelete });

    fireEvent.keyDown(card.getByTestId("post-menu"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    expect(onDelete).toHaveBeenCalledExactlyOnceWith(post);
  });
});
