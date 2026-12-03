import type { Edge, Node } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { serializeCanvasSnapshot } from "@/lib/canvas/snapshot";

function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    id: "n1",
    type: "caption",
    position: { x: 10, y: 20 },
    data: { label: "Caption", config: { tone: "bold" } },
    ...overrides,
  };
}

function makeEdge(overrides: Partial<Edge> = {}): Edge {
  return {
    id: "e1",
    source: "n1",
    target: "n2",
    ...overrides,
  };
}

describe("serializeCanvasSnapshot", () => {
  it("distinguishes an empty graph from a saved graph after deleting the last node or edge", () => {
    const savedWithNode = serializeCanvasSnapshot([makeNode()], [], "My Flow");
    const afterDeletingLastNode = serializeCanvasSnapshot([], [], "My Flow");
    expect(afterDeletingLastNode).not.toBe(savedWithNode);

    const savedWithEdge = serializeCanvasSnapshot([makeNode()], [makeEdge()], "My Flow");
    const afterDeletingEdge = serializeCanvasSnapshot([makeNode()], [], "My Flow");
    expect(afterDeletingEdge).not.toBe(savedWithEdge);
  });

  it("ignores transient ReactFlow UI state and callback functions", () => {
    const clean = serializeCanvasSnapshot(
      [makeNode()],
      [makeEdge()],
      "Flow",
    );
    const withTransientUi = serializeCanvasSnapshot(
      [
        makeNode({
          selected: true,
          dragging: true,
          resizing: false,
          measured: { width: 220, height: 140 },
          data: {
            label: "Caption",
            config: { tone: "bold" },
            onPublish: () => undefined,
          },
        }),
      ],
      [makeEdge({ selected: true })],
      "Flow",
    );

    expect(withTransientUi).toBe(clean);
  });

  it("detects node data, position, and workflow name changes", () => {
    const baseline = serializeCanvasSnapshot([makeNode()], [], "Flow");
    expect(serializeCanvasSnapshot([makeNode({ position: { x: 50, y: 20 } })], [], "Flow")).not.toBe(baseline);
    expect(serializeCanvasSnapshot([makeNode({ data: { label: "Updated" } })], [], "Flow")).not.toBe(baseline);
    expect(serializeCanvasSnapshot([makeNode()], [], "Renamed Flow")).not.toBe(baseline);
  });
});
