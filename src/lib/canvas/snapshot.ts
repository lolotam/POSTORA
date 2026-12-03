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

function isPlainObjectEntry(entry: unknown): entry is Record<string, unknown> {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry);
}

/**
 * Validates that loaded `nodes` and `edges` are arrays with no null/primitive entries,
 * then strips transient ReactFlow UI flags. Returns `null` when invalid.
 */
export function validateAndNormalizeLoadedGraph(
  rawNodes: unknown,
  rawEdges: unknown,
): { nodes: Node[]; edges: Edge[] } | null {
  if (!Array.isArray(rawNodes) || !Array.isArray(rawEdges)) {
    return null;
  }
  if (!rawNodes.every(isPlainObjectEntry) || !rawEdges.every(isPlainObjectEntry)) {
    return null;
  }
  return {
    nodes: stripTransientNodesState(rawNodes as unknown as Node[]),
    edges: stripTransientEdgesState(rawEdges as unknown as Edge[]),
  };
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
