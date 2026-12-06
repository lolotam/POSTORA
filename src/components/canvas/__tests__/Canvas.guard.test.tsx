import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import {
  MemoryRouter,
  Outlet,
  Route,
  RouterProvider,
  Routes,
  createMemoryRouter,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Canvas } from "@/components/canvas/Canvas";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { useShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import * as snapshotModule from "@/lib/canvas/snapshot";

const workflowMock = vi.hoisted(() => ({
  authUser: { id: "user-1" } as { id: string } | null,
  currentWorkflowId: null as string | null,
  saveSessionEpoch: 0,
  // The scope of the unsaved draft that is open. Every unsaved draft has its
  // own scope, so the retry identity of a draft survives a Clear and an Undo.
  unsavedDraftScope: "unsaved:draft-1",
  unsavedDraftScopeCounter: 1,
  lastSaveFailure: null as { message: string; permanent: boolean; status?: number } | null,
  toast: vi.fn(),
  viewport: { x: 0, y: 0, zoom: 1 },
  setViewport: vi.fn(),
  executeWorkflow: vi.fn<
    (...args: unknown[]) => Promise<{ status: string; postId?: string; errors?: string[] }>
  >(async () => ({ status: "submitted" })),
  loadedWorkflow: {
    id: "wf-1",
    name: "Sample",
    nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }] as Array<Record<string, unknown>>,
    edges: [] as Array<Record<string, unknown>>,
    viewport: { x: 0, y: 0, zoom: 1 } as { x: number; y: number; zoom: number } | undefined,
  },
  saveWorkflow: vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => "wf-1"),
  loadWorkflow: vi.fn<(...args: unknown[]) => Promise<typeof workflowMock.loadedWorkflow | null>>(
    async (id?: unknown) => ({
      ...workflowMock.loadedWorkflow,
      id: typeof id === "string" ? id : workflowMock.loadedWorkflow.id,
    }),
  ),
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  let dragX = 0;
  return {
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ReactFlow: ({
      children,
      nodes = [],
      onNodesChange,
      onDrop,
      fitView,
      onInit,
    }: {
      children?: React.ReactNode;
      nodes?: Array<{ id?: string; type?: string; data?: { onPublish?: (nodeId?: string) => void; onSchedule?: (date: Date) => void } }>;
      onNodesChange?: (changes: unknown[]) => void;
      onDrop?: React.DragEventHandler<HTMLDivElement>;
      fitView?: boolean;
      onInit?: (instance: { setViewport: typeof workflowMock.setViewport }) => void;
    }) => {
      const [localDraft, setLocalDraft] = React.useState("clean");
      const platformNodes = nodes.filter((n) => n.type === "platform");
      const platformNode = platformNodes[0];
      React.useEffect(() => {
        onInit?.({ setViewport: workflowMock.setViewport });
      }, [onInit]);
      return (
        <div data-testid="react-flow-mock" data-fit-view={String(Boolean(fitView))} onDrop={onDrop}>
          <span data-testid="rf-local-state">{localDraft}</span>
          <button type="button" onClick={() => setLocalDraft("dirty-local")}>
            Mutate Local Node State
          </button>
          <button type="button" onClick={() => platformNode?.data?.onPublish?.()}>
            Invoke Platform Publish
          </button>
          {platformNodes.map((node) => (
            <button
              key={node.id ?? "platform"}
              type="button"
              onClick={() => node.data?.onPublish?.()}
            >
              {`Invoke Platform Publish ${node.id}`}
            </button>
          ))}
          <button
            type="button"
            onClick={() => platformNode?.data?.onSchedule?.(new Date("2026-12-01T10:00:00.000Z"))}
          >
            Invoke Platform Schedule
          </button>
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
          <button
            type="button"
            onClick={() => {
              onNodesChange?.(
                nodes.map((node) => ({ id: node.id, type: "select", selected: true })),
              );
            }}
          >
            Simulate Select All Nodes
          </button>
          {children}
        </div>
      );
    },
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
      getViewport: () => workflowMock.viewport,
      fitView: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      setViewport: (nextViewport: { x: number; y: number; zoom: number }) => {
        workflowMock.viewport = nextViewport;
        workflowMock.setViewport(nextViewport);
      },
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
    savingWorkflowId,
    isSaving,
  }: {
    open: boolean;
    onLoad: (workflowId: string) => void;
    onNew: () => void;
    savingWorkflowId?: string | null;
    isSaving?: boolean;
  }) =>
    open ? (
      <div
        data-testid="workflow-list-drawer"
        data-saving={String(Boolean(isSaving))}
        data-saving-workflow-id={savingWorkflowId ?? ""}
      >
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
          const loaded = await workflowMock.loadWorkflow(...args);
          if (loadEpochRef.current !== epoch) {
            return null;
          }
          return loaded;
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

      const commitLoadedWorkflowId = React.useCallback((id: string) => {
        workflowMock.saveSessionEpoch += 1;
        workflowMock.currentWorkflowId = id;
      }, []);

      const invalidateSaveSession = React.useCallback(() => {
        workflowMock.saveSessionEpoch += 1;
      }, []);

      const setCurrentWorkflowId = React.useCallback((id: string | null) => {
        loadEpochRef.current += 1;
        setIsLoading(false);
        workflowMock.saveSessionEpoch += 1;
        workflowMock.currentWorkflowId = id;
      }, []);

      // A new draft starts with its own scope.
      const createNewWorkflow = React.useCallback(() => {
        workflowMock.unsavedDraftScopeCounter += 1;
        workflowMock.unsavedDraftScope = `unsaved:draft-${workflowMock.unsavedDraftScopeCounter}`;
        workflowMock.saveSessionEpoch += 1;
        workflowMock.currentWorkflowId = null;
      }, []);

      const getUnsavedDraftScope = React.useCallback(
        () => workflowMock.unsavedDraftScope,
        [],
      );

      const restoreUnsavedDraftScope = React.useCallback((scopeId: string) => {
        workflowMock.unsavedDraftScope = scopeId;
      }, []);

      return {
        isSaving: false,
        isLoading,
        isExecuting: false,
        currentWorkflowId: workflowMock.currentWorkflowId,
        saveWorkflow: workflowMock.saveWorkflow,
        getLastSaveFailure: () => workflowMock.lastSaveFailure,
        loadWorkflow,
        commitLoadedWorkflowId,
        invalidateSaveSession,
        cancelPendingLoad,
        executeWorkflow: workflowMock.executeWorkflow,
        createNewWorkflow,
        getUnsavedDraftScope,
        restoreUnsavedDraftScope,
        setCurrentWorkflowId,
      };
    },
  };
});

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: workflowMock.authUser }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: workflowMock.toast }),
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

function LocationSearchProbe() {
  const { search } = useLocation();
  return <span data-testid="location-search">{search}</span>;
}

function NavigateToWorkflowOneButton() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate("/canvas?id=wf-1")}>
        Navigate To ?id=wf-1
      </button>
      <button type="button" onClick={() => navigate("/canvas?id=wf-2")}>
        Navigate To ?id=wf-2
      </button>
      <button type="button" onClick={() => navigate("/canvas")}>
        Navigate To /canvas
      </button>
    </>
  );
}

function renderCanvasWithShell(initialEntry = "/canvas") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ShellChromeProvider>
        <FinderSimulator />
        <NavigateToWorkflowOneButton />
        <LocationSearchProbe />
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
    workflowMock.authUser = { id: "user-1" };
    workflowMock.currentWorkflowId = null;
    workflowMock.saveSessionEpoch = 0;
    workflowMock.unsavedDraftScope = "unsaved:draft-1";
    workflowMock.unsavedDraftScopeCounter = 1;
    workflowMock.lastSaveFailure = null;
    workflowMock.toast.mockReset();
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };
    workflowMock.setViewport.mockReset();
    workflowMock.executeWorkflow.mockReset();
    workflowMock.executeWorkflow.mockResolvedValue({ status: "submitted" });
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    workflowMock.saveWorkflow.mockReset();
    workflowMock.saveWorkflow.mockResolvedValue("wf-1");
    workflowMock.loadWorkflow.mockReset();
    workflowMock.loadWorkflow.mockImplementation(async (id?: unknown) => ({
      ...workflowMock.loadedWorkflow,
      id: typeof id === "string" ? id : workflowMock.loadedWorkflow.id,
    }));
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
      { isAutoSave: true },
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

    // Start saving while clean (1 node), then switch to a fresh empty workflow before save resolves
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();
    expect(screen.getByText("Saving")).toBeInTheDocument();

    // Stale 1-node save resolves: must NOT overwrite the new empty baseline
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
      { isAutoSave: true },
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

    // Next load fails and returns null after confirming discard
    workflowMock.loadWorkflow.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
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
      { isAutoSave: true },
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

    // Save edited snapshot, then revert name back to baseline so Load B can proceed immediately
    renameWorkflow("Saved A Edit");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Saved A Edit" }));
    const revertInput = screen.getByDisplayValue("Saved A Edit");
    fireEvent.change(revertInput, { target: { value: "Sample" } });
    fireEvent.blur(revertInput);
    expect(screen.getByText("Saving")).toBeInTheDocument();

    // Start Load B while Save A is still in flight, then fail Load B
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      resolveLoadB(null);
      await Promise.resolve();
    });

    // Save A settles afterward -> A's baseline updates to "Saved A Edit" (so reverted "Sample" now differs -> Unsaved)
    await act(async () => {
      resolveSaveA("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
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
      { isAutoSave: true },
    );

    // Late resolution of the obsolete load must remain ignored
    await act(async () => {
      resolveStaleLoad(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "New Draft Autosaved" })).toBeInTheDocument();
  });

  it("blocks reloading the save target even after switching to another workflow (#578)", async () => {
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

    // Start slow save of wf-1 while clean
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    const drawer = screen.getByTestId("workflow-list-drawer");
    expect(drawer).toHaveAttribute("data-saving", "true");
    expect(drawer).toHaveAttribute("data-saving-workflow-id", "wf-1");

    // Clicking wf-1 (save target) is blocked
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    // Loading wf-2 succeeds and selects wf-2 while wf-1's save is still in flight
    workflowMock.loadWorkflow.mockImplementationOnce(async (id?: unknown) => ({
      id: typeof id === "string" ? id : "wf-2",
      name: "Workflow B",
      nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();

    // Even with wf-2 active, reopening wf-1 is STILL blocked while wf-1 save is in flight
    expect(screen.getByTestId("workflow-list-drawer")).toHaveAttribute("data-saving-workflow-id", "wf-1");
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
  });

  it("ignores concurrent Ctrl/Cmd+S inserts on an unsaved blank canvas (#576 item 1)", async () => {
    let resolveInsert!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveInsert = resolve;
        }),
    );

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Brand New Flow" } });
    fireEvent.blur(input);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true }));
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: undefined, name: "Brand New Flow" }),
      undefined,
    );

    await act(async () => {
      resolveInsert("wf-new");
      await Promise.resolve();
    });
  });

  it("clears the ?id= search param on New Workflow and Clear canvas so the workflow is not reloaded (#576 item 2)", async () => {
    workflowMock.loadWorkflow.mockImplementation(async (id?: unknown) => ({
      ...workflowMock.loadedWorkflow,
      id: typeof id === "string" ? id : workflowMock.loadedWorkflow.id,
    }));

    renderCanvasWithShell("/canvas?id=wf-1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
    expect(screen.getByTestId("location-search")).toHaveTextContent("?id=wf-1");

    // New Workflow clears ?id= and stays blank
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("location-search")).toHaveTextContent("");
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    // Load again then Clear canvas -> also clears ?id= and does not reload
    const secondView = renderCanvasWithShell("/canvas?id=wf-1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
    const moreTriggers = document.querySelectorAll('button[aria-haspopup="menu"]');
    await userEvent.click(moreTriggers[moreTriggers.length - 1] as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(secondView.getAllByTestId("location-search")[1]).toHaveTextContent("");
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
  });

  it("routes drawer Load and New actions through guardNavigation when the canvas is dirty (#576 item 3)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Unsaved Drawer Test");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Load -> Keep editing preserves edits and skips loadWorkflow
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Unsaved Drawer Test" })).toBeInTheDocument();

    // New Workflow -> Keep editing preserves edits; Discard resets to blank
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Unsaved Drawer Test" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("backs off exponentially on transient autosave failures, stops on 4xx, and resets on edit or success (#577)", async () => {
    vi.useFakeTimers();
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Transient failures: 5s -> 10s -> 20s -> 40s -> 60s (cap)
    workflowMock.lastSaveFailure = { message: "Service unavailable", permanent: false, status: 503 };
    workflowMock.saveWorkflow.mockResolvedValue(null);

    renameWorkflow("Backoff Edit");

    // 1st attempt at 5s
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // 2nd attempt requires 10s (not 5s)
    await act(async () => {
      vi.advanceTimersByTime(9999);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);

    // 3rd attempt at +20s, 4th at +40s, 5th capped at +60s
    await act(async () => {
      vi.advanceTimersByTime(20000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(3);

    await act(async () => {
      vi.advanceTimersByTime(40000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(4);

    await act(async () => {
      vi.advanceTimersByTime(59999);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(4);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(5);

    // A new edit resets backoff back to 5s
    fireEvent.click(screen.getByRole("button", { name: "Backoff Edit" }));
    const editInput = screen.getByDisplayValue("Backoff Edit");
    fireEvent.change(editInput, { target: { value: "Reset Edit" } });
    fireEvent.blur(editInput);

    // Permanent 4xx failure stops retries completely until a new edit or manual save success
    workflowMock.lastSaveFailure = { message: "Forbidden", permanent: true, status: 403 };
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(6);
    expect(workflowMock.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Autosave stopped", description: "Forbidden", variant: "destructive" }),
    );

    await act(async () => {
      vi.advanceTimersByTime(120000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(6);

    // A new edit re-enables autosave and succeeds cleanly
    workflowMock.lastSaveFailure = null;
    workflowMock.saveWorkflow.mockResolvedValue("wf-1");
    fireEvent.click(screen.getByRole("button", { name: "Reset Edit" }));
    const resumeInput = screen.getByDisplayValue("Reset Edit");
    fireEvent.change(resumeInput, { target: { value: "Recovered Edit" } });
    fireEvent.blur(resumeInput);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(7);
    expect(screen.getByText("Saved")).toBeInTheDocument();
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

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true }));
    });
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
      undefined,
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
      undefined,
    );
  });

  it("prompts before overwriting interim edits made while a workflow load is pending and keeps currentWorkflowId on Keep editing", async () => {
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    const workflowB = {
      id: "wf-2",
      name: "Workflow B",
      nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadB = resolve;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    // Edit while Load B is still in flight
    renameWorkflow("Interim Edit");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    await act(async () => {
      resolveLoadB(workflowB);
      await Promise.resolve();
    });

    // Discard confirmation must appear instead of silently overwriting interim edits
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Interim Edit" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    // Confirming discard on the next load applies Workflow B and binds wf-2
    workflowMock.loadWorkflow.mockResolvedValueOnce(workflowB);
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-2");
  });

  it("remounts ReactFlow node editors when reloading a workflow after discarding edits", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    fireEvent.click(screen.getByRole("button", { name: "Mutate Local Node State" }));
    expect(screen.getByTestId("rf-local-state")).toHaveTextContent("dirty-local");

    renameWorkflow("Dirty Before Reload");
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("rf-local-state")).toHaveTextContent("clean");
  });

  it("defers URL ?id= load while that workflow's save is in flight and loads it after the save settles", async () => {
    let resolveSave!: (id: string | null) => void;
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Navigating to ?id=wf-1 while wf-1's save is still in flight must wait
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-1" }));
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave("wf-1");
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.loadWorkflow).toHaveBeenLastCalledWith("wf-1");
  });

  it("re-attaches working onPublish and onSchedule callbacks onto loaded platform nodes", async () => {
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [
        {
          id: "p1",
          type: "platform",
          position: { x: 0, y: 0 },
          data: { enabledPlatforms: ["instagram"], onPublish: true, onSchedule: "invalid" },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Schedule" }));
    expect(workflowMock.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Schedule set" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish" }));
      await Promise.resolve();
    });
    expect(workflowMock.executeWorkflow).toHaveBeenCalledTimes(1);
  });

  it("does not emit Autosave stopped or pause autosave when a permanent error returns for a stale snapshot", async () => {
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

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    renameWorkflow("Snapshot 1");
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Edit to Snapshot 2 before Save 1 fails with a permanent 403 error
    fireEvent.click(screen.getByRole("button", { name: "Snapshot 1" }));
    const input = screen.getByDisplayValue("Snapshot 1");
    fireEvent.change(input, { target: { value: "Snapshot 2" } });
    fireEvent.blur(input);

    workflowMock.lastSaveFailure = { message: "Forbidden", permanent: true, status: 403 };
    await act(async () => {
      resolveFirstSave(null);
      await Promise.resolve();
    });

    expect(workflowMock.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Autosave stopped" }),
    );

    // Autosave must remain active and save Snapshot 2
    workflowMock.lastSaveFailure = null;
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "wf-1", name: "Snapshot 2" }),
      { isAutoSave: true },
    );
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("preserves a loaded viewport across ReactFlow remount and resets fitView on New Workflow (ezPw)", async () => {
    const savedViewport = { x: 140, y: -60, zoom: 1.5 };
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: savedViewport,
    };

    renderCanvasWithShell();
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "true");

    await loadSampleWorkflowAndVerifyClean();

    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "false");
    expect(workflowMock.setViewport).toHaveBeenCalledWith(savedViewport);

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "New Workflow" }));
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "true");
  });

  it("invalidates a pending workflow load when a save starts so stale load data never overwrites saved work (ezPq)", async () => {
    let resolvePendingLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingLoad = resolve;
        }),
    );

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));

    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const draftInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(draftInput, { target: { value: "Fresh Saved Draft" } });
    fireEvent.blur(draftInput);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePendingLoad({
        id: "wf-1",
        name: "Stale Loaded Workflow",
        nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "Fresh Saved Draft" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stale Loaded Workflow" })).not.toBeInTheDocument();
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
  });

  it("does not overwrite an already-open discard confirmation dialog when a pending load resolves (ezPl)", async () => {
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadB = resolve;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    renameWorkflow("Edited Before Home");
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    await act(async () => {
      resolveLoadB({
        id: "wf-2",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Dashboard destination")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workflow B" })).not.toBeInTheDocument();
  });

  it("prompts before overwriting an in-progress node drag when a pending load finishes (ezPg)", async () => {
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadB = resolve;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag Frame" }));

    await act(async () => {
      resolveLoadB({
        id: "wf-2",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });

    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workflow B" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
  });

  it("ignores concurrent PlatformNode publish clicks while execution is in flight (F1)", async () => {
    let resolveExec!: (result: { status: string }) => void;
    workflowMock.executeWorkflow.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveExec = resolve;
        }),
    );
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "p1", type: "platform", position: { x: 0, y: 0 }, data: { enabledPlatforms: ["instagram"] } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish" }));
    fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish" }));
    expect(workflowMock.executeWorkflow).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveExec({ status: "submitted" });
      await Promise.resolve();
    });
  });

  it("resets Undo/Redo history when loading another workflow while preserving Clear canvas undo (F2)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    const rf = screen.getByTestId("react-flow-mock");
    fireEvent.drop(rf, { dataTransfer: { getData: () => "text_caption" } });
    fireEvent.drop(rf, { dataTransfer: { getData: () => "caption" } });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();

    // Load workflow B -> discard dirty edits -> Undo must be disabled and Ctrl+Z must NOT restore workflow A
    workflowMock.loadedWorkflow = {
      id: "wf-2",
      name: "Workflow B",
      nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Record history on Workflow B, Clear canvas, and verify Undo still restores Workflow B's pre-clear nodes
    fireEvent.drop(screen.getByTestId("react-flow-mock"), { dataTransfer: { getData: () => "text_caption" } });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), { dataTransfer: { getData: () => "media" } });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Clear canvas records a two-entry transition so Undo restores all 3 pre-clear nodes and Redo clears again (gb9e)
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
  });

  it("blocks Save during a clean initial ?id= load, while allowing Save if the user edits the canvas (F3)", async () => {
    let resolveLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const initialView = renderCanvasWithShell("/canvas?id=wf-1");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    // Initial load still succeeds because Save did not cancel it
    await act(async () => {
      resolveLoad({
        ...workflowMock.loadedWorkflow,
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    initialView.unmount();
    workflowMock.currentWorkflowId = null;

    // If the user edits the canvas while a fresh URL ?id= load is pending, Save becomes enabled for their draft
    let resolveSecondUrlLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondUrlLoad = resolve;
        }),
    );
    renderCanvasWithShell("/canvas?id=wf-2");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const draftInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(draftInput, { target: { value: "Edited During URL Load" } });
    fireEvent.blur(draftInput);

    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: undefined, name: "Edited During URL Load" }),
      undefined,
    );
    await act(async () => {
      resolveSecondUrlLoad(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
  });

  it("prompts before overwriting an unsaved draft when URL changes to ?id= (fjvF)", async () => {
    renderCanvasWithShell("/canvas");
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Unsaved Draft" } });
    fireEvent.blur(input);
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Navigating to ?id=wf-1 opens discard confirmation without calling loadWorkflow
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-1" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Unsaved Draft" })).toBeInTheDocument();
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    // Navigating to ?id=wf-2 and choosing Discard loads wf-2
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-2" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledWith("wf-2");
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
  });

  it("cancels in-flight URL ?id= load when ?id= is removed or changed so late responses do not populate /canvas (fjvX)", async () => {
    let resolveLoadOne!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    let resolveLoadTwo!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadOne = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadTwo = resolve;
          }),
      );

    renderCanvasWithShell("/canvas?id=wf-1");
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);

    // Removing ?id= cancels the pending URL load
    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas" }));
    await act(async () => {
      resolveLoadOne(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Changing ?id=wf-1 -> ?id=wf-2 cancels wf-1 and applies only wf-2
    let resolveA!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockReset();
    workflowMock.loadWorkflow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadTwo = resolve;
          }),
      );

    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-1" }));
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-2" }));
    await act(async () => {
      resolveA({
        id: "wf-1",
        name: "Stale One",
        nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      });
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Stale One" })).not.toBeInTheDocument();

    await act(async () => {
      resolveLoadTwo({
        id: "wf-2",
        name: "Winning Two",
        nodes: [{ id: "n2", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Winning Two" })).toBeInTheDocument();
  });

  it("waits for auth hydration before loading ?id= from URL (fjvd)", async () => {
    workflowMock.authUser = null;
    const view = renderCanvasWithShell("/canvas?id=wf-1");
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    workflowMock.authUser = { id: "user-1" };
    view.rerender(
      <MemoryRouter initialEntries={["/canvas?id=wf-1"]}>
        <ShellChromeProvider>
          <FinderSimulator />
          <NavigateToWorkflowOneButton />
          <LocationSearchProbe />
          <Routes>
            <Route path="/canvas" element={<Canvas />} />
            <Route path="/dashboard" element={<div>Dashboard destination</div>} />
          </Routes>
        </ShellChromeProvider>
      </MemoryRouter>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.loadWorkflow).toHaveBeenCalledWith("wf-1");
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
  });

  it.each([
    { label: "undefined viewport (fjvi)", viewport: undefined },
    { label: "null viewport (fjvi)", viewport: null as unknown as undefined },
    { label: "empty object viewport (fjvK)", viewport: {} as unknown as undefined },
    { label: "zero zoom viewport (fjvK)", viewport: { x: 0, y: 0, zoom: 0 } },
  ])("keeps fitView active when loaded workflow has $label", async ({ viewport }) => {
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: viewport as typeof workflowMock.loadedWorkflow.viewport,
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "true");
    expect(workflowMock.setViewport).not.toHaveBeenCalled();
  });

  it("does not trigger Autosave stopped for a pre-drag snapshot while user is dragging (fjvn)", async () => {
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

    renameWorkflow("Pre-drag Snapshot");
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Begin dragging before Save 1 rejects permanently
    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag Frame" }));
    workflowMock.lastSaveFailure = { message: "Forbidden", permanent: true, status: 403 };
    await act(async () => {
      resolveFirstSave(null);
      await Promise.resolve();
    });

    expect(workflowMock.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Autosave stopped" }),
    );

    // End drag -> autosave remains enabled and saves the post-drag snapshot
    workflowMock.lastSaveFailure = null;
    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag End" }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("undoes and redoes Clear canvas even when Clear is the very first history action after load (gb9e)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Edited Before Clear");

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
  });

  it("keeps the scope of an unsaved draft across Clear and Undo (PRRT_kwDOTBx00c7AOhBb)", async () => {
    renderCanvasWithShell();
    const draftScope = workflowMock.unsavedDraftScope;

    // The unsaved draft records a history entry that carries its own scope.
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Clear starts a new draft, so the scope of the new draft is a new one.
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.unsavedDraftScope).not.toBe(draftScope);

    // Undo brings the draft back together with its own scope, so a retry of
    // that draft reconciles its own post instead of the post of the draft that
    // replaced it.
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.unsavedDraftScope).toBe(draftScope);
  });

  it("closes an armed URL-load discard dialog and does not load wf-1 when ?id= is removed while dialog is open (gb9W)", async () => {
    const firstView = renderCanvasWithShell("/canvas");
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Unsaved Draft" } });
    fireEvent.blur(input);

    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-1" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    // Navigating back to /canvas removes ?id= and must dismiss the stale discard action
    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas", hidden: true }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Unsaved Draft" })).toBeInTheDocument();
    firstView.unmount();

    // Also verify a deferred URL load result waiting on confirmation is dismissed when ?id= is removed
    let resolveLoadOne!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadOne = resolve;
        }),
    );
    renderCanvasWithShell("/canvas?id=wf-1");
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const interimInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(interimInput, { target: { value: "Interim Draft" } });
    fireEvent.blur(interimInput);

    await act(async () => {
      resolveLoadOne(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas", hidden: true }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Interim Draft" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sample" })).not.toBeInTheDocument();
  });

  it("invokes the latest executeWorkflow when a loaded PlatformNode publishes after hook updates (gb9a)", async () => {
    const initialExecute = vi.fn<
      (...args: unknown[]) => Promise<{ status: string; postId?: string; errors?: string[] }>
    >(async () => ({ status: "submitted" }));
    const updatedExecute = vi.fn<
      (...args: unknown[]) => Promise<{ status: string; postId?: string; errors?: string[] }>
    >(async () => ({ status: "submitted" }));
    workflowMock.executeWorkflow = initialExecute;
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "p1", type: "platform", position: { x: 0, y: 0 }, data: { enabledPlatforms: ["instagram"] } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const view = renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Swap executeWorkflow reference without remounting Canvas (simulating auth/quota update)
    workflowMock.executeWorkflow = updatedExecute;
    view.rerender(
      <MemoryRouter initialEntries={["/canvas"]}>
        <ShellChromeProvider>
          <FinderSimulator />
          <NavigateToWorkflowOneButton />
          <LocationSearchProbe />
          <Routes>
            <Route path="/canvas" element={<Canvas />} />
            <Route path="/dashboard" element={<div>Dashboard destination</div>} />
          </Routes>
        </ShellChromeProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish" }));
      await Promise.resolve();
    });
    expect(initialExecute).not.toHaveBeenCalled();
    expect(updatedExecute).toHaveBeenCalledTimes(1);
  });

  it("does not restart an active autosave retry backoff timer on node selection changes (gb9d)", async () => {
    vi.useFakeTimers();
    workflowMock.currentWorkflowId = "wf-1";
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    workflowMock.lastSaveFailure = { message: "Service unavailable", permanent: false, status: 503 };
    workflowMock.saveWorkflow.mockResolvedValue(null);

    renameWorkflow("Backoff Edit");

    // 1st attempt at 5s -> fails with 503, scheduling 10s backoff
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Advance 5s into the 10s backoff, then select a node (transient UI change only)
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select Node" }));

    // Remaining 5s must still fire at the original 10s mark without restarting backoff
    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
  });

  it("restarts an interrupted ?id= URL load under React.StrictMode and ignores the canceled mount response (hKWX)", async () => {
    let resolveFirstMount!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    let resolveSecondMount!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstMount = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondMount = resolve;
          }),
      );

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/canvas?id=wf-1"]}>
          <ShellChromeProvider>
            <FinderSimulator />
            <NavigateToWorkflowOneButton />
            <LocationSearchProbe />
            <Routes>
              <Route path="/canvas" element={<Canvas />} />
              <Route path="/dashboard" element={<div>Dashboard destination</div>} />
            </Routes>
          </ShellChromeProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    expect(workflowMock.loadWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.loadWorkflow).toHaveBeenNthCalledWith(1, "wf-1");
    expect(workflowMock.loadWorkflow).toHaveBeenNthCalledWith(2, "wf-1");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // First StrictMode setup's late response is canceled and must not populate the canvas.
    await act(async () => {
      resolveFirstMount({
        id: "wf-1",
        name: "Stale First Mount",
        nodes: [{ id: "n-stale", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      });
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Stale First Mount" })).not.toBeInTheDocument();

    // Second StrictMode mount completes loading cleanly.
    await act(async () => {
      resolveSecondMount({
        id: "wf-1",
        name: "StrictMode Loaded",
        nodes: [{ id: "n-live", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "StrictMode Loaded" })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("restores workflowId and workflowName when undoing Clear canvas so Save updates the existing workflow (hKWZ)", async () => {
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Launch Plan",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Launch Plan" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Undo Clear restores nodes, workflowId ('wf-1'), workflowName ('Launch Plan'), and saved baseline
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Launch Plan" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Saving after Undo Clear updates 'wf-1' rather than creating a duplicate
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "wf-1",
        name: "Launch Plan",
        nodes: [expect.objectContaining({ id: "n1" })],
      }),
      undefined,
    );
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Redoing Clear returns cleanly to Saved blank state with null workflowId
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("clears undo/redo history on URL workflow switches so Ctrl+Z and Undo cannot restore the previous workflow (PRRT_kwDOTBx00c6_jCgB)", async () => {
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
    expect(await screen.findByRole("button", { name: "Workflow A" })).toBeInTheDocument();

    // Record undo history on Workflow A
    const rf = screen.getByTestId("react-flow-mock");
    fireEvent.drop(rf, { dataTransfer: { getData: () => "text_caption" } });
    fireEvent.drop(rf, { dataTransfer: { getData: () => "media" } });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();

    // Back to Workflow B -> Discard -> Undo button must be disabled and Ctrl+Z must not restore Workflow A
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));

    await waitFor(() => expect(router.state.location.search).toBe("?id=wf-b"));
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Record undo history on Workflow B, then Back to blank /canvas -> Undo must not restore Workflow B
    fireEvent.drop(screen.getByTestId("react-flow-mock"), { dataTransfer: { getData: () => "text_caption" } });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), { dataTransfer: { getData: () => "media" } });
    expect(screen.getByText("4 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));

    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(await screen.findByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("keeps Canvas dirty and prompts for superseding navigation when clicking Discard on a stale dialog (PRRT_kwDOTBx00c6_jCgD)", async () => {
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
          children: [
            { path: "/dashboard", element: <div>Dashboard destination</div> },
            { path: "/canvas", element: <Canvas /> },
            { path: "/settings", element: <div>Settings destination</div> },
          ],
        },
      ],
      { initialEntries: ["/dashboard", "/canvas", "/settings"], initialIndex: 1 },
    );

    render(<RouterProvider router={router} />);

    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Dirty Canvas Draft" } });
    fireEvent.blur(input);
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // First Back to /dashboard is blocked
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Supersede with /settings and click the actual Discard button before React commits the new prompt
    act(() => {
      void router.navigate("/settings");
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    });

    expect(router.state.location.pathname).toBe("/canvas");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Confirming the live /settings prompt navigates to /settings, never /dashboard
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Settings destination")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings");
  });

  it("locks canvas editing during a deferred URL history workflow switch so mid-load edits cannot be lost (PRRT_kwDOTBx00c6_jCgE)", async () => {
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    const workflowA = {
      id: "wf-a",
      name: "Workflow A",
      nodes: [{ id: "na1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const workflowB = {
      id: "wf-b",
      name: "Workflow B",
      nodes: [
        { id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} },
        { id: "nb2", type: "caption", position: { x: 20, y: 20 }, data: {} },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    workflowMock.loadWorkflow.mockImplementation((id: unknown) => {
      if (id === "wf-a") return Promise.resolve(workflowA);
      if (id === "wf-b") {
        return new Promise((resolve) => {
          resolveLoadB = resolve;
        });
      }
      return Promise.resolve(null);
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
      { initialEntries: ["/canvas?id=wf-b", "/canvas?id=wf-a"] },
    );

    render(<RouterProvider router={router} />);
    expect(await screen.findByRole("button", { name: "Workflow A" })).toBeInTheDocument();

    // Back to /canvas?id=wf-b starts a deferred async load and locks editing immediately
    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("canvas-loading-overlay")).toBeInTheDocument();

    const nameButton = screen.getByRole("button", { name: "Untitled Workflow" });
    expect(nameButton).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Attempted edits mid-load (rename click, drop, drag, Ctrl+S) must be ignored
    fireEvent.click(nameButton);
    expect(screen.queryByDisplayValue("Untitled Workflow")).not.toBeInTheDocument();
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Drag Frame" }));
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    // Resolving Workflow B unlocks editing and displays Workflow B cleanly without prompting
    await act(async () => {
      resolveLoadB(workflowB);
      await Promise.resolve();
    });

    expect(screen.queryByTestId("canvas-loading-overlay")).not.toBeInTheDocument();
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeEnabled();
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("scopes loaded PlatformNode Publish clicks strictly to the clicked platform branch (mRf6, #599 item 1)", async () => {
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Multi Platform",
      nodes: [
        { id: "tc1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Branch 1 caption" } },
        {
          id: "m1",
          type: "media",
          position: { x: 0, y: 100 },
          data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/1.png", type: "image" }] },
        },
        {
          id: "p1",
          type: "platform",
          position: { x: 240, y: 0 },
          data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-1"] },
        },
        { id: "tc2", type: "text_caption", position: { x: 0, y: 300 }, data: { caption: "Branch 2 caption" } },
        {
          id: "m2",
          type: "media",
          position: { x: 0, y: 400 },
          data: { mediaFiles: [{ id: "f2", url: "https://cdn.example.com/2.png", type: "image" }] },
        },
        {
          id: "p2",
          type: "platform",
          position: { x: 320, y: 300 },
          data: {
            enabledPlatforms: ["instagram"],
            selectedAccountIds: ["ig-2"],
            scheduledAt: "2026-12-10T08:00:00.000Z",
          },
        },
      ],
      edges: [
        { id: "e1", source: "tc1", target: "p1", sourceHandle: "caption", targetHandle: "caption" },
        { id: "e2", source: "m1", target: "p1", sourceHandle: "media", targetHandle: "media" },
        { id: "e3", source: "tc2", target: "p2", sourceHandle: "caption", targetHandle: "caption" },
        { id: "e4", source: "m2", target: "p2", sourceHandle: "media", targetHandle: "media" },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("6 nodes")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish p2" }));
      await Promise.resolve();
    });

    expect(workflowMock.executeWorkflow).toHaveBeenCalledTimes(1);
    const [execNodes, execEdges, execScheduledAt, execTargetNodeId] = workflowMock.executeWorkflow.mock.calls[0] as [
      Array<{ id: string; type?: string }>,
      Array<{ id: string }>,
      Date | undefined,
      string | undefined,
    ];
    expect(execNodes.map((n) => n.id)).toEqual(["tc2", "m2", "p2"]);
    expect(execEdges.map((e) => e.id)).toEqual(["e3", "e4"]);
    expect(execScheduledAt).toEqual(new Date("2026-12-10T08:00:00.000Z"));
    expect(execTargetNodeId).toBe("p2");
  });

  it("re-guards a pending load when an in-flight save completes and advances baseline mid-load (#599 item 2)", async () => {
    let resolveSaveA!: (id: string | null) => void;
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;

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

    // Save edited name, then revert displayed name back to clean baseline so Load B starts without prompting
    renameWorkflow("Saved A Edit");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Saved A Edit" }));
    const revertInput = screen.getByDisplayValue("Saved A Edit");
    fireEvent.change(revertInput, { target: { value: "Sample" } });
    fireEvent.blur(revertInput);
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    // Save A settles first -> baseline becomes "Saved A Edit", making displayed "Sample" dirty
    await act(async () => {
      resolveSaveA("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Load B resolves -> must prompt discard confirmation instead of overwriting
    await act(async () => {
      resolveLoadB({
        id: "wf-2",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });

    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workflow B" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
  });

  it("matches Save button and Ctrl/Cmd+S eligibility during initial load and clean drawer loads (#599 item 5, #607 item 4)", async () => {
    // 1) Initial ?id= load: editing a draft enables Ctrl+S just like the Save button (#607 item 4)
    let resolveInitialLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialLoad = resolve;
        }),
    );

    const firstView = renderCanvasWithShell("/canvas?id=wf-1");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const draftInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(draftInput, { target: { value: "Shortcut Draft" } });
    fireEvent.blur(draftInput);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: undefined, name: "Shortcut Draft" }),
      undefined,
    );

    await act(async () => {
      resolveInitialLoad(workflowMock.loadedWorkflow);
      await Promise.resolve();
    });
    firstView.unmount();

    // 2) Clean loaded workflow + pending drawer load: Save and Ctrl+S are disabled so load is not canceled (#599 item 5)
    workflowMock.currentWorkflowId = null;
    workflowMock.saveWorkflow.mockClear();
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    let resolveDrawerLoad!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDrawerLoad = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    await act(async () => {
      resolveDrawerLoad({
        id: "wf-2",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
  });

  it("publishes inserted workflowId to currentWorkflowIdRef before releasing save lock (#599 item 6)", async () => {
    let resolveFirstSave!: (id: string | null) => void;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveFirstSave = resolve;
          }),
      )
      .mockResolvedValueOnce("wf-inserted");

    renderCanvasWithShell();
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Insert Race Flow" } });
    fireEvent.blur(input);

    // Start first save (insert, id: undefined)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Resolve insert and immediately fire Ctrl+S in the same act before React re-renders currentWorkflowId
    await act(async () => {
      resolveFirstSave("wf-inserted");
      await Promise.resolve();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "wf-inserted", name: "Insert Race Flow" }),
      undefined,
    );
  });

  it("defers arming a URL ?id= load while another discard confirmation is open (#599 item 7)", async () => {
    renderCanvasWithShell("/canvas");
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const input = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(input, { target: { value: "Dirty Before URL" } });
    fireEvent.blur(input);

    // Open a shell navigation discard dialog
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    // URL changes to ?id=wf-2 while Home discard dialog is open -> must NOT overwrite dialog or load wf-2
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-2", hidden: true }));
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    // Closing the Home dialog with Keep editing now arms the deferred ?id=wf-2 discard prompt
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();
    expect(workflowMock.loadWorkflow).not.toHaveBeenCalled();

    // Confirming Discard on the now-armed URL prompt loads wf-2
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
      await Promise.resolve();
    });
    expect(workflowMock.loadWorkflow).toHaveBeenCalledWith("wf-2");
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
  });

  it("restores saved baseline and viewport on Undo Clear without triggering autosave (#599 item 10, #607 item 2)", async () => {
    const savedViewport = { x: 180, y: -45, zoom: 1.4 };
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Viewport Flow",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: savedViewport,
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "false");
    expect(workflowMock.viewport).toEqual(savedViewport);

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "true");

    // Simulate ReactFlow resetting viewport on the cleared blank canvas, then arm fake timers
    vi.useFakeTimers();
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };
    workflowMock.setViewport.mockClear();

    // Undo Clear restores Saved status, explicit viewport, and fitView=false
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Viewport Flow" })).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "false");
    expect(workflowMock.setViewport).toHaveBeenCalledWith(savedViewport);
    expect(workflowMock.viewport).toEqual(savedViewport);

    // Autosave must NOT fire after Undo Clear on a clean workflow
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();
  });

  it("advances canvas session across Undo/Redo Clear boundaries so stale saves cannot corrupt baseline (#599 items 8-9, #607 item 1)", async () => {
    let resolveSaveBeforeRedo!: (id: string | null) => void;
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Session Flow",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));

    // Undo Clear -> edit -> start Save -> Redo Clear before Save settles
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Session Flow" }));
    const nameInput = screen.getByDisplayValue("Session Flow");
    fireEvent.change(nameInput, { target: { value: "Edited Before Redo" } });
    fireEvent.blur(nameInput);

    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSaveBeforeRedo = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Stale save settles -> must NOT overwrite blank canvas baseline or currentWorkflowId
    await act(async () => {
      resolveSaveBeforeRedo("wf-1");
      await Promise.resolve();
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Now test the reverse direction: save in flight on cleared blank canvas -> Undo Clear -> stale blank save settles
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Session Flow" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    await act(async () => {
      resolveBlankSave("wf-blank-stale");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-1");
    // wf-1 was saved as "Edited Before Redo" at line 2738, so "Session Flow" is genuinely Unsaved relative to DB,
    // and renaming back to "Edited Before Redo" matches the latest persisted baseline ("Saved") without blank-save corruption.
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Session Flow" }));
    const verifyNameInput = screen.getByDisplayValue("Session Flow");
    fireEvent.change(verifyNameInput, { target: { value: "Edited Before Redo" } });
    fireEvent.blur(verifyNameInput);
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("defers ?id= removal reset when another discard dialog is open without wiping on Keep Editing (mRgC)", async () => {
    renderCanvasWithShell("/canvas?id=wf-1");
    expect(await screen.findByRole("button", { name: "Sample" })).toBeInTheDocument();

    renameWorkflow("Dirty Loaded Flow");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Open Home discard dialog
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    // URL loses ?id= while Home dialog is open
    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas", hidden: true }));
    expect(screen.getByRole("button", { name: "Dirty Loaded Flow", hidden: true })).toBeInTheDocument();

    // Clicking Keep Editing on Home dialog must NOT wipe edits; it arms the deferred ?id= removal prompt
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Dirty Loaded Flow", hidden: true })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    // Clicking Keep Editing on the deferred no-ID prompt keeps the dirty loaded workflow intact
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dirty Loaded Flow" })).toBeInTheDocument();
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    // Navigating back to ?id=wf-1 does not reload over live dirty edits, and a subsequent /canvas + Discard resets to blank
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-1" }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dirty Loaded Flow" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();

    // If URL changes to ?id=wf-2 while the no-ID discard dialog is open, the stale no-ID dialog dismisses and arms wf-2
    fireEvent.click(screen.getByRole("button", { name: "Navigate To ?id=wf-2", hidden: true }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByRole("button", { name: "Dirty Loaded Flow" })).toBeInTheDocument();

    // Confirming Discard on /canvas resets to blank Untitled Workflow
    fireEvent.click(screen.getByRole("button", { name: "Navigate To /canvas" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.getByRole("button", { name: "Untitled Workflow" })).toBeInTheDocument();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
  });

  it("keeps Undo Clear Unsaved with active autosave and navigation guard after a newer save (mRgI, mTGK)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Clear -> Undo -> Edit + Save -> Redo Clear -> Undo Clear
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    renameWorkflow("Renamed Saved");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();
    workflowMock.saveWorkflow.mockClear();

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Sample" })).toBeInTheDocument();
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Navigation guard must fire for the unsaved pre-save state
    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(screen.getByText(/you have unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep editing/i }));

    // 5s autosave must remain active and persist "Sample"
    await act(async () => {
      vi.advanceTimersByTime(5500);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wf-1", name: "Sample" }),
      { isAutoSave: true },
    );
  });

  it("isolates late cross-workflow save completion and preserves initial draft id across Clear/Undo (mRgI, mTGK)", async () => {
    let resolveSaveA!: (id: string | null) => void;
    const workflowB = {
      id: "wf-2",
      name: "Workflow B",
      nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    workflowMock.loadWorkflow.mockImplementation(async (id: unknown) =>
      id === "wf-2" ? workflowB : { ...workflowMock.loadedWorkflow, id: String(id) },
    );

    renderCanvasWithShell();

    // 1) Initial draft insert keeps its saved ID across Clear -> Undo -> Redo -> Undo
    workflowMock.saveWorkflow.mockImplementationOnce(async () => {
      workflowMock.currentWorkflowId = "wf-draft";
      return "wf-draft";
    });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-draft");

    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(workflowMock.currentWorkflowId).toBeNull();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(workflowMock.currentWorkflowId).toBe("wf-draft");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Undo one step earlier to the pre-second-drop draft entry; workflowId must stay "wf-draft"
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-draft");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Undo one more step reaches the original blank boundary without backfilling wf-draft
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // 2) Late save on wf-1 must NOT alter wf-2's dirty/clean state
    await act(async () => {
      fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
      await Promise.resolve();
    });
    await loadSampleWorkflowAndVerifyClean();
    renameWorkflow("Dirty A");
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSaveA = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Switch via Clear -> Load wf-2 while wf-1 save is still in flight
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("Saving")).toBeInTheDocument();

    // Settle wf-1's late save while wf-2 is clean -> wf-2 baseline must NOT be overwritten
    await act(async () => {
      resolveSaveA("wf-1");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-2");
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Dirty Workflow B while another late wf-1 save is in flight -> settling wf-1 keeps wf-2 "Unsaved"
    let resolveSecondSaveA!: (id: string | null) => void;
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
      await Promise.resolve();
    });
    renameWorkflow("Dirty A2");
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSecondSaveA = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Workflow B" }));
    const inputB = screen.getByDisplayValue("Workflow B");
    fireEvent.change(inputB, { target: { value: "Workflow B Dirty" } });
    fireEvent.blur(inputB);
    expect(screen.getByText("Saving")).toBeInTheDocument();

    await act(async () => {
      resolveSecondSaveA("wf-1");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-2");
    expect(screen.getByRole("button", { name: "Workflow B Dirty" })).toBeInTheDocument();
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });

  it("reads live pan/zoom on Clear after Undo without stale pendingViewportRef and captures manual viewports on new drafts (mRgP, mRgb)", async () => {
    const savedViewport = { x: 180, y: -45, zoom: 1.4 };
    const pannedViewport = { x: 410, y: 95, zoom: 1.9 };
    const draftViewport = { x: -120, y: 80, zoom: 1.6 };

    // 1) mRgb: New blank canvas with hasExplicitViewport=false -> drop node -> pan/zoom -> Clear -> Undo restores draftViewport
    const firstView = renderCanvasWithShell();
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "true");
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    workflowMock.viewport = draftViewport;
    workflowMock.setViewport.mockClear();

    const moreTriggerDraft = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTriggerDraft as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(workflowMock.setViewport).toHaveBeenCalledWith(draftViewport);
    expect(screen.getByTestId("react-flow-mock")).toHaveAttribute("data-fit-view", "false");
    firstView.unmount();

    // 2) mRgP: Loaded workflow -> Clear -> Undo -> pan/zoom -> Clear -> Undo restores new pannedViewport
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Pan Flow",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: savedViewport,
    };
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    const moreTrigger1 = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger1 as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(workflowMock.viewport).toEqual(savedViewport);

    // User manually pans/zooms after Undo, then Clears again
    workflowMock.viewport = pannedViewport;
    workflowMock.setViewport.mockClear();
    const moreTrigger2 = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger2 as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(workflowMock.setViewport).toHaveBeenCalledWith(pannedViewport);
    expect(workflowMock.viewport).toEqual(pannedViewport);
  });

  it("keeps the explicit viewport when Clear reuses the history tip (PRRT_kwDOTBx00c7AOHZw)", async () => {
    const pannedViewport = { x: 410, y: 95, zoom: 1.9 };

    // The loaded workflow carries no saved viewport, so the tip that the first
    // Clear records has no explicit viewport of its own.
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Pan Flow",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: undefined,
    };
    workflowMock.viewport = { x: 0, y: 0, zoom: 0 };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Clear -> Undo restores the loaded workflow, whose tip has no explicit
    // viewport.
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // The owner pans/zooms and clears the canvas again. The tip is reused, so
    // it has to carry the live viewport and its explicit flag, otherwise the
    // Undo drops the pan/zoom the owner just made.
    workflowMock.viewport = pannedViewport;
    workflowMock.setViewport.mockClear();
    const moreTriggerAgain = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTriggerAgain as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    workflowMock.viewport = { x: 0, y: 0, zoom: 1 };

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(workflowMock.setViewport).toHaveBeenCalledWith(pannedViewport);
    expect(workflowMock.viewport).toEqual(pannedViewport);
  });

  it("dismisses node deletion confirmation dialog when switching workflows via Back/Forward (#607 item 3)", async () => {
    const workflowsById: Record<string, typeof workflowMock.loadedWorkflow> = {
      "wf-a": {
        id: "wf-a",
        name: "Workflow A",
        nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      "wf-b": {
        id: "wf-b",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    };
    workflowMock.loadWorkflow.mockImplementation(async (id: unknown) => workflowsById[String(id)] ?? null);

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
      { initialEntries: ["/canvas?id=wf-b", "/canvas?id=wf-a"] },
    );

    render(<RouterProvider router={router} />);
    expect(await screen.findByRole("button", { name: "Workflow A" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Simulate Select Node" }));
    fireEvent.keyDown(window, { key: "Delete" });
    expect(screen.getByRole("dialog", { name: "Delete node dialog" })).toBeInTheDocument();

    // Navigate Back to wf-b while DeleteNodeDialog is open -> dialog must dismiss
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(router.state.location.search).toBe("?id=wf-b"));
    expect(await screen.findByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Delete node dialog" })).not.toBeInTheDocument();
  });

  it("preserves the saved post-drop snapshot across Clear -> drop node -> Save -> Undo -> Redo without autosave overwriting with empty (qf6x)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Clear loaded workflow
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Drop one node on cleared canvas and Save as a new workflow
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    workflowMock.saveWorkflow.mockImplementationOnce(async () => {
      workflowMock.currentWorkflowId = "wf-new";
      return "wf-new";
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: undefined,
        nodes: [expect.objectContaining({ type: "text_caption" })],
      }),
      undefined,
    );
    expect(workflowMock.currentWorkflowId).toBe("wf-new");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    workflowMock.saveWorkflow.mockClear();

    // Arm fake timers, Undo back to cleared blank, then Redo back to the saved node
    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-new");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Advance past the autosave debounce: must NEVER overwrite wf-new with an empty graph
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();
  });

  it("does not cancel an in-flight manual loadWorkflow when Undoing or Redoing within the same saved workflow ID (qf65, qf7A)", async () => {
    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    // Drop two nodes and save so wf-1 has Undo history while remaining clean ("Saved")
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Start a manual drawer load for wf-2
    let resolveLoadB!: (wf: typeof workflowMock.loadedWorkflow | null) => void;
    workflowMock.loadWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoadB = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Second Workflow" }));

    // Undo and Redo within wf-1 while wf-2 load is still in flight
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("3 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-1");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Resolving wf-2 must still complete and load Workflow B instead of being canceled
    await act(async () => {
      resolveLoadB({
        id: "wf-2",
        name: "Workflow B",
        nodes: [{ id: "nb1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Workflow B" })).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-2");
  });

  it("backfills savedId across Clear while an initial draft insert is pending so Undo Clear updates savedId instead of inserting a duplicate (qf69)", async () => {
    let resolveInsert!: (id: string | null) => void;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveInsert = resolve;
          }),
      )
      .mockResolvedValueOnce("wf-draft-async");

    renderCanvasWithShell();
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Start draft insert save
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: undefined }),
      undefined,
    );

    // Click Clear while insert is still pending
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Resolve insert: active cleared session must keep currentWorkflowId null, while pre-clear draft history gets backfilled
    await act(async () => {
      resolveInsert("wf-draft-async");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Undo Clear -> restores pre-clear draft node with backfilled wf-draft-async ID
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-draft-async");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Edit and Save -> updates wf-draft-async instead of creating a duplicate insert
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const draftRenameInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(draftRenameInput, { target: { value: "Updated Draft After Undo Clear" } });
    fireEvent.blur(draftRenameInput);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "wf-draft-async",
        name: "Updated Draft After Undo Clear",
      }),
      undefined,
    );
  });

  it("treats the original blank canvas as an unsaved boundary so Drop -> Save -> Undo does not autosave empty over the saved workflow (sHu2)", async () => {
    workflowMock.saveWorkflow.mockImplementationOnce(async () => {
      workflowMock.currentWorkflowId = "wf-fresh";
      return "wf-fresh";
    });

    renderCanvasWithShell();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-fresh");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    workflowMock.saveWorkflow.mockClear();

    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-fresh");
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("never reuses an in-flight draft epoch when Undoing across Clear and starting a new draft (sHu6)", async () => {
    let resolveSaveB!: (id: string | null) => void;
    renderCanvasWithShell();

    // Draft A
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));

    // Draft B
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSaveB = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Undo back to Clear marker, then back to Draft A, then Clear again into Draft C with two edits
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();

    // B's insert finishes: must NOT assign wf-b onto C's history entries
    await act(async () => {
      resolveSaveB("wf-b");
      await Promise.resolve();
    });

    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
  });

  it("invalidates the hook save session when Undoing across Clear between two unsaved drafts (sHvC)", async () => {
    let resolveSaveB!: (id: string | null) => void;
    renderCanvasWithShell();

    // Draft A -> Clear -> Draft B
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));

    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });

    // Mirror useCanvasWorkflow's sessionEpochRef check around saveWorkflow insert
    const startSessionEpoch = workflowMock.saveSessionEpoch;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveSaveB = (id) => {
              if (id !== null && workflowMock.saveSessionEpoch === startSessionEpoch) {
                workflowMock.currentWorkflowId = id;
              }
              resolve(id);
            };
          }),
      )
      .mockResolvedValueOnce("wf-a");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Undo to Clear marker and then back to Draft A (both have workflowId=null)
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // B's insert resolves: hook save session was invalidated so Draft A stays unbound
    await act(async () => {
      resolveSaveB("wf-b");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Saving Draft A inserts a new workflow instead of overwriting wf-b
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: undefined }),
      undefined,
    );
  });

  it("binds returned workflowId and saved baseline to a restored draft when Save completes after Clear -> Undo Clear (sHvG)", async () => {
    let resolveInsert!: (id: string | null) => void;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveInsert = resolve;
          }),
      )
      .mockResolvedValueOnce("wf-restored");

    renderCanvasWithShell();
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Clear, then immediately Undo Clear before insert completes
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Insert resolves -> live restored draft binds wf-restored and becomes Saved
    await act(async () => {
      resolveInsert("wf-restored");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-restored");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // Editing and saving again updates wf-restored instead of inserting a duplicate
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const renameInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(renameInput, { target: { value: "Restored Draft Renamed" } });
    fireEvent.blur(renameInput);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "wf-restored", name: "Restored Draft Renamed" }),
      undefined,
    );
  });

  it("keeps the blank-boundary marker across unsaved draft -> drop -> delete -> Undo -> Redo -> drop -> save -> Undo without autosaving empty (#656)", async () => {
    workflowMock.saveWorkflow.mockImplementationOnce(async () => {
      workflowMock.currentWorkflowId = "wf-saved-656";
      return "wf-saved-656";
    });

    renderCanvasWithShell();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 1) Drop a node on the unsaved draft
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // 2) Delete the dropped node
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 3) Undo (captures blank redo entry) then Redo back to blank
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 4) Drop again and Save
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: undefined,
        nodes: [expect.objectContaining({ type: "media" })],
      }),
      undefined,
    );
    expect(workflowMock.currentWorkflowId).toBe("wf-saved-656");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    workflowMock.saveWorkflow.mockClear();

    // 5) Undo after Save must restore the blank unsaved boundary and never autosave empty over wf-saved-656
    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();

    // 6) Redo restores the saved workflow cleanly
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-saved-656");
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("binds an explicitly saved empty draft without a duplicate undo step while keeping earlier blank entries unbound (#667)", async () => {
    workflowMock.saveWorkflow.mockImplementationOnce(async () => {
      workflowMock.currentWorkflowId = "wf-empty-667";
      return "wf-empty-667";
    });

    renderCanvasWithShell();
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 1) Rename the unsaved draft
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const renameInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(renameInput, { target: { value: "Named Empty Draft" } });
    fireEvent.blur(renameInput);

    // 2) Add and delete its only node
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 3) Undo and Redo the deletion
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // 4) Explicitly save the empty workflow with Ctrl+S
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: undefined,
        name: "Named Empty Draft",
        nodes: [],
        edges: [],
      }),
      undefined,
    );
    expect(workflowMock.currentWorkflowId).toBe("wf-empty-667");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    workflowMock.saveWorkflow.mockClear();

    // 5) First Undo must immediately restore the deleted node (no duplicate empty undo step)
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // 6) Redo returns directly to the explicitly saved empty draft
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-empty-667");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // 7) Undoing twice reaches the earlier pre-drop blank entry, which remains unbound (null workflowId)
    vi.useFakeTimers();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).not.toHaveBeenCalled();
  });

  it("keeps an in-flight explicit save of a blank redo entry bound across Undo -> Redo (#667)", async () => {
    let resolveRedoSave!: (id: string | null) => void;
    workflowMock.saveWorkflow
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveRedoSave = resolve;
          }),
      )
      .mockResolvedValueOnce("wf-redo-empty");

    renderCanvasWithShell();

    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    fireEvent.change(screen.getByDisplayValue("Untitled Workflow"), {
      target: { value: "Redo Empty Draft" },
    });
    fireEvent.blur(screen.getByDisplayValue("Redo Empty Draft"));
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    await act(async () => {
      resolveRedoSave("wf-redo-empty");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-redo-empty");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
  });

  it("does not bind a newer blank boundary created by drop -> delete -> Undo -> Redo during a slow blank save (r4809487895)", async () => {
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );

    renderCanvasWithShell();

    // Reach a blank history tip (drop -> delete -> Undo -> Redo)
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Start slow blank save on the initial blank tip
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Before save resolves: drop -> delete -> Undo -> Redo creates a distinct post-deletion blank
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    await act(async () => {
      resolveBlankSave("wf-stale-blank");
      await Promise.resolve();
    });

    // The newer blank boundary and live canvas stay an unbound draft
    expect(workflowMock.currentWorkflowId).toBeNull();

    // A subsequent edit must not autosave over wf-stale-blank
    vi.useFakeTimers();
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.currentWorkflowId).toBeNull();
  });

  it("binds nothing when the blank entry captured at save start is truncated from history before resolve (r4809487895)", async () => {
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );

    renderCanvasWithShell();

    // Reach a blank redo tip, then start a slow save on it
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Undo past the saved blank tip and drop a new node to truncate that exact entry out of history
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();

    // Delete both nodes, Undo, Redo to land on a brand new blank boundary
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    await act(async () => {
      resolveBlankSave("wf-truncated-blank");
      await Promise.resolve();
    });

    // Neither the live canvas nor any remaining history entry is bound to wf-truncated-blank
    expect(workflowMock.currentWorkflowId).toBeNull();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("2 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();
  });

  it("binds a blank save started before Undo onto the blank entry it captured and updates that same draft afterwards (#671 item 1)", async () => {
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );

    renderCanvasWithShell();

    // Unsaved draft with a single node
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Deleting the only node leaves the pre-deletion entry as the history tip
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Start a slow blank save while the tip still describes the pre-deletion state
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.saveWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: undefined, nodes: [], edges: [] }),
      undefined,
    );

    // Undo then Redo while the save is still in flight
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    await act(async () => {
      resolveBlankSave("wf-blank-671");
      await Promise.resolve();
    });

    // The resolved draft binds onto the blank entry captured at save start
    expect(workflowMock.currentWorkflowId).toBe("wf-blank-671");
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // A follow-up edit saves into the same draft instead of creating a duplicate
    workflowMock.saveWorkflow.mockResolvedValueOnce("wf-blank-671");
    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "media" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(2);
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "wf-blank-671" }),
      undefined,
    );
  });

  it("binds only the captured blank entry and leaves unrelated blank entries unbound (#671 item 1)", async () => {
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );

    renderCanvasWithShell();

    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });

    await act(async () => {
      resolveBlankSave("wf-blank-671");
      await Promise.resolve();
    });
    expect(workflowMock.currentWorkflowId).toBe("wf-blank-671");

    // Earlier blank entries stay unbound and keep their own null workflow id
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Redo returns to the bound blank entry
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBe("wf-blank-671");

    // A freshly cleared canvas is never bound to the resolved draft
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();
    expect(workflowMock.currentWorkflowId).toBeNull();

    // Saving that fresh blank canvas creates a new draft, it does not update wf-blank-671
    workflowMock.saveWorkflow.mockResolvedValueOnce("wf-fresh-blank");
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: undefined }),
      undefined,
    );
  });

  it("keeps the redo branch when a blank save starts from an earlier blank entry (PRRT_kwDOTBx00c7ANqUK)", async () => {
    workflowMock.saveWorkflow.mockResolvedValueOnce("wf-blank-redo-671");

    renderCanvasWithShell();

    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Deleting the only node leaves the pre-deletion entry as the history tip
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Undo twice: the canvas sits on the earlier blank entry while the node
    // addition is still reachable through the redo branch.
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Rename the blank canvas so the save cannot reuse the untouched entry
    fireEvent.click(screen.getByRole("button", { name: "Untitled Workflow" }));
    const renameInput = screen.getByDisplayValue("Untitled Workflow");
    fireEvent.change(renameInput, { target: { value: "Renamed Blank" } });
    fireEvent.blur(renameInput);

    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await Promise.resolve();
    });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Saved")).toBeInTheDocument();

    // The redo branch survived the blank save, so the node is restored again.
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();
  });

  it("binds a pending blank save onto the first Undo after Clear instead of a duplicated entry (PRRT_kwDOTBx00c7ANqUN)", async () => {
    let resolveBlankSave!: (id: string | null) => void;
    workflowMock.saveWorkflow.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveBlankSave = resolve;
        }),
    );

    renderCanvasWithShell();

    fireEvent.drop(screen.getByTestId("react-flow-mock"), {
      dataTransfer: { getData: () => "text_caption" },
    });
    expect(screen.getByText("1 nodes")).toBeInTheDocument();

    // Deleting the only node leaves the pre-deletion entry as the history tip
    fireEvent.click(screen.getByRole("button", { name: "Simulate Select All Nodes" }));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete Node" }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Start a slow blank save: the captured blank entry becomes the history tip
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(workflowMock.saveWorkflow).toHaveBeenCalledTimes(1);

    // Clear while that save is still in flight
    const moreTrigger = document.querySelector('button[aria-haspopup="menu"]');
    await userEvent.click(moreTrigger as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: /clear canvas/i }));
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    // Undo returns to the pending blank entry, not to a duplicated copy of it
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByText("0 nodes")).toBeInTheDocument();

    await act(async () => {
      resolveBlankSave("wf-clear-671");
      await Promise.resolve();
    });

    // The resolved draft binds onto that restored blank entry on the first Undo
    expect(workflowMock.currentWorkflowId).toBe("wf-clear-671");
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("does not report an unknown publish outcome as a platform failure (PRRT_kwDOTBx00c7ANqUR)", async () => {
    workflowMock.executeWorkflow.mockResolvedValue({
      status: "unknown",
      errors: ["Could not confirm whether the post was created. Check your posts before retrying."],
    });
    workflowMock.loadedWorkflow = {
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "p1", type: "platform", position: { x: 0, y: 0 }, data: { enabledPlatforms: ["instagram"] } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    renderCanvasWithShell();
    await loadSampleWorkflowAndVerifyClean();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Invoke Platform Publish" }));
      await Promise.resolve();
    });

    expect(workflowMock.executeWorkflow).toHaveBeenCalledTimes(1);
    expect(workflowMock.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Some platforms failed" }),
    );
  });
});
