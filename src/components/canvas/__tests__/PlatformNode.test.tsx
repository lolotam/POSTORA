import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState, type ReactNode } from "react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { PlatformNode } from "@/components/canvas/nodes/PlatformNode";
import { useCanvasWorkflow } from "@/hooks/useCanvasWorkflow";
import { supabase } from "@/integrations/supabase/client";

const mockState = vi.hoisted(() => ({
  toast: vi.fn(),
  latestNodes: [] as Node[],
  latestEdges: [] as Edge[],
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  const FlowContext = React.createContext<{
    setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
    setEdges: React.Dispatch<React.SetStateAction<Edge[]>>;
    getNodes: () => Node[];
  } | null>(null);

  return {
    Handle: () => null,
    Position: { Left: "left", Right: "right" },
    NodeResizer: () => null,
    useReactFlow: () => {
      const ctx = React.useContext(FlowContext);
      if (!ctx) throw new Error("Missing FlowContext");
      return ctx;
    },
    TestFlowProvider: ({
      initialNodes,
      initialEdges,
      children,
    }: {
      initialNodes: Node[];
      initialEdges: Edge[];
      children: React.ReactNode;
    }) => {
      const [nodes, setNodes] = useState<Node[]>(initialNodes);
      const [edges, setEdges] = useState<Edge[]>(initialEdges);
      mockState.latestNodes = nodes;
      mockState.latestEdges = edges;
      return (
        <FlowContext.Provider value={{ setNodes, setEdges, getNodes: () => mockState.latestNodes }}>
          {children}
        </FlowContext.Provider>
      );
    },
  };
});

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: [] }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

vi.mock("@/hooks/useQuotas", () => ({
  useQuotas: () => ({ canCreatePost: vi.fn(async () => ({ allowed: true })) }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toast }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: vi.fn(), functions: { invoke: vi.fn() } },
}));

function makePlatformNodeProps(): NodeProps {
  return {
    id: "platform-1",
    type: "platform",
    data: {},
    selected: true,
    dragging: false,
    zIndex: 0,
    selectable: true,
    deletable: true,
    draggable: true,
    isConnectable: true,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  };
}

describe("PlatformNode self-deletion (hKWU)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.latestNodes = [];
    mockState.latestEdges = [];
  });

  it("removes incident edges when deleted via its confirmation dialog so saveWorkflow succeeds", async () => {
    const updateQuery = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { id: "wf-1" }, error: null }),
    };
    (supabase.from as Mock).mockReturnValue(updateQuery);

    const xyflow = (await import("@xyflow/react")) as unknown as {
      TestFlowProvider: React.ComponentType<{
        initialNodes: Node[];
        initialEdges: Edge[];
        children: React.ReactNode;
      }>;
    };
    const initialNodes: Node[] = [
      { id: "caption-1", type: "text_caption", position: { x: 0, y: 0 }, data: {} },
      { id: "media-1", type: "media", position: { x: 100, y: 0 }, data: { mediaFiles: [] } },
      { id: "platform-1", type: "platform", position: { x: 300, y: 0 }, data: {} },
    ];
    const initialEdges: Edge[] = [
      { id: "e-caption-platform", source: "caption-1", target: "platform-1" },
      { id: "e-platform-media", source: "platform-1", target: "media-1" },
      { id: "e-caption-media", source: "caption-1", target: "media-1" },
    ];

    render(
      <xyflow.TestFlowProvider initialNodes={initialNodes} initialEdges={initialEdges}>
        <PlatformNode {...makePlatformNodeProps()} />
      </xyflow.TestFlowProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete node" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    expect(mockState.latestNodes.map((node) => node.id)).toEqual(["caption-1", "media-1"]);
    expect(mockState.latestEdges.map((edge) => edge.id)).toEqual(["e-caption-media"]);

    const queryClient = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });

    let savedId: string | null = null;
    await act(async () => {
      savedId = await result.current.saveWorkflow({
        id: "wf-1",
        name: "Platform Flow",
        nodes: mockState.latestNodes,
        edges: mockState.latestEdges,
      });
    });

    expect(savedId).toBe("wf-1");
    expect(updateQuery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        nodes: mockState.latestNodes,
        edges: mockState.latestEdges,
      }),
    );
  });
});
