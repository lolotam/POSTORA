import type { Edge, Node, Viewport } from "@xyflow/react";
import { getNodeTypeDefinition, VALID_CONNECTIONS } from "@/lib/canvas/nodeTypes";

let fallbackNodeIdCounter = 0;

/** Generates a collision-resistant node ID even when multiple nodes are created in the same millisecond. */
export function createCanvasNodeId(type: string): string {
  const uniqueSuffix =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${++fallbackNodeIdCounter}`;
  return `${type}-${uniqueSuffix}`;
}

function isPlainObjectEntry(entry: unknown): entry is Record<string, unknown> {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry);
}

/** Returns true when `nodes` is an array of entries with unique, non-empty string IDs. */
export function hasUniqueNodeIds(nodes: unknown): boolean {
  if (!Array.isArray(nodes)) {
    return false;
  }
  const nodeIds = new Set<string>();
  for (const entry of nodes) {
    if (!isPlainObjectEntry(entry) || !isNonEmptyString(entry.id) || nodeIds.has(entry.id)) {
      return false;
    }
    nodeIds.add(entry.id);
  }
  return true;
}

/** Deterministically assigns unique IDs to duplicate `mediaFiles` entries without colliding with existing IDs. */
export function deduplicateMediaFiles<T extends { id: string }>(entries: readonly T[]): T[] {
  const existingIds = new Set<string>();
  for (const entry of entries) {
    if (isPlainObjectEntry(entry) && isNonEmptyString(entry.id)) {
      existingIds.add(entry.id);
    }
  }
  const seenIds = new Set<string>();
  return entries.map((entry, index) => {
    if (!isPlainObjectEntry(entry) || !isNonEmptyString(entry.id)) {
      return entry;
    }
    if (!seenIds.has(entry.id)) {
      seenIds.add(entry.id);
      return entry;
    }
    let suffix = index;
    let candidate = `${entry.id}__dup_${suffix}`;
    while (existingIds.has(candidate) || seenIds.has(candidate)) {
      suffix += 1;
      candidate = `${entry.id}__dup_${suffix}`;
    }
    seenIds.add(candidate);
    existingIds.add(candidate);
    return { ...entry, id: candidate };
  });
}

function normalizeNodeForSnapshot(node: Node): Node {
  // Strip ReactFlow-managed transient UI fields and runtime-only callbacks so selecting,
  // dragging, DOM measurement, or non-callable stored callbacks do not mark an unchanged
  // workflow dirty or leak into saves.
  const { selected: _selected, dragging: _dragging, measured: _measured, resizing: _resizing, ...rest } = node;
  if (!isPlainObjectEntry(rest.data)) {
    return rest as Node;
  }
  const hasRuntimeCallbacks = "onPublish" in rest.data || "onSchedule" in rest.data;
  const hasMediaFiles = rest.type === "media" && Array.isArray(rest.data.mediaFiles);
  if (!hasRuntimeCallbacks && !hasMediaFiles) {
    return rest as Node;
  }
  const { onPublish: _onPublish, onSchedule: _onSchedule, ...cleanData } = rest.data;
  if (hasMediaFiles) {
    cleanData.mediaFiles = deduplicateMediaFiles(rest.data.mediaFiles as Array<{ id: string }>);
  }
  return { ...rest, data: cleanData } as Node;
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

/** Filters out nodes whose IDs appear in `nodeIds`. */
export function filterDeletedNodes(nodes: readonly Node[], nodeIds: readonly string[]): Node[] {
  const deletedIdSet = new Set(nodeIds);
  return nodes.filter((node) => !deletedIdSet.has(node.id));
}

/** Filters out edges whose source or target belongs to `nodeIds` so no dangling edges remain. */
export function filterIncidentEdges(edges: readonly Edge[], nodeIds: readonly string[]): Edge[] {
  const deletedIdSet = new Set(nodeIds);
  return edges.filter((edge) => !deletedIdSet.has(edge.source) && !deletedIdSet.has(edge.target));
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

const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function isValidIsoDatetime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const match = ISO_DATETIME_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour < 0 || offsetHour > 23 || offsetMinute < 0 || offsetMinute > 59) return false;
  }
  // Use setUTCFullYear rather than Date.UTC so 4-digit years 0000-0099 are not mapped to 1900-1999.
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() + 1 !== month ||
    calendarDate.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isValidMediaFileEntry(entry: unknown): entry is { id: string } {
  if (!isPlainObjectEntry(entry)) return false;
  return (
    isNonEmptyString(entry.id) &&
    typeof entry.url === "string" &&
    (entry.type === "image" || entry.type === "video") &&
    isOptionalString(entry.name) &&
    (entry.width === undefined || isFiniteNumber(entry.width)) &&
    (entry.height === undefined || isFiniteNumber(entry.height))
  );
}

function isValidMediaFilesList(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every((entry) => isValidMediaFileEntry(entry));
}

type FieldValidator = (value: unknown) => boolean;

const isOptionalBoolean: FieldValidator = (value) => value === undefined || typeof value === "boolean";

const isOneOf =
  (allowed: readonly string[]): FieldValidator =>
  (value) =>
    value === undefined || (typeof value === "string" && allowed.includes(value));

const PLATFORM_SETTINGS_VALIDATORS: Readonly<Record<string, Readonly<Record<string, FieldValidator>>>> = {
  instagram: {
    postType: isOneOf(["feed", "reel", "story"]),
    location: isOptionalString,
    firstComment: isOptionalString,
    shareToFeed: isOptionalBoolean,
  },
  facebook: {
    postType: isOneOf(["feed", "reel", "story"]),
    audience: isOneOf(["public", "friends", "only_me"]),
    location: isOptionalString,
  },
  twitter: {
    replySettings: isOneOf(["everyone", "following", "mentioned"]),
    threadMode: isOptionalBoolean,
  },
  linkedin: {
    visibility: isOneOf(["public", "connections"]),
  },
  tiktok: {
    privacyLevel: isOneOf(["public", "friends", "private"]),
    allowComments: isOptionalBoolean,
    allowDuet: isOptionalBoolean,
    allowStitch: isOptionalBoolean,
  },
  youtube: {
    visibility: isOneOf(["public", "unlisted", "private"]),
    videoType: isOneOf(["standard", "shorts"]),
  },
  threads: {
    replyControl: isOneOf(["everyone", "following", "mentioned"]),
  },
};

function isValidPlatformSettings(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObjectEntry(value)) return false;
  return Object.entries(value).every(([platform, entry]) => {
    if (entry === undefined) return true;
    if (!isPlainObjectEntry(entry)) return false;
    const validators = PLATFORM_SETTINGS_VALIDATORS[platform];
    if (!validators) return true;
    return Object.entries(validators).every(([field, validate]) => validate(entry[field]));
  });
}

function isValidExecutionResults(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObjectEntry(value)) return false;
  return Object.values(value).every(
    (entry) =>
      isPlainObjectEntry(entry) &&
      typeof entry.success === "boolean" &&
      isOptionalString(entry.error),
  );
}

function isValidNodeDataForType(type: unknown, data: Record<string, unknown>): boolean {
  switch (type) {
    case "text_caption":
      return isOptionalString(data.caption) && isOptionalStringArray(data.hashtags);
    case "caption":
      return isOptionalString(data.caption) && isOptionalString(data.generatedImage);
    case "media":
      return isOptionalString(data.activeTab) && isValidMediaFilesList(data.mediaFiles);
    case "platform":
      return (
        isOptionalStringArray(data.selectedAccountIds) &&
        isOptionalStringArray(data.enabledPlatforms) &&
        (data.scheduledAt === undefined || isValidIsoDatetime(data.scheduledAt)) &&
        isValidPlatformSettings(data.settings) &&
        isValidExecutionResults(data.executionResults)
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
  if (!hasUniqueNodeIds(rawNodes) || !Array.isArray(rawNodes) || !Array.isArray(rawEdges)) {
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

/** Validates a persisted ReactFlow viewport, returning `undefined` when missing or invalid so `fitView` stays active. */
export function parseValidViewport(raw: unknown): Viewport | undefined {
  if (!isPlainObjectEntry(raw)) return undefined;
  const { x, y, zoom } = raw;
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(zoom) || zoom <= 0) {
    return undefined;
  }
  return { x, y, zoom };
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

export interface PlatformExecutionScope {
  platformNode: Node;
  textCaptionNode?: Node;
  captionNode?: Node;
  mediaNode?: Node;
  nodes: Node[];
  edges: Edge[];
}

function isValidCanvasGraphEdge(
  sourceType: string | undefined,
  targetType: string | undefined,
  edge: Edge,
): boolean {
  if (!sourceType || !targetType) {
    return false;
  }
  const sourceDef = getNodeTypeDefinition(sourceType);
  const targetDef = getNodeTypeDefinition(targetType);
  if (!sourceDef || !targetDef || sourceDef.outputs.length === 0 || targetDef.inputs.length === 0) {
    return false;
  }

  const candidateOutputs =
    edge.sourceHandle != null && edge.sourceHandle !== ""
      ? sourceDef.outputs.filter((port) => port.id === edge.sourceHandle)
      : sourceDef.outputs;
  const candidateInputs =
    edge.targetHandle != null && edge.targetHandle !== ""
      ? targetDef.inputs.filter((port) => port.id === edge.targetHandle)
      : targetDef.inputs;

  if (candidateOutputs.length === 0 || candidateInputs.length === 0) {
    return false;
  }

  return candidateOutputs.some((outPort) => {
    const allowedTargets = VALID_CONNECTIONS[outPort.id];
    if (!allowedTargets || allowedTargets.length === 0) {
      return false;
    }
    return candidateInputs.some((inPort) => allowedTargets.includes(inPort.id));
  });
}

function collectUpstreamContentNodeIds(
  platformNode: Node,
  nodeById: ReadonlyMap<string, Node>,
  validEdges: readonly Edge[],
): Set<string> {
  const upstreamIds = new Set<string>();
  const queue: string[] = [];

  for (const edge of validEdges) {
    if (edge.target !== platformNode.id) continue;
    const sourceNode = nodeById.get(edge.source);
    if (!sourceNode || sourceNode.type === "platform") continue;
    if (!isValidCanvasGraphEdge(sourceNode.type, platformNode.type, edge)) continue;
    if (!upstreamIds.has(sourceNode.id)) {
      upstreamIds.add(sourceNode.id);
      queue.push(sourceNode.id);
    }
  }

  for (let i = 0; i < queue.length; i += 1) {
    const currentId = queue[i];
    const currentNode = nodeById.get(currentId);
    if (!currentNode) continue;
    for (const edge of validEdges) {
      if (edge.target !== currentId) continue;
      const ancestor = nodeById.get(edge.source);
      // Never traverse across another platform branch or through undeclared ports.
      if (!ancestor || ancestor.type === "platform" || upstreamIds.has(ancestor.id)) continue;
      if (!isValidCanvasGraphEdge(ancestor.type, currentNode.type, edge)) continue;
      upstreamIds.add(ancestor.id);
      queue.push(ancestor.id);
    }
  }

  return upstreamIds;
}

/**
 * Resolves the target Platform node and its upstream content branch.
 * Falls back to canvas-wide non-platform nodes only when the original graph has a
 * single Platform node and zero valid edges (legacy unwired canvas).
 */
export function resolvePlatformExecutionScope(
  nodes: readonly Node[],
  edges: readonly Edge[],
  targetPlatformNodeId?: string,
): PlatformExecutionScope | null {
  const platformNodes = nodes.filter((node) => node.type === "platform");
  const platformNode = targetPlatformNodeId
    ? platformNodes.find((node) => node.id === targetPlatformNodeId)
    : platformNodes[0];
  if (!platformNode) {
    return null;
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const validEdges = edges.filter(
    (edge) => edge.source !== edge.target && nodeById.has(edge.source) && nodeById.has(edge.target),
  );
  const upstreamIds = collectUpstreamContentNodeIds(platformNode, nodeById, validEdges);

  const allowLegacyFallback =
    upstreamIds.size === 0 && platformNodes.length === 1 && validEdges.length === 0;
  const contentNodes = allowLegacyFallback
    ? nodes.filter((node) => node.type !== "platform")
    : nodes.filter((node) => upstreamIds.has(node.id) && node.type !== "platform");

  const scopedNodeIds = new Set<string>([...contentNodes.map((node) => node.id), platformNode.id]);
  const scopedNodes = nodes.filter((node) => scopedNodeIds.has(node.id));
  const scopedEdges = validEdges.filter(
    (edge) =>
      scopedNodeIds.has(edge.source) &&
      scopedNodeIds.has(edge.target) &&
      isValidCanvasGraphEdge(nodeById.get(edge.source)?.type, nodeById.get(edge.target)?.type, edge),
  );

  return {
    platformNode,
    textCaptionNode: contentNodes.find((node) => node.type === "text_caption"),
    captionNode: contentNodes.find((node) => node.type === "caption"),
    mediaNode: contentNodes.find((node) => node.type === "media"),
    nodes: scopedNodes,
    edges: scopedEdges,
  };
}
