import type { Edge, Node } from "@xyflow/react";

function normalizeNodeForSnapshot(node: Node) {
  // Strip ReactFlow-managed transient UI fields so selecting, dragging-start,
  // or DOM measurement does not mark an unchanged workflow dirty.
  const { selected: _selected, dragging: _dragging, measured: _measured, resizing: _resizing, ...rest } = node;
  return rest;
}

function normalizeEdgeForSnapshot(edge: Edge) {
  const { selected: _selected, ...rest } = edge;
  return rest;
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
    nodes: nodes.map(normalizeNodeForSnapshot),
    edges: edges.map(normalizeEdgeForSnapshot),
  });
}

export const EMPTY_CANVAS_SNAPSHOT = serializeCanvasSnapshot([], [], "Untitled Workflow");
