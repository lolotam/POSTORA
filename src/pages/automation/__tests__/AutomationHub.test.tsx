import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AutomationHub from "@/pages/automation/AutomationHub";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";

const flagMock = vi.hoisted(() => ({
  flags: null as FeatureFlags | null,
  isLoading: false,
}));

vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/hooks/useFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useFeatureFlags")>();
  return {
    ...actual,
    useFeatureFlags: () => ({
      flags: flagMock.flags ?? actual.DEFAULT_FLAGS,
      isLoading: flagMock.isLoading,
      broadcastRefresh: vi.fn(),
    }),
  };
});

describe("AutomationHub", () => {
  beforeEach(() => {
    flagMock.flags = { ...DEFAULT_FLAGS };
    flagMock.isLoading = false;
  });

  it("disables card actions and shows an explanatory note when no agent platform is enabled", () => {
    render(
      <MemoryRouter>
        <AutomationHub />
      </MemoryRouter>,
    );

    expect(screen.getByText("Automation Hub")).toBeInTheDocument();
    expect(screen.getByText("Agent Setup Portal")).toBeInTheDocument();
    expect(screen.getByText("Messaging Automation")).toBeInTheDocument();
    expect(screen.getByText("Comments Automation")).toBeInTheDocument();

    expect(screen.getByRole("status")).toHaveTextContent(
      "Enable a messaging platform first to configure AI agents and automation.",
    );
    const buttons = screen.getAllByRole("button", { name: /Open /i });
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).toBeDisabled();
    }
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("links cards to the first enabled agent platform when a messaging platform is active", () => {
    flagMock.flags = { ...DEFAULT_FLAGS, msgFacebook: true };
    render(
      <MemoryRouter>
        <AutomationHub />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: /Open /i });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/automation/agents?platform=facebook",
      "/automation/agents?platform=facebook&surface=dms",
      "/automation/agents?platform=facebook&surface=comments",
    ]);
  });
});
