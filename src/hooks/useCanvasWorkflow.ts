import { useTranslation } from "react-i18next";
import { enqueuePostPublish } from "@/features/publishing/infrastructure/enqueuePostPublish";
import { useState, useCallback, useRef, useEffect } from "react";
import { Node, Edge, type Viewport } from "@xyflow/react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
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

function isConfirmedDatabaseError(error: { code?: unknown } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code;
  if (typeof code !== "string") return false;
  // PostgREST client/proxy codes (PGRST*) are not SQLSTATEs, so a failed
  // lookup would otherwise look like a confirmed database rejection.
  if (!POSTGRES_SQLSTATE_PATTERN.test(code) || /^PGRST/i.test(code)) return false;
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
  status: "submitted" | "scheduled" | "failed";
  postId?: string;
  errors?: string[];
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
  // post list in the UI and tell the owner to check before retrying.
  const throwUnknownPostOutcome = useCallback((): never => {
    queryClient.invalidateQueries({ queryKey: ["posts"] });
    queryClient.invalidateQueries({ queryKey: ["platform-posts"] });
    throw new Error(CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE);
  }, [queryClient]);

  const invalidateSaveSession = useCallback(() => {
    sessionEpochRef.current += 1;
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
      const quotaCheck = await canCreatePost();
      if (!quotaCheck.allowed) {
        toast({
          title: "Post limit reached",
          description: quotaCheck.message || "You've reached your post quota.",
          variant: "destructive",
        });
        return { status: "failed", errors: [quotaCheck.message || "Post quota exceeded"] };
      }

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

      // Create media file records
      const mediaFileIds = await persistWorkflowMediaFiles(user.id, mediaFiles);

      // Create the post
      let post: { id: string } | null = null;
      let postError: { message?: string; code?: string } | null = null;
      try {
        const insertResult = await supabase
          .from("posts")
          .insert({
            user_id: user.id,
            caption,
            platforms: platforms as string[],
            media_file_ids: mediaFileIds.length > 0 ? mediaFileIds : null,
            status: "pending",
            publish_requested_at: publishRequestedAtIso,
            scheduled_at: scheduledAtIso,
            metadata: {
              platform_settings: platformSettings,
              source: "canvas",
              selected_account_ids: selectedAccountIds,
            },
          })
          .select("id")
          .single();
        post = (insertResult.data ?? null) as { id: string } | null;
        postError = (insertResult.error ?? null) as { message?: string; code?: string } | null;
      } catch (transportError) {
        console.error("Post insert transport error:", transportError);
        // The transport failed, so the insert may or may not have committed.
        throwUnknownPostOutcome();
      }

      if (postError) {
        if (isConfirmedDatabaseError(postError)) {
          throw new Error(postError.message || "Failed to create post.");
        }
        throwUnknownPostOutcome();
      }

      if (!post || typeof post.id !== "string" || post.id.trim().length === 0) {
        throwUnknownPostOutcome();
      }

      if (scheduledTime) {
        toast({ 
          title: "Post scheduled!", 
          description: `Your post will be published on ${scheduledTime.toLocaleDateString()} at ${scheduledTime.toLocaleTimeString()}.` 
        });
        return { status: "scheduled", postId: post.id };
      }

      const acceptance = await enqueuePostPublish({ postId: post.id, mode: "publish_now" });
      if (acceptance.accepted === false) {
        throw new Error(t("publishing.unconfirmed", "Could not confirm the publish request. Check History for its status."));
      }
      toast({ title: t("publishing.submitted", "Submitted, publishing") });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
      queryClient.invalidateQueries({ queryKey: ["platform-posts"] });

      return { status: "submitted", postId: post.id };
    } catch (error: unknown) {
      console.error("Execute workflow error:", error);
      toast({ title: "Execution failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return { status: "failed", errors: [error instanceof Error ? error.message : String(error)] };
    } finally {
      executingRef.current = false;
      setIsExecuting(false);
    }
  }, [user, toast, queryClient, canCreatePost, t, throwUnknownPostOutcome]);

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
