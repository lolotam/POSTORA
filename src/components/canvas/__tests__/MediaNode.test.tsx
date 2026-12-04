import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MediaNode, type MediaFile } from "@/components/canvas/nodes/MediaNode";
import { TooltipProvider } from "@/components/ui/tooltip";

const mockState = vi.hoisted(() => ({
  toast: vi.fn(),
  latestNodes: [] as Node[],
}));

vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  const FlowContext = React.createContext<{
    setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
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
      mockState.latestNodes = nodes;
      return (
        <FlowContext.Provider value={{ setNodes, getNodes: () => mockState.latestNodes }}>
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
  MediaLibraryPicker: ({
    open,
    onSelect,
  }: {
    open: boolean;
    onSelect: (files: Array<Record<string, unknown>>) => void;
  }) =>
    open ? (
      <button
        type="button"
        onClick={() =>
          onSelect([
            {
              id: "lib-1",
              previewUrl: "https://example.com/photo.png",
              fileType: "image",
              name: "photo.png",
            },
          ])
        }
      >
        Pick Duplicate Library Asset
      </button>
    ) : null,
}));

function makeMediaNodeProps(): NodeProps {
  return {
    id: "media-1",
    type: "media",
    data: { mediaFiles: [] },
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

describe("MediaNode library selection deduplication (ezPd)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.latestNodes = [];
  });

  it("assigns unique attachment IDs when the same library asset is selected twice and deletes only the clicked copy", async () => {
    const xyflow = (await import("@xyflow/react")) as unknown as {
      TestFlowProvider: React.ComponentType<{ initialNodes: Node[]; children: React.ReactNode }>;
    };
    const initialNodes: Node[] = [
      { id: "media-1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [] } },
    ];

    render(
      <TooltipProvider>
        <xyflow.TestFlowProvider initialNodes={initialNodes}>
          <MediaNode {...makeMediaNodeProps()} />
        </xyflow.TestFlowProvider>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole("tab", { name: /library/i }));
    await userEvent.click(await screen.findByRole("button", { name: /open library/i }));
    fireEvent.click(screen.getByRole("button", { name: "Pick Duplicate Library Asset" }));

    fireEvent.click(screen.getByRole("button", { name: /replace/i }));
    await userEvent.click(await screen.findByRole("button", { name: /open library/i }));
    fireEvent.click(screen.getByRole("button", { name: "Pick Duplicate Library Asset" }));

    const files = mockState.latestNodes[0].data.mediaFiles as MediaFile[];
    expect(files.map((file) => file.id)).toEqual(["lib-1", "lib-1__dup_1"]);

    // Open expanded view and remove only the first attachment
    const toolbarButtons = screen.getAllByRole("button");
    const expandButton = toolbarButtons[0];
    fireEvent.click(expandButton);

    const dialog = screen.getByRole("dialog");
    const removeButtons = dialog.querySelectorAll("button");
    // First button inside the media grid is the remove button for the first card (after dialog close button)
    const firstCardRemove = Array.from(removeButtons).find((btn) =>
      btn.className.includes("bg-destructive"),
    );
    expect(firstCardRemove).toBeDefined();
    fireEvent.click(firstCardRemove as HTMLElement);

    const remaining = mockState.latestNodes[0].data.mediaFiles as MediaFile[];
    expect(remaining.map((file) => file.id)).toEqual(["lib-1__dup_1"]);
  });
});
