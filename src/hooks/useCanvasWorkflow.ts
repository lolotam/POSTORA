import { useTranslation } from "react-i18next";
import { enqueuePostPublish } from "@/features/publishing/infrastructure/enqueuePostPublish";
import { useState, useCallback, useRef, useEffect } from "react";
import { Node, Edge, type Viewport } from "@xyflow/react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useQuotas } from "@/hooks/useQuotas";
import { isMediaQuotaMessage, mediaQuotaHumanMessage } from "@/components/media/uploadErrors";
import {
  parseValidViewport,
  resolvePlatformExecutionScope,
  validateAndNormalizeLoadedGraph,
} from "@/lib/canvas/snapshot";
import { isPermanentSaveFailure, type SaveFailureInfo } from "@/lib/canvas/autosavePolicy";
import type { Json } from "@/integrations/supabase/types";

export interface SaveWorkflowOptions {
  isAutoSave?: boolean;
}

// The outcome of a posts.insert is only trustworthy when the database answers
// with a real PostgreSQL SQLSTATE. Anything else (gateway errors, aborted
// transports, missing rows) leaves the insert in an unknown state: the post may
// or may not have been committed, so the owner must check their posts before
// retrying instead of us deleting media or enqueueing a second publish.
export const CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE =
  "Could not confirm whether the post was created. Check your posts before retrying.";

const POSTGRES_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

// These SQLSTATEs are not rejections: the server cannot tell whether the
// statement committed, so the insert outcome stays unknown instead of being
// reported as a confirmed rollback.
const UNKNOWN_OUTCOME_SQLSTATES = new Set(["08007", "40003"]);

// SQLSTATE class 08 (connection exception) means the session died around the
// statement, so the same "did it commit?" ambiguity applies to every code in it.
const UNKNOWN_OUTCOME_SQLSTATE_CLASS_PREFIX = "08";

function isConfirmedDatabaseError(error: { code?: unknown } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code;
  if (typeof code !== "string") return false;
  // PostgREST client/proxy codes (PGRST*) are not SQLSTATEs, so a failed
  // lookup would otherwise look like a confirmed database rejection.
  if (!POSTGRES_SQLSTATE_PATTERN.test(code) || /^PGRST/i.test(code)) return false;
  if (UNKNOWN_OUTCOME_SQLSTATES.has(code)) return false;
  if (code.startsWith(UNKNOWN_OUTCOME_SQLSTATE_CLASS_PREFIX)) return false;
  return true;
}

class WorkflowSaveError extends Error {
  readonly permanent: boolean;
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, permanent: boolean, status?: number, code?: string) {
    super(message);
    this.permanent = permanent;
    this.status = status;
    this.code = code;
  }
}

export interface WorkflowData {
  id?: string;
  name: string;
  description?: string;
  nodes: Node[];
  edges: Edge[];
  viewport?: Viewport;
}

interface ExecutionResult {
  status: "submitted" | "scheduled" | "failed" | "unknown";
  postId?: string;
  errors?: string[];
}

// The parts a submission fingerprint is built from. They are kept next to the
// fingerprint so a draft that becomes a saved workflow can be re-keyed without
// guessing how the fingerprint was serialized.
interface SubmissionIdentity {
  workflowScope: string;
  platformNodeId: string;
  caption: string;
  platforms: string[];
  mediaFiles: Array<{ url: string; type: string }>;
  selectedAccountIds: string[];
  scheduledAtIso: string | null;
  platformSettings: unknown;
}

// A submission whose outcome could not be confirmed. It keeps the client
// generated post id and the already persisted media rows so a retry can
// reconcile the original transaction instead of creating a duplicate post.
interface PendingUnknownSubmission {
  userId: string;
  fingerprint: string;
  identity: SubmissionIdentity;
  postId: string;
  mediaFileIds: string[];
}

interface ReconciledPost {
  id: string;
  status: string | null;
  scheduled_at: string | null;
}

type PostReconciliation =
  | { status: "found"; post: ReconciledPost }
  | { status: "absent" }
  | { status: "unknown" };

type PostInsertOutcome =
  | { status: "inserted"; postId: string }
  | { status: "rejected"; error: { message?: string; code?: string } }
  | { status: "unknown" };

// Reads the post row of an unconfirmed submission. A failed read is reported as
// unknown so it is never mistaken for an absent row.
async function readPostRow(postId: string): Promise<PostReconciliation> {
  try {
    const { data, error } = await supabase
      .from("posts")
      .select("id, status, scheduled_at")
      .eq("id", postId)
      .maybeSingle();
    if (error) {
      console.error("Post reconciliation read error:", error);
      return { status: "unknown" };
    }
    if (data && typeof data.id === "string" && data.id.length > 0) {
      return {
        status: "found",
        post: {
          id: data.id,
          status: data.status ?? null,
          scheduled_at: data.scheduled_at ?? null,
        },
      };
    }
    return { status: "absent" };
  } catch (readError) {
    console.error("Post reconciliation read failed:", readError);
    return { status: "unknown" };
  }
}

// Inserts the pending post row. The outcome is only "rejected" when the
// database confirmed the refusal, otherwise the commit status stays unknown.
async function insertPendingPost(params: {
  clientPostId: string;
  userId: string;
  caption: string;
  platforms: string[];
  mediaFileIds: string[];
  publishRequestedAtIso: string | null;
  scheduledAtIso: string | null;
  platformSettings: Json;
  selectedAccountIds: string[];
}): Promise<PostInsertOutcome> {
  try {
    const insertResult = await supabase
      .from("posts")
      .insert({
        id: params.clientPostId,
        user_id: params.userId,
        caption: params.caption,
        platforms: params.platforms,
        media_file_ids: params.mediaFileIds.length > 0 ? params.mediaFileIds : null,
        status: "pending",
        publish_requested_at: params.publishRequestedAtIso,
        scheduled_at: params.scheduledAtIso,
        metadata: {
          platform_settings: params.platformSettings,
          source: "canvas",
          selected_account_ids: params.selectedAccountIds,
        },
      })
      .select("id")
      .single();
    const post = (insertResult.data ?? null) as { id?: string } | null;
    const error = (insertResult.error ?? null) as { message?: string; code?: string } | null;
    if (error) {
      return isConfirmedDatabaseError(error)
        ? { status: "rejected", error }
        : { status: "unknown" };
    }
    if (!post || typeof post.id !== "string" || post.id.trim().length === 0) {
      return { status: "unknown" };
    }
    return { status: "inserted", postId: post.id };
  } catch (transportError) {
    console.error("Post insert transport error:", transportError);
    return { status: "unknown" };
  }
}

// Client generated primary key so a retry of the same submission reuses the
// same row instead of inserting a second post for the same content.
function createClientPostId(): string {
  const cryptoRef = globalThis.crypto;
  if (typeof cryptoRef?.randomUUID === "function") {
    return cryptoRef.randomUUID();
  }
  const bytes = new Uint8Array(16);
  cryptoRef.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Identifies the published content so a retry is only reconciled against the
// submission it actually belongs to. The workflow scope and the platform node
// are part of it, so two nodes that carry identical content stay separate
// submissions and a draft is never matched against a saved workflow.
function buildSubmissionFingerprint(identity: SubmissionIdentity): string {
  return JSON.stringify({
    workflowScope: identity.workflowScope,
    platformNodeId: identity.platformNodeId,
    caption: identity.caption,
    platforms: [...identity.platforms].sort(),
    mediaFiles: identity.mediaFiles.map((file) => [file.url, file.type]),
    selectedAccountIds: [...identity.selectedAccountIds].sort(),
    scheduledAtIso: identity.scheduledAtIso,
    platformSettings: identity.platformSettings ?? null,
  });
}

// The scope of a canvas draft that has not been saved as a workflow yet.
const UNSAVED_WORKFLOW_SCOPE = "__unsaved_draft__";

// The number of unconfirmed submissions kept per owner. The oldest entry is
// dropped first, so a long session cannot grow the store without a bound.
const MAX_PENDING_SUBMISSIONS_PER_USER = 32;

// Unconfirmed submissions live outside React state on purpose: leaving the
// canvas (for example to check History) remounts the hook, and the remount
// must not lose the identity a retry needs to reconcile the original post.
const pendingUnknownSubmissionsByUser = new Map<string, Map<string, PendingUnknownSubmission>>();

function readPendingSubmission(userId: string, fingerprint: string): PendingUnknownSubmission | null {
  return pendingUnknownSubmissionsByUser.get(userId)?.get(fingerprint) ?? null;
}

function writePendingSubmission(userId: string, entry: PendingUnknownSubmission): void {
  let store = pendingUnknownSubmissionsByUser.get(userId);
  if (!store) {
    store = new Map<string, PendingUnknownSubmission>();
    pendingUnknownSubmissionsByUser.set(userId, store);
  }
  if (!store.has(entry.fingerprint) && store.size >= MAX_PENDING_SUBMISSIONS_PER_USER) {
    const oldest = store.keys().next();
    if (!oldest.done) store.delete(oldest.value);
  }
  store.set(entry.fingerprint, entry);
}

function deletePendingSubmission(userId: string, fingerprint: string): void {
  const store = pendingUnknownSubmissionsByUser.get(userId);
  if (!store) return;
  store.delete(fingerprint);
  if (store.size === 0) pendingUnknownSubmissionsByUser.delete(userId);
}

function clearPendingSubmissionsForUser(userId: string): void {
  pendingUnknownSubmissionsByUser.delete(userId);
}

// A draft that is saved as a workflow keeps its pending submissions, but the
// scope they are filed under changes with it, so a later retry still finds
// them instead of creating a second post.
function migratePendingSubmissionScope(userId: string, fromScope: string, toScope: string): void {
  const store = pendingUnknownSubmissionsByUser.get(userId);
  if (!store || store.size === 0) return;
  for (const entry of Array.from(store.values())) {
    if (entry.identity.workflowScope !== fromScope) continue;
    store.delete(entry.fingerprint);
    const identity: SubmissionIdentity = { ...entry.identity, workflowScope: toScope };
    const fingerprint = buildSubmissionFingerprint(identity);
    store.set(fingerprint, { ...entry, fingerprint, identity });
  }
}

// The owner observed in the last auth event. `undefined` means "not known
// yet", which is different from `null`, which means "known to be gone".
let lastObservedAuthUserId: string | null | undefined = undefined;
let canvasAuthListenerSubscription: { unsubscribe?: () => void } | null = null;

function handleCanvasAuthStateChange(
  event: string,
  session: { user?: { id?: string | null } | null } | null,
): void {
  const nextUserId =
    typeof session?.user?.id === "string" && session.user.id.length > 0 ? session.user.id : null;

  if (event === "SIGNED_OUT") {
    const outgoingUserId = lastObservedAuthUserId ?? null;
    lastObservedAuthUserId = null;
    if (outgoingUserId) {
      clearPendingSubmissionsForUser(outgoingUserId);
    } else {
      // Nobody is authenticated anymore, so no unconfirmed submission can be
      // reconciled against its owner any more.
      pendingUnknownSubmissionsByUser.clear();
    }
    return;
  }

  if (
    lastObservedAuthUserId !== undefined &&
    lastObservedAuthUserId !== null &&
    lastObservedAuthUserId !== nextUserId
  ) {
    // A different owner can never own the pending submission.
    clearPendingSubmissionsForUser(lastObservedAuthUserId);
  }
  lastObservedAuthUserId = nextUserId;
}

function ensureCanvasAuthListener(): void {
  if (typeof window === "undefined" || canvasAuthListenerSubscription !== null) return;
  if (typeof supabase?.auth?.onAuthStateChange !== "function") return;
  const result = supabase.auth.onAuthStateChange((event, session) => {
    handleCanvasAuthStateChange(event, session);
  });
  canvasAuthListenerSubscription = result?.data?.subscription ?? {};
}

// Clears the module state so a test starts from a clean slate.
export function __resetPendingCanvasSubmissionsForTests(): void {
  pendingUnknownSubmissionsByUser.clear();
  lastObservedAuthUserId = undefined;
}

// The post list must show the reconciled row, whether it was scheduled or
// handed over to the publishing queue.
function invalidatePostQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: ["posts"] });
  queryClient.invalidateQueries({ queryKey: ["platform-posts"] });
}

type PlatformNodeData = {
  selectedAccountIds?: string[];
  enabledPlatforms?: string[];
  settings?: Json;
  scheduledAt?: string;
};

async function cleanupCreatedMediaRows(mediaFileIds: string[]): Promise<void> {
  if (mediaFileIds.length === 0) return;
  try {
    const cleanupResult = await supabase
      .from("media_files")
      .delete()
      .in("id", mediaFileIds);
    if (cleanupResult?.error) {
      console.error("Media cleanup error:", cleanupResult.error);
    }
  } catch (cleanupError) {
    console.error("Media cleanup error:", cleanupError);
  }
}

async function persistWorkflowMediaFiles(
  userId: string,
  mediaFiles: ReadonlyArray<{ url: string; type: string }>,
): Promise<string[]> {
  if (mediaFiles.length === 0) return [];

  const rows = mediaFiles.map((media) => ({
    user_id: userId,
    file_path: media.url,
    file_type: media.type,
    mime_type: media.type === "video" ? "video/mp4" : "image/jpeg",
  }));

  const { data: mediaRecords, error } = await supabase
    .from("media_files")
    .insert(rows)
    .select("id");

  if (error) {
    console.error("Media insert error:", error);
    throw new Error(
      isMediaQuotaMessage(error.message)
        ? mediaQuotaHumanMessage(error.message)
        : error.message || "Failed to save media attachment.",
    );
  }

  const mediaFileIds = Array.isArray(mediaRecords)
    ? mediaRecords
        .map((record) => record?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];

  if (mediaFileIds.length !== mediaFiles.length) {
    await cleanupCreatedMediaRows(mediaFileIds);
    throw new Error("Failed to save media attachment.");
  }

  return mediaFileIds;
}

export function useCanvasWorkflow() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { t } = useTranslation("common");
  const queryClient = useQueryClient();
  const { canCreatePost } = useQuotas();
  const [isSaving, setIsSaving] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [currentWorkflowId, setCurrentWorkflowId] = useState<string | null>(null);
  // Separate active canvas session identity from overlapping load request ordering so a
  // failing load does not invalidate an in-flight insert of the currently displayed draft.
  const sessionEpochRef = useRef(0);
  const loadEpochRef = useRef(0);
  const isMountedRef = useRef(true);
  const wasUnmountedRef = useRef(false);
  const savingRef = useRef(false);
  const executingRef = useRef(false);
  const lastSaveFailureRef = useRef<SaveFailureInfo | null>(null);
  // The owner of the mounted session. It only tracks transitions, so a remount
  // never drops the pending submissions of the owner that is still signed in.
  const observedUserIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    ensureCanvasAuthListener();
    const previousUserId = observedUserIdRef.current;
    const nextUserId = user?.id ?? null;
    observedUserIdRef.current = nextUserId;
    if (previousUserId !== undefined && previousUserId !== null && previousUserId !== nextUserId) {
      // A different owner can never own the pending submission.
      clearPendingSubmissionsForUser(previousUserId);
    }
  }, [user?.id]);

  useEffect(() => {
    isMountedRef.current = true;
    if (wasUnmountedRef.current) {
      wasUnmountedRef.current = false;
      setIsLoading(false);
    }
    return () => {
      isMountedRef.current = false;
      wasUnmountedRef.current = true;
      loadEpochRef.current += 1;
    };
  }, []);

  const getLastSaveFailure = useCallback(() => lastSaveFailureRef.current, []);

  const cancelPendingLoad = useCallback(() => {
    loadEpochRef.current += 1;
    if (isMountedRef.current) {
      setIsLoading(false);
    }
  }, []);

  // Unknown publish outcome: keep the already-committed media rows, reconcile the
  // post list in the UI and tell the owner to check before retrying. The explicit
  // `never` annotation lets the compiler treat the call as the end of the branch.
  const throwUnknownPostOutcome: () => never = useCallback((): never => {
    invalidatePostQueries(queryClient);
    throw new Error(CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE);
  }, [queryClient]);

  const invalidateSaveSession = useCallback(() => {
    sessionEpochRef.current += 1;
    // The pending submissions are deliberately kept: they belong to a publish
    // attempt, not to the canvas draft that is being discarded.
  }, []);

  const commitLoadedWorkflowId = useCallback((workflowId: string) => {
    sessionEpochRef.current += 1;
    setCurrentWorkflowId(workflowId);
  }, []);

  const selectWorkflowId = useCallback((id: string | null) => {
    cancelPendingLoad();
    sessionEpochRef.current += 1;
    setCurrentWorkflowId(id);
  }, [cancelPendingLoad]);

  const saveWorkflow = useCallback(async (
    workflow: WorkflowData,
    options?: SaveWorkflowOptions,
  ): Promise<string | null> => {
    if (!user) {
      lastSaveFailureRef.current = { message: "Login required", permanent: true, status: 401 };
      if (!options?.isAutoSave) {
        toast({ title: "Login required", variant: "destructive" });
      }
      return null;
    }
    if (savingRef.current) {
      return null;
    }

    savingRef.current = true;
    lastSaveFailureRef.current = null;
    const saveSession = sessionEpochRef.current;
    setIsSaving(true);
    try {
      const normalized = validateAndNormalizeLoadedGraph(workflow.nodes, workflow.edges);
      if (!normalized) {
        throw new WorkflowSaveError("Invalid workflow graph data", true);
      }
      const cleanNodes = normalized.nodes;
      const cleanEdges = normalized.edges;
      const workflowData = {
        user_id: user.id,
        name: workflow.name || "Untitled Workflow",
        description: workflow.description || null,
        nodes: cleanNodes as unknown as Json,
        edges: cleanEdges as unknown as Json,
        viewport: workflow.viewport || { x: 0, y: 0, zoom: 1 },
        updated_at: new Date().toISOString(),
      };

      let result;
      if (workflow.id || currentWorkflowId) {
        const { data, error, status } = await supabase
          .from("workflows")
          .update(workflowData)
          .eq("id", workflow.id || currentWorkflowId)
          .select("id")
          .single();
        if (error) {
          throw new WorkflowSaveError(error.message, isPermanentSaveFailure(error, status), status, error.code);
        }
        result = data;
      } else {
        const { data, error, status } = await supabase
          .from("workflows")
          .insert(workflowData)
          .select("id")
          .single();
        if (error) {
          throw new WorkflowSaveError(error.message, isPermanentSaveFailure(error, status), status, error.code);
        }
        result = data;
        if (sessionEpochRef.current === saveSession) {
          setCurrentWorkflowId(result.id);
          // The draft becomes a workflow, so the pending submissions of the
          // unsaved draft are re-keyed to the workflow id. A retry after the
          // save still finds them instead of creating a second post.
          migratePendingSubmissionScope(user.id, UNSAVED_WORKFLOW_SCOPE, result.id);
        }
      }

      toast({ title: "Workflow saved" });
      queryClient.invalidateQueries({ queryKey: ["workflows"] });
      return result.id;
    } catch (error: unknown) {
      console.error("Save workflow error:", error);
      const message = error instanceof Error ? error.message : String(error);
      const permanent = error instanceof WorkflowSaveError ? error.permanent : isPermanentSaveFailure(error);
      const status = error instanceof WorkflowSaveError ? error.status : undefined;
      const code = error instanceof WorkflowSaveError ? error.code : undefined;
      lastSaveFailureRef.current = { message, permanent, status, code };
      if (!(options?.isAutoSave && permanent)) {
        toast({
          title: "Save failed",
          description: message,
          variant: "destructive",
        });
      }
      return null;
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [user, currentWorkflowId, toast, queryClient]);

  const loadWorkflow = useCallback(async (workflowId: string): Promise<WorkflowData | null> => {
    if (!isMountedRef.current) {
      return null;
    }
    if (!user) {
      toast({ title: "Login required", variant: "destructive" });
      return null;
    }

    const loadEpoch = ++loadEpochRef.current;
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from("workflows")
        .select("*")
        .eq("id", workflowId)
        .eq("user_id", user.id)
        .single();

      if (!isMountedRef.current || loadEpochRef.current !== loadEpoch) {
        return null;
      }
      if (error) throw new Error(error.message);

      const normalized = validateAndNormalizeLoadedGraph(data.nodes, data.edges);
      if (!normalized) {
        throw new Error("Invalid workflow graph data");
      }

      return {
        id: data.id,
        name: data.name,
        description: data.description || undefined,
        nodes: normalized.nodes,
        edges: normalized.edges,
        viewport: parseValidViewport(data.viewport),
      };
    } catch (error: unknown) {
      if (!isMountedRef.current || loadEpochRef.current !== loadEpoch) {
        return null;
      }
      console.error("Load workflow error:", error);
      toast({ title: "Load failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return null;
    } finally {
      if (isMountedRef.current && loadEpochRef.current === loadEpoch) {
        setIsLoading(false);
      }
    }
  }, [user, toast]);

  const listWorkflows = useCallback(async () => {
    if (!user) return [];
    try {
      const { data, error } = await supabase
        .from("workflows")
        .select("id, name, description, updated_at, created_at")
        .eq("user_id", user.id)
        .order("updated_at", { ascending: false });
      if (error) throw error;
      return data || [];
    } catch (error: unknown) {
      console.error("List workflows error:", error);
      return [];
    }
  }, [user]);

  // A post that is running is reported as submitted: the pending submission is
  // dropped and the owner is told it is being published.
  const reportSubmittedPost = useCallback((params: {
    postId: string;
    userId: string;
    fingerprint: string;
  }): ExecutionResult => {
    deletePendingSubmission(params.userId, params.fingerprint);
    toast({ title: t("publishing.submitted", "Submitted, publishing") });
    invalidatePostQueries(queryClient);
    return { status: "submitted", postId: params.postId };
  }, [toast, queryClient, t]);

  // Finishes a submission whose post row turned out to exist already: the post
  // is scheduled, handed over to the publishing queue, or reported as running.
  const completeReconciledPost = useCallback(async (params: {
    existingPost: ReconciledPost;
    scheduledTime: Date | null;
    userId: string;
    fingerprint: string;
  }): Promise<ExecutionResult> => {
    const status = params.existingPost.status;
    const existingScheduledAt = params.existingPost.scheduled_at
      ? new Date(params.existingPost.scheduled_at)
      : null;
    const displayTime = params.scheduledTime ?? existingScheduledAt;

    // The status of the row decides the outcome: a failed attempt must never be
    // reported as a scheduled or as a submitted post.
    if (status === "failed" || status === "cancelled" || status === "rejected") {
      deletePendingSubmission(params.userId, params.fingerprint);
      invalidatePostQueries(queryClient);
      throw new Error(
        "The previous post attempt failed during publishing. Check History before retrying.",
      );
    }

    if (status === "scheduled" || (status === "pending" && displayTime !== null)) {
      deletePendingSubmission(params.userId, params.fingerprint);
      toast({
        title: "Post scheduled!",
        ...(displayTime
          ? {
              description: `Your post will be published on ${displayTime.toLocaleDateString()} at ${displayTime.toLocaleTimeString()}.`,
            }
          : {}),
      });
      invalidatePostQueries(queryClient);
      return { status: "scheduled", postId: params.existingPost.id };
    }

    if (status === "pending") {
      const reconciledAcceptance = await enqueuePostPublish({
        postId: params.existingPost.id,
        mode: "publish_now",
      });
      if (reconciledAcceptance.accepted === false) {
        // The publish request was not confirmed, so the retry identity is kept
        // and the next retry reconciles the same post.
        throw new Error(
          t(
            "publishing.unconfirmed",
            "Could not confirm the publish request. Check History for its status.",
          ),
        );
      }
      return reportSubmittedPost({
        postId: params.existingPost.id,
        userId: params.userId,
        fingerprint: params.fingerprint,
      });
    }

    if (status === "processing" || status === "completed" || status === "published") {
      return reportSubmittedPost({
        postId: params.existingPost.id,
        userId: params.userId,
        fingerprint: params.fingerprint,
      });
    }

    // An unknown or unrecognized status says nothing about the row, so the
    // outcome stays unknown and the retry identity is kept.
    throwUnknownPostOutcome();
  }, [toast, queryClient, t, reportSubmittedPost, throwUnknownPostOutcome]);

  // Finishes a submission whose post row was just written. The row is either
  // scheduled, handed over to the publishing queue, or reported as unknown so
  // the owner checks their posts before retrying.
  const completePendingPostInsert = useCallback(async (params: {
    insertOutcome: PostInsertOutcome;
    userId: string;
    fingerprint: string;
    identity: SubmissionIdentity;
    clientPostId: string;
    mediaFileIds: string[];
    scheduledTime: Date | null;
    matchingPendingSubmission: PendingUnknownSubmission | null;
  }): Promise<ExecutionResult> => {
    const { insertOutcome } = params;

    if (insertOutcome.status === "rejected") {
      if (params.matchingPendingSubmission) {
        // The original transaction may have committed between the read and this
        // insert, so the row is read again before the rejection of the retry is
        // trusted.
        const retryReconciliation = await readPostRow(params.clientPostId);
        if (retryReconciliation.status === "found") {
          return await completeReconciledPost({
            existingPost: retryReconciliation.post,
            scheduledTime: params.scheduledTime,
            userId: params.userId,
            fingerprint: params.fingerprint,
          });
        }
        // The fate of the original attempt is still unknown, so it must not be
        // reported as a confirmed failure. The pending submission is kept.
        throwUnknownPostOutcome();
      }
      // A fresh attempt that the database confirmed as rejected has failed.
      throw new Error(insertOutcome.error.message || "Failed to create post.");
    }

    if (insertOutcome.status === "unknown") {
      // The acknowledgement was lost. The identity of the attempt is kept, so a
      // retry reconciles this post instead of creating a second one.
      writePendingSubmission(params.userId, {
        userId: params.userId,
        fingerprint: params.fingerprint,
        identity: params.identity,
        postId: params.clientPostId,
        mediaFileIds: params.mediaFileIds,
      });
      throwUnknownPostOutcome();
    }

    const postId = insertOutcome.postId;

    if (params.scheduledTime) {
      deletePendingSubmission(params.userId, params.fingerprint);
      toast({
        title: "Post scheduled!",
        description: `Your post will be published on ${params.scheduledTime.toLocaleDateString()} at ${params.scheduledTime.toLocaleTimeString()}.`,
      });
      return { status: "scheduled", postId };
    }

    // The retry identity is kept until the publish handoff is confirmed, so a
    // lost acknowledgement cannot turn the next retry into a second post and a
    // second media batch.
    writePendingSubmission(params.userId, {
      userId: params.userId,
      fingerprint: params.fingerprint,
      identity: params.identity,
      postId,
      mediaFileIds: params.mediaFileIds,
    });

    const acceptance = await enqueuePostPublish({ postId, mode: "publish_now" });
    if (acceptance.accepted === false) {
      // The publish request was not confirmed, so the pending submission is
      // kept and the next retry reconciles the same post.
      throw new Error(
        t("publishing.unconfirmed", "Could not confirm the publish request. Check History for its status."),
      );
    }
    return reportSubmittedPost({
      postId,
      userId: params.userId,
      fingerprint: params.fingerprint,
    });
  }, [toast, t, completeReconciledPost, reportSubmittedPost, throwUnknownPostOutcome]);


  const executeWorkflow = useCallback(async (
    nodes: Node[],
    edges: Edge[],
    scheduledAt?: Date,
    targetPlatformNodeId?: string
  ): Promise<ExecutionResult> => {
    if (!user) {
      toast({ title: "Login required", variant: "destructive" });
      return { status: "failed", errors: ["Not authenticated"] };
    }
    if (executingRef.current) {
      return { status: "failed", errors: [] };
    }

    executingRef.current = true;
    setIsExecuting(true);

    try {
      // The scope, the validation and the fingerprint are resolved without a
      // single await. That keeps the quota check the first awaited step of a
      // fresh submission, and it lets an already committed row be reconciled
      // before the quota is looked at at all.
      const scope = resolvePlatformExecutionScope(nodes, edges, targetPlatformNodeId);
      if (!scope) {
        throw new Error("No Platform node found. Add a Platform node to publish.");
      }
      const { platformNode, textCaptionNode, captionNode, mediaNode } = scope;

      const platformData = platformNode.data as PlatformNodeData;
      const selectedAccountIds: string[] = platformData.selectedAccountIds || [];
      const enabledPlatforms: string[] = platformData.enabledPlatforms || [];
      const platformSettings = platformData.settings || {};
      const scheduledTime = scheduledAt || (platformData.scheduledAt ? new Date(platformData.scheduledAt) : null);

      if (selectedAccountIds.length === 0 && enabledPlatforms.length === 0) {
        throw new Error("No accounts selected. Enable at least one platform account.");
      }

      // Get caption from text caption node
      const captionData = textCaptionNode?.data as { caption?: string } | undefined;
      const caption = captionData?.caption || "";

      // Get media files from media node
      const mediaData = mediaNode?.data as { mediaFiles?: { url: string; type: string }[] } | undefined;
      const mediaFiles = [...(mediaData?.mediaFiles || [])];

      // Also check image gen node for generated images
      const imageGenData = captionNode?.data as { generatedImage?: unknown } | undefined;
      if (typeof imageGenData?.generatedImage === "string" && imageGenData.generatedImage.trim()) {
        const generatedImageUrl = imageGenData.generatedImage.trim();
        if (!mediaFiles.some((file) => file.url === generatedImageUrl)) {
          mediaFiles.push({ url: generatedImageUrl, type: "image" });
        }
      }

      if (!caption.trim() && mediaFiles.length === 0) {
        throw new Error("Add a caption or media to publish.");
      }

      const platforms = enabledPlatforms.length > 0 ? enabledPlatforms : [...new Set(selectedAccountIds.map(() => 'unknown'))];

      const scheduledAtIso = scheduledTime ? scheduledTime.toISOString() : null;
      const publishRequestedAtIso = scheduledTime ? null : new Date().toISOString();

      const identity: SubmissionIdentity = {
        workflowScope: currentWorkflowId ?? UNSAVED_WORKFLOW_SCOPE,
        platformNodeId: platformNode.id,
        caption,
        platforms,
        mediaFiles,
        selectedAccountIds,
        scheduledAtIso,
        platformSettings,
      };
      const fingerprint = buildSubmissionFingerprint(identity);

      // Only the very same submission is reconciled. Anything else starts a new
      // post, and the pending submissions of the other branches are kept.
      const matchingPendingSubmission = readPendingSubmission(user.id, fingerprint);

      // The previous attempt may have committed after the acknowledgement was
      // lost, so the original row is read before anything is inserted again.
      const reconciliation = matchingPendingSubmission
        ? await readPostRow(matchingPendingSubmission.postId)
        : null;
      if (reconciliation) {
        if (reconciliation.status === "unknown") {
          // A failed read must never be read as an absent row.
          throwUnknownPostOutcome();
        }
        if (reconciliation.status === "found") {
          return await completeReconciledPost({
            existingPost: reconciliation.post,
            scheduledTime,
            userId: user.id,
            fingerprint,
          });
        }
      }

      const quotaCheck = await canCreatePost();
      if (!quotaCheck.allowed) {
        toast({
          title: "Post limit reached",
          description: quotaCheck.message || "You've reached your post quota.",
          variant: "destructive",
        });
        return { status: "failed", errors: [quotaCheck.message || "Post quota exceeded"] };
      }

      // The same ids are reused when a previous attempt is reconciled, so a
      // late commit of the original transaction cannot turn into a duplicate
      // post, and the already persisted media rows are not written a second
      // time.
      const clientPostId = matchingPendingSubmission
        ? matchingPendingSubmission.postId
        : createClientPostId();
      const mediaFileIds = matchingPendingSubmission
        ? matchingPendingSubmission.mediaFileIds
        : await persistWorkflowMediaFiles(user.id, mediaFiles);

      const insertOutcome = await insertPendingPost({
        clientPostId,
        userId: user.id,
        caption,
        platforms,
        mediaFileIds,
        publishRequestedAtIso,
        scheduledAtIso,
        platformSettings,
        selectedAccountIds,
      });

      return await completePendingPostInsert({
        insertOutcome,
        userId: user.id,
        fingerprint,
        identity,
        clientPostId,
        mediaFileIds,
        scheduledTime,
        matchingPendingSubmission,
      });
    } catch (error: unknown) {
      console.error("Execute workflow error:", error);
      const message = error instanceof Error ? error.message : String(error);
      if (message === CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE) {
        // The publish outcome is unknown, so it must not be reported as a failure.
        toast({ title: "Publish status unconfirmed", description: message, variant: "destructive" });
        return { status: "unknown", errors: [message] };
      }
      toast({ title: "Execution failed", description: message, variant: "destructive" });
      return { status: "failed", errors: [message] };
    } finally {
      executingRef.current = false;
      setIsExecuting(false);
    }
  }, [user, toast, canCreatePost, throwUnknownPostOutcome, completeReconciledPost, completePendingPostInsert, currentWorkflowId]);

  const createExecution = useCallback(async (
    workflowId: string,
    status: "pending" | "running" | "completed" | "failed",
    summary?: Json,
    errorMessage?: string
  ) => {
    if (!user || !workflowId) return null;
    try {
      const { data, error } = await supabase
        .from("workflow_executions")
        .insert({
          workflow_id: workflowId,
          user_id: user.id,
          status,
          started_at: new Date().toISOString(),
          completed_at: status === "completed" || status === "failed" ? new Date().toISOString() : null,
          execution_summary: summary || {},
          error_message: errorMessage || null,
        })
        .select("id")
        .single();
      if (error) throw error;
      return data.id;
    } catch (error) {
      console.error("Create execution error:", error);
      return null;
    }
  }, [user]);

  return {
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
    listWorkflows,
    executeWorkflow,
    createExecution,
    setCurrentWorkflowId: selectWorkflowId,
  };
}
