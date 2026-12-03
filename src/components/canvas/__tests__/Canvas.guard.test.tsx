import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Canvas } from "@/components/canvas/Canvas";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { useShellNavigationGuard } from "@/components/layout/shellChromeHooks";

const workflowMock = vi.hoisted(() => ({
  currentWorkflowId: null as string | null,
  loadedWorkflow: {
    id: "wf-1",
    name: "Sample",
    nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, selected: true, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  },
  saveWorkflow: vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => "wf-1"),
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  return {
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ReactFlow: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    MiniMap: () => null,
    Controls: () => null,
    Background: () => null,
    BackgroundVariant: { Dots: "dots" },
    Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ConnectionLineType: { SmoothStep: "smoothstep" },
    MarkerType: { ArrowClosed: "arrowclosed" },
    useNodesState: () => {
      const [nodes, setNodes] = React.useState<unknown[]>([]);
      return [nodes, setNodes, vi.fn()];
    },
    useEdgesState: () => {
      const [edges, setEdges] = React.useState<unknown[]>([]);
      return [edges, setEdges, vi.fn()];
    },
    useReactFlow: () => ({
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      fitView: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      setViewport: vi.fn(),
    }),
    addEdge: vi.fn((_params, eds) => eds),
  };
});

vi.mock("../NodeLibrary", () => ({ NodeLibrary: () => null }));
vi.mock("../nodes/CaptionNode", () => ({ CaptionNode: () => null }));
vi.mock("../nodes/MediaNode", () => ({ MediaNode: () => null }));
vi.mock("../nodes/PlatformNode", () => ({ PlatformNode: () => null }));
vi.mock("../nodes/TextCaptionNode", () => ({ TextCaptionNode: () => null }));
vi.mock("../edges/DeletableEdge", () => ({ default: () => null }));
vi.mock("../DeleteNodeDialog", () => ({
  DeleteNodeDialog: ({
    open,
    onConfirm,
    onCancel,
  }: {
    open: boolean;
    onConfirm: () => void;
    onCancel: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="Delete node dialog">
        <button type="button" onClick={onConfirm}>
          Confirm Delete Node
        </button>
        <button type="button" onClick={onCancel}>
          Cancel Delete Node
        </button>
      </div>
    ) : null,
}));
vi.mock("../KeyboardShortcutsDialog", () => ({ KeyboardShortcutsDialog: () => null }));
vi.mock("../WorkflowListDrawer", () => ({
  WorkflowListDrawer: ({ open, onLoad }: { open: boolean; onLoad: (workflowId: string) => void }) =>
    open ? (
      <button type="button" onClick={() => onLoad("wf-1")}>
        Load Sample Workflow
      </button>
    ) : null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/useCanvasWorkflow", () => ({
  useCanvasWorkflow: () => ({
    isSaving: false,
    isLoading: false,
    isExecuting: false,
    currentWorkflowId: workflowMock.currentWorkflowId,
    saveWorkflow: workflowMock.saveWorkflow,
    loadWorkflow: vi.fn(async () => workflowMock.loadedWorkflow),
    executeWorkflow: vi.fn(),
    setCurrentWorkflowId: vi.fn((id: string | null) => {
      workflowMock.currentWorkflowId = id;
    }),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

function FinderSimulator() {
  const navigate = useNavigate();
  const { interceptNavigation } = useShellNavigationGuard();
  return (
    <button
      type="button"
      onClick={() => {
        if (!interceptNavigation(() => navigate("/dashboard"))) {
          navigate("/dashboard");
        }
      }}
    >
      Finder Jump Dashboard
    </button>
  );
}

function renderCanvasWithShell() {
  return render(
    <MemoryRouter initialEntries={["/canvas"]}>
      <ShellChromeProvider>
        <FinderSimulator />
        <Routes>
          <Route path="/canvas" element={<Canvas />} />
          <Route path="/dashboard" element={<div>Dashboard destination</div>} />
        </Routes>
      </ShellChromeProvider>
    </MemoryRouter>,
  );
}

async function loadSampleWorkflowAndVerifyClean() {
  fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
  fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByText("1 nodes")).toBeInTheDocument();
  expect(screen.getByText("Saved")).toBeInTheDocument();
}

function renameWorkflow(nextName: string) {
  fireEvent.click(screen.getByRole("button", { name: "Sample" }));
  const input = screen.getByDisplayValue("Sample");
  fireEvent.change(input, { target: { value: nextName } });
  fireEvent.blur(input);
}

describe("Canvas shell navigation guard, dirty tracking, and autosave", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflowMock.currentWorkflowId = null;
    workflowMock.saveWorkflow.mockResolvedValue("wf-1");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("prompts before shell navigation discards unsaved Canvas edits and navigates only after Discard", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("Sample Edited");
    expect(await screen.findByText("Unsaved")).toBeInTheDocument();

    // Toolbar Home link triggers the discard confirmation
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();

    // Finder jump triggers the discard confirmation and completes after Discard
    fireEvent.click(screen.getByRole("button", { name: "Finder Jump Dashboard" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Dashboard destination")).toBeInTheDocument();
  });

  it("marks the canvas dirty when the last node is deleted after a save (#570 item 2)", async () => {
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Delete the sole node via keyboard Delete + confirmation dialog
    fireEvent.keyDown(window, { key: "Delete" });
    expect(screen.getByRole("dialog", { name: "Delete node dialog" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));

    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(await screen.findByText("Unsaved")).toBeInTheDocument();

    // Navigation guard must also see the dirty empty canvas
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();
  });

  it("pauses 5s autosave while the discard dialog is open and resumes only if Keep Editing is chosen (#570 item 3)", async () => {
    vi.useFakeTimers();
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Make an edit to start the 5s debounced autosave countdown
    renameWorkflow("Sample Edited");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    // Open discard dialog before the 5s timer fires
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Advancing past the 5s window while the dialog is open must NOT commit edits
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    // Choosing Keep Editing closes the dialog and schedules a fresh 5s autosave
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wf-1", name: "Sample Edited" }),
    );
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("does not commit edits when Discard Changes is chosen during pending autosave (#570 item 3)", async () => {
    vi.useFakeTimers();
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("Discarded Edit");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2500);
    });

    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.getByText("Dashboard destination")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();
  });
});
