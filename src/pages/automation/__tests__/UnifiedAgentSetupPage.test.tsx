import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import UnifiedAgentSetupPage from "../UnifiedAgentSetupPage";

vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const managerProps = vi.fn();
vi.mock("@/components/messaging/AiAgentManager", async (importOriginal) => ({
  // The real list: a hand-copied one hid that "dashboard" was missing from it.
  AI_AGENT_TABS: (await importOriginal<typeof import("@/components/messaging/AiAgentManager")>()).AI_AGENT_TABS,
  AiAgentManager: (props: { platform: string; surface: string; activeTab?: string }) => {
    managerProps(props);
    return <div data-testid="agent-manager" />;
  },
}));

const flags = vi.hoisted(() => ({
  msgWhatsapp: true,
  msgFacebook: true,
  msgInstagram: true,
  msgThreads: true,
  youtubeComments: true,
}));
const flagLoadState = vi.hoisted(() => ({ isLoading: false }));
vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags, isLoading: flagLoadState.isLoading }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [
      { id: "yt-1", platform: "youtube", platform_username: "My Channel", platform_user_id: "UC1", is_active: true, auth_provider: "composio", account_metadata: {} },
    ],
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function renderAt(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/automation${search}`]}>
      <Routes>
        <Route path="/automation" element={<UnifiedAgentSetupPage />} />
        <Route path="/dashboard" element={<span data-testid="dashboard" />} />
      </Routes>
    </MemoryRouter>,
  );
}

function resetMockState() {
  flags.msgWhatsapp = true;
  flags.msgFacebook = true;
  flags.msgInstagram = true;
  flags.msgThreads = true;
  flags.youtubeComments = true;
  flagLoadState.isLoading = false;
  managerProps.mockClear();
}

beforeEach(resetMockState);
afterEach(resetMockState);

describe("UnifiedAgentSetupPage for YouTube", () => {
  it("offers YouTube as a comments-only surface: no DM toggle, comments handed to the agent", () => {
    // YouTube has no private messages, so the DM toggle would configure nothing. The page owns
    // this exception rather than resolveAgentSurface, which models "no comments" (WhatsApp).
    renderAt("?platform=youtube&surface=both");

    expect(screen.getByRole("tab", { name: /youtube/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /direct messaging/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /comments/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /comments agent configuration/i })).toBeInTheDocument();
    expect(managerProps).toHaveBeenLastCalledWith(expect.objectContaining({ platform: "youtube", surface: "comments" }));
  });

  it("is gated by feature_youtube_comments", () => {
    flags.youtubeComments = false;
    renderAt("?platform=youtube");
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
  });

  it("waits while flags are loading on unlocked /automation?platform=youtube before redirecting or mounting", () => {
    flagLoadState.isLoading = true;
    flags.youtubeComments = false;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/automation?platform=youtube"]}>
        <Routes>
          <Route path="/automation" element={<UnifiedAgentSetupPage />} />
          <Route path="/dashboard" element={<span data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument();
    expect(managerProps).not.toHaveBeenCalled();

    flagLoadState.isLoading = false;
    flags.youtubeComments = true;
    rerender(
      <MemoryRouter initialEntries={["/automation?platform=youtube"]}>
        <Routes>
          <Route path="/automation" element={<UnifiedAgentSetupPage />} />
          <Route path="/dashboard" element={<span data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(managerProps).toHaveBeenLastCalledWith(expect.objectContaining({ platform: "youtube", surface: "comments" }));
  });
});

describe("UnifiedAgentSetupPage tab from the URL", () => {
  it.each(["settings", "knowledge", "tools", "test", "dashboard", "logs"])("opens ?tab=%s on that tab", (tab) => {
    renderAt(`?platform=youtube&tab=${tab}`);
    expect(managerProps).toHaveBeenLastCalledWith(expect.objectContaining({ activeTab: tab }));
  });

  it("falls back to settings for an unknown tab", () => {
    renderAt("?platform=youtube&tab=nope");
    expect(managerProps).toHaveBeenLastCalledWith(expect.objectContaining({ activeTab: "settings" }));
  });
});

describe("UnifiedAgentSetupPage with lockedPlatform", () => {
  it.each([
    { platform: "facebook" as const, flag: "msgFacebook" as const, heading: "Facebook AI Agent" },
    { platform: "instagram" as const, flag: "msgInstagram" as const, heading: "Instagram AI Agent" },
    { platform: "whatsapp" as const, flag: "msgWhatsapp" as const, heading: "WhatsApp AI Agent" },
    { platform: "threads" as const, flag: "msgThreads" as const, heading: "Threads AI Agent" },
    { platform: "youtube" as const, flag: "youtubeComments" as const, heading: "YouTube AI Agent" },
  ])("hides the platform switcher and locks $platform even when ?platform= differs", ({ platform, flag, heading }) => {
    const otherPlatform = platform === "whatsapp" ? "facebook" : "whatsapp";
    const { unmount } = render(
      <MemoryRouter initialEntries={[`/platforms/${platform}/agent?platform=${otherPlatform}`]}>
        <Routes>
          <Route path={`/platforms/${platform}/agent`} element={<UnifiedAgentSetupPage lockedPlatform={platform} />} />
          <Route path="/dashboard" element={<span data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByRole("tablist", { name: /social channels/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
    expect(managerProps).toHaveBeenLastCalledWith(expect.objectContaining({ platform }));
    unmount();

    // Flag off redirects to /dashboard rather than showing another platform
    flags[flag] = false;
    render(
      <MemoryRouter initialEntries={[`/platforms/${platform}/agent`]}>
        <Routes>
          <Route path={`/platforms/${platform}/agent`} element={<UnifiedAgentSetupPage lockedPlatform={platform} />} />
          <Route path="/dashboard" element={<span data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
  });

  it("waits while flags are loading before mounting AiAgentManager on a locked route", () => {
    flagLoadState.isLoading = true;
    render(
      <MemoryRouter initialEntries={["/platforms/instagram/agent"]}>
        <Routes>
          <Route path="/platforms/instagram/agent" element={<UnifiedAgentSetupPage lockedPlatform="instagram" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(managerProps).not.toHaveBeenCalled();
  });
});
