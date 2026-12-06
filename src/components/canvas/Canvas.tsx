import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { Type, Image as ImageIcon, Share2, Sparkles } from "lucide-react";
import {
  ReactFlow,
  MiniMap,
  Controls,
  Background,
  BackgroundVariant,
  useNodesState,
  useEdgesState,
  addEdge,
  Connection,
  Node,
  Edge,
  useReactFlow,
  ReactFlowProvider,
  Panel,
  ConnectionLineType,
  MarkerType,
  type EdgeChange,
  type NodeChange,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import { NodeLibrary } from "./NodeLibrary";
import { CanvasToolbar } from "./CanvasToolbar";
import { CaptionNode } from "./nodes/CaptionNode";
import { MediaNode } from "./nodes/MediaNode";
import { PlatformNode } from "./nodes/PlatformNode";
import { TextCaptionNode } from "./nodes/TextCaptionNode";
import DeletableEdge from "./edges/DeletableEdge";
import { DeleteNodeDialog } from "./DeleteNodeDialog";
import { WorkflowListDrawer } from "./WorkflowListDrawer";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { getNodeTypeDefinition, VALID_CONNECTIONS } from "@/lib/canvas/nodeTypes";
import {
  EMPTY_CANVAS_SNAPSHOT,
  createCanvasNodeId,
  filterDeletedNodes,
  filterIncidentEdges,
  parseValidViewport,
  resolvePlatformExecutionScope,
  serializeCanvasSnapshot,
  stripTransientEdgesState,
  stripTransientNodesState,
} from "@/lib/canvas/snapshot";
import { getAutosaveDelayMs } from "@/lib/canvas/autosavePolicy";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useCanvasWorkflow } from "@/hooks/useCanvasWorkflow";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useSearchParams } from "react-router-dom";
import { useDebouncedCallback } from "@/hooks/shared";
import { Icon3D } from "@/components/fx/Icon3D";
import { Reveal } from "@/components/fx/Reveal";
import { UnsavedChangesDialog } from "@/components/ui/UnsavedChangesDialog";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import {
  normalizeGuardPathname,
  parseShellDestination,
  useRegisterShellNavigationGuard,
} from "@/components/layout/shellChromeHooks";

// Custom node types mapping
const nodeTypes = { 
  caption: CaptionNode,
  media: MediaNode,
  platform: PlatformNode,
  text_caption: TextCaptionNode,
};

// Custom edge types mapping
const edgeTypes = {
  deletable: DeletableEdge,
};

// Edge options using CSS variable fallback
const EDGE_COLOR = 'hsl(250 85% 60%)';
const defaultEdgeOptions = {
  type: 'deletable',
  animated: true,
  style: { 
    strokeWidth: 2,
    stroke: EDGE_COLOR,
  },
  markerEnd: {
    type: MarkerType.ArrowClosed,
    width: 14,
    height: 14,
    color: EDGE_COLOR,
  },
};

interface CanvasHistoryEntry {
  nodes: Node[];
  edges: Edge[];
  workflowId?: string | null;
  workflowName?: string;
  baselineSnapshot?: string;
  viewport?: Viewport;
  hasExplicitViewport?: boolean;
  isClearedBlank?: boolean;
  draftSessionEpoch?: number;
  // The scope of the unsaved draft the entry describes. Every unsaved draft has
  // its own scope, so the retry identity of a draft survives a Clear and an
  // Undo instead of being moved to another draft.
  unsavedDraftScope?: string;
}

function getWorkflowBaselineKey(userId: string | undefined, workflowId: string): string {
  return `${userId ?? ""}\0${workflowId}`;
}

function backfillDraftHistoryWorkflowId(
  prevHistory: readonly CanvasHistoryEntry[],
  originDraftEpoch: number,
  savedId: string,
): CanvasHistoryEntry[] {
  let changed = false;
  const updated = prevHistory.map((entry) => {
    if (entry.isClearedBlank || entry.draftSessionEpoch !== originDraftEpoch) {
      return entry;
    }
    if (entry.workflowId === savedId) return entry;
    if (entry.workflowId !== undefined && entry.workflowId !== null) return entry;
    changed = true;
    return { ...entry, workflowId: savedId, unsavedDraftScope: undefined };
  });
  return changed ? updated : (prevHistory as CanvasHistoryEntry[]);
}

function resolveSavedDraftHistory({
  history,
  savedId,
  savedSnapshot,
  originDraftEpoch,
  savedOriginEntry,
  isBlankSave,
}: {
  history: readonly CanvasHistoryEntry[];
  savedId: string;
  savedSnapshot: string;
  originDraftEpoch: number;
  savedOriginEntry: CanvasHistoryEntry | undefined;
  isBlankSave: boolean;
}): { history: CanvasHistoryEntry[]; boundBlankEntries: CanvasHistoryEntry[] } {
  if (!isBlankSave) {
    return {
      history: backfillDraftHistoryWorkflowId(history, originDraftEpoch, savedId),
      boundBlankEntries: [],
    };
  }
  if (!savedOriginEntry) {
    return { history: history as CanvasHistoryEntry[], boundBlankEntries: [] };
  }

  const boundBlankEntries: CanvasHistoryEntry[] = [];
  const updated = history.map((entry) => {
    if (entry !== savedOriginEntry || !isUnsavedBlankHistoryEntry(entry)) {
      return entry;
    }

    const { isClearedBlank: _cleared, unsavedDraftScope: _unsavedDraftScope, ...rest } = entry;
    const boundEntry: CanvasHistoryEntry = {
      ...rest,
      workflowId: savedId,
      baselineSnapshot: savedSnapshot,
      draftSessionEpoch: originDraftEpoch,
    };
    boundBlankEntries.push(boundEntry);
    return boundEntry;
  });

  return {
    history: boundBlankEntries.length > 0 ? updated : (history as CanvasHistoryEntry[]),
    boundBlankEntries,
  };
}

function isUnsavedBlankHistoryEntry(
  entry: Pick<CanvasHistoryEntry, "workflowId" | "nodes" | "edges">,
): boolean {
  return entry.workflowId === null && entry.nodes.length === 0 && entry.edges.length === 0;
}

// A blank save whose history tip describes an older state has no entry to bind
// to, so the live blank state becomes its own entry and the resolved draft can
// bind to it by reference identity.
function captureBlankOriginHistoryEntry(capture: {
  history: readonly CanvasHistoryEntry[];
  historyIndex: number;
  liveEntry: CanvasHistoryEntry;
  nodes: Node[];
  edges: Edge[];
  workflowName: string;
  baselineSnapshot: string;
  draftSessionEpoch: number;
  unsavedDraftScope: string;
}): { history: CanvasHistoryEntry[]; entry: CanvasHistoryEntry; nextIndex: number } {
  const blankOriginEntry: CanvasHistoryEntry = {
    ...capture.liveEntry,
    nodes: capture.nodes,
    edges: capture.edges,
    workflowId: null,
    workflowName: capture.workflowName,
    baselineSnapshot: capture.baselineSnapshot,
    isClearedBlank: true,
    draftSessionEpoch: capture.draftSessionEpoch,
    unsavedDraftScope: capture.unsavedDraftScope,
  };
  const { history, historyIndex } = capture;

  // End of history: the live blank state is appended as a new tip entry.
  if (historyIndex >= history.length - 1) {
    return {
      history: [...history.slice(0, historyIndex + 1), blankOriginEntry],
      entry: blankOriginEntry,
      nextIndex: historyIndex + 1,
    };
  }

  // A redo branch exists. When the current entry is the unsaved blank state the
  // save belongs to, it is replaced in place so the redo branch survives and the
  // resolved draft still binds to the entry by reference identity.
  const indexedEntry = history[historyIndex];
  if (indexedEntry && isUnsavedBlankHistoryEntry(indexedEntry)) {
    return {
      history: [
        ...history.slice(0, historyIndex),
        blankOriginEntry,
        ...history.slice(historyIndex + 1),
      ],
      entry: blankOriginEntry,
      nextIndex: historyIndex,
    };
  }

  // The current entry describes different content, so it and the redo branch are
  // kept and the live blank state is inserted right after the current entry.
  return {
    history: [
      ...history.slice(0, historyIndex + 1),
      blankOriginEntry,
      ...history.slice(historyIndex + 1),
    ],
    entry: blankOriginEntry,
    nextIndex: historyIndex + 1,
  };
}

function mergeBlankBoundaryMarker(
  tipEntry: CanvasHistoryEntry,
  liveEntry: CanvasHistoryEntry,
): CanvasHistoryEntry {
  if (
    (liveEntry.isClearedBlank || isUnsavedBlankHistoryEntry(liveEntry)) &&
    !tipEntry.isClearedBlank
  ) {
    return { ...tipEntry, isClearedBlank: true };
  }
  return tipEntry;
}

function areHistoryEntriesEquivalent(a: CanvasHistoryEntry, b: CanvasHistoryEntry): boolean {
  if (a.workflowId !== b.workflowId) return false;
  return (
    serializeCanvasSnapshot(a.nodes, a.edges, a.workflowName ?? "") ===
    serializeCanvasSnapshot(b.nodes, b.edges, b.workflowName ?? "")
  );
}

function CanvasInner() {
  const reactFlowWrapper = useRef<HTMLDivElement>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [workflowName, setWorkflowName] = useState("Untitled Workflow");
  const { user } = useAuth();
  const { toast } = useToast();
  const { getViewport, fitView, zoomIn, zoomOut, setViewport } = useReactFlow();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showWorkflowList, setShowWorkflowList] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [baselineSnapshot, setBaselineSnapshot] = useState(EMPTY_CANVAS_SNAPSHOT);
  const baselineSnapshotRef = useRef(EMPTY_CANVAS_SNAPSHOT);
  const savedBaselinesByWorkflowIdRef = useRef<Map<string, string>>(new Map());
  const userIdRef = useRef(user?.id);
  useEffect(() => {
    userIdRef.current = user?.id;
  }, [user?.id]);
  const updateBaselineSnapshot = useCallback((nextBaseline: string) => {
    baselineSnapshotRef.current = nextBaseline;
    setBaselineSnapshot(nextBaseline);
  }, []);
  // Skip expensive JSON serialization during 60fps node drags.
  const isDraggingNode = nodes.some((node) => node.dragging);
  const isDraggingNodeRef = useRef(isDraggingNode);
  useEffect(() => {
    isDraggingNodeRef.current = isDraggingNode;
  }, [isDraggingNode]);
  const lastSnapshotRef = useRef(EMPTY_CANVAS_SNAPSHOT);
  const getLiveSnapshot = useCallback(
    () =>
      isDraggingNodeRef.current
        ? lastSnapshotRef.current
        : serializeCanvasSnapshot(nodesRef.current, edgesRef.current, workflowNameRef.current),
    [],
  );
  const currentSnapshot = useMemo(() => {
    if (isDraggingNode) {
      return lastSnapshotRef.current;
    }
    return serializeCanvasSnapshot(nodes, edges, workflowName);
  }, [isDraggingNode, nodes, edges, workflowName]);
  useEffect(() => {
    lastSnapshotRef.current = currentSnapshot;
  }, [currentSnapshot]);
  const hasUnsavedChanges = isDraggingNode || currentSnapshot !== baselineSnapshot;
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  useEffect(() => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges]);
  // Keep active canvas session identity separate from load ordering so a failed load never
  // invalidates an in-flight save of the currently open workflow.
  const canvasSessionRef = useRef(0);
  const draftEpochAllocatorRef = useRef(1);
  const draftSessionEpochRef = useRef(1);
  const loadRequestRef = useRef(0);
  const {
    guard: guardNavigation,
    forceGuard: forceGuardNavigation,
    pending: pendingDiscard,
    confirmDiscard,
    cancel: cancelDiscard,
  } = useUnsavedChangesGuard(hasUnsavedChanges);
  const guardNavigationRef = useRef(guardNavigation);
  const forceGuardNavigationRef = useRef(forceGuardNavigation);
  useEffect(() => {
    guardNavigationRef.current = guardNavigation;
    forceGuardNavigationRef.current = forceGuardNavigation;
  }, [guardNavigation, forceGuardNavigation]);
  const pendingDiscardRef = useRef(pendingDiscard);
  useEffect(() => {
    pendingDiscardRef.current = pendingDiscard;
  }, [pendingDiscard]);
  const pendingDiscardKindRef = useRef<"navigate" | "new" | "load">("navigate");
  // undefined = non-URL guard; string = URL ?id= load target; null = URL ?id= removal reset target.
  const pendingUrlLoadTargetRef = useRef<string | null | undefined>(undefined);
  const activeUrlLoadIdRef = useRef<string | null>(null);
  const attemptedUrlWorkflowIdRef = useRef<string | null>(null);
  const prevUrlWorkflowIdRef = useRef<string | null | undefined>(undefined);
  const clearingUrlIdRef = useRef(false);
  const urlWorkflowId = searchParams.get("id");
  const urlWorkflowIdRef = useRef<string | null>(urlWorkflowId);
  useEffect(() => {
    urlWorkflowIdRef.current = urlWorkflowId;
  }, [urlWorkflowId]);
  const isMountedRef = useRef(true);
  const wasUnmountedRef = useRef(false);
  const handleShellNavigationGuard = useCallback(
    (proceed: () => void, destination?: string) => {
      const parsed = parseShellDestination(destination);
      if (parsed && normalizeGuardPathname(parsed.pathname) === "/canvas") {
        return false;
      }
      pendingDiscardKindRef.current = "navigate";
      pendingUrlLoadTargetRef.current = undefined;
      pendingDiscardRef.current = hasUnsavedChangesRef.current;
      guardNavigation(proceed);
      return true;
    },
    [guardNavigation],
  );
  useRegisterShellNavigationGuard(hasUnsavedChanges, handleShellNavigationGuard);
  
  const {
    isSaving,
    isLoading,
    isExecuting,
    currentWorkflowId,
    saveWorkflow,
    getLastSaveFailure,
    loadWorkflow,
    commitLoadedWorkflowId,
    invalidateSaveSession,
    cancelPendingLoad,
    executeWorkflow,
    createNewWorkflow,
    getUnsavedDraftScope,
    restoreUnsavedDraftScope,
    setCurrentWorkflowId,
  } = useCanvasWorkflow();

  const [graphRenderKey, setGraphRenderKey] = useState(0);
  const [hasExplicitViewport, setHasExplicitViewport] = useState(false);
  const hasExplicitViewportRef = useRef(false);
  const updateHasExplicitViewport = useCallback((next: boolean) => {
    hasExplicitViewportRef.current = next;
    setHasExplicitViewport(next);
  }, []);
  const pendingViewportRef = useRef<Viewport | null>(null);

  const [isSavePending, setIsSavePending] = useState(false);
  const [isLoadPending, setIsLoadPending] = useState(false);
  const [isHistoryLoadPending, setIsHistoryLoadPending] = useState(false);
  const [savingWorkflowId, setSavingWorkflowId] = useState<string | null>(null);
  const [autoSaveFailureCount, setAutoSaveFailureCount] = useState(0);
  const [autoSaveStopped, setAutoSaveStopped] = useState(false);
  // Bumped on failed load so the autosave effect re-arms even if true->false load state batches.
  const [failedLoadNonce, setFailedLoadNonce] = useState(0);
  const saveInFlight = isSaving || isSavePending;
  const loadInFlight = isLoading || isLoadPending;
  const saveInFlightRef = useRef(saveInFlight);
  const loadInFlightRef = useRef(loadInFlight);
  const historyLoadPendingRef = useRef(isHistoryLoadPending);
  const savingWorkflowIdRef = useRef<string | null>(savingWorkflowId);
  const currentWorkflowIdRef = useRef(currentWorkflowId);
  useEffect(() => {
    saveInFlightRef.current = saveInFlight;
  }, [saveInFlight]);
  useEffect(() => {
    loadInFlightRef.current = loadInFlight;
  }, [loadInFlight]);
  useEffect(() => {
    historyLoadPendingRef.current = isHistoryLoadPending;
  }, [isHistoryLoadPending]);
  useEffect(() => {
    currentWorkflowIdRef.current = currentWorkflowId;
  }, [currentWorkflowId]);

  useEffect(() => {
    isMountedRef.current = true;
    if (wasUnmountedRef.current) {
      wasUnmountedRef.current = false;
      setIsLoadPending(false);
      setIsHistoryLoadPending(false);
    }
    return () => {
      isMountedRef.current = false;
      wasUnmountedRef.current = true;
      loadRequestRef.current += 1;
      // If unmount (including React StrictMode's simulated unmount) cancels an unfinished
      // URL ?id= load, allow the remount to restart it instead of sticking as attempted.
      if (activeUrlLoadIdRef.current !== null || pendingUrlLoadTargetRef.current !== undefined) {
        attemptedUrlWorkflowIdRef.current = null;
        prevUrlWorkflowIdRef.current = undefined;
      }
      activeUrlLoadIdRef.current = null;
      loadInFlightRef.current = false;
      historyLoadPendingRef.current = false;
      pendingUrlLoadTargetRef.current = undefined;
      cancelPendingLoad();
    };
  }, [cancelPendingLoad]);

  const lastEditSnapshotRef = useRef(currentSnapshot);
  useEffect(() => {
    if (currentSnapshot === lastEditSnapshotRef.current) return;
    lastEditSnapshotRef.current = currentSnapshot;
    setAutoSaveFailureCount(0);
    setAutoSaveStopped(false);
  }, [currentSnapshot]);

  // Refs to always access current nodes/edges/name (avoids stale closures)
  const nodesRef = useRef<Node[]>(nodes);
  const edgesRef = useRef<Edge[]>(edges);
  const workflowNameRef = useRef(workflowName);
  useEffect(() => { nodesRef.current = nodes; }, [nodes]);
  useEffect(() => { edgesRef.current = edges; }, [edges]);
  useEffect(() => { workflowNameRef.current = workflowName; }, [workflowName]);

  const [history, setHistory] = useState<CanvasHistoryEntry[]>([]);
  const historyRef = useRef<CanvasHistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyIndexRef = useRef(-1);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);
  useEffect(() => {
    historyIndexRef.current = historyIndex;
  }, [historyIndex]);
  const clearHistory = useCallback(() => {
    historyRef.current = [];
    historyIndexRef.current = -1;
    setHistory([]);
    setHistoryIndex(-1);
  }, []);
  const captureLiveHistoryEntry = useCallback((): CanvasHistoryEntry => {
    const currentViewport = parseValidViewport(pendingViewportRef.current ?? getViewport());
    const liveWorkflowId = currentWorkflowIdRef.current;
    const entry: CanvasHistoryEntry = {
      nodes: [...nodesRef.current],
      edges: [...edgesRef.current],
      workflowId: liveWorkflowId,
      workflowName: workflowNameRef.current,
      baselineSnapshot: baselineSnapshotRef.current,
      hasExplicitViewport: Boolean(currentViewport) || hasExplicitViewportRef.current,
      ...(currentViewport ? { viewport: currentViewport } : {}),
      draftSessionEpoch: draftSessionEpochRef.current,
      // An unsaved draft carries its own scope, so the retry identity of the
      // draft stays with the draft when the history is walked back and forth.
      ...(liveWorkflowId === null ? { unsavedDraftScope: getUnsavedDraftScope() } : {}),
    };
    if (isUnsavedBlankHistoryEntry(entry)) {
      entry.isClearedBlank = true;
    }
    return entry;
  }, [getViewport, getUnsavedDraftScope]);
  const runningRef = useRef(false);
  
  // Delete confirmation dialog state
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[]>([]);
  const resetDeleteConfirmation = useCallback(() => {
    setShowDeleteDialog(false);
    setPendingDeleteIds([]);
  }, []);

  // Execute workflow
  const handleRun = useCallback(async (targetPlatformNodeId?: string) => {
    if (runningRef.current) return;
    const currentNodes = nodesRef.current;
    const currentEdges = edgesRef.current;

    if (currentNodes.length === 0) {
      toast({ title: "Cannot run", description: "Add some nodes first.", variant: "destructive" });
      return;
    }

    const resolvedTargetId = typeof targetPlatformNodeId === "string" ? targetPlatformNodeId : undefined;
    const scope = resolvePlatformExecutionScope(currentNodes, currentEdges, resolvedTargetId);
    if (!scope) {
      toast({ 
        title: "Missing Platform node", 
        description: "Add a Platform node to publish your post.", 
        variant: "destructive" 
      });
      return;
    }

    const platformData = scope.platformNode.data as { scheduledAt?: string };
    const scheduledAt = platformData?.scheduledAt ? new Date(platformData.scheduledAt) : undefined;

    runningRef.current = true;
    try {
      const result = await executeWorkflow(scope.nodes, scope.edges, scheduledAt, scope.platformNode.id);

      // An unknown outcome is not a platform failure: the hook already reported
      // that the publish status could not be confirmed.
      if (result.status !== "unknown" && result.errors && result.errors.length > 0) {
        toast({ 
          title: "Some platforms failed", 
          description: result.errors.join(", "),
          variant: "destructive" 
        });
      }
    } finally {
      runningRef.current = false;
    }
  }, [executeWorkflow, toast]);

  const handleRunRef = useRef(handleRun);
  useEffect(() => {
    handleRunRef.current = handleRun;
  }, [handleRun]);

  const createPlatformCallbacks = useCallback(
    (nodeId: string) => ({
      onPublish: (clickedNodeId?: string) => handleRunRef.current(clickedNodeId ?? nodeId),
      onSchedule: (date: Date) => {
        toast({
          title: "Schedule set",
          description: `Post will be published on ${date.toLocaleDateString()} at ${date.toLocaleTimeString()}`,
        });
      },
    }),
    [toast],
  );

  const applyWorkflowData = useCallback(
    (data: { id?: string; name: string; nodes: Node[]; edges: Edge[]; viewport?: Viewport }) => {
      canvasSessionRef.current += 1;
      draftEpochAllocatorRef.current += 1;
      draftSessionEpochRef.current = draftEpochAllocatorRef.current;
      resetDeleteConfirmation();
      if (data.id) {
        commitLoadedWorkflowId(data.id);
        currentWorkflowIdRef.current = data.id;
      }
      const cleanNodes = stripTransientNodesState(data.nodes).map((node) =>
        node.type === "platform"
          ? { ...node, data: { ...node.data, ...createPlatformCallbacks(node.id) } }
          : node,
      );
      const cleanEdges = stripTransientEdgesState(data.edges);
      nodesRef.current = cleanNodes;
      edgesRef.current = cleanEdges;
      workflowNameRef.current = data.name;
      setNodes(cleanNodes);
      setEdges(cleanEdges);
      setWorkflowName(data.name);
      clearHistory();
      const validViewport = parseValidViewport(data.viewport);
      if (validViewport) {
        updateHasExplicitViewport(true);
        pendingViewportRef.current = validViewport;
        void setViewport(validViewport);
      } else {
        updateHasExplicitViewport(false);
        pendingViewportRef.current = null;
      }
      setGraphRenderKey((key) => key + 1);
      setAutoSaveFailureCount(0);
      setAutoSaveStopped(false);
      const nextSnapshot = serializeCanvasSnapshot(cleanNodes, cleanEdges, data.name);
      if (data.id) {
        savedBaselinesByWorkflowIdRef.current.set(
          getWorkflowBaselineKey(userIdRef.current, data.id),
          nextSnapshot,
        );
      }
      lastSnapshotRef.current = nextSnapshot;
      hasUnsavedChangesRef.current = false;
      updateBaselineSnapshot(nextSnapshot);
    },
    [
      resetDeleteConfirmation,
      setNodes,
      setEdges,
      clearHistory,
      updateHasExplicitViewport,
      setViewport,
      commitLoadedWorkflowId,
      createPlatformCallbacks,
      updateBaselineSnapshot,
    ],
  );

  const handleReactFlowInit = useCallback((instance: ReactFlowInstance) => {
    const pendingViewport = pendingViewportRef.current;
    if (!pendingViewport) return;
    pendingViewportRef.current = null;
    void instance.setViewport(pendingViewport);
  }, []);

  const invalidatePendingLoad = useCallback(() => {
    loadRequestRef.current += 1;
    activeUrlLoadIdRef.current = null;
    cancelPendingLoad();
    loadInFlightRef.current = false;
    historyLoadPendingRef.current = false;
    if (isMountedRef.current) {
      setIsLoadPending(false);
      setIsHistoryLoadPending(false);
    }
  }, [cancelPendingLoad]);

  const dismissPendingUrlDiscard = useCallback(
    (nextUrlWorkflowId: string | null) => {
      if (
        pendingDiscardKindRef.current === "load" &&
        pendingUrlLoadTargetRef.current !== undefined &&
        pendingUrlLoadTargetRef.current !== nextUrlWorkflowId
      ) {
        pendingUrlLoadTargetRef.current = undefined;
        pendingDiscardRef.current = false;
        cancelDiscard();
      }
    },
    [cancelDiscard],
  );

  const commitWorkflowSave = useCallback(
    async (workflowId: string | undefined, source: "manual" | "auto" = "manual") => {
      if (saveInFlightRef.current) return;
      saveInFlightRef.current = true;
      invalidatePendingLoad();
      const saveSession = canvasSessionRef.current;
      const originDraftEpoch = draftSessionEpochRef.current;
      const saveUserId = userIdRef.current;
      const targetWorkflowId = workflowId ?? null;
      savingWorkflowIdRef.current = targetWorkflowId;
      setSavingWorkflowId(targetWorkflowId);
      const cleanNodes = stripTransientNodesState(nodes);
      const cleanEdges = stripTransientEdgesState(edges);
      const snapshotName = workflowName;
      const savedSnapshot = serializeCanvasSnapshot(cleanNodes, cleanEdges, snapshotName);
      const isBlankSave = cleanNodes.length === 0 && cleanEdges.length === 0;
      const currentTipAtSaveStart =
        targetWorkflowId === null && historyIndexRef.current >= 0
          ? historyRef.current[historyIndexRef.current]
          : undefined;
      let savedOriginEntry =
        currentTipAtSaveStart &&
        (currentTipAtSaveStart.workflowId ?? null) === null &&
        serializeCanvasSnapshot(
          currentTipAtSaveStart.nodes,
          currentTipAtSaveStart.edges,
          currentTipAtSaveStart.workflowName ?? "",
        ) === savedSnapshot
          ? currentTipAtSaveStart
          : undefined;
      if (
        targetWorkflowId === null &&
        isBlankSave &&
        !savedOriginEntry &&
        historyIndexRef.current >= 0
      ) {
        // The live canvas is blank but the history tip still describes the state
        // before the last deletion, so no history entry matches this save and the
        // resolved draft would never reach the canvas. Capture the live blank
        // state as its own entry so the resolved save binds to it by reference.
        const captured = captureBlankOriginHistoryEntry({
          history: historyRef.current,
          historyIndex: historyIndexRef.current,
          liveEntry: captureLiveHistoryEntry(),
          nodes: cleanNodes,
          edges: cleanEdges,
          workflowName: snapshotName,
          baselineSnapshot: baselineSnapshotRef.current,
          draftSessionEpoch: originDraftEpoch,
          unsavedDraftScope: getUnsavedDraftScope(),
        });
        const nextIndex = captured.nextIndex;
        historyRef.current = captured.history;
        historyIndexRef.current = nextIndex;
        setHistory(captured.history);
        setHistoryIndex(nextIndex);
        savedOriginEntry = captured.entry;
      }
      setIsSavePending(true);
      try {
        const savedId = await saveWorkflow(
          {
            id: workflowId,
            name: snapshotName,
            nodes: cleanNodes,
            edges: cleanEdges,
            viewport: getViewport(),
          },
          source === "auto" ? { isAutoSave: true } : undefined,
        );
        if (savedId !== null) {
          savedBaselinesByWorkflowIdRef.current.set(
            getWorkflowBaselineKey(saveUserId, savedId),
            savedSnapshot,
          );
          let boundBlankEntries: CanvasHistoryEntry[] = [];
          if (targetWorkflowId === null) {
            const resolved = resolveSavedDraftHistory({
              history: historyRef.current,
              savedId,
              savedSnapshot,
              originDraftEpoch,
              savedOriginEntry,
              isBlankSave,
            });
            boundBlankEntries = resolved.boundBlankEntries;
            if (resolved.history !== historyRef.current) {
              historyRef.current = resolved.history;
              setHistory(resolved.history);
            }
          }
          const currentHistoryEntry =
            historyIndexRef.current >= 0 ? historyRef.current[historyIndexRef.current] : undefined;
          const canRestoreDraftSession =
            targetWorkflowId === null &&
            saveUserId === userIdRef.current &&
            currentWorkflowIdRef.current === null;
          const restoredBoundBlankOrigin =
            canRestoreDraftSession &&
            currentHistoryEntry !== undefined &&
            boundBlankEntries.includes(currentHistoryEntry);
          const restoredOriginatingDraft =
            restoredBoundBlankOrigin ||
            (!isBlankSave &&
              canRestoreDraftSession &&
              !currentHistoryEntry?.isClearedBlank &&
              draftSessionEpochRef.current === originDraftEpoch);

          if (canvasSessionRef.current === saveSession || restoredOriginatingDraft) {
            if (canvasSessionRef.current !== saveSession) {
              commitLoadedWorkflowId(savedId);
            }
            if (restoredBoundBlankOrigin) {
              draftSessionEpochRef.current = originDraftEpoch;
            }
            currentWorkflowIdRef.current = savedId;
            updateBaselineSnapshot(savedSnapshot);
            hasUnsavedChangesRef.current = isDraggingNodeRef.current || getLiveSnapshot() !== savedSnapshot;
            setAutoSaveFailureCount(0);
            setAutoSaveStopped(false);
          } else if (currentWorkflowIdRef.current === savedId && saveUserId === userIdRef.current) {
            updateBaselineSnapshot(savedSnapshot);
            hasUnsavedChangesRef.current = isDraggingNodeRef.current || getLiveSnapshot() !== savedSnapshot;
          }
        } else if (
          source === "auto" &&
          canvasSessionRef.current === saveSession &&
          !isDraggingNodeRef.current &&
          lastSnapshotRef.current === savedSnapshot
        ) {
          const failure = getLastSaveFailure?.();
          if (failure?.permanent) {
            setAutoSaveStopped(true);
            toast({
              title: "Autosave stopped",
              description: failure.message,
              variant: "destructive",
            });
          } else {
            setAutoSaveFailureCount((count) => count + 1);
          }
        }
      } finally {
        saveInFlightRef.current = false;
        savingWorkflowIdRef.current = null;
        setSavingWorkflowId(null);
        setIsSavePending(false);
      }
    },
    [invalidatePendingLoad, saveWorkflow, getLastSaveFailure, nodes, edges, workflowName, getViewport, getLiveSnapshot, toast, updateBaselineSnapshot, commitLoadedWorkflowId, captureLiveHistoryEntry, getUnsavedDraftScope],
  );

  const autoSaveDelay = getAutosaveDelayMs(autoSaveFailureCount);
  const debouncedAutoSaveRef = useRef<((() => void) & { cancel: () => void }) | null>(null);

  // Auto-save (only if workflow was previously saved and discard confirmation is closed)
  const debouncedAutoSave = useDebouncedCallback(async () => {
    const workflowId = currentWorkflowIdRef.current;
    if (!workflowId || pendingDiscardRef.current) return;
    if (saveInFlightRef.current || loadInFlightRef.current) {
      debouncedAutoSaveRef.current?.();
      return;
    }
    await commitWorkflowSave(workflowId, "auto");
  }, autoSaveDelay);
  debouncedAutoSaveRef.current = debouncedAutoSave;

  const startWorkflowLoad = useCallback(
    async (
      workflowId: string,
      source: "manual" | "url" = "manual",
      options?: { lockEditing?: boolean },
    ) => {
      if (source === "url" && urlWorkflowIdRef.current !== workflowId) {
        return;
      }
      debouncedAutoSaveRef.current?.cancel();
      const snapshotAtLoadStart = getLiveSnapshot();
      const baselineAtLoadStart = baselineSnapshotRef.current;
      const wasDirtyAtLoadStart =
        isDraggingNodeRef.current || snapshotAtLoadStart !== baselineAtLoadStart;
      const loadToken = ++loadRequestRef.current;
      const lockEditing = Boolean(options?.lockEditing);
      activeUrlLoadIdRef.current = source === "url" ? workflowId : null;
      loadInFlightRef.current = true;
      historyLoadPendingRef.current = lockEditing;
      setIsLoadPending(true);
      setIsHistoryLoadPending(lockEditing);
      try {
        const data = await loadWorkflow(workflowId);
        if (isMountedRef.current && loadRequestRef.current === loadToken) {
          if (source === "url" && urlWorkflowIdRef.current !== workflowId) {
            return;
          }
          if (data) {
            if (pendingDiscardRef.current) {
              return;
            }
            const liveSnapshot = getLiveSnapshot();
            const isDirtyNow =
              isDraggingNodeRef.current || liveSnapshot !== baselineSnapshotRef.current;
            const hasInterimEdits =
              !lockEditing && (isDraggingNodeRef.current || liveSnapshot !== snapshotAtLoadStart);
            const baselineAdvanced =
              !lockEditing && baselineSnapshotRef.current !== baselineAtLoadStart;
            const shouldReGuard =
              !lockEditing &&
              isDirtyNow &&
              (!wasDirtyAtLoadStart || hasInterimEdits || baselineAdvanced);
            if (shouldReGuard) {
              pendingDiscardKindRef.current = "load";
              pendingUrlLoadTargetRef.current = source === "url" ? workflowId : undefined;
              pendingDiscardRef.current = true;
              forceGuardNavigationRef.current(() => {
                pendingUrlLoadTargetRef.current = undefined;
                if (!isMountedRef.current) {
                  return;
                }
                if (source === "url" && urlWorkflowIdRef.current !== workflowId) {
                  return;
                }
                applyWorkflowData(data);
              });
            } else {
              applyWorkflowData(data);
            }
          } else {
            setFailedLoadNonce((n) => n + 1);
          }
        }
      } finally {
        if (isMountedRef.current && loadRequestRef.current === loadToken) {
          loadInFlightRef.current = false;
          historyLoadPendingRef.current = false;
          setIsLoadPending(false);
          setIsHistoryLoadPending(false);
          if (activeUrlLoadIdRef.current === workflowId) {
            activeUrlLoadIdRef.current = null;
          }
        }
      }
    },
    [getLiveSnapshot, loadWorkflow, applyWorkflowData],
  );

  useEffect(() => {
    if (
      pendingDiscard ||
      saveInFlight ||
      loadInFlight ||
      isDraggingNode ||
      !currentWorkflowId ||
      !hasUnsavedChanges ||
      autoSaveStopped
    ) {
      debouncedAutoSave.cancel();
      return;
    }
    debouncedAutoSave();
    return () => debouncedAutoSave.cancel();
  }, [
    currentSnapshot,
    currentWorkflowId,
    hasUnsavedChanges,
    pendingDiscard,
    saveInFlight,
    loadInFlight,
    isDraggingNode,
    failedLoadNonce,
    baselineSnapshot,
    autoSaveStopped,
    autoSaveFailureCount,
    debouncedAutoSave,
  ]);

  const saveToHistory = useCallback(() => {
    const currentHistory = historyRef.current;
    const currentIndex = historyIndexRef.current;
    const truncated = currentHistory.slice(0, currentIndex + 1);
    const liveEntry = captureLiveHistoryEntry();
    const tipEntry = currentIndex >= 0 ? truncated[currentIndex] : undefined;
    if (tipEntry && areHistoryEntriesEquivalent(liveEntry, tipEntry)) {
      const mergedTip = mergeBlankBoundaryMarker(tipEntry, liveEntry);
      if (mergedTip !== tipEntry || truncated.length !== currentHistory.length) {
        const nextHistory =
          mergedTip !== tipEntry
            ? [...truncated.slice(0, currentIndex), mergedTip]
            : truncated;
        historyRef.current = nextHistory;
        setHistory(nextHistory);
      }
      return;
    }
    const newHistory = [...truncated, liveEntry];
    const nextIndex = newHistory.length - 1;
    historyRef.current = newHistory;
    historyIndexRef.current = nextIndex;
    setHistory(newHistory);
    setHistoryIndex(nextIndex);
  }, [captureLiveHistoryEntry]);

  // Connection validation
  const isValidConnection = useCallback((connection: Connection) => {
    // Prevent self-connections
    if (connection.source === connection.target) return false;
    
    // Prevent duplicate connections
    const existingEdge = edges.find(
      e => e.source === connection.source && e.target === connection.target &&
           e.sourceHandle === connection.sourceHandle && e.targetHandle === connection.targetHandle
    );
    if (existingEdge) return false;

    // Validate handle types
    const sourceHandle = connection.sourceHandle || '';
    const targetHandle = connection.targetHandle || '';
    const validTargets = VALID_CONNECTIONS[sourceHandle];
    if (validTargets && !validTargets.includes(targetHandle)) return false;

    return true;
  }, [edges]);

  const handleWorkflowNameChange = useCallback((nextName: string) => {
    if (historyLoadPendingRef.current) return;
    workflowNameRef.current = nextName;
    setWorkflowName(nextName);
  }, []);

  const handleNodesChange = useCallback(
    (changes: NodeChange[]) => {
      if (historyLoadPendingRef.current) return;
      onNodesChange(changes);
    },
    [onNodesChange],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      if (historyLoadPendingRef.current) return;
      onEdgesChange(changes);
    },
    [onEdgesChange],
  );

  const onConnect = useCallback(
    (params: Connection) => {
      if (historyLoadPendingRef.current) return;
      saveToHistory();
      setEdges((eds) => addEdge({ 
        ...params, 
        ...defaultEdgeOptions,
      }, eds));
    },
    [setEdges, saveToHistory]
  );

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = historyLoadPendingRef.current ? "none" : "move";
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      if (historyLoadPendingRef.current) return;
      const type = event.dataTransfer.getData("application/reactflow");
      if (!type || !reactFlowWrapper.current) return;

      const nodeDefinition = getNodeTypeDefinition(type);
      if (!nodeDefinition) return;

      const bounds = reactFlowWrapper.current.getBoundingClientRect();
      const viewport = getViewport();
      const position = {
        x: (event.clientX - bounds.left - viewport.x) / viewport.zoom,
        y: (event.clientY - bounds.top - viewport.y) / viewport.zoom,
      };

      saveToHistory();

      const newNodeId = createCanvasNodeId(type);
      const newNode: Node = {
        id: newNodeId,
        type: type,
        position,
        data: {
          type,
          label: nodeDefinition.label,
          config: {},
          ...(type === "platform" ? createPlatformCallbacks(newNodeId) : {}),
        },
      };

      setNodes((nds) => [...nds, newNode]);
      toast({ title: "Node added", description: `${nodeDefinition.label} added to canvas` });
    },
    [getViewport, setNodes, saveToHistory, toast, createPlatformCallbacks]
  );

  const onDragStart = useCallback((event: React.DragEvent, nodeType: string) => {
    if (historyLoadPendingRef.current) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData("application/reactflow", nodeType);
    event.dataTransfer.effectAllowed = "move";
  }, []);

  // Save workflow
  const handleSave = useCallback(async () => {
    const liveSnapshot = getLiveSnapshot();
    const isDirtyNow =
      hasUnsavedChangesRef.current ||
      isDraggingNodeRef.current ||
      liveSnapshot !== baselineSnapshotRef.current;
    if (
      pendingDiscardRef.current ||
      saveInFlightRef.current ||
      historyLoadPendingRef.current ||
      (loadInFlightRef.current && !isDirtyNow)
    ) {
      return;
    }
    debouncedAutoSaveRef.current?.cancel();
    await commitWorkflowSave(currentWorkflowIdRef.current || undefined, "manual");
  }, [commitWorkflowSave, getLiveSnapshot]);

  const applyBlankCanvasState = useCallback(
    (options?: { preserveSearchParam?: boolean }) => {
      debouncedAutoSaveRef.current?.cancel();
      canvasSessionRef.current += 1;
      draftEpochAllocatorRef.current += 1;
      draftSessionEpochRef.current = draftEpochAllocatorRef.current;
      invalidatePendingLoad();
      resetDeleteConfirmation();
      updateHasExplicitViewport(false);
      pendingViewportRef.current = null;
      setGraphRenderKey((key) => key + 1);
      setAutoSaveFailureCount(0);
      setAutoSaveStopped(false);
      nodesRef.current = [];
      edgesRef.current = [];
      workflowNameRef.current = "Untitled Workflow";
      currentWorkflowIdRef.current = null;
      lastSnapshotRef.current = EMPTY_CANVAS_SNAPSHOT;
      hasUnsavedChangesRef.current = false;
      isDraggingNodeRef.current = false;
      setNodes([]);
      setEdges([]);
      // A new draft gets its own scope, so the retry identity of the previous
      // draft stays with that draft.
      createNewWorkflow();
      setWorkflowName("Untitled Workflow");
      updateBaselineSnapshot(EMPTY_CANVAS_SNAPSHOT);
      if (!options?.preserveSearchParam) {
        if (urlWorkflowIdRef.current !== null) {
          clearingUrlIdRef.current = true;
        }
        setSearchParams(
          (prev) => {
            if (!prev.has("id")) return prev;
            const next = new URLSearchParams(prev);
            next.delete("id");
            return next;
          },
          { replace: true },
        );
      }
    },
    [
      invalidatePendingLoad,
      resetDeleteConfirmation,
      updateHasExplicitViewport,
      setNodes,
      setEdges,
      createNewWorkflow,
      updateBaselineSnapshot,
      setSearchParams,
    ],
  );

  const resetToBlankCanvas = useCallback(
    (options?: { preserveSearchParam?: boolean }) => {
      applyBlankCanvasState(options);
      clearHistory();
    },
    [applyBlankCanvasState, clearHistory],
  );

  // Sync loaded workflow whenever the URL `?id=` param changes (including initial load,
  // back/forward to another workflow, or clearing `?id=` back to /canvas).
  useEffect(() => {
    const workflowId = urlWorkflowId;
    urlWorkflowIdRef.current = workflowId;
    if (!workflowId) {
      if (activeUrlLoadIdRef.current !== null) {
        invalidatePendingLoad();
      }
      dismissPendingUrlDiscard(null);
      if (clearingUrlIdRef.current) {
        clearingUrlIdRef.current = false;
        prevUrlWorkflowIdRef.current = null;
        attemptedUrlWorkflowIdRef.current = null;
        return;
      }
      if (pendingDiscardRef.current) {
        return;
      }
      const prevUrlWorkflowId = prevUrlWorkflowIdRef.current;
      prevUrlWorkflowIdRef.current = null;
      attemptedUrlWorkflowIdRef.current = null;
      if (prevUrlWorkflowId !== undefined && prevUrlWorkflowId !== null) {
        const isDirtyNow =
          isDraggingNodeRef.current || getLiveSnapshot() !== baselineSnapshotRef.current;
        if (!isDirtyNow) {
          resetToBlankCanvas({ preserveSearchParam: true });
        } else if (currentWorkflowIdRef.current !== null) {
          pendingDiscardKindRef.current = "load";
          pendingUrlLoadTargetRef.current = null;
          pendingDiscardRef.current = true;
          forceGuardNavigationRef.current(() => {
            pendingUrlLoadTargetRef.current = undefined;
            if (!isMountedRef.current || urlWorkflowIdRef.current !== null) {
              return;
            }
            resetToBlankCanvas({ preserveSearchParam: true });
          });
        }
      }
      return;
    }
    if (activeUrlLoadIdRef.current !== null && activeUrlLoadIdRef.current !== workflowId) {
      invalidatePendingLoad();
    }
    dismissPendingUrlDiscard(workflowId);
    if (pendingDiscardRef.current) {
      return;
    }
    if (!user) {
      return;
    }
    if (
      saveInFlightRef.current &&
      savingWorkflowIdRef.current !== null &&
      workflowId === savingWorkflowIdRef.current
    ) {
      return;
    }
    const prevUrlWorkflowId = prevUrlWorkflowIdRef.current;
    const isUrlWorkflowSwitch =
      prevUrlWorkflowId !== undefined &&
      prevUrlWorkflowId !== workflowId &&
      workflowId !== currentWorkflowIdRef.current;
    prevUrlWorkflowIdRef.current = workflowId;
    if (isUrlWorkflowSwitch || (!currentWorkflowId && attemptedUrlWorkflowIdRef.current !== workflowId)) {
      attemptedUrlWorkflowIdRef.current = workflowId;
      pendingDiscardKindRef.current = "load";
      pendingUrlLoadTargetRef.current = workflowId;
      pendingDiscardRef.current = hasUnsavedChangesRef.current;
      guardNavigationRef.current(() => {
        pendingUrlLoadTargetRef.current = undefined;
        if (!isMountedRef.current || urlWorkflowIdRef.current !== workflowId) {
          return;
        }
        if (isUrlWorkflowSwitch) {
          applyBlankCanvasState({ preserveSearchParam: true });
          clearHistory();
        }
        void startWorkflowLoad(workflowId, "url", { lockEditing: isUrlWorkflowSwitch });
      });
    }
  }, [
    urlWorkflowId,
    currentWorkflowId,
    saveInFlight,
    pendingDiscard,
    user,
    getLiveSnapshot,
    invalidatePendingLoad,
    dismissPendingUrlDiscard,
    resetToBlankCanvas,
    applyBlankCanvasState,
    clearHistory,
    startWorkflowLoad,
  ]);

  // Load a workflow
  const handleLoadWorkflow = useCallback(
    (workflowId: string) => {
      if (
        saveInFlightRef.current &&
        savingWorkflowIdRef.current !== null &&
        workflowId === savingWorkflowIdRef.current
      ) {
        return;
      }
      pendingDiscardKindRef.current = "load";
      pendingUrlLoadTargetRef.current = undefined;
      pendingDiscardRef.current = hasUnsavedChangesRef.current;
      guardNavigation(() => {
        void startWorkflowLoad(workflowId);
      });
    },
    [guardNavigation, startWorkflowLoad],
  );

  const handleNewWorkflow = useCallback(() => {
    pendingDiscardKindRef.current = "new";
    pendingUrlLoadTargetRef.current = undefined;
    pendingDiscardRef.current = hasUnsavedChangesRef.current;
    guardNavigation(resetToBlankCanvas);
  }, [guardNavigation, resetToBlankCanvas]);

  const applyHistoryEntry = useCallback(
    (entry: CanvasHistoryEntry, previousEntry?: CanvasHistoryEntry) => {
      const prevWorkflowId = currentWorkflowIdRef.current;
      const nextWorkflowId =
        entry.workflowId !== undefined ? entry.workflowId : prevWorkflowId;
      const identityChanged =
        entry.workflowId !== undefined && nextWorkflowId !== prevWorkflowId;
      const crossedClearBoundary = Boolean(
        entry.isClearedBlank || previousEntry?.isClearedBlank,
      );
      const draftEpochChanged =
        entry.draftSessionEpoch !== undefined &&
        previousEntry?.draftSessionEpoch !== undefined &&
        entry.draftSessionEpoch !== previousEntry.draftSessionEpoch;
      if (identityChanged || crossedClearBoundary) {
        canvasSessionRef.current += 1;
        debouncedAutoSaveRef.current?.cancel();
        invalidatePendingLoad();
      }

      resetDeleteConfirmation();
      nodesRef.current = entry.nodes;
      edgesRef.current = entry.edges;
      setNodes(entry.nodes);
      setEdges(entry.edges);
      if (entry.workflowId !== undefined && entry.workflowId !== currentWorkflowIdRef.current) {
        setCurrentWorkflowId(entry.workflowId);
        currentWorkflowIdRef.current = entry.workflowId;
      } else if (crossedClearBoundary || draftEpochChanged) {
        invalidateSaveSession();
      }
      if (entry.workflowId === null && entry.unsavedDraftScope) {
        // The entry describes an unsaved draft, so its own scope is restored:
        // a retry of that draft reconciles its own post instead of the post of
        // the draft that replaced it.
        restoreUnsavedDraftScope(entry.unsavedDraftScope);
      }
      if (entry.isClearedBlank) {
        draftEpochAllocatorRef.current += 1;
        draftSessionEpochRef.current = draftEpochAllocatorRef.current;
      } else if (entry.draftSessionEpoch !== undefined) {
        draftSessionEpochRef.current = entry.draftSessionEpoch;
      }
      const nextName =
        entry.workflowName !== undefined ? entry.workflowName : workflowNameRef.current;
      if (entry.workflowName !== undefined) {
        workflowNameRef.current = entry.workflowName;
        setWorkflowName(entry.workflowName);
      }
      if (entry.isClearedBlank || nextWorkflowId === null) {
        updateBaselineSnapshot(EMPTY_CANVAS_SNAPSHOT);
      } else if (nextWorkflowId) {
        const persistedBaseline =
          savedBaselinesByWorkflowIdRef.current.get(
            getWorkflowBaselineKey(userIdRef.current, nextWorkflowId),
          ) ?? entry.baselineSnapshot;
        if (persistedBaseline !== undefined) {
          updateBaselineSnapshot(persistedBaseline);
        }
      }
      if (entry.hasExplicitViewport !== undefined) {
        const validViewport = entry.hasExplicitViewport
          ? parseValidViewport(entry.viewport)
          : undefined;
        if (validViewport) {
          updateHasExplicitViewport(true);
          pendingViewportRef.current = null;
          void setViewport(validViewport);
        } else {
          updateHasExplicitViewport(false);
          pendingViewportRef.current = null;
          if (entry.isClearedBlank) {
            void setViewport({ x: 0, y: 0, zoom: 1 });
          }
        }
      }
      if (identityChanged || crossedClearBoundary) {
        setAutoSaveFailureCount(0);
        setAutoSaveStopped(false);
      }
      const nextSnapshot = serializeCanvasSnapshot(entry.nodes, entry.edges, nextName);
      lastSnapshotRef.current = nextSnapshot;
      hasUnsavedChangesRef.current = nextSnapshot !== baselineSnapshotRef.current;
    },
    [
      invalidatePendingLoad,
      invalidateSaveSession,
      resetDeleteConfirmation,
      setNodes,
      setEdges,
      setCurrentWorkflowId,
      restoreUnsavedDraftScope,
      updateBaselineSnapshot,
      updateHasExplicitViewport,
      setViewport,
    ],
  );

  const handleUndo = useCallback(() => {
    if (historyLoadPendingRef.current) return;
    const currentHistory = historyRef.current;
    const currentIndex = historyIndexRef.current;
    if (currentIndex < 0 || currentIndex >= currentHistory.length) return;

    if (currentIndex === currentHistory.length - 1) {
      const liveEntry = captureLiveHistoryEntry();
      if (!areHistoryEntriesEquivalent(liveEntry, currentHistory[currentIndex])) {
        const nextHistory = [...currentHistory, liveEntry];
        historyRef.current = nextHistory;
        historyIndexRef.current = currentIndex;
        setHistory(nextHistory);
        applyHistoryEntry(currentHistory[currentIndex], liveEntry);
        setHistoryIndex(currentIndex);
        return;
      }
      const mergedTip = mergeBlankBoundaryMarker(currentHistory[currentIndex], liveEntry);
      if (mergedTip !== currentHistory[currentIndex]) {
        const nextHistory = [...currentHistory.slice(0, currentIndex), mergedTip];
        historyRef.current = nextHistory;
        setHistory(nextHistory);
      }
    }

    if (currentIndex > 0) {
      const nextIndex = currentIndex - 1;
      const previousEntry = historyRef.current[currentIndex];
      historyIndexRef.current = nextIndex;
      applyHistoryEntry(currentHistory[nextIndex], previousEntry);
      setHistoryIndex(nextIndex);
    }
  }, [captureLiveHistoryEntry, applyHistoryEntry]);

  const handleRedo = useCallback(() => {
    if (historyLoadPendingRef.current) return;
    const currentHistory = historyRef.current;
    const currentIndex = historyIndexRef.current;
    if (currentIndex < currentHistory.length - 1) {
      const nextIndex = currentIndex + 1;
      historyIndexRef.current = nextIndex;
      applyHistoryEntry(currentHistory[nextIndex], currentHistory[currentIndex]);
      setHistoryIndex(nextIndex);
    }
  }, [applyHistoryEntry]);

  const handleClear = useCallback(() => {
    if (historyLoadPendingRef.current) return;
    const currentHistory = historyRef.current;
    const currentIndex = historyIndexRef.current;
    const preClearEntry = captureLiveHistoryEntry();
    applyBlankCanvasState();
    const clearedBlankEntry: CanvasHistoryEntry = {
      nodes: [],
      edges: [],
      workflowId: null,
      workflowName: "Untitled Workflow",
      baselineSnapshot: EMPTY_CANVAS_SNAPSHOT,
      hasExplicitViewport: false,
      isClearedBlank: true,
      draftSessionEpoch: draftSessionEpochRef.current,
      // The cleared canvas is a new draft, so it carries its own scope.
      unsavedDraftScope: getUnsavedDraftScope(),
    };
    // The pre-clear state can already be the history tip (for example while a
    // blank save of that same state is still pending). Pushing it again would
    // duplicate the tip and the pending save would bind to the duplicate, so the
    // tip entry is reused and keeps its object identity.
    const tipEntry = currentIndex >= 0 ? currentHistory[currentIndex] : undefined;
    const reusesTipEntry =
      tipEntry !== undefined && areHistoryEntriesEquivalent(preClearEntry, tipEntry);
    let mergedTipEntry = preClearEntry;
    if (reusesTipEntry && tipEntry) {
      // The reused entry keeps its identity so a pending blank save still binds
      // to it, and the live pan/zoom is refreshed on that entry.
      mergedTipEntry = mergeBlankBoundaryMarker(tipEntry, preClearEntry);
      mergedTipEntry.viewport = preClearEntry.viewport;
      // The explicit viewport flag has to follow the refreshed coordinates, or
      // the reused entry keeps the flag of the cleared blank tip and an Undo
      // drops the pan/zoom the owner just made.
      mergedTipEntry.hasExplicitViewport = preClearEntry.hasExplicitViewport;
      // The explicit viewport flag has to follow the refreshed coordinates, or
      // the reused entry keeps the flag of the cleared blank tip and an Undo
      // drops the pan/zoom the owner just made.
    }
    const newHistory = reusesTipEntry
      ? [...currentHistory.slice(0, currentIndex), mergedTipEntry, clearedBlankEntry]
      : [...currentHistory.slice(0, currentIndex + 1), preClearEntry, clearedBlankEntry];
    const nextIndex = newHistory.length - 1;
    historyRef.current = newHistory;
    historyIndexRef.current = nextIndex;
    setHistory(newHistory);
    setHistoryIndex(nextIndex);
    toast({ title: "Canvas cleared" });
  }, [captureLiveHistoryEntry, applyBlankCanvasState, getUnsavedDraftScope, toast]);

  // Handle delete with confirmation
  const requestDeleteNodes = useCallback((nodeIds: string[]) => {
    if (historyLoadPendingRef.current || nodeIds.length === 0) return;
    setPendingDeleteIds(nodeIds);
    setShowDeleteDialog(true);
  }, []);

  const confirmDelete = useCallback(() => {
    if (historyLoadPendingRef.current) return;
    saveToHistory();
    setNodes((nodes) => filterDeletedNodes(nodes, pendingDeleteIds));
    setEdges((edges) => filterIncidentEdges(edges, pendingDeleteIds));
    resetDeleteConfirmation();
    toast({ 
      title: pendingDeleteIds.length > 1 ? "Nodes deleted" : "Node deleted",
      description: `${pendingDeleteIds.length} node${pendingDeleteIds.length > 1 ? 's' : ''} removed`
    });
  }, [pendingDeleteIds, setNodes, setEdges, saveToHistory, resetDeleteConfirmation, toast]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
        return;
      }
      if (historyLoadPendingRef.current) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        const selectedNodes = nodes.filter(n => n.selected);
        if (selectedNodes.length > 0) {
          e.preventDefault();
          requestDeleteNodes(selectedNodes.map(n => n.id));
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSave, handleUndo, handleRedo, nodes, requestDeleteNodes]);

  const hasLiveTipChanges = useMemo(() => {
    if (historyIndex < 0 || historyIndex !== history.length - 1) {
      return false;
    }
    const tipEntry = history[historyIndex];
    if (!tipEntry) return false;
    if (currentWorkflowId !== tipEntry.workflowId) return true;
    const tipSnapshot = serializeCanvasSnapshot(
      tipEntry.nodes,
      tipEntry.edges,
      tipEntry.workflowName ?? "",
    );
    return currentSnapshot !== tipSnapshot;
  }, [history, historyIndex, currentWorkflowId, currentSnapshot]);

  const canUndo = historyIndex > 0 || hasLiveTipChanges;

  const viewport = getViewport();

  return (
    <TooltipProvider>
      <div className="flex h-full w-full bg-background relative">
        <div ref={reactFlowWrapper} className="flex-1 relative">
          {/* Background halos for depth */}
          <ReactFlow
            key={graphRenderKey}
            nodes={nodes}
            edges={edges}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={onConnect}
            onDrop={onDrop}
            onDragOver={onDragOver}
            onInit={handleReactFlowInit}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            defaultEdgeOptions={defaultEdgeOptions}
            connectionLineType={ConnectionLineType.Bezier}
            connectionLineStyle={{ stroke: EDGE_COLOR, strokeWidth: 2 }}
            isValidConnection={isValidConnection}
            nodesDraggable={!isHistoryLoadPending}
            nodesConnectable={!isHistoryLoadPending}
            elementsSelectable={!isHistoryLoadPending}
            fitView={!hasExplicitViewport}
            snapToGrid
            snapGrid={[24, 24]}
            className="!bg-[hsl(var(--canvas-bg,225_30%_4%))] relative z-[1]"
            proOptions={{ hideAttribution: true }}
          >
            <Background 
              variant={BackgroundVariant.Dots} 
              gap={24} 
              size={1} 
              color="hsl(var(--muted-foreground) / 0.12)"
            />
            <Controls 
              className="!bg-card !border !border-border !rounded-lg !shadow-md" 
              showInteractive={false} 
            />
            <MiniMap 
              className="!bg-card !border !border-border !rounded-lg !shadow-md" 
              maskColor="hsl(var(--canvas-bg, 225 30% 4%) / 0.85)"
              nodeColor={(node) => {
                if (node.type === 'text_caption') return 'hsl(220 90% 56%)';
                if (node.type === 'caption') return 'hsl(38 92% 50%)';
                if (node.type === 'media') return 'hsl(270 90% 56%)';
                if (node.type === 'platform') return 'hsl(150 80% 45%)';
                return 'hsl(var(--muted))';
              }}
            />
            
            {/* Empty State */}
            {nodes.length === 0 && !isHistoryLoadPending && (
              <Panel position="top-center" className="mt-32">
                <Reveal>
                  <div className="group relative max-w-md">
                    <div className="relative text-center p-8 rounded-3xl bg-card ring-1 ring-white/10 shadow-2xl">
                      <div className="flex justify-center gap-3 mb-6">
                        <Icon3D icon={Type} variant="sky" size="sm" />
                        <Icon3D icon={ImageIcon} variant="violet" size="sm" />
                        <Icon3D icon={Share2} variant="emerald" size="sm" />
                      </div>
                      <div className="inline-flex items-center gap-2 mb-3 px-3 py-1 rounded-full bg-white/5 ring-1 ring-white/10">
                        <Sparkles className="h-3 w-3 text-violet-400" />
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-foreground">
                          Visual Builder
                        </span>
                      </div>
                      <h3 className="text-2xl font-bold mb-2 text-foreground">
                        Build Your Post Workflow
                      </h3>
                      <p className="text-sm text-muted-foreground mb-5">
                        Drag <span className="text-sky-400 font-medium">Caption</span>,
                        <span className="text-violet-400 font-medium"> Media</span>, and
                        <span className="text-emerald-400 font-medium"> Platform</span> nodes to create your post.
                      </p>
                      <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                        <kbd className="px-2 py-1 bg-white/5 ring-1 ring-white/10 rounded text-[10px] font-mono">Space</kbd>
                        <span>+ drag to pan</span>
                        <span className="mx-2 opacity-50">•</span>
                        <kbd className="px-2 py-1 bg-white/5 ring-1 ring-white/10 rounded text-[10px] font-mono">Scroll</kbd>
                        <span>to zoom</span>
                      </div>
                    </div>
                  </div>
                </Reveal>
              </Panel>
            )}

            {isHistoryLoadPending && (
              <div
                role="status"
                aria-live="polite"
                data-testid="canvas-loading-overlay"
                className="absolute inset-0 z-20 flex items-center justify-center bg-background/80"
              >
                <div className="rounded-xl border border-border bg-card px-4 py-2.5 text-sm font-medium text-foreground shadow-lg">
                  Loading workflow...
                </div>
              </div>
            )}
          </ReactFlow>

          {/* Node Library */}
          <NodeLibrary onDragStart={onDragStart} disabled={isHistoryLoadPending} />

          {/* Toolbar */}
          <CanvasToolbar
            workflowName={workflowName}
            onWorkflowNameChange={handleWorkflowNameChange}
            onSave={handleSave}
            onRun={() => void handleRun()}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onZoomIn={() => zoomIn()}
            onZoomOut={() => zoomOut()}
            onFitView={() => fitView({ padding: 0.2 })}
            onClear={handleClear}
            onShowWorkflows={() => setShowWorkflowList(true)}
            onShowShortcuts={() => setShowShortcuts(true)}
            canUndo={canUndo}
            canRedo={historyIndex < history.length - 1}
            zoom={viewport.zoom}
            nodeCount={nodes.length}
            isSaving={saveInFlight}
            isRunning={isExecuting}
            hasUnsavedChanges={hasUnsavedChanges}
            saveDisabled={isHistoryLoadPending || (loadInFlight && !hasUnsavedChanges)}
            disableEditing={isHistoryLoadPending}
          />

          {/* Delete Confirmation Dialog */}
          <DeleteNodeDialog
            open={showDeleteDialog}
            nodeCount={pendingDeleteIds.length}
            onConfirm={confirmDelete}
            onCancel={resetDeleteConfirmation}
          />

          {/* Workflow List Drawer */}
          <WorkflowListDrawer
            open={showWorkflowList}
            onOpenChange={setShowWorkflowList}
            onLoad={handleLoadWorkflow}
            onNew={handleNewWorkflow}
            currentWorkflowId={currentWorkflowId}
            savingWorkflowId={savingWorkflowId}
            isSaving={saveInFlight}
          />

          {/* Keyboard Shortcuts Dialog */}
          <KeyboardShortcutsDialog
            open={showShortcuts}
            onOpenChange={setShowShortcuts}
          />

          <UnsavedChangesDialog
            open={pendingDiscard}
            onCancel={() => {
              pendingUrlLoadTargetRef.current = undefined;
              pendingDiscardRef.current = false;
              cancelDiscard();
            }}
            discardDisabled={saveInFlight}
            onDiscard={() => {
              if (saveInFlightRef.current) return;
              const settled = confirmDiscard(() => {
                debouncedAutoSave.cancel();
                pendingUrlLoadTargetRef.current = undefined;
                pendingDiscardRef.current = false;
                if (pendingDiscardKindRef.current === "navigate") {
                  hasUnsavedChangesRef.current = false;
                  updateBaselineSnapshot(currentSnapshot);
                }
              });
              if (!settled) {
                pendingDiscardRef.current = false;
              }
            }}
          />
        </div>
      </div>
    </TooltipProvider>
  );
}

export function Canvas() {
  return (
    <ReactFlowProvider>
      <CanvasInner />
    </ReactFlowProvider>
  );
}
