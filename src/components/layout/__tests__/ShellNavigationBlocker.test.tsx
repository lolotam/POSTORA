import { useCallback, useEffect, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  Link,
  Outlet,
  RouterProvider,
  createMemoryRouter,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import {
  useRegisterShellNavigationGuard,
  useShellNavigationGuard,
} from "@/components/layout/shellChromeHooks";
import { UnsavedChangesDialog } from "@/components/ui/UnsavedChangesDialog";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";

interface GuardedHarnessProps {
  initialDirty?: boolean;
  sameEditorTabBypass?: boolean;
  onRequestDiscard?: (destination?: string) => void;
  externalDirtySignal?: { subscribe: (cb: (dirty: boolean) => void) => () => void };
}

function GuardedHarness({
  initialDirty = true,
  sameEditorTabBypass = false,
  onRequestDiscard,
  externalDirtySignal,
}: GuardedHarnessProps) {
  const [dirty, setDirty] = useState(initialDirty);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { guard, pending, confirmDiscard, cancel } = useUnsavedChangesGuard(dirty);
  const { guardLinkClick, interceptNavigation } = useShellNavigationGuard();

  useEffect(() => {
    if (!externalDirtySignal) return;
    return externalDirtySignal.subscribe(setDirty);
  }, [externalDirtySignal]);

  const handleRequestDiscard = useCallback(
    (proceed: () => void, destination?: string) => {
      onRequestDiscard?.(destination);
      if (sameEditorTabBypass && destination) {
        const parsed = new URL(destination, "http://local");
        if (parsed.pathname === "/guarded") {
          return false;
        }
      }
      guard(proceed);
      return true;
    },
    [guard, onRequestDiscard, sameEditorTabBypass],
  );

  useRegisterShellNavigationGuard(dirty, handleRequestDiscard);

  return (
    <div>
      <h1>Guarded Screen</h1>
      <span data-testid="dirty-state">{dirty ? "dirty" : "clean"}</span>
      <span data-testid="tab-param">{searchParams.get("tab") ?? "settings"}</span>
      <Link
        to="/dashboard"
        onClick={(event) => guardLinkClick(event, () => navigate("/dashboard"), undefined, "/dashboard")}
      >
        Guarded Link To Dashboard
      </Link>
      <Link
        to="/guarded?tab=knowledge"
        onClick={(event) =>
          guardLinkClick(
            event,
            () => navigate("/guarded?tab=knowledge"),
            undefined,
            "/guarded?tab=knowledge",
          )
        }
      >
        Same Editor Tab Link
      </Link>
      <button
        type="button"
        onClick={() => {
          if (!interceptNavigation(() => navigate("/settings"), "/settings")) {
            navigate("/settings");
          }
        }}
      >
        Finder To Settings
      </button>
      <button type="button" onClick={() => navigate("/settings")}>
        Direct Navigate To Settings
      </button>
      <UnsavedChangesDialog
        open={pending}
        onCancel={cancel}
        onDiscard={() => {
          setDirty(false);
          confirmDiscard();
        }}
      />
    </div>
  );
}

function ShellTestLayout() {
  const location = useLocation();
  return (
    <ShellChromeProvider>
      <div data-testid="router-location">{`${location.pathname}${location.search}`}</div>
      <Outlet />
    </ShellChromeProvider>
  );
}

function createGuardRouter(
  initialEntries: string[],
  guardedElement: React.ReactElement,
) {
  return createMemoryRouter(
    [
      {
        element: <ShellTestLayout />,
        children: [
          { path: "/dashboard", element: <div>Dashboard view</div> },
          { path: "/settings", element: <div>Settings view</div> },
          { path: "/guarded", element: guardedElement },
        ],
      },
    ],
    { initialEntries },
  );
}

describe("ShellNavigationBlocker (#570 item 4)", () => {
  it("blocks browser Back on a dirty screen, resets on Keep editing, re-prompts, and proceeds on Discard", async () => {
    const router = createGuardRouter(["/dashboard", "/guarded"], <GuardedHarness initialDirty />);
    render(<RouterProvider router={router} />);

    expect(screen.getByText("Guarded Screen")).toBeInTheDocument();

    // First browser Back is blocked and opens the discard confirmation
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");
    expect(screen.getByText("Guarded Screen")).toBeInTheDocument();

    // Keep editing closes the dialog, resets the blocker, and stays on /guarded
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");

    // Subsequent browser Back must prompt again
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Discard changes completes the history Back navigation
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/dashboard");
  });

  it("allows browser Back immediately without prompting when the screen is clean", async () => {
    const router = createGuardRouter(["/dashboard", "/guarded"], <GuardedHarness initialDirty={false} />);
    render(<RouterProvider router={router} />);

    expect(screen.getByText("Guarded Screen")).toBeInTheDocument();

    await act(async () => {
      await router.navigate(-1);
    });

    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/dashboard");
  });

  it("blocks unintercepted router navigate() calls while dirty and proceeds on Discard", async () => {
    const router = createGuardRouter(["/dashboard", "/guarded"], <GuardedHarness initialDirty />);
    render(<RouterProvider router={router} />);

    fireEvent.click(screen.getByRole("button", { name: "Direct Navigate To Settings" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Settings view")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings");
  });

  it.each([
    {
      triggerName: "Guarded Link To Dashboard",
      role: "link" as const,
      expectedView: "Dashboard view",
      expectedPath: "/dashboard",
    },
    {
      triggerName: "Finder To Settings",
      role: "button" as const,
      expectedView: "Settings view",
      expectedPath: "/settings",
    },
  ])(
    "prompts exactly once for $triggerName (no double confirmation)",
    async ({ triggerName, role, expectedView, expectedPath }) => {
      const onRequestDiscard = vi.fn();
      const router = createGuardRouter(
        ["/dashboard", "/guarded"],
        <GuardedHarness initialDirty onRequestDiscard={onRequestDiscard} />,
      );
      render(<RouterProvider router={router} />);

      fireEvent.click(screen.getByRole(role, { name: triggerName }));
      expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
      expect(onRequestDiscard).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      expect(await screen.findByText(expectedView)).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(expectedPath);
      expect(onRequestDiscard).toHaveBeenCalledTimes(1);
    },
  );

  it("skips prompting on same-editor links and Back history while keeping the guard armed for leaving the route", async () => {
    const onRequestDiscard = vi.fn();
    const router = createGuardRouter(
      ["/dashboard", "/guarded?tab=settings"],
      <GuardedHarness initialDirty sameEditorTabBypass onRequestDiscard={onRequestDiscard} />,
    );
    render(<RouterProvider router={router} />);

    // Click same-editor tab link -> navigates without prompting, stays dirty
    fireEvent.click(screen.getByRole("link", { name: "Same Editor Tab Link" }));
    await waitFor(() => expect(screen.getByTestId("tab-param")).toHaveTextContent("knowledge"));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("dirty-state")).toHaveTextContent("dirty");

    // Browser Back from ?tab=knowledge to ?tab=settings -> same editor, proceeds without prompt
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(screen.getByTestId("tab-param")).toHaveTextContent("settings"));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("dirty-state")).toHaveTextContent("dirty");

    // Browser Back from ?tab=settings to /dashboard -> leaves guarded editor, prompts!
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
  });

  it("resolves cleanly without stranding the blocker if isDirty transitions to false externally while blocked", async () => {
    const listeners = new Set<(dirty: boolean) => void>();
    const signal = {
      subscribe: (cb: (dirty: boolean) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const router = createGuardRouter(
      ["/dashboard", "/guarded"],
      <GuardedHarness initialDirty externalDirtySignal={signal} />,
    );
    render(<RouterProvider router={router} />);

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.blockers.size).toBe(1);

    // Simulate external save completing while the discard dialog is open
    act(() => {
      for (const listener of listeners) listener(false);
    });

    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/dashboard");
  });

  it("resets a blocked navigation if the guarded view unmounts while blocked", async () => {
    function ToggleableGuardedRoute() {
      const [mounted, setMounted] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setMounted(false)}>
            Unmount Guarded
          </button>
          {mounted ? <GuardedHarness initialDirty /> : <div>Unmounted placeholder</div>}
        </div>
      );
    }

    const router = createGuardRouter(["/dashboard", "/guarded"], <ToggleableGuardedRoute />);
    render(<RouterProvider router={router} />);

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unmount Guarded", hidden: true }));
    expect(screen.getByText("Unmounted placeholder")).toBeInTheDocument();
    await waitFor(() => {
      const blockers = Array.from(router.state.blockers.values());
      expect(blockers.every((b) => b.state === "unblocked")).toBe(true);
    });
  });
});
