import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import CommentManagerPage, { type LockedCommentPlatform } from "../CommentManagerPage";

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="current-location">{`${pathname}${search}`}</div>;
}

const panelProps = vi.fn();
const handlerProps = vi.fn();

vi.mock("@/components/comments/CommentManagerPanel", () => ({
  CommentManagerPanel: (props: { platform: string }) => {
    panelProps(props);
    return (
      <div data-testid="comment-manager-panel">
        {props.platform}
        <input aria-label="Mock panel draft" defaultValue="" />
      </div>
    );
  },
}));

vi.mock("@/components/messaging/AutomationHandlerCard", () => ({
  AutomationHandlerCard: (props: { platform: string; surface?: string }) => {
    handlerProps(props);
    return <div data-testid="automation-handler">{props.platform}</div>;
  },
}));

const flagState = vi.hoisted(() => ({
  flags: {
    commentManager: true,
    youtubeComments: true,
    msgThreads: true,
  },
  isLoading: false,
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: flagState.flags, isLoading: flagState.isLoading }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: [] }),
}));

function renderLocked(platform: LockedCommentPlatform, search = "") {
  return render(
    <MemoryRouter initialEntries={[`/platforms/${platform}/comments${search}`]}>
      <Routes>
        <Route
          path={`/platforms/${platform}/comments`}
          element={<CommentManagerPage lockedPlatform={platform} />}
        />
        <Route path="/dashboard" element={<div data-testid="dashboard" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("CommentManagerPage", () => {
  beforeEach(() => {
    flagState.flags = { commentManager: true, youtubeComments: true, msgThreads: true };
    flagState.isLoading = false;
    panelProps.mockClear();
    handlerProps.mockClear();
  });

  it("renders the platform switcher on the unscoped Workspace /comments route", () => {
    render(
      <MemoryRouter initialEntries={["/comments?platform=instagram"]}>
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const tablist = screen.getByRole("tablist", { name: /comment channels/i });
    expect(tablist).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /facebook/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /instagram/i })).toHaveAttribute("aria-selected", "true");
    expect(panelProps).toHaveBeenLastCalledWith({ platform: "instagram" });
  });

  it.each<{ platform: LockedCommentPlatform; heading: string }>([
    { platform: "facebook", heading: "Facebook Comments" },
    { platform: "instagram", heading: "Instagram Comments" },
    { platform: "youtube", heading: "YouTube Comments" },
  ])(
    "hides the platform switcher and locks $platform even when ?platform= asks for another platform",
    ({ platform, heading }) => {
      const other = platform === "facebook" ? "instagram" : "facebook";
      renderLocked(platform, `?platform=${other}`);

      expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
      expect(screen.queryByRole("tab")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
      expect(panelProps).toHaveBeenCalledTimes(1);
      expect(panelProps).toHaveBeenLastCalledWith({ platform });
      expect(handlerProps).toHaveBeenLastCalledWith(
        expect.objectContaining({ platform, surface: "comments" }),
      );
    },
  );

  it("navigates to /messaging/thread?tab=replies when clicking the Threads tile on shared /comments", async () => {
    render(
      <MemoryRouter initialEntries={["/comments?platform=facebook"]}>
        <LocationProbe />
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
          <Route path="/messaging/thread" element={<div data-testid="threads-mentions-route" />} />
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole("tab", { name: /threads/i }));
    expect(screen.getByTestId("threads-mentions-route")).toBeInTheDocument();
    expect(screen.getByTestId("current-location")).toHaveTextContent("/messaging/thread?tab=replies");
  });

  it("remounts CommentManagerPanel on platform switches so local composer/reply state never leaks across platforms", async () => {
    render(
      <MemoryRouter initialEntries={["/comments?platform=facebook"]}>
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const fbDraft = screen.getByLabelText("Mock panel draft") as HTMLInputElement;
    await userEvent.type(fbDraft, "unsent fb reply");
    expect(fbDraft.value).toBe("unsent fb reply");

    await userEvent.click(screen.getByRole("tab", { name: /instagram/i }));

    expect((screen.getByLabelText("Mock panel draft") as HTMLInputElement).value).toBe("");
    expect(panelProps).toHaveBeenLastCalledWith({ platform: "instagram" });
  });

  it("hides the Threads tile on shared /comments when msgThreads is off and falls back from ?platform=threads", () => {
    flagState.flags = { commentManager: true, youtubeComments: true, msgThreads: false };
    render(
      <MemoryRouter initialEntries={["/comments?platform=threads"]}>
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByRole("tab", { name: /threads/i })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /facebook/i })).toHaveAttribute("aria-selected", "true");
    expect(panelProps).toHaveBeenLastCalledWith({ platform: "facebook" });
  });

  it("waits while flags load on direct /comments?platform=threads, then redirects to /messaging/thread?tab=replies when msgThreads is on", () => {
    flagState.flags = { commentManager: true, youtubeComments: true, msgThreads: true };
    flagState.isLoading = true;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/comments?platform=threads"]}>
        <LocationProbe />
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
          <Route path="/messaging/thread" element={<div data-testid="threads-mentions-route" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByTestId("threads-mentions-route")).not.toBeInTheDocument();
    expect(panelProps).not.toHaveBeenCalled();

    flagState.isLoading = false;
    rerender(
      <MemoryRouter initialEntries={["/comments?platform=threads"]}>
        <LocationProbe />
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
          <Route path="/messaging/thread" element={<div data-testid="threads-mentions-route" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("threads-mentions-route")).toBeInTheDocument();
    expect(screen.getByTestId("current-location")).toHaveTextContent("/messaging/thread?tab=replies");
    expect(panelProps).not.toHaveBeenCalled();
  });

  it("waits while flags are loading on shared /comments?platform=youtube instead of mounting Facebook first", () => {
    flagState.flags = { commentManager: true, youtubeComments: false, msgThreads: true };
    flagState.isLoading = true;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/comments?platform=youtube"]}>
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(panelProps).not.toHaveBeenCalled();

    flagState.flags = { commentManager: true, youtubeComments: true, msgThreads: true };
    flagState.isLoading = false;
    rerender(
      <MemoryRouter initialEntries={["/comments?platform=youtube"]}>
        <Routes>
          <Route path="/comments" element={<CommentManagerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(panelProps).toHaveBeenCalledTimes(1);
    expect(panelProps).toHaveBeenLastCalledWith({ platform: "youtube" });
  });

  it("redirects locked routes to /dashboard when commentManager is off", () => {
    flagState.flags.commentManager = false;
    renderLocked("instagram");

    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(panelProps).not.toHaveBeenCalled();
  });

  it("redirects /platforms/youtube/comments to /dashboard when youtubeComments is off without falling back to Facebook", () => {
    flagState.flags = { commentManager: true, youtubeComments: false, msgThreads: true };
    renderLocked("youtube");

    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(panelProps).not.toHaveBeenCalled();
  });

  it("waits while flags are loading before mounting CommentManagerPanel on a locked route", () => {
    flagState.isLoading = true;
    renderLocked("youtube");

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(panelProps).not.toHaveBeenCalled();
  });
});
