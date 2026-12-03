import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useNavigate, useSearchParams } from "react-router-dom";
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

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: flagMockState.flags,
    isLoading: flagMockState.isLoading,
  }),
}));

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

  it.each(["/automation/messaging", "/automation/comments", "/automation", "/automation-hub"])(
    "prompts before navigating to legacy redirect %s when it resolves to another platform",
    async (legacyDest) => {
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

      // msgFacebook + msgWhatsapp are both on -> legacy routes redirect to facebook,
      // while the user is editing whatsapp on /automation/agents.
      render(
        <MemoryRouter initialEntries={["/automation/agents?platform=whatsapp"]}>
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
      expect(screen.getByTestId("platform-param")).toHaveTextContent("whatsapp");
    },
  );

  it("prompts on legacy redirect while flags are still loading and skips only when resolved platform matches", async () => {
    function LegacyNavProbe() {
      const navigate = useNavigate();
      const { interceptNavigation } = useShellNavigationGuard();
      return (
        <button
          type="button"
          onClick={() => {
            const dest = "/automation/messaging";
            if (!interceptNavigation(() => navigate(dest), dest)) {
              navigate(dest);
            }
          }}
        >
          Jump messaging
        </button>
      );
    }

    flagMockState.isLoading = true;
    const { unmount } = render(
      <MemoryRouter initialEntries={["/automation/agents?platform=facebook"]}>
        <ShellChromeProvider>
          <LegacyNavProbe />
          <UnifiedAgentSetupPage />
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(screen.getByRole("button", { name: "Jump messaging" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    unmount();

    // Once loaded, /automation/messaging resolves to facebook, matching the active facebook editor.
    flagMockState.isLoading = false;
    render(
      <MemoryRouter initialEntries={["/automation/agents?platform=facebook"]}>
        <ShellChromeProvider>
          <LegacyNavProbe />
          <UnifiedAgentSetupPage />
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /make dirty/i }));
    fireEvent.click(screen.getByRole("button", { name: "Jump messaging" }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
  });
});
