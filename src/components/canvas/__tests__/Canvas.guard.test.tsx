import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { Canvas } from "@/components/canvas/Canvas";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { useShellNavigationGuard } from "@/components/layout/shellChromeHooks";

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
vi.mock("../DeleteNodeDialog", () => ({ DeleteNodeDialog: () => null }));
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
    currentWorkflowId: null,
    saveWorkflow: vi.fn(),
    loadWorkflow: vi.fn(async () => ({
      id: "wf-1",
      name: "Sample",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    })),
    executeWorkflow: vi.fn(),
    setCurrentWorkflowId: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/hooks/shared", () => ({
  useDebouncedCallback: (fn: () => void) => fn,
}));

describe("Canvas shell navigation guard", () => {
  it("prompts before shell navigation discards unsaved Canvas edits and navigates only after Discard", async () => {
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

    render(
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

    // Trigger workflows drawer and load a node so Canvas enters dirty state
    fireEvent.click(screen.getByRole("button", { name: /Workflows/i }));
    fireEvent.click(screen.getByRole("button", { name: "Load Sample Workflow" }));
    expect(await screen.findByText("Unsaved")).toBeInTheDocument();

    // Toolbar Home link also triggers the discard confirmation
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
});
