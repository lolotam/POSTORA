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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

function isValidMediaFileEntry(entry: unknown): boolean {
  if (!isPlainObjectEntry(entry)) return false;
  return (
    typeof entry.url === "string" &&
    typeof entry.type === "string" &&
    isOptionalString(entry.id) &&
    isOptionalString(entry.name)
  );
}

function isValidPlatformSettings(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObjectEntry(value)) return false;
  return Object.values(value).every((entry) => entry === undefined || isPlainObjectEntry(entry));
}

function isValidNodeDataForType(type: unknown, data: Record<string, unknown>): boolean {
  switch (type) {
    case "text_caption":
      return isOptionalString(data.caption) && isOptionalStringArray(data.hashtags);
    case "caption":
      return isOptionalString(data.caption) && isOptionalString(data.generatedImage);
    case "media":
      return (
        isOptionalString(data.activeTab) &&
        (data.mediaFiles === undefined ||
          (Array.isArray(data.mediaFiles) && data.mediaFiles.every(isValidMediaFileEntry)))
      );
    case "platform":
      return (
        isOptionalStringArray(data.selectedAccountIds) &&
        isOptionalStringArray(data.enabledPlatforms) &&
        (data.scheduledAt === undefined ||
          (typeof data.scheduledAt === "string" && Number.isFinite(Date.parse(data.scheduledAt)))) &&
        isValidPlatformSettings(data.settings) &&
        (data.executionResults === undefined || isPlainObjectEntry(data.executionResults))
      );
    default:
      return true;
  }
}

function isValidLoadedNode(entry: unknown): entry is Node {
  if (!isPlainObjectEntry(entry) || !isNonEmptyString(entry.id)) {
    return false;
  }
  if (!isOptionalString(entry.type)) {
    return false;
  }
  if (!isPlainObjectEntry(entry.position) || !isFiniteNumber(entry.position.x) || !isFiniteNumber(entry.position.y)) {
    return false;
  }
  if (!isPlainObjectEntry(entry.data)) {
    return false;
  }
  return isValidNodeDataForType(entry.type, entry.data);
}

function isValidLoadedEdge(entry: unknown, nodeIds: ReadonlySet<string>): entry is Edge {
  if (!isPlainObjectEntry(entry) || !isNonEmptyString(entry.id)) {
    return false;
  }
  if (typeof entry.source !== "string" || typeof entry.target !== "string") {
    return false;
  }
  return nodeIds.has(entry.source) && nodeIds.has(entry.target);
}

/**
 * Validates loaded `nodes` and `edges` structure (unique non-empty ids, finite numeric
 * `position.{x,y}`, plain-object `data` matching node-type fields, and edge endpoints
 * referencing loaded node ids), then strips transient ReactFlow UI flags. Returns `null` when invalid.
 */
export function validateAndNormalizeLoadedGraph(
  rawNodes: unknown,
  rawEdges: unknown,
): { nodes: Node[]; edges: Edge[] } | null {
  if (!Array.isArray(rawNodes) || !Array.isArray(rawEdges)) {
    return null;
  }
  const validNodes: Node[] = [];
  const nodeIds = new Set<string>();
  for (const rawNode of rawNodes) {
    if (!isValidLoadedNode(rawNode) || nodeIds.has(rawNode.id)) {
      return null;
    }
    nodeIds.add(rawNode.id);
    validNodes.push(rawNode);
  }
  const validEdges: Edge[] = [];
  const edgeIds = new Set<string>();
  for (const rawEdge of rawEdges) {
    if (!isValidLoadedEdge(rawEdge, nodeIds) || edgeIds.has(rawEdge.id)) {
      return null;
    }
    edgeIds.add(rawEdge.id);
    validEdges.push(rawEdge);
  }
  return {
    nodes: stripTransientNodesState(validNodes),
    edges: stripTransientEdgesState(validEdges),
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
