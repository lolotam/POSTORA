import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { useShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import UnifiedAgentSetupPage from "../UnifiedAgentSetupPage";

const flagMockState = vi.hoisted(() => ({
  flags: {
    msgWhatsapp: true,
    msgFacebook: true,
    msgInstagram: true,
    msgThreads: true,
  } as Record<string, boolean>,
  isLoading: false,
  listeners: new Set<() => void>(),
  setFlag(key: string, value: boolean) {
    flagMockState.flags = { ...flagMockState.flags, [key]: value };
    flagMockState.listeners.forEach((listener) => listener());
  },
}));

vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/messaging/AiAgentManager", async () => {
  const { useEffect, useState } = await import("react");
  return {
    AI_AGENT_TABS: ["settings", "knowledge", "tools", "test", "logs"] as const,
    AiAgentManager: ({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) => {
      const [dirty, setDirty] = useState(false);
      useEffect(() => {
        onDirtyChange?.(dirty);
      }, [dirty, onDirtyChange]);
      return <button onClick={() => setDirty(true)}>make dirty</button>;
    },
  };
});

vi.mock("@/hooks/useFeatureFlags", async () => {
  const { useEffect, useState } = await import("react");
  return {
    useFeatureFlags: () => {
      const [, setTick] = useState(0);
      useEffect(() => {
        const listener = () => setTick((t) => t + 1);
        flagMockState.listeners.add(listener);
        return () => {
          flagMockState.listeners.delete(listener);
        };
      }, []);
      return {
        flags: flagMockState.flags,
        isLoading: flagMockState.isLoading,
      };
    },
  };
});

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: [] }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function SearchProbe() {
  const [params] = useSearchParams();
  return <span data-testid="platform-param">{params.get("platform")}</span>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/automation?platform=instagram"]}>
      <UnifiedAgentSetupPage />
      <SearchProbe />
    </MemoryRouter>,
  );
}

describe("UnifiedAgentSetupPage unsaved guard", () => {
  beforeEach(() => {
    flagMockState.listeners.clear();
    flagMockState.flags = {
      msgWhatsapp: true,
      msgFacebook: true,
      msgInstagram: true,
      msgThreads: true,
    };
    flagMockState.isLoading = false;
  });
  it("prompts before a platform switch discards edits", async () => {
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /threads/i }));

    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
  });

  it("Keep editing leaves the platform unchanged", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /threads/i }));
    fireEvent.click(await screen.findByRole("button", { name: /keep editing/i }));

    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("platform-param")).toHaveTextContent("instagram");
  });

  it("Discard changes lets the platform switch through", async () => {
    // The cancel path alone proves the dialog can block. This proves the dialog can
    // also get out of the way -- a guard that never releases the transition would
    // pass every other test in this file.
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /threads/i }));
    fireEvent.click(await screen.findByRole("button", { name: /discard changes/i }));

    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("platform-param")).toHaveTextContent("threads");
  });

  it("clicking the already-active platform never reaches the guard", async () => {
    // Regression guard (Codex review, PR #69). A no-op click used to open the dialog;
    // discarding it cleared the parent's flag while the child never remounted and so
    // never re-reported, leaving the guard disarmed for the next real switch.
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /instagram/i }));

    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();

    // and the guard is still armed for a transition that does remount the child
    fireEvent.click(await screen.findByRole("tab", { name: /threads/i }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByTestId("platform-param")).toHaveTextContent("instagram");
  });

  it("prompts before a surface toggle discards edits", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(await screen.findByRole("button", { name: /comments/i }));

    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
  });

  it("blocks shell navigation via Finder/links when edits are unsaved and allows it after Discard", async () => {
    function ShellNavProbe() {
      const navigate = useNavigate();
      const { interceptNavigation } = useShellNavigationGuard();
      const jump = () => {
        const dest = "/automation?platform=facebook";
        if (!interceptNavigation(() => navigate(dest))) {
          navigate(dest);
        }
      };
      return (
        <button type="button" onClick={jump}>
          Shell jump to Facebook
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={["/automation?platform=instagram"]}>
        <ShellChromeProvider>
          <ShellNavProbe />
          <UnifiedAgentSetupPage />
          <SearchProbe />
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(screen.getByRole("button", { name: "Shell jump to Facebook" }));

    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByTestId("platform-param")).toHaveTextContent("instagram");

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.getByTestId("platform-param")).toHaveTextContent("facebook");
  });

  it("skips prompt and keeps discard guard armed across same-editor shell navigations", async () => {
    function SameEditorNavProbe() {
      const navigate = useNavigate();
      const { interceptNavigation } = useShellNavigationGuard();
      const jumpTo = (dest: string) => {
        if (!interceptNavigation(() => navigate(dest), dest)) {
          navigate(dest);
        }
      };
      return (
        <div>
          <button type="button" onClick={() => jumpTo("/automation/agents?platform=whatsapp&tab=knowledge")}>
            Same editor jump
          </button>
          <button type="button" onClick={() => jumpTo("/automation/agents?platform=facebook")}>
            Different editor jump
          </button>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/automation/agents"]}>
        <ShellChromeProvider>
          <SameEditorNavProbe />
          <UnifiedAgentSetupPage />
          <SearchProbe />
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    // Jumping from default /automation/agents (whatsapp) to /automation/agents?platform=whatsapp&tab=knowledge
    // preserves the editor key, so it must NOT prompt and must NOT disarm the guard.
    fireEvent.click(screen.getByRole("button", { name: "Same editor jump" }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();

    // Jumping away afterward must still prompt because edits are still unsaved.
    fireEvent.click(screen.getByRole("button", { name: "Different editor jump" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
  });

  it.each([
    { initialUrl: "/automation/agents?platform=whatsapp", legacyDest: "/automation/messaging" },
    { initialUrl: "/automation/agents?platform=whatsapp", legacyDest: "/automation/comments" },
    { initialUrl: "/automation/agents?platform=whatsapp", legacyDest: "/automation" },
    { initialUrl: "/automation/agents?platform=whatsapp", legacyDest: "/automation-hub" },
    { initialUrl: "/automation/agents?platform=facebook", legacyDest: "/automation/messaging" },
    { initialUrl: "/automation/agents?platform=facebook", legacyDest: "/automation" },
  ])(
    "always prompts from $initialUrl when navigating to legacy redirect $legacyDest (unmounts editor)",
    async ({ initialUrl, legacyDest }) => {
      function LegacyNavProbe() {
        const navigate = useNavigate();
        const { interceptNavigation } = useShellNavigationGuard();
        return (
          <button
            type="button"
            onClick={() => {
              if (!interceptNavigation(() => navigate(legacyDest), legacyDest)) {
                navigate(legacyDest);
              }
            }}
          >
            Jump legacy
          </button>
        );
      }

      render(
        <MemoryRouter initialEntries={[initialUrl]}>
          <ShellChromeProvider>
            <LegacyNavProbe />
            <UnifiedAgentSetupPage />
            <SearchProbe />
          </ShellChromeProvider>
        </MemoryRouter>,
      );

      fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
      fireEvent.click(screen.getByRole("button", { name: "Jump legacy" }));

      expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    },
  );

  it("enforces the discard-changes guard on a locked platform route", async () => {
    function LockedShellNavProbe() {
      const navigate = useNavigate();
      const { interceptNavigation } = useShellNavigationGuard();
      const jumpTo = (dest: string) => {
        if (!interceptNavigation(() => navigate(dest), dest)) {
          navigate(dest);
        }
      };
      return (
        <div>
          <button type="button" onClick={() => jumpTo("/platforms/instagram/agent?tab=knowledge")}>
            Same locked editor jump
          </button>
          <button type="button" onClick={() => jumpTo("/platforms/instagram/comments")}>
            Leave locked agent
          </button>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/platforms/instagram/agent"]}>
        <ShellChromeProvider>
          <LockedShellNavProbe />
          <UnifiedAgentSetupPage lockedPlatform="instagram" />
          <SearchProbe />
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));

    // Same-editor tab jump preserves dirty state without prompting
    fireEvent.click(screen.getByRole("button", { name: "Same locked editor jump" }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();

    // Toggling surface on the locked route prompts
    fireEvent.click(screen.getByRole("button", { name: /comments/i }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();

    // Leaving the locked route via shell navigation prompts
    fireEvent.click(screen.getByRole("button", { name: "Leave locked agent" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
  });

  it("completes forced feature-flag redirect to /dashboard under Data Router without blocking when agentDirty is true (htMC)", async () => {
    function DataRouterShell() {
      return (
        <ShellChromeProvider>
          <Outlet />
        </ShellChromeProvider>
      );
    }

    const router = createMemoryRouter(
      [
        {
          element: <DataRouterShell />,
          children: [
            { path: "/automation", element: <UnifiedAgentSetupPage /> },
            { path: "/dashboard", element: <div>Dashboard view</div> },
          ],
        },
      ],
      { initialEntries: ["/automation?platform=instagram"] },
    );

    render(<RouterProvider router={router} />);

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));

    act(() => {
      flagMockState.setFlag("msgInstagram", false);
    });

    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/dashboard");
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    await waitFor(() => {
      const blockers = Array.from(router.state.blockers.values());
      expect(blockers.every((b) => b.state === "unblocked")).toBe(true);
    });
  });

  it("keeps agentDirty armed and prompts for superseding navigation when clicking Discard on a stale dialog (PRRT_kwDOTBx00c6_jCgD)", async () => {
    function DataRouterShell() {
      return (
        <ShellChromeProvider>
          <Outlet />
        </ShellChromeProvider>
      );
    }

    const router = createMemoryRouter(
      [
        {
          element: <DataRouterShell />,
          children: [
            { path: "/dashboard", element: <div>Dashboard view</div> },
            { path: "/automation", element: <UnifiedAgentSetupPage /> },
            { path: "/settings", element: <div>Settings view</div> },
          ],
        },
      ],
      { initialEntries: ["/dashboard", "/automation?platform=instagram", "/settings"], initialIndex: 1 },
    );

    render(<RouterProvider router={router} />);

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));

    // Block Back to /dashboard
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Supersede with /settings and click the actual Discard button on the stale dialog before React commits
    act(() => {
      void router.navigate("/settings");
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    });

    expect(router.state.location.pathname).toBe("/automation");
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Cancel the active /settings prompt -> verify agentDirty remained armed by navigating again
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();

    await act(async () => {
      await router.navigate("/settings");
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Settings view")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings");
  });
});
