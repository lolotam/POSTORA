import type { Edge, Node } from "@xyflow/react";

function normalizeNodeForSnapshot(node: Node): Node {
  // Strip ReactFlow-managed transient UI fields so selecting, dragging,
  // or DOM measurement does not mark an unchanged workflow dirty or leak into saves.
  const { selected: _selected, dragging: _dragging, measured: _measured, resizing: _resizing, ...rest } = node;
  return rest as Node;
}

function normalizeEdgeForSnapshot(edge: Edge): Edge {
  const { selected: _selected, ...rest } = edge;
  return rest as Edge;
}

/** Strips transient ReactFlow selection/drag/measurement state from nodes before persisting or applying a loaded workflow. */
export function stripTransientNodesState(nodes: readonly Node[]): Node[] {
  return nodes.map(normalizeNodeForSnapshot);
}

/** Strips transient ReactFlow selection state from edges before persisting or applying a loaded workflow. */
export function stripTransientEdgesState(edges: readonly Edge[]): Edge[] {
  return edges.map(normalizeEdgeForSnapshot);
}

/**
 * Produces a deterministic snapshot of the persisted workflow graph and name
 * for baseline comparison, including when all nodes and edges are deleted.
 */
export function serializeCanvasSnapshot(
  nodes: readonly Node[],
  edges: readonly Edge[],
  name: string,
): string {
  return JSON.stringify({
    name,
    nodes: stripTransientNodesState(nodes),
    edges: stripTransientEdgesState(edges),
  });
}

export const EMPTY_CANVAS_SNAPSHOT = serializeCanvasSnapshot([], [], "Untitled Workflow");
