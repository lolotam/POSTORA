import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Navigate, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WhatsAppLayout from "../WhatsAppLayout";
import { useWhatsAppChrome } from "../WhatsAppChromeContext";

const flagsState = vi.hoisted(() => ({ msgWhatsapp: true, isLoading: false }));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: { msgWhatsapp: flagsState.msgWhatsapp },
    isLoading: flagsState.isLoading,
  }),
}));

vi.mock("../WhatsAppWorkspaceProvider", () => ({
  WhatsAppWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../WorkspaceSwitcher", () => ({
  WorkspaceSwitcher: () => <button type="button">Workspace</button>,
}));

vi.mock("@/components/messaging/WhatsAppCoexistenceSetupBanner", () => ({
  WhatsAppCoexistenceSetupBanner: () => <div>Coexistence setup</div>,
}));

function ChromeProbe() {
  const { setCompact, setImmersive } = useWhatsAppChrome();
  return (
    <>
      <button type="button" onClick={() => setCompact(true)}>Compact header</button>
      <button type="button" onClick={() => setImmersive(true)}>Use immersive layout</button>
    </>
  );
}

function renderLayout(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/" element={<WhatsAppLayout />}>
          <Route index element={<ChromeProbe />} />
          <Route path="webhooks" element={<Navigate to="/messaging/whatsapp/setup?tab=webhooks" replace />} />
        </Route>
        <Route path="/dashboard" element={<div>dashboard</div>} />
        <Route path="/messaging/whatsapp/setup" element={<div>whatsapp-setup</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("WhatsAppLayout immersive chrome", () => {
  beforeEach(() => {
    flagsState.msgWhatsapp = true;
    flagsState.isLoading = false;
  });

  // Regression guard, 2026-08-25: unmounting the expanded header content discarded focus.
  it("condenses the header with classes while keeping its content mounted", () => {
    renderLayout();
    const subtitle = screen.getByText("Conversations, automation, commerce, and diagnostics");
    expect(subtitle).toHaveClass("max-h-6", "opacity-100");

    fireEvent.click(screen.getByRole("button", { name: "Compact header" }));

    expect(screen.getByText("Conversations, automation, commerce, and diagnostics")).toBe(subtitle);
    expect(subtitle).toHaveClass("max-h-0", "opacity-0");
  });

  it("gives immersive routes a non-scrolling flex content root", () => {
    const { container } = renderLayout();
    fireEvent.click(screen.getByRole("button", { name: "Use immersive layout" }));

    expect(container.querySelector("main")).toBeNull();
    expect(screen.getByTestId("whatsapp-content-pane")).toHaveClass("overflow-hidden", "min-h-0");
    expect(screen.queryByText("Coexistence setup")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compact header" }).parentElement).toHaveClass(
      "h-full",
      "min-h-0",
    );
  });

  it("blocks child redirects while flags are loading and redirects to dashboard when msgWhatsapp is off", () => {
    flagsState.isLoading = true;
    flagsState.msgWhatsapp = false;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/webhooks"]}>
        <Routes>
          <Route path="/" element={<WhatsAppLayout />}>
            <Route path="webhooks" element={<Navigate to="/messaging/whatsapp/setup?tab=webhooks" replace />} />
          </Route>
          <Route path="/dashboard" element={<div>dashboard</div>} />
          <Route path="/messaging/whatsapp/setup" element={<div>whatsapp-setup</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(screen.queryByText("whatsapp-setup")).not.toBeInTheDocument();
    expect(screen.queryByText("dashboard")).not.toBeInTheDocument();

    flagsState.isLoading = false;
    rerender(
      <MemoryRouter initialEntries={["/webhooks"]}>
        <Routes>
          <Route path="/" element={<WhatsAppLayout />}>
            <Route path="webhooks" element={<Navigate to="/messaging/whatsapp/setup?tab=webhooks" replace />} />
          </Route>
          <Route path="/dashboard" element={<div>dashboard</div>} />
          <Route path="/messaging/whatsapp/setup" element={<div>whatsapp-setup</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText("dashboard")).toBeInTheDocument();
    expect(screen.queryByText("whatsapp-setup")).not.toBeInTheDocument();
  });

  it("removes the duplicate inner sidebar and derives viewport height from shell CSS variables", () => {
    const { container } = renderLayout();
    expect(container.querySelector("aside")).toBeNull();
    expect(container.querySelector("nav")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open WhatsApp navigation" })).not.toBeInTheDocument();

    const shellRoot = container.firstElementChild as HTMLElement;
    expect(shellRoot.className).toContain("var(--shell-topbar-h,3.5rem)");
    expect(shellRoot.className).toContain("var(--shell-bottombar-h,0px)");

    const backLink = screen.getByRole("link", { name: "All Inboxes" });
    expect(backLink.querySelector("svg")?.getAttribute("class")).toContain("rtl:rotate-180");
  });
});
