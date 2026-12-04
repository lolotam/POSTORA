import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowListDrawer } from "@/components/canvas/WorkflowListDrawer";

const mockWorkflows = [
  {
    id: "wf-1",
    name: "Workflow A",
    description: "Saving target",
    updated_at: "2026-12-03T10:00:00.000Z",
    created_at: "2026-12-03T09:00:00.000Z",
  },
  {
    id: "wf-2",
    name: "Workflow B",
    description: "Selected workflow",
    updated_at: "2026-12-03T11:00:00.000Z",
    created_at: "2026-12-03T09:30:00.000Z",
  },
];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: async () => ({ data: mockWorkflows, error: null }),
        }),
      }),
      delete: () => ({
        eq: async () => ({ error: null }),
      }),
    }),
  },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

describe("WorkflowListDrawer reload disable & accessibility (#578)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("applies aria-disabled only to the saving target reload button while keeping Delete and other workflows enabled", async () => {
    const onLoad = vi.fn();
    const onNew = vi.fn();

    render(
      <WorkflowListDrawer
        open
        onOpenChange={vi.fn()}
        onLoad={onLoad}
        onNew={onNew}
        currentWorkflowId="wf-2"
        savingWorkflowId="wf-1"
        isSaving
      />,
    );

    const loadAButton = (await screen.findByText("Workflow A")).closest("button") as HTMLButtonElement;
    const loadBButton = screen.getByText("Workflow B").closest("button") as HTMLButtonElement;
    const deleteAButton = screen.getByRole("button", { name: "Delete Workflow A" });

    expect(loadAButton).toBeDisabled();
    expect(loadAButton).toHaveAttribute("aria-disabled", "true");
    expect(loadAButton.parentElement).not.toHaveAttribute("aria-disabled");

    expect(loadBButton).toBeEnabled();
    expect(loadBButton).not.toHaveAttribute("aria-disabled");

    expect(deleteAButton).toBeEnabled();
    expect(deleteAButton).not.toHaveAttribute("aria-disabled");
    expect(deleteAButton.closest("[aria-disabled='true']")).toBeNull();
    expect(deleteAButton).toHaveClass("focus-visible:opacity-100", "group-focus-within:opacity-100");

    fireEvent.click(loadAButton);
    expect(onLoad).not.toHaveBeenCalled();

    fireEvent.click(deleteAButton);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete workflow?")).toBeInTheDocument();
  });
});
