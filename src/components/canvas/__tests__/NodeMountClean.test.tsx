import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CaptionNode } from "@/components/canvas/nodes/CaptionNode";
import { MediaNode } from "@/components/canvas/nodes/MediaNode";
import { TextCaptionNode } from "@/components/canvas/nodes/TextCaptionNode";
import { TooltipProvider } from "@/components/ui/tooltip";

const mockState = vi.hoisted(() => ({
  toast: vi.fn(),
  latestNodes: [] as Node[],
  latestEdges: [] as Array<{ id: string; source: string; target: string }>,
  setNodesCalls: 0,
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  const FlowContext = React.createContext<{
    setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
    setEdges: React.Dispatch<React.SetStateAction<Array<{ id: string; source: string; target: string }>>>;
    getNodes: () => Node[];
  } | null>(null);

  return {
    Handle: () => null,
    Position: { Right: "right" },
    NodeResizer: () => null,
    useReactFlow: () => {
      const ctx = React.useContext(FlowContext);
      if (!ctx) throw new Error("Missing FlowContext");
      return ctx;
    },
    TestFlowProvider: ({
      initialNodes,
      children,
    }: {
      initialNodes: Node[];
      children: React.ReactNode;
    }) => {
      const [nodes, setNodes] = useState<Node[]>(initialNodes);
      const [edges, setEdges] = useState<Array<{ id: string; source: string; target: string }>>([]);
      mockState.latestNodes = nodes;
      mockState.latestEdges = edges;
      const trackedSetNodes: React.Dispatch<React.SetStateAction<Node[]>> = (updater) => {
        mockState.setNodesCalls += 1;
        setNodes(updater);
      };
      return (
        <FlowContext.Provider value={{ setNodes: trackedSetNodes, setEdges, getNodes: () => mockState.latestNodes }}>
          {children}
        </FlowContext.Provider>
      );
    },
  };
});

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toast }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: vi.fn() } },
}));

vi.mock("@/components/post/MediaLibraryPicker", () => ({
  MediaLibraryPicker: () => null,
}));

function makeProps(id: string, type: string): NodeProps {
  return {
    id,
    type,
    data: {},
    selected: false,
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

describe("Canvas node mount cleanliness (fjvP)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.latestNodes = [];
    mockState.setNodesCalls = 0;
  });

  it.each([
    { label: "CaptionNode", type: "caption", Component: CaptionNode },
    { label: "TextCaptionNode", type: "text_caption", Component: TextCaptionNode },
    { label: "MediaNode", type: "media", Component: MediaNode },
  ])("does not mutate loaded empty data on mount for $label", async ({ type, Component }) => {
    const xyflow = (await import("@xyflow/react")) as unknown as {
      TestFlowProvider: React.ComponentType<{ initialNodes: Node[]; children: React.ReactNode }>;
    };
    const initialNodes: Node[] = [
      { id: "n1", type, position: { x: 0, y: 0 }, data: {} },
    ];

    render(
      <TooltipProvider>
        <xyflow.TestFlowProvider initialNodes={initialNodes}>
          <Component {...makeProps("n1", type)} />
        </xyflow.TestFlowProvider>
      </TooltipProvider>,
    );

    expect(mockState.setNodesCalls).toBe(0);
    expect(mockState.latestNodes[0].data).toEqual({});
  });

  it("still syncs subsequent local edits on CaptionNode and TextCaptionNode", async () => {
    const xyflow = (await import("@xyflow/react")) as unknown as {
      TestFlowProvider: React.ComponentType<{ initialNodes: Node[]; children: React.ReactNode }>;
    };

    const captionView = render(
      <TooltipProvider>
        <xyflow.TestFlowProvider initialNodes={[{ id: "c1", type: "caption", position: { x: 0, y: 0 }, data: {} }]}>
          <CaptionNode {...makeProps("c1", "caption")} />
        </xyflow.TestFlowProvider>
      </TooltipProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText("Describe the image you want to generate..."), {
      target: { value: "Sunset beach" },
    });
    expect(mockState.latestNodes[0].data).toMatchObject({ caption: "Sunset beach" });
    captionView.unmount();

    mockState.setNodesCalls = 0;
    render(
      <TooltipProvider>
        <xyflow.TestFlowProvider
          initialNodes={[{ id: "t1", type: "text_caption", position: { x: 0, y: 0 }, data: {} }]}
        >
          <TextCaptionNode {...makeProps("t1", "text_caption")} />
        </xyflow.TestFlowProvider>
      </TooltipProvider>,
    );
    expect(mockState.setNodesCalls).toBe(0);
    fireEvent.change(screen.getByPlaceholderText("Write your post caption here..."), {
      target: { value: "Hello world" },
    });
    expect(mockState.latestNodes[0].data).toMatchObject({ caption: "Hello world", hashtags: [] });
  });
});
