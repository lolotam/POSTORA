import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, RouterProvider, Routes, createMemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Canvas } from "@/components/canvas/Canvas";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { useShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import * as snapshotModule from "@/lib/canvas/snapshot";

const workflowMock = vi.hoisted(() => ({
  currentWorkflowId: null as string | null,
  loadedWorkflow: {
    id: "wf-1",
    name: "Sample",
    nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }] as Array<Record<string, unknown>>,
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  },
  saveWorkflow: vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => "wf-1"),
  loadWorkflow: vi.fn<(...args: unknown[]) => Promise<typeof workflowMock.loadedWorkflow | null>>(
    async () => workflowMock.loadedWorkflow,
  ),
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  let dragX = 0;
  return {
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ReactFlow: ({
      children,
      onNodesChange,
    }: {
      children?: React.ReactNode;
      onNodesChange?: (changes: unknown[]) => void;
    }) => (
      <div>
        <button
          type="button"
          onClick={() => {
            dragX += 25;
            onNodesChange?.([{ id: "n1", type: "position", position: { x: dragX, y: 10 }, dragging: true }]);
          }}
        >
          Simulate Drag Frame
        </button>
        <button
          type="button"
          onClick={() => {
            onNodesChange?.([{ id: "n1", type: "position", position: { x: dragX, y: 10 }, dragging: false }]);
          }}
        >
          Simulate Drag End
        </button>
        <button
          type="button"
          onClick={() => {
            onNodesChange?.([{ id: "n1", type: "select", selected: true }]);
          }}
        >
          Simulate Select Node
        </button>
        {children}
      </div>
    ),
    MiniMap: () => null,
    Controls: () => null,
    Background: () => null,
    BackgroundVariant: { Dots: "dots" },
    Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ConnectionLineType: { SmoothStep: "smoothstep" },
    MarkerType: { ArrowClosed: "arrowclosed" },
    useNodesState: () => {
      const [nodes, setNodes] = React.useState<Array<Record<string, unknown>>>([]);
      const onNodesChange = React.useCallback((changes: Array<Record<string, unknown>>) => {
        setNodes((prev) =>
          prev.map((node) => {
            const posChange = changes.find((change) => change.id === node.id && change.type === "position");
            const selChange = changes.find((change) => change.id === node.id && change.type === "select");
            if (!posChange && !selChange) return node;
            return {
              ...node,
              ...(posChange ? { position: posChange.position ?? node.position, dragging: posChange.dragging } : {}),
              ...(selChange ? { selected: selChange.selected } : {}),
            };
          }),
        );
      }, []);
      return [nodes, setNodes, onNodesChange];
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
  WorkflowListDrawer: ({
    open,
    onLoad,
    onNew,
    isSaving,
  }: {
    open: boolean;
    onLoad: (workflowId: string) => void;
    onNew: () => void;
    isSaving?: boolean;
  }) =>
    open ? (
      <div data-testid="workflow-list-drawer" data-saving={String(Boolean(isSaving))}>
        <button type="button" onClick={() => onLoad("wf-1")}>
          Load Sample Workflow
        </button>
        <button type="button" onClick={() => onLoad("wf-2")}>
          Load Second Workflow
        </button>
        <button type="button" onClick={onNew}>
          New Workflow
        </button>
      </div>
    ) : null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/useCanvasWorkflow", async () => {
  const React = await import("react");
  return {
    useCanvasWorkflow: () => {
      const [isLoading, setIsLoading] = React.useState(false);
      const loadEpochRef = React.useRef(0);

      const loadWorkflow = React.useCallback(async (...args: unknown[]) => {
        const epoch = ++loadEpochRef.current;
        setIsLoading(true);
        try {
          const result = await workflowMock.loadWorkflow(...args);
          if (result && loadEpochRef.current === epoch) {
            workflowMock.currentWorkflowId = result.id;
          }
          return result;
        } finally {
          if (loadEpochRef.current === epoch) {
            setIsLoading(false);
          }
        }
      }, []);

      const cancelPendingLoad = React.useCallback(() => {
        loadEpochRef.current += 1;
        setIsLoading(false);
      }, []);

      const setCurrentWorkflowId = React.useCallback((id: string | null) => {
        loadEpochRef.current += 1;
        setIsLoading(false);
        workflowMock.currentWorkflowId = id;
      }, []);

      return {
        isSaving: false,
        isLoading,
        isExecuting: false,
        currentWorkflowId: workflowMock.currentWorkflowId,
        saveWorkflow: workflowMock.saveWorkflow,
        loadWorkflow,
        cancelPendingLoad,
        executeWorkflow: vi.fn(),
        setCurrentWorkflowId,
      };
    },
  };
});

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
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    workflowMock.saveWorkflow.mockResolvedValue("wf-1");
    workflowMock.loadWorkflow.mockImplementation(async () => workflowMock.loadedWorkflow);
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

    // Select the sole node, then delete via keyboard Delete + confirmation dialog
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select Node" }));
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

  it("ignores stale baseline updates when an in-flight save resolves after New Workflow", async () => {
    let resolveSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Sample Edited");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Start saving while edited
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Switch to a fresh empty workflow before the save resolves
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();
    expect(screen.getByText("Saving")).toBeInTheDocument();

    // Stale save resolves: must NOT overwrite the new empty baseline with the old edited graph
    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("resets the baseline on Clear canvas so it shows Saved and navigates without prompting", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Sample Edited");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    expect(moreTrigger).not.toBeNull();
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));

    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(await screen.findByText("Dashboard destination")).toBeInTheDocument();
  });

  it("skips JSON snapshot serialization while dragging a node and updates dirty state on drag end", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    const snapshotSpy = vi.spyOn(snapshotModule, "serializeCanvasSnapshot");
    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag Frame" }));
    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag Frame" }));
    expect(snapshotSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag End" }));
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Unsaved")).toBeInTheDocument();
    snapshotSpy.mockRestore();
  });

  it("ignores Ctrl/Cmd+S and manual Save while the discard confirmation dialog is open", async () => {
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Sample Edited");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Save", hidden: true }));
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Dashboard destination")).toBeInTheDocument();
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();
  });

  it("disables Discard while an autosave write is in flight until the save settles", async () => {
    vi.useFakeTimers();
    let resolveSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("First Edit");
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Edit again while Save 1 is still writing, then request navigation
    fireEvent.click(screen.getByRole("button", { name: "First Edit" }));
    const input = screen.getByDisplayValue("First Edit");
    fireEvent.change(input, { target: { value: "Second Edit" } });
    fireEvent.blur(input);

    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    const discardBtn = screen.getByRole("button", { name: /discard changes/i });
    expect(discardBtn).toBeDisabled();

    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /discard changes/i })).toBeEnabled();
  });

  it("re-queues and saves newer edits made during a slow autosave (#576 item 1)", async () => {
    vi.useFakeTimers();
    let resolveFirstSave!: (id: string | null) => void;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveFirstSave = resolve;
          }),
      )
      .mockResolvedValueOnce("wf-1");

    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("Edit 1");
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Edit 2 arrives while Save 1 is still in flight
    fireEvent.click(screen.getByRole("button", { name: "Edit 1" }));
    const input = screen.getByDisplayValue("Edit 1");
    fireEvent.change(input, { target: { value: "Edit 2" } });
    fireEvent.blur(input);

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // First save settles -> effect re-arms autosave for Edit 2
    await act(async () => {
      resolveFirstSave("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "wf-1", name: "Edit 2" }),
    );
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("re-arms autosave when loading another workflow fails while current canvas is dirty", async () => {
    vi.useFakeTimers();
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("Sample Dirty");
    act(() => {
      vi.advanceTimersByTime(2500);
    });

    // Next load fails and returns null
    workflowMock.loadWorkflow.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
      await Promise.resolve();
    });

    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wf-1", name: "Sample Dirty" }),
    );
  });

  it("uses a single load token so overlapping loads never apply stale graph data", async () => {
    let resolveLoadA!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadB = resolve;
          }),
      );

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    // Resolve stale A first -> ignored
    await act(async () => {
      resolveLoadA({
        id: "wf-1",
        name: "Workflow A",
        nodes: [{ id: "na", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Workflow A" })).not.toBeInTheDocument();

    // Resolve winning B second -> applied
    await act(async () => {
      resolveLoadB({
        id: "wf-2",
        name: "Workflow B",
        nodes: [
          { id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} },
          { id: "nb2", type: "caption", position: { x: 10, y: 10 }, data: {} },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("strips persisted dragging and selected flags on load so dirty tracking stays active", async () => {
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, dragging: true, selected: true, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("After Stripped Load");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });

  it("still updates A's baseline when an overlapping load B fails while A's save is in flight (r4782870052)", async () => {
    let resolveSaveA!: (id: string | null) => void;
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.currentWorkflowId = "wf-1";

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSaveA = resolve;
        }),
    );
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadB = resolve;
        }),
    );

    renameWorkflow("Saved A Edit");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Start Load B while Save A is still in flight, then fail Load B
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      resolveLoadB(null);
      await Promise.resolve();
    });

    // Save A settles afterward -> A's baseline must update so A shows Saved
    await act(async () => {
      resolveSaveA("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("resets both isLoadPending and hook isLoading on New Workflow so autosave runs even before stale load resolves (r4782870066, r4782966610)", async () => {
    vi.useFakeTimers();
    let resolveStaleLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleLoad = resolve;
        }),
    );
    workflowMock.saveWorkflow.mockImplementation(async () => {
      workflowMock.currentWorkflowId = "wf-new";
      return "wf-new";
    });

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    // New Workflow invalidates the pending load and must clear both isLoadPending and hook isLoading
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));

    // Save the new draft and rename it WHILE the stale load is still unresolved -> autosave must run
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const initialInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(initialInput, { target: { value: "New Draft" } });
    fireEvent.blur(initialInput);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "New Draft" }));
    const nextInput = screen.getByDisplayValue("New Draft");
    fireEvent.change(nextInput, { target: { value: "New Draft Autosaved" } });
    fireEvent.blur(nextInput);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "wf-new", name: "New Draft Autosaved" }),
    );

    // Late resolution of the obsolete load must remain ignored
    await act(async () => {
      resolveStaleLoad(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "New Draft Autosaved" })).toBeInTheDocument();
  });

  it("blocks reloading the active workflow from the drawer while its save is in flight (r4782966591)", async () => {
    let resolveSave!: (id: string | null) => void;
    workflowMock.currentWorkflowId = "wf-1";

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    renameWorkflow("In Flight Save");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    expect(screen.getByTestId("workflow-list-drawer")).toHaveAttribute("data-saving", "true");

    // Clicking the currently active workflow ("wf-1") during save is blocked
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "In Flight Save" })).toBeInTheDocument();

    // Loading a different workflow ("wf-2") remains allowed
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.loadWorkflow).toHaveBeenLastCalledWith("wf-2");

    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
  });

  it("ignores Ctrl/Cmd+S while a save is already in flight (r4782870081)", async () => {
    let resolveSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("In Flight Edit");

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
  });

  it("loads the target workflow (and resets on ?id= removal) after Discard switches the Canvas URL", async () => {
    const workflowsById: Record<string, typeof workflowMock.loadedWorkflow> = {
      "wf-a": {
        id: "wf-a",
        name: "Workflow A",
        nodes: [{ id: "na1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      "wf-b": {
        id: "wf-b",
        name: "Workflow B",
        nodes: [
          { id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} },
          { id: "nb2", type: "caption", position: { x: 20, y: 20 }, data: {} },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    };
    workflowMock.loadWorkflow.mockImplementation(async (id: unknown) => workflowsById[String(id)] ?? null);
    workflowMock.saveWorkflow.mockImplementation(async (payload: unknown) => {
      const id = (payload as { id?: string }).id ?? "wf-new";
      workflowMock.currentWorkflowId = id;
      return id;
    });

    function CanvasShellLayout() {
      return (
        <ShellChromeProvider>
          <Outlet />
        </ShellChromeProvider>
      );
    }

    const router = createMemoryRouter(
      [
        {
          element: <CanvasShellLayout />,
          children: [{ path: "/canvas", element: <Canvas /> }],
        },
      ],
      { initialEntries: ["/canvas", "/canvas?id=wf-b", "/canvas?id=wf-a"] },
    );

    render(<RouterProvider router={router} />);

    // Wait for initial workflow A to load
    expect(await screen.findByRole("button", { name: "Workflow A" })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Dirty workflow A, then navigate Back to /canvas?id=wf-b
    fireEvent.click(screen.getByRole("button", { name: "Workflow A" }));
    const inputA = screen.getByDisplayValue("Workflow A");
    fireEvent.change(inputA, { target: { value: "Workflow A Dirty" } });
    fireEvent.blur(inputA);
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.location.search).toBe("?id=wf-a");

    // Confirm Discard -> URL switches to ?id=wf-b AND Canvas loads Workflow B
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    await waitFor(() => expect(router.state.location.search).toBe("?id=wf-b"));
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Saving after switching must target wf-b, not wf-a
    fireEvent.click(screen.getByRole("button", { name: "Workflow B" }));
    const inputB = screen.getByDisplayValue("Workflow B");
    fireEvent.change(inputB, { target: { value: "Workflow B Edited" } });
    fireEvent.blur(inputB);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wf-b", name: "Workflow B Edited" }),
    );

    // Dirty Workflow B, then navigate Back to /canvas (no ?id=) -> prompts -> Discard resets to blank
    fireEvent.click(screen.getByRole("button", { name: "Workflow B Edited" }));
    const inputB2 = screen.getByDisplayValue("Workflow B Edited");
    fireEvent.change(inputB2, { target: { value: "Workflow B Dirty Again" } });
    fireEvent.blur(inputB2);

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(await screen.findByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Saving the blank canvas must insert a new workflow (id: undefined), not overwrite wf-b
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: undefined, name: "Untitled Workflow" }),
    );
  });
});
