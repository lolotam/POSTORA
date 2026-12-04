import type { Edge, Node } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import {
  createCanvasNodeId,
  deduplicateMediaFiles,
  hasUniqueNodeIds,
  parseValidViewport,
  resolvePlatformExecutionScope,
  serializeCanvasSnapshot,
  validateAndNormalizeLoadedGraph,
} from "@/lib/canvas/snapshot";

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

  it("strips non-callable stored onPublish and onSchedule fields from node data", () => {
    const clean = serializeCanvasSnapshot([makeNode({ type: "platform", data: { enabledPlatforms: ["instagram"] } })], [], "Flow");
    const withPersistedCallbacks = serializeCanvasSnapshot(
      [makeNode({ type: "platform", data: { enabledPlatforms: ["instagram"], onPublish: true, onSchedule: "bad" } })],
      [],
      "Flow",
    );

    expect(withPersistedCallbacks).toBe(clean);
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

  it("strips stored onPublish and onSchedule keys from loaded node data", () => {
    const result = validateAndNormalizeLoadedGraph(
      [
        makeNode({
          id: "n1",
          type: "platform",
          data: { enabledPlatforms: ["instagram"], onPublish: true, onSchedule: { bad: 1 } },
        }),
      ],
      [],
    );

    expect(result).not.toBeNull();
    expect(result?.nodes[0].data).toEqual({ enabledPlatforms: ["instagram"] });
    expect(result?.nodes[0].data).not.toHaveProperty("onPublish");
    expect(result?.nodes[0].data).not.toHaveProperty("onSchedule");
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
    { label: "node missing data (#578)", nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 } }], edges: [] },
    { label: "node null data (#578)", nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: null }], edges: [] },
    { label: "node array data (#578)", nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: [] }], edges: [] },
    { label: "text_caption non-array hashtags (#578)", nodes: [{ id: "n1", type: "text_caption", position: { x: 0, y: 0 }, data: { hashtags: "#bad" } }], edges: [] },
    { label: "caption non-string generatedImage (#578)", nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: { generatedImage: 123 } }], edges: [] },
    { label: "media non-array mediaFiles (#578)", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: "bad" } }], edges: [] },
    { label: "media invalid mediaFiles entry (#578)", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [null] } }], edges: [] },
    { label: "media entry missing id", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [{ url: "https://example.com/a.png", type: "image" }] } }], edges: [] },
    { label: "media entry empty id", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [{ id: "", url: "https://example.com/a.png", type: "image" }] } }], edges: [] },
    { label: "media entry non-finite width", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [{ id: "m1", url: "https://example.com/a.png", type: "image", width: "100" }] } }], edges: [] },
    { label: "media entry non-finite height", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [{ id: "m1", url: "https://example.com/a.png", type: "image", height: Number.NaN }] } }], edges: [] },
    { label: "media entry unsupported type (F4)", nodes: [{ id: "n1", type: "media", position: { x: 0, y: 0 }, data: { mediaFiles: [{ id: "m1", url: "https://example.com/a.png", type: "bogus" }] } }], edges: [] },
    { label: "platform non-array selectedAccountIds (#578)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { selectedAccountIds: "acc-1" } }], edges: [] },
    { label: "platform invalid scheduledAt (#578)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "not-a-date" } }], edges: [] },
    { label: "platform date-only scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-12-01" } }], edges: [] },
    { label: "platform rolled calendar date scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-02-30T10:00:00.000Z" } }], edges: [] },
    { label: "platform rolled calendar date with offset scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-02-30T10:00:00+02:00" } }], edges: [] },
    { label: "platform non-leap Feb 29 scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-02-29T10:00:00.000Z" } }], edges: [] },
    { label: "platform non-leap pre-0100 Feb 29 scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "0001-02-29T10:00:00.000Z" } }], edges: [] },
    { label: "platform out-of-range hour scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-12-01T24:00:00Z" } }], edges: [] },
    { label: "platform out-of-range offset scheduledAt", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { scheduledAt: "2026-12-01T10:00:00+24:00" } }], edges: [] },
    { label: "platform non-object settings (#578)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: "bad" } }], edges: [] },
    { label: "platform invalid shareToFeed boolean (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: { instagram: { shareToFeed: "yes" } } } }], edges: [] },
    { label: "platform invalid postType enum (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: { instagram: { postType: "bogus" } } } }], edges: [] },
    { label: "platform invalid tiktok allowComments (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: { tiktok: { allowComments: 1 } } } }], edges: [] },
    { label: "platform invalid twitter threadMode (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: { twitter: { threadMode: "true" } } } }], edges: [] },
    { label: "platform invalid youtube videoType (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { settings: { youtube: { videoType: "reel" } } } }], edges: [] },
    { label: "platform invalid executionResults string (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { executionResults: "bad" } }], edges: [] },
    { label: "platform invalid executionResults null entry (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { executionResults: { "acc-1": null } } }], edges: [] },
    { label: "platform invalid executionResults string success (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { executionResults: { "acc-1": { success: "false" } } } }], edges: [] },
    { label: "platform invalid executionResults missing success (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { executionResults: { "acc-1": { error: "oops" } } } }], edges: [] },
    { label: "platform invalid executionResults non-string error (#599)", nodes: [{ id: "n1", type: "platform", position: { x: 0, y: 0 }, data: { executionResults: { "acc-1": { success: false, error: 123 } } } }], edges: [] },
    { label: "duplicate node ids (#578)", nodes: [makeNode({ id: "dup" }), makeNode({ id: "dup", position: { x: 50, y: 50 } })], edges: [] },
    {
      label: "duplicate edge ids (#578)",
      nodes: [makeNode({ id: "n1" }), makeNode({ id: "n2" })],
      edges: [makeEdge({ id: "dup-e", source: "n1", target: "n2" }), makeEdge({ id: "dup-e", source: "n2", target: "n1" })],
    },
  ])("rejects invalid graph structure ($label) (r4782966580)", ({ nodes, edges }) => {
    expect(validateAndNormalizeLoadedGraph(nodes, edges)).toBeNull();
  });

  it("accepts valid node-type-specific data payloads (#578)", () => {
    const result = validateAndNormalizeLoadedGraph(
      [
        { id: "n1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Hello", hashtags: ["#postora"] } },
        { id: "n2", type: "caption", position: { x: 10, y: 20 }, data: { caption: "Prompt", generatedImage: "https://example.com/a.png" } },
        { id: "n3", type: "media", position: { x: 20, y: 30 }, data: { mediaFiles: [{ id: "m1", url: "https://example.com/a.png", type: "image", name: "a.png" }] } },
        {
          id: "n4",
          type: "platform",
          position: { x: 30, y: 40 },
          data: {
            selectedAccountIds: ["acc-1"],
            enabledPlatforms: ["instagram"],
            scheduledAt: "2026-12-01T10:00:00.000Z",
            settings: { instagram: { postType: "feed" } },
          },
        },
      ],
      [makeEdge({ id: "e1", source: "n1", target: "n4" })],
    );
    expect(result).not.toBeNull();
    expect(result?.nodes).toHaveLength(4);
  });

  it("deduplicates repeated mediaFiles IDs on load without colliding with existing IDs (ezPd)", () => {
    const result = validateAndNormalizeLoadedGraph(
      [
        {
          id: "m-node",
          type: "media",
          position: { x: 0, y: 0 },
          data: {
            mediaFiles: [
              { id: "m1", url: "https://example.com/a.png", type: "image" },
              { id: "m1", url: "https://example.com/b.png", type: "image" },
              { id: "m1__dup_1", url: "https://example.com/c.png", type: "image" },
            ],
          },
        },
      ],
      [],
    );

    expect(result).not.toBeNull();
    const files = result?.nodes[0].data.mediaFiles as Array<{ id: string; url: string }>;
    expect(files.map((file) => file.id)).toEqual(["m1", "m1__dup_2", "m1__dup_1"]);
    expect(new Set(files.map((file) => file.id)).size).toBe(3);
    expect(deduplicateMediaFiles([{ id: "a" }, { id: "a" }]).map((file) => file.id)).toEqual(["a", "a__dup_1"]);
  });

  it.each([
    "2026-12-01T00:30:00+02:00",
    "2026-12-01T23:30-05:00",
    "2024-02-29T00:15:00+02:00",
    "0050-05-01T10:00:00Z",
    "0004-02-29T12:00:00Z",
  ])("accepts valid ISO datetime %s including UTC day boundaries and pre-0100 years (ezP1, #599)", (scheduledAt) => {
    const result = validateAndNormalizeLoadedGraph(
      [
        {
          id: "p1",
          type: "platform",
          position: { x: 0, y: 0 },
          data: { scheduledAt },
        },
      ],
      [],
    );
    expect(result).not.toBeNull();
  });

  it("accepts valid platform executionResults entries with boolean success (#599)", () => {
    const result = validateAndNormalizeLoadedGraph(
      [
        {
          id: "p1",
          type: "platform",
          position: { x: 0, y: 0 },
          data: {
            executionResults: {
              "acc-1": { success: true },
              "acc-2": { success: false, error: "Rate limited" },
            },
          },
        },
      ],
      [],
    );
    expect(result).not.toBeNull();
  });
});

describe("parseValidViewport (fjvK, fjvi)", () => {
  it.each([
    { label: "null", raw: null, expected: undefined },
    { label: "undefined", raw: undefined, expected: undefined },
    { label: "empty object", raw: {}, expected: undefined },
    { label: "zero zoom", raw: { x: 0, y: 0, zoom: 0 }, expected: undefined },
    { label: "negative zoom", raw: { x: 0, y: 0, zoom: -1 }, expected: undefined },
    { label: "non-finite x", raw: { x: Number.NaN, y: 0, zoom: 1 }, expected: undefined },
    { label: "array", raw: [0, 0, 1], expected: undefined },
    { label: "valid viewport", raw: { x: 140, y: -60, zoom: 1.5 }, expected: { x: 140, y: -60, zoom: 1.5 } },
  ])("parses $label", ({ raw, expected }) => {
    expect(parseValidViewport(raw)).toEqual(expected);
  });
});

describe("createCanvasNodeId and hasUniqueNodeIds (gb9n)", () => {
  it("generates unique node IDs within the same millisecond with or without crypto.randomUUID", () => {
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const idA = createCanvasNodeId("media");
      const idB = createCanvasNodeId("media");
      expect(idA.startsWith("media-")).toBe(true);
      expect(idB.startsWith("media-")).toBe(true);
      expect(idA).not.toBe(idB);

      vi.stubGlobal("crypto", {});
      const fallbackA = createCanvasNodeId("caption");
      const fallbackB = createCanvasNodeId("caption");
      expect(fallbackA.startsWith("caption-")).toBe(true);
      expect(fallbackB.startsWith("caption-")).toBe(true);
      expect(fallbackA).not.toBe(fallbackB);
    } finally {
      vi.unstubAllGlobals();
      dateNowSpy.mockRestore();
    }
  });

  it.each([
    { label: "empty array", nodes: [], expected: true },
    { label: "unique nodes", nodes: [makeNode({ id: "n1" }), makeNode({ id: "n2" })], expected: true },
    { label: "duplicate node IDs", nodes: [makeNode({ id: "dup" }), makeNode({ id: "dup" })], expected: false },
    { label: "empty node ID", nodes: [makeNode({ id: "" })], expected: false },
    { label: "null node entry", nodes: [null], expected: false },
    { label: "non-array input", nodes: "bad", expected: false },
  ])("validates node ID uniqueness for $label", ({ nodes, expected }) => {
    expect(hasUniqueNodeIds(nodes)).toBe(expected);
  });
});

describe("resolvePlatformExecutionScope (mRf6)", () => {
  it("scopes execution to only upstream nodes of the targeted platform branch", () => {
    const tc1 = makeNode({ id: "tc1", type: "text_caption", data: { caption: "Branch 1" } });
    const m1 = makeNode({ id: "m1", type: "media", data: { mediaFiles: [{ id: "1", url: "https://example.com/1.png", type: "image" }] } });
    const p1 = makeNode({ id: "p1", type: "platform", data: { enabledPlatforms: ["facebook"] } });
    const tc2 = makeNode({ id: "tc2", type: "text_caption", data: { caption: "Branch 2" } });
    const m2 = makeNode({ id: "m2", type: "media", data: { mediaFiles: [{ id: "2", url: "https://example.com/2.png", type: "image" }] } });
    const p2 = makeNode({ id: "p2", type: "platform", data: { enabledPlatforms: ["instagram"] } });
    const edges = [
      makeEdge({ id: "e1", source: "tc1", target: "p1", sourceHandle: "caption", targetHandle: "caption" }),
      makeEdge({ id: "e2", source: "m1", target: "p1", sourceHandle: "media", targetHandle: "media" }),
      makeEdge({ id: "e3", source: "tc2", target: "p2", sourceHandle: "caption", targetHandle: "caption" }),
      makeEdge({ id: "e4", source: "m2", target: "p2", sourceHandle: "media", targetHandle: "media" }),
    ];

    const scope = resolvePlatformExecutionScope([tc1, m1, p1, tc2, m2, p2], edges, "p2");
    expect(scope?.platformNode.id).toBe("p2");
    expect(scope?.textCaptionNode?.id).toBe("tc2");
    expect(scope?.mediaNode?.id).toBe("m2");
    expect(scope?.nodes.map((n) => n.id)).toEqual(["tc2", "m2", "p2"]);
    expect(scope?.edges.map((e) => e.id)).toEqual(["e3", "e4"]);
  });

  it("does not inherit media from another branch on a text-only branch or unconnected platform", () => {
    const tc1 = makeNode({ id: "tc1", type: "text_caption", data: { caption: "Branch 1" } });
    const m1 = makeNode({ id: "m1", type: "media", data: { mediaFiles: [{ id: "1", url: "https://example.com/1.png", type: "image" }] } });
    const p1 = makeNode({ id: "p1", type: "platform", data: { enabledPlatforms: ["facebook"] } });
    const tc2 = makeNode({ id: "tc2", type: "text_caption", data: { caption: "Text only" } });
    const p2 = makeNode({ id: "p2", type: "platform", data: { enabledPlatforms: ["instagram"] } });
    const p3 = makeNode({ id: "p3", type: "platform", data: { enabledPlatforms: ["twitter"] } });
    const edges = [
      makeEdge({ id: "e1", source: "tc1", target: "p1", sourceHandle: "caption", targetHandle: "caption" }),
      makeEdge({ id: "e2", source: "m1", target: "p1", sourceHandle: "media", targetHandle: "media" }),
      makeEdge({ id: "e3", source: "tc2", target: "p2", sourceHandle: "caption", targetHandle: "caption" }),
      // Cross-platform edge and mismatched handle must never leak tc1/m1 into p3
      makeEdge({ id: "e4", source: "p1", target: "p3" }),
      makeEdge({ id: "e5", source: "tc1", target: "p3", sourceHandle: "caption", targetHandle: "media" }),
    ];

    const textOnlyScope = resolvePlatformExecutionScope([tc1, m1, p1, tc2, p2, p3], edges, "p2");
    expect(textOnlyScope?.textCaptionNode?.id).toBe("tc2");
    expect(textOnlyScope?.mediaNode).toBeUndefined();
    expect(textOnlyScope?.nodes.map((n) => n.id)).toEqual(["tc2", "p2"]);

    const unconnectedScope = resolvePlatformExecutionScope([tc1, m1, p1, tc2, p2, p3], edges, "p3");
    expect(unconnectedScope?.textCaptionNode).toBeUndefined();
    expect(unconnectedScope?.mediaNode).toBeUndefined();
    expect(unconnectedScope?.nodes.map((n) => n.id)).toEqual(["p3"]);
  });

  it("preserves legacy array-order fallback only on single-platform zero-edge graphs", () => {
    const tc1 = makeNode({ id: "tc1", type: "text_caption", data: { caption: "Legacy" } });
    const m1 = makeNode({ id: "m1", type: "media", data: { mediaFiles: [{ id: "1", url: "https://example.com/1.png", type: "image" }] } });
    const p1 = makeNode({ id: "p1", type: "platform", data: { enabledPlatforms: ["facebook"] } });

    const legacyScope = resolvePlatformExecutionScope([tc1, m1, p1], []);
    expect(legacyScope?.textCaptionNode?.id).toBe("tc1");
    expect(legacyScope?.mediaNode?.id).toBe("m1");
    expect(legacyScope?.nodes.map((n) => n.id)).toEqual(["tc1", "m1", "p1"]);

    const invalidEdgeScope = resolvePlatformExecutionScope(
      [tc1, m1, p1],
      [makeEdge({ id: "e-bad", source: "tc1", target: "p1", sourceHandle: "caption", targetHandle: "media" })],
    );
    expect(invalidEdgeScope?.textCaptionNode).toBeUndefined();
    expect(invalidEdgeScope?.mediaNode).toBeUndefined();
  });

  it("ignores bogus loaded edges targeting portless content nodes so another branch cannot leak (qf7N)", () => {
    const tc1 = makeNode({ id: "tc1", type: "text_caption", data: { caption: "Branch 1" } });
    const m1 = makeNode({ id: "m1", type: "media", data: { mediaFiles: [{ id: "1", url: "https://example.com/1.png", type: "image" }] } });
    const c1 = makeNode({ id: "c1", type: "caption", data: { caption: "Prompt 1", generatedImage: "https://example.com/gen.png" } });
    const p1 = makeNode({ id: "p1", type: "platform", data: { enabledPlatforms: ["facebook"] } });
    const tc2 = makeNode({ id: "tc2", type: "text_caption", data: { caption: "Branch 2" } });
    const p2 = makeNode({ id: "p2", type: "platform", data: { enabledPlatforms: ["instagram"] } });
    const edges = [
      makeEdge({ id: "e1", source: "tc1", target: "p1", sourceHandle: "caption", targetHandle: "caption" }),
      makeEdge({ id: "e2", source: "m1", target: "p1", sourceHandle: "media", targetHandle: "media" }),
      makeEdge({ id: "e3", source: "tc2", target: "p2", sourceHandle: "caption", targetHandle: "caption" }),
      // Bogus loaded edges targeting portless content nodes (text_caption / caption / media have inputs: [])
      makeEdge({ id: "e-bogus-media-to-tc", source: "m1", target: "tc2", sourceHandle: "media", targetHandle: "caption" }),
      makeEdge({ id: "e-bogus-cap-to-tc", source: "c1", target: "tc2", sourceHandle: "image-out", targetHandle: "caption" }),
      makeEdge({ id: "e-bogus-tc-to-media", source: "tc1", target: "m1", sourceHandle: "caption", targetHandle: "media" }),
    ];

    const scope = resolvePlatformExecutionScope([tc1, m1, c1, p1, tc2, p2], edges, "p2");
    expect(scope?.platformNode.id).toBe("p2");
    expect(scope?.textCaptionNode?.id).toBe("tc2");
    expect(scope?.mediaNode).toBeUndefined();
    expect(scope?.captionNode).toBeUndefined();
    expect(scope?.nodes.map((n) => n.id)).toEqual(["tc2", "p2"]);
    expect(scope?.edges.map((e) => e.id)).toEqual(["e3"]);
  });
});
