import type { Edge, Node } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { serializeCanvasSnapshot, validateAndNormalizeLoadedGraph } from "@/lib/canvas/snapshot";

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

describe("validateAndNormalizeLoadedGraph", () => {
  it("accepts structurally valid nodes and edges and strips transient ReactFlow flags", () => {
    const result = validateAndNormalizeLoadedGraph(
      [
        makeNode({ id: "n1", dragging: true, selected: true, resizing: true, measured: { width: 100, height: 50 } }),
        makeNode({ id: "n2", position: { x: 100, y: 200 } }),
      ],
      [makeEdge({ id: "e1", source: "n1", target: "n2", selected: true })],
    );

    expect(result).not.toBeNull();
    expect(result?.nodes).toHaveLength(2);
    expect(result?.nodes[0]).not.toHaveProperty("dragging");
    expect(result?.nodes[0]).not.toHaveProperty("selected");
    expect(result?.nodes[0]).not.toHaveProperty("resizing");
    expect(result?.nodes[0]).not.toHaveProperty("measured");
    expect(result?.edges[0]).not.toHaveProperty("selected");
  });

  it.each([
    { label: "non-array nodes", nodes: "bad", edges: [] },
    { label: "non-array edges", nodes: [], edges: null },
    { label: "null node", nodes: [null], edges: [] },
    { label: "node missing id", nodes: [{ position: { x: 0, y: 0 } }], edges: [] },
    { label: "node empty id", nodes: [{ id: "", position: { x: 0, y: 0 } }], edges: [] },
    { label: "node numeric id", nodes: [{ id: 123, position: { x: 0, y: 0 } }], edges: [] },
    { label: "node missing position", nodes: [{ id: "n1" }], edges: [] },
    { label: "node non-object position", nodes: [{ id: "n1", position: [0, 0] }], edges: [] },
    { label: "node non-numeric position.x", nodes: [{ id: "n1", position: { x: "0", y: 0 } }], edges: [] },
    { label: "node NaN position.x", nodes: [{ id: "n1", position: { x: Number.NaN, y: 0 } }], edges: [] },
    { label: "node Infinity position.y", nodes: [{ id: "n1", position: { x: 0, y: Number.POSITIVE_INFINITY } }], edges: [] },
    { label: "null edge", nodes: [makeNode({ id: "n1" })], edges: [null] },
    { label: "edge missing id", nodes: [makeNode({ id: "n1" })], edges: [{ source: "n1", target: "n1" }] },
    { label: "edge empty id", nodes: [makeNode({ id: "n1" })], edges: [{ id: "", source: "n1", target: "n1" }] },
    { label: "edge non-string source", nodes: [makeNode({ id: "n1" })], edges: [{ id: "e1", source: 1, target: "n1" }] },
    { label: "edge missing target", nodes: [makeNode({ id: "n1" })], edges: [{ id: "e1", source: "n1" }] },
    { label: "edge unknown source node", nodes: [makeNode({ id: "n1" })], edges: [{ id: "e1", source: "missing", target: "n1" }] },
    { label: "edge unknown target node", nodes: [makeNode({ id: "n1" })], edges: [{ id: "e1", source: "n1", target: "missing" }] },
  ])("rejects invalid graph structure ($label) (r4782966580)", ({ nodes, edges }) => {
    expect(validateAndNormalizeLoadedGraph(nodes, edges)).toBeNull();
  });
});
