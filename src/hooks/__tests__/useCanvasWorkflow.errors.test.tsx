import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import {
  useCanvasWorkflow,
  CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
  CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE,
  CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE,
  CANVAS_PUBLISH_STEP_TIMEOUT_MS,
  CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE,
  CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE,
  __resetPendingCanvasSubmissionsForTests,
} from "../useCanvasWorkflow";

const { toast, authState, quotaState, authListenerState, translationState } = vi.hoisted(() => ({
  toast: vi.fn(),
  authState: { user: { id: "user-1" } as { id: string } | null },
  quotaState: {
    canCreatePost: vi.fn(async () => ({ allowed: true })),
  },
  authListenerState: {
    handler: null as ((event: string, session: { user?: { id?: string | null } | null } | null) => void) | null,
  },
  // The translations of the keys the hook reads. A key without an entry falls
  // back to the English default of the hook, so only a test that overrides a
  // key sees a different message.
  translationState: { overrides: {} as Record<string, string> },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => translationState.overrides[key] ?? fallback ?? key,
  }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
    functions: { invoke: vi.fn() },
    auth: {
      onAuthStateChange: vi.fn((handler: typeof authListenerState.handler) => {
        authListenerState.handler = handler;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      }),
    },
  },
}));

// Supply the authenticated user, quota response and notification sink without
// mounting the application providers or contacting their backing services.
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: authState.user }),
}));
vi.mock("@/hooks/useQuotas", () => ({
  useQuotas: () => ({ canCreatePost: quotaState.canCreatePost }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

describe("Canvas workflow database errors", () => {
  const message = "permission denied for table workflows";

  beforeEach(() => {
    vi.clearAllMocks();
    __resetPendingCanvasSubmissionsForTests();
    const query = {
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      // PostgREST returns a plain JSON error unless throwOnError is enabled.
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { message, code: "42501", details: "", hint: "" },
      }),
    };
    (supabase.from as Mock).mockReturnValue(query);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(["insert", "update", "load", "publish"] as const)(
    "preserves the database message when %s fails",
    async (operation) => {
      const queryClient = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children);
      const { result } = renderHook(() => useCanvasWorkflow(), { wrapper });

      await act(async () => {
        if (operation === "load") {
          expect(await result.current.loadWorkflow("workflow-1")).toBeNull();
        } else if (operation === "publish") {
          const outcome = await result.current.executeWorkflow([
            { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Publish me" } },
            { id: "platform-1", type: "platform", position: { x: 200, y: 0 }, data: { enabledPlatforms: ["facebook"] } },
          ], []);
          expect(outcome).toEqual({ status: "failed", errors: [message] });
        } else {
          expect(await result.current.saveWorkflow({
            id: operation === "update" ? "workflow-1" : undefined,
            name: "Workflow", nodes: [], edges: [],
          })).toBeNull();
        }
      });

      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        description: message, variant: "destructive",
      }));
    },
  );
});


describe("Canvas publish submission", () => {
  const nodes = [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Ready to post" } },
    { id: "platform-1", type: "platform", position: { x: 200, y: 0 }, data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["account-1"] } },
  ];
  const insert = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (supabase.functions.invoke as Mock).mockReset();
    __resetPendingCanvasSubmissionsForTests();
    insert.mockReturnValue({ select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) });
    (supabase.from as Mock).mockReturnValue({ insert });
  });

  function renderWorkflow() {
    const client = new QueryClient();
    return {
      client,
      ...renderHook(() => useCanvasWorkflow(), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) }),
    };
  }

  const batchNodes = [
    ...nodes,
    { id: "media", type: "media", position: { x: 0, y: 120 }, data: {
      mediaFiles: [{ id: "file-1", url: "https://cdn.example.com/attachment.jpg", type: "image" }],
    } },
    { id: "image-gen", type: "caption", position: { x: 0, y: 240 }, data: {
      generatedImage: "https://cdn.example.com/generated.jpg",
    } },
  ];
  const batchRequest = { body: { action: "check_batch", count: 2 }, signal: expect.any(AbortSignal) };
  const batchAllowed = { data: { success: true, allowed: true }, error: null };

  it("counts generated media, refuses unavailable preflight without writes, and releases the attempt", async () => {
    const invoke = supabase.functions.invoke as Mock;
    invoke.mockResolvedValueOnce({ data: null, error: new FunctionsHttpError(Response.json({
      error: "private database details",
    }, { status: 503 })) });
    const mediaInsert = vi.fn(() => ({ select: async () => ({ data: [{ id: "media-1" }, { id: "media-2" }], error: null }) }));
    (supabase.from as Mock).mockImplementation((table: string) => ({ insert: table === "media_files" ? mediaInsert : insert }));
    const { result } = renderWorkflow();

    let outcome: Awaited<ReturnType<typeof result.current.executeWorkflow>> | undefined;
    await act(async () => { outcome = await result.current.executeWorkflow(batchNodes, []); });
    expect(mediaInsert).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: "failed",
      errors: ["Could not check the upload limit. Please try again."],
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
    expect(result.current.isExecuting).toBe(false);

    invoke.mockResolvedValueOnce(batchAllowed).mockResolvedValueOnce({
      data: { accepted: true, post_id: "post-1", status: "processing" }, error: null,
    });
    await act(async () => {
      expect(await result.current.executeWorkflow(batchNodes, [])).toEqual({ status: "submitted", postId: "post-1" });
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "media-direct-upload", batchRequest);
    expect(mediaInsert).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ file_path: "https://cdn.example.com/attachment.jpg" }),
      expect.objectContaining({ file_path: "https://cdn.example.com/generated.jpg" }),
    ]);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ media_file_ids: ["media-1", "media-2"] }));
  });

  it("does not write media when Canvas signs out during an otherwise successful preflight", async () => {
    const invoke = supabase.functions.invoke as Mock;
    let allowBatch!: (response: typeof batchAllowed) => void;
    const pendingResponse = new Promise<typeof batchAllowed>((resolve) => { allowBatch = resolve; });
    let preflightStarted!: () => void;
    const started = new Promise<void>((resolve) => { preflightStarted = resolve; });
    invoke.mockImplementation((name: string) => {
      if (name !== "media-direct-upload") throw new Error(`Unexpected function: ${name}`);
      preflightStarted();
      return pendingResponse;
    });
    const { result } = renderWorkflow();
    let run!: ReturnType<typeof result.current.executeWorkflow>;
    await act(async () => {
      run = result.current.executeWorkflow(batchNodes, []);
      await Promise.race([started, run]);
    });
    try {
      expect(insert).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
    } catch (error) {
      await act(async () => { allowBatch(batchAllowed); await run; });
      throw error;
    }

    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
      allowBatch(batchAllowed);
      expect((await run).status).toBe("failed");
    });
    expect(insert).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("inserts a durable pending request, submits it, and never claims publication", async () => {
    (supabase.functions.invoke as Mock).mockResolvedValue({ data: { accepted: true, post_id: "post-1", status: "processing" }, error: null });
    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(nodes, [])).toEqual({ status: "submitted", postId: "post-1" });
    });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ status: "pending", scheduled_at: null, publish_requested_at: expect.any(String) }));
    expect(supabase.from).not.toHaveBeenCalledWith("platform_posts");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Submitted, publishing" }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Published!" }));
  });

  it("reports enqueue refusal as an error without a submitted toast", async () => {
    (supabase.functions.invoke as Mock).mockResolvedValue({ data: null, error: new Error("offline") });
    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(nodes, [])).toEqual({ status: "failed", errors: ["Could not confirm the publish request. Check History for its status."] });
    });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Submitted, publishing" }));
  });

  it("keeps scheduled posts free of immediate requests and platform placeholder rows", async () => {
    const { result } = renderWorkflow();
    const scheduledAt = new Date("2026-12-01T10:00:00Z");
    await act(async () => {
      expect(await result.current.executeWorkflow(nodes, [], scheduledAt)).toEqual({ status: "scheduled", postId: "post-1" });
    });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ status: "pending", scheduled_at: scheduledAt.toISOString(), publish_requested_at: null }));
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(supabase.from).not.toHaveBeenCalledWith("platform_posts");
  });

  it("ignores concurrent executeWorkflow calls while quota check is still pending so only one post is created (F1)", async () => {
    let resolveQuota!: (value: { allowed: boolean }) => void;
    quotaState.canCreatePost.mockImplementationOnce(
      () =>
        new Promise<{ allowed: boolean }>((resolve) => {
          resolveQuota = resolve;
        }),
    );
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: "post-1", status: "processing" },
      error: null,
    });
    const { result } = renderWorkflow();

    let firstRun!: ReturnType<typeof result.current.executeWorkflow>;
    let secondRun!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      firstRun = result.current.executeWorkflow(nodes, []);
      secondRun = result.current.executeWorkflow(nodes, []);
    });
    expect(result.current.isExecuting).toBe(true);
    expect(quotaState.canCreatePost).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveQuota({ allowed: true });
      const [firstOutcome, secondOutcome] = await Promise.all([firstRun, secondRun]);
      expect(firstOutcome).toEqual({ status: "submitted", postId: "post-1" });
      expect(secondOutcome).toEqual({ status: "failed", errors: [] });
    });

    expect(insert).toHaveBeenCalledTimes(1);
    expect(result.current.isExecuting).toBe(false);
  });

  it("scopes execution to the targeted platform node when multiple platform nodes exist (#599 item 1)", async () => {
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: "post-1", status: "processing" },
      error: null,
    });
    const { result } = renderWorkflow();
    const multiPlatformNodes = [
      {
        id: "tc-1",
        type: "text_caption",
        position: { x: 0, y: 0 },
        data: { caption: "Branch 1 caption" },
      },
      {
        id: "platform-1",
        type: "platform",
        position: { x: 0, y: 120 },
        data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
      },
      {
        id: "tc-2",
        type: "text_caption",
        position: { x: 300, y: 0 },
        data: { caption: "Branch 2 caption" },
      },
      {
        id: "platform-2",
        type: "platform",
        position: { x: 300, y: 120 },
        data: { enabledPlatforms: ["instagram"], selectedAccountIds: ["ig-acc-2"] },
      },
    ];
    const multiPlatformEdges = [
      { id: "e1", source: "tc-1", target: "platform-1", sourceHandle: "caption", targetHandle: "caption" },
      { id: "e2", source: "tc-2", target: "platform-2", sourceHandle: "caption", targetHandle: "caption" },
    ];

    await act(async () => {
      expect(await result.current.executeWorkflow(multiPlatformNodes, multiPlatformEdges, undefined, "platform-2")).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });

    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        platforms: ["instagram"],
        metadata: expect.objectContaining({
          selected_account_ids: ["ig-acc-2"],
        }),
      }),
    );
  });

  it("publishes only upstream branch content and user-scoped media/post rows across branch topologies (mRf6)", async () => {
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: "post-1", status: "processing" },
      error: null,
    });
    const mediaInserts: Array<Record<string, unknown>> = [];
    const postInserts: Array<Record<string, unknown>> = [];
    let mediaCounter = 0;

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          const rows = Array.isArray(payload) ? payload : [payload];
          mediaInserts.push(...rows);
          const records = rows.map(() => ({ id: `media-row-${++mediaCounter}` }));
          return { select: async () => ({ data: records, error: null }) };
        }
        postInserts.push(payload as Record<string, unknown>);
        return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
      },
    }));

    const branchNodes = [
      { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Branch A caption" } },
      {
        id: "m-1",
        type: "media",
        position: { x: 0, y: 120 },
        data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
      },
      {
        id: "p-1",
        type: "platform",
        position: { x: 300, y: 0 },
        data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
      },
      { id: "tc-2", type: "text_caption", position: { x: 0, y: 300 }, data: { caption: "Branch B caption" } },
      {
        id: "m-2",
        type: "media",
        position: { x: 0, y: 420 },
        data: { mediaFiles: [{ id: "f2", url: "https://cdn.example.com/b.jpg", type: "image" }] },
      },
      {
        id: "p-2",
        type: "platform",
        position: { x: 300, y: 300 },
        data: { enabledPlatforms: ["instagram"], selectedAccountIds: ["ig-acc-2"] },
      },
    ];
    const branchEdges = [
      { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
      { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
      { id: "e3", source: "tc-2", target: "p-2", sourceHandle: "caption", targetHandle: "caption" },
      { id: "e4", source: "m-2", target: "p-2", sourceHandle: "media", targetHandle: "media" },
    ];

    const { result } = renderWorkflow();

    // 1) Two wired branches: targeting p-2 publishes only Branch B media & caption
    await act(async () => {
      expect(await result.current.executeWorkflow(branchNodes, branchEdges, undefined, "p-2")).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });
    expect(mediaInserts).toEqual([
      expect.objectContaining({
        user_id: "user-1",
        file_path: "https://cdn.example.com/b.jpg",
        file_type: "image",
      }),
    ]);
    expect(supabase.functions.invoke).toHaveBeenCalledTimes(1);
    expect(supabase.functions.invoke).toHaveBeenCalledWith("enqueue-post-publish", expect.anything());
    expect(postInserts[0]).toMatchObject({
      user_id: "user-1",
      caption: "Branch B caption",
      platforms: ["instagram"],
      media_file_ids: ["media-row-1"],
      metadata: expect.objectContaining({ selected_account_ids: ["ig-acc-2"] }),
    });

    // 2) Text-only branch (p-2 has only tc-2 edge) does not inherit Branch A media
    mediaInserts.length = 0;
    postInserts.length = 0;
    const textOnlyEdges = branchEdges.filter((edge) => edge.id !== "e4");
    await act(async () => {
      expect(await result.current.executeWorkflow(branchNodes, textOnlyEdges, undefined, "p-2")).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });
    expect(mediaInserts).toHaveLength(0);
    expect(postInserts[0]).toMatchObject({
      user_id: "user-1",
      caption: "Branch B caption",
      platforms: ["instagram"],
      media_file_ids: null,
      metadata: expect.objectContaining({ selected_account_ids: ["ig-acc-2"] }),
    });

    // 3) Unconnected p-2 on multi-platform graph fails validation with zero DB inserts and no cross-branch fallback (qf7H)
    mediaInserts.length = 0;
    postInserts.length = 0;
    (supabase.functions.invoke as Mock).mockClear();
    toast.mockClear();
    const disconnectedTargetEdges = branchEdges.filter((edge) => edge.target !== "p-2");
    await act(async () => {
      expect(await result.current.executeWorkflow(branchNodes, disconnectedTargetEdges, undefined, "p-2")).toEqual({
        status: "failed",
        errors: ["Add a caption or media to publish."],
      });
    });
    expect(mediaInserts).toHaveLength(0);
    expect(postInserts).toHaveLength(0);
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Execution failed",
        description: "Add a caption or media to publish.",
        variant: "destructive",
      }),
    );

    // 4) Single-platform zero-edge legacy fallback keeps array-order content resolution
    mediaInserts.length = 0;
    postInserts.length = 0;
    const legacyNodes = branchNodes.slice(0, 3);
    await act(async () => {
      expect(await result.current.executeWorkflow(legacyNodes, [])).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });
    expect(mediaInserts).toEqual([
      expect.objectContaining({
        user_id: "user-1",
        file_path: "https://cdn.example.com/a.jpg",
      }),
    ]);
    expect(postInserts[0]).toMatchObject({
      user_id: "user-1",
      caption: "Branch A caption",
      platforms: ["facebook"],
      media_file_ids: ["media-row-2"],
      metadata: expect.objectContaining({ selected_account_ids: ["fb-acc-1"] }),
    });

    // 5) Whitespace-only caption without media is also rejected before DB inserts (qf7H)
    mediaInserts.length = 0;
    postInserts.length = 0;
    (supabase.functions.invoke as Mock).mockClear();
    toast.mockClear();
    const whitespaceNodes = [
      { id: "tc-blank", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "   \n\t  " } },
      { id: "p-blank", type: "platform", position: { x: 200, y: 0 }, data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] } },
    ];
    await act(async () => {
      expect(await result.current.executeWorkflow(whitespaceNodes, [])).toEqual({
        status: "failed",
        errors: ["Add a caption or media to publish."],
      });
    });
    expect(mediaInserts).toHaveLength(0);
    expect(postInserts).toHaveLength(0);
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
  });

  it("rejects media-only publish when all media_files inserts fail with non-quota errors and surfaces the error (sHvJ)", async () => {
    const postInserts: Array<Record<string, unknown>> = [];
    vi.spyOn(console, "error").mockImplementation(() => {});

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          return {
            select: async () => ({ data: null, error: { message: "media write failed" } }),
          };
        }
        postInserts.push(payload as Record<string, unknown>);
        return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
      },
    }));

    const mediaOnlyNodes = [
      {
        id: "m-1",
        type: "media",
        position: { x: 0, y: 0 },
        data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
      },
      {
        id: "p-1",
        type: "platform",
        position: { x: 200, y: 0 },
        data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
      },
    ];
    const mediaOnlyEdges = [
      { id: "e1", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
    ];

    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(mediaOnlyNodes, mediaOnlyEdges, undefined, "p-1")).toEqual({
        status: "failed",
        errors: ["media write failed"],
      });
    });

    expect(postInserts).toHaveLength(0);
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Execution failed",
        description: "media write failed",
        variant: "destructive",
      }),
    );
  });

  it("includes connected Image Generator generatedImage in publish media persistence and validation (sHvP)", async () => {
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: "post-1", status: "processing" },
      error: null,
    });
    const mediaInserts: Array<Record<string, unknown>> = [];
    const postInserts: Array<Record<string, unknown>> = [];

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          const rows = Array.isArray(payload) ? payload : [payload];
          mediaInserts.push(...rows);
          return { select: async () => ({ data: [{ id: "gen-media-1" }], error: null }) };
        }
        postInserts.push(payload as Record<string, unknown>);
        return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
      },
    }));

    const genImageNodes = [
      {
        id: "c-1",
        type: "caption",
        position: { x: 0, y: 0 },
        data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
      },
      {
        id: "p-1",
        type: "platform",
        position: { x: 250, y: 0 },
        data: { enabledPlatforms: ["instagram"], selectedAccountIds: ["ig-acc-1"] },
      },
    ];
    const genImageEdges = [
      { id: "e1", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
    ];

    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(genImageNodes, genImageEdges, undefined, "p-1")).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });

    expect(mediaInserts).toEqual([
      expect.objectContaining({
        user_id: "user-1",
        file_path: "https://cdn.example.com/gen.png",
        file_type: "image",
      }),
    ]);
    expect(postInserts[0]).toMatchObject({
      caption: "",
      media_file_ids: ["gen-media-1"],
      platforms: ["instagram"],
    });
  });

  it("aborts publish without creating a post when caption plus attachment hits a non-quota media_files error (#656)", async () => {
    const postInserts: Array<Record<string, unknown>> = [];
    const mediaDeletes: Array<[string, string[]]> = [];
    vi.spyOn(console, "error").mockImplementation(() => {});

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          return {
            select: async () => ({ data: null, error: { message: "media write failed" } }),
          };
        }
        postInserts.push(payload as Record<string, unknown>);
        return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
      },
      delete: () => ({
        in: async (column: string, ids: string[]) => {
          mediaDeletes.push([column, ids]);
          return { error: null };
        },
      }),
    }));

    const nodesWithCaptionAndGeneratedImage = [
      { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Hello world" } },
      {
        id: "c-1",
        type: "caption",
        position: { x: 0, y: 120 },
        data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
      },
      {
        id: "p-1",
        type: "platform",
        position: { x: 250, y: 0 },
        data: { enabledPlatforms: ["instagram"], selectedAccountIds: ["ig-acc-1"] },
      },
    ];
    const edges = [
      { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
      { id: "e2", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
    ];

    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(nodesWithCaptionAndGeneratedImage, edges, undefined, "p-1")).toEqual({
        status: "failed",
        errors: ["media write failed"],
      });
    });

    expect(mediaDeletes).toHaveLength(0);
    expect(postInserts).toHaveLength(0);
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Execution failed",
        description: "media write failed",
        variant: "destructive",
      }),
    );
  });

  it("inserts all workflow attachments in a single batch statement and passes all IDs to the post (#667)", async () => {
    (supabase.functions.invoke as Mock).mockImplementation(async (name: string) => name === "media-direct-upload"
      ? batchAllowed
      : { data: { accepted: true, post_id: "post-1", status: "processing" }, error: null });
    const mediaBatches: Array<Array<Record<string, unknown>>> = [];
    const postInserts: Array<Record<string, unknown>> = [];

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          const rows = Array.isArray(payload) ? payload : [payload];
          mediaBatches.push(rows);
          return {
            select: async () => ({
              data: rows.map((_, idx) => ({ id: `media-row-${idx + 1}` })),
              error: null,
            }),
          };
        }
        postInserts.push(payload as Record<string, unknown>);
        return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
      },
    }));

    const multiAttachmentNodes = [
      { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Caption" } },
      {
        id: "m-1",
        type: "media",
        position: { x: 0, y: 120 },
        data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
      },
      {
        id: "c-1",
        type: "caption",
        position: { x: 0, y: 240 },
        data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
      },
      {
        id: "p-1",
        type: "platform",
        position: { x: 250, y: 0 },
        data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
      },
    ];
    const edges = [
      { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
      { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
      { id: "e3", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
    ];

    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(multiAttachmentNodes, edges, undefined, "p-1")).toEqual({
        status: "submitted",
        postId: "post-1",
      });
    });

    expect(mediaBatches).toHaveLength(1);
    expect(mediaBatches[0]).toEqual([
      expect.objectContaining({
        user_id: "user-1",
        file_path: "https://cdn.example.com/a.jpg",
        file_type: "image",
      }),
      expect.objectContaining({
        user_id: "user-1",
        file_path: "https://cdn.example.com/gen.png",
        file_type: "image",
      }),
    ]);
    expect(postInserts[0]).toMatchObject({
      media_file_ids: ["media-row-1", "media-row-2"],
    });
  });

  it.each([
    {
      label: "quota error",
      selectImpl: async () => ({
        data: null,
        error: { message: "MEDIA_QUOTA_DAILY_EXCEEDED: Daily upload limit of 1 reached. Upgrade your plan or try again tomorrow." },
      }),
      expectedError: "Daily upload limit of 1 reached. Upgrade your plan or try again tomorrow.",
    },
    {
      label: "non-quota error",
      selectImpl: async () => ({
        data: null,
        error: { message: "batch attachment failed" },
      }),
      expectedError: "batch attachment failed",
    },
    {
      label: "network rejection",
      selectImpl: async () => {
        throw new Error("connection dropped");
      },
      expectedError: "connection dropped",
    },
  ])(
    "aborts atomically in one batch insert without creating post or calling delete when attachment batch fails ($label) (#667)",
    async ({ selectImpl, expectedError }) => {
      (supabase.functions.invoke as Mock).mockResolvedValue(batchAllowed);
      const mediaBatches: Array<Array<Record<string, unknown>>> = [];
      const postInserts: Array<Record<string, unknown>> = [];
      const mediaDeletes: Array<[string, string[]]> = [];
      vi.spyOn(console, "error").mockImplementation(() => {});

      (supabase.from as Mock).mockImplementation((table: string) => ({
        insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
          if (table === "media_files") {
            mediaBatches.push(Array.isArray(payload) ? payload : [payload]);
            return { select: selectImpl };
          }
          postInserts.push(payload as Record<string, unknown>);
          return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
        },
        delete: () => ({
          in: async (column: string, ids: string[]) => {
            mediaDeletes.push([column, ids]);
            return { error: null };
          },
        }),
      }));

      const multiAttachmentNodes = [
        { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Caption" } },
        {
          id: "m-1",
          type: "media",
          position: { x: 0, y: 120 },
          data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
        },
        {
          id: "c-1",
          type: "caption",
          position: { x: 0, y: 240 },
          data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
        },
        {
          id: "p-1",
          type: "platform",
          position: { x: 250, y: 0 },
          data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
        },
      ];
      const edges = [
        { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
        { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
        { id: "e3", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
      ];

      const { result } = renderWorkflow();
      await act(async () => {
        expect(await result.current.executeWorkflow(multiAttachmentNodes, edges, undefined, "p-1")).toEqual({
          status: "failed",
          errors: [expectedError],
        });
      });

      expect(mediaBatches).toHaveLength(1);
      expect(mediaBatches[0]).toHaveLength(2);
      expect(mediaDeletes).toHaveLength(0);
      expect(postInserts).toHaveLength(0);
      expect(supabase.functions.invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Execution failed",
          description: expectedError,
          variant: "destructive",
        }),
      );
    },
  );

  it.each([
    {
      label: "partial returned IDs",
      response: { data: [{ id: "media-row-1" }], error: null },
      expectedDeletes: [["id", ["media-row-1"]]],
    },
    {
      label: "missing data array",
      response: { data: null, error: null },
      expectedDeletes: [],
    },
  ])(
    "cleans up any returned batch rows and aborts publish when batch insert returns $label (#667)",
    async ({ response, expectedDeletes }) => {
      (supabase.functions.invoke as Mock).mockResolvedValue(batchAllowed);
      const postInserts: Array<Record<string, unknown>> = [];
      const mediaDeletes: Array<[string, string[]]> = [];
      vi.spyOn(console, "error").mockImplementation(() => {});

      (supabase.from as Mock).mockImplementation((table: string) => ({
        insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
          if (table === "media_files") {
            return { select: async () => response };
          }
          postInserts.push(payload as Record<string, unknown>);
          return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
        },
        delete: () => ({
          in: async (column: string, ids: string[]) => {
            mediaDeletes.push([column, ids]);
            return { error: null };
          },
        }),
      }));

      const multiAttachmentNodes = [
        { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Caption" } },
        {
          id: "m-1",
          type: "media",
          position: { x: 0, y: 120 },
          data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
        },
        {
          id: "c-1",
          type: "caption",
          position: { x: 0, y: 240 },
          data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
        },
        {
          id: "p-1",
          type: "platform",
          position: { x: 250, y: 0 },
          data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
        },
      ];
      const edges = [
        { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
        { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
        { id: "e3", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
      ];

      const { result } = renderWorkflow();
      await act(async () => {
        expect(await result.current.executeWorkflow(multiAttachmentNodes, edges, undefined, "p-1")).toEqual({
          status: "failed",
          errors: ["Failed to save media attachment."],
        });
      });

      expect(mediaDeletes).toEqual(expectedDeletes);
      expect(postInserts).toHaveLength(0);
      expect(supabase.functions.invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
    },
  );

  it.each([
    {
      label: "invalid scheduledAt Date argument",
      scheduledAtArg: new Date("not-a-date"),
      nodeScheduledAt: undefined,
    },
    {
      label: "invalid platform node scheduledAt string",
      scheduledAtArg: undefined,
      nodeScheduledAt: "not-a-date",
    },
  ])(
    "fails before any media_files or posts insert when $label is provided (#667)",
    async ({ scheduledAtArg, nodeScheduledAt }) => {
      const mediaInserts: Array<Record<string, unknown>> = [];
      const postInserts: Array<Record<string, unknown>> = [];
      vi.spyOn(console, "error").mockImplementation(() => {});

      (supabase.from as Mock).mockImplementation((table: string) => ({
        insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
          if (table === "media_files") {
            const rows = Array.isArray(payload) ? payload : [payload];
            mediaInserts.push(...rows);
            return { select: async () => ({ data: [{ id: "media-row-1" }], error: null }) };
          }
          postInserts.push(payload as Record<string, unknown>);
          return { select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }) };
        },
      }));

      const scheduledNodes = [
        { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Caption" } },
        {
          id: "m-1",
          type: "media",
          position: { x: 0, y: 120 },
          data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
        },
        {
          id: "p-1",
          type: "platform",
          position: { x: 250, y: 0 },
          data: {
            enabledPlatforms: ["facebook"],
            selectedAccountIds: ["fb-acc-1"],
            ...(nodeScheduledAt !== undefined ? { scheduledAt: nodeScheduledAt } : {}),
          },
        },
      ];
      const edges = [
        { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
        { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
      ];

      const { result } = renderWorkflow();
      await act(async () => {
        expect(await result.current.executeWorkflow(scheduledNodes, edges, scheduledAtArg, "p-1")).toEqual({
          status: "failed",
          errors: ["Invalid time value"],
        });
      });

      expect(mediaInserts).toHaveLength(0);
      expect(postInserts).toHaveLength(0);
      expect(supabase.functions.invoke).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Execution failed",
          description: "Invalid time value",
          variant: "destructive",
        }),
      );
    },
  );

  const publishFailureNodes = [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Caption" } },
    {
      id: "m-1",
      type: "media",
      position: { x: 0, y: 120 },
      data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
    },
    {
      id: "c-1",
      type: "caption",
      position: { x: 0, y: 240 },
      data: { caption: "Prompt", generatedImage: "https://cdn.example.com/gen.png" },
    },
    {
      id: "p-1",
      type: "platform",
      position: { x: 250, y: 0 },
      data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
    },
  ];
  const publishFailureEdges = [
    { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
    { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
    { id: "e3", source: "c-1", target: "p-1", sourceHandle: "image-out", targetHandle: "media" },
  ];

  function mockPostInsert(singleImpl: () => Promise<unknown>) {
    (supabase.functions.invoke as Mock).mockResolvedValue(batchAllowed);
    const mediaDeletes: Array<[string, string[]]> = [];
    let postInsertCount = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});

    (supabase.from as Mock).mockImplementation((table: string) => ({
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "media_files") {
          const rows = Array.isArray(payload) ? payload : [payload];
          return {
            select: async () => ({
              data: rows.map((_, idx) => ({ id: `media-row-${idx + 1}` })),
              error: null,
            }),
          };
        }
        postInsertCount += 1;
        return {
          select: () => ({
            single: singleImpl,
          }),
        };
      },
      delete: () => ({
        in: async (column: string, ids: string[]) => {
          mediaDeletes.push([column, ids]);
          return { error: null };
        },
      }),
    }));

    return { mediaDeletes, getPostInsertCount: () => postInsertCount };
  }

  it(
    "surfaces the confirmed database error without deleting already-committed media_files when posts.insert fails with a SQLSTATE (#671 item 3)",
    async () => {
      const { mediaDeletes, getPostInsertCount } = mockPostInsert(async () => ({
        data: null,
        error: { message: "post insert failed", code: "23514" },
      }));

      const { result } = renderWorkflow();
      await act(async () => {
        expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
          status: "failed",
          errors: ["post insert failed"],
        });
      });

      expect(getPostInsertCount()).toBe(1);
      expect(mediaDeletes).toHaveLength(0);
      expect(supabase.functions.invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Execution failed",
          description: "post insert failed",
          variant: "destructive",
        }),
      );
    },
  );

  it.each([
    {
      label: "a gateway error response without a database code",
      singleImpl: async () => ({
        data: null,
        error: { message: "504 Gateway Time-out" },
      }),
    },
    {
      label: "a network timeout rejection",
      singleImpl: async () => {
        throw new Error("Network timeout");
      },
    },
    {
      label: "a missing post id",
      singleImpl: async () => ({
        data: {},
        error: null,
      }),
    },
    {
      label: "an unknown transaction resolution SQLSTATE",
      singleImpl: async () => ({
        data: null,
        error: { message: "transaction resolution unknown", code: "08007" },
      }),
    },
    {
      label: "an unknown statement completion SQLSTATE",
      singleImpl: async () => ({
        data: null,
        error: { message: "statement completion unknown", code: "40003" },
      }),
    },
  ])(
    "warns about the unknown publish outcome and keeps the committed media_files when posts.insert fails with $label (#671 item 3)",
    async ({ singleImpl }) => {
      const { mediaDeletes, getPostInsertCount } = mockPostInsert(singleImpl);

      const { result, client } = renderWorkflow();
      const invalidateSpy = vi.spyOn(client, "invalidateQueries");

      await act(async () => {
        expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
          status: "unknown",
          errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
        });
      });

      expect(getPostInsertCount()).toBe(1);
      expect(mediaDeletes).toHaveLength(0);
      expect(supabase.functions.invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["posts"] });
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Publish status unconfirmed",
          description: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
          variant: "destructive",
        }),
      );
    },
  );

  function mockReconcilingPosts(options: {
    insertSingle: () => Promise<unknown>;
    maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
  }) {
    (supabase.functions.invoke as Mock).mockImplementation(async (name: string, options?: { body?: { post_id?: string } }) => name === "media-direct-upload"
      ? batchAllowed
      : { data: { accepted: true, post_id: options?.body?.post_id, status: "processing" }, error: null });
    const postInserts: Array<Record<string, unknown>> = [];
    const mediaInserts: Array<Record<string, unknown>> = [];
    let reconcileCalls = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});

    (supabase.from as Mock).mockImplementation((table: string) => {
      if (table === "media_files") {
        return {
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            mediaInserts.push(...rows);
            return {
              select: async () => ({
                data: rows.map((_, idx) => ({ id: `media-row-${idx + 1}` })),
                error: null,
              }),
            };
          },
          delete: () => ({ in: async () => ({ error: null }) }),
        };
      }
      return {
        insert: (payload: Record<string, unknown>) => {
          postInserts.push(payload);
          return { select: () => ({ single: options.insertSingle }) };
        },
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              reconcileCalls += 1;
              return options.maybeSingle();
            },
          }),
        }),
      };
    });

    return {
      postInserts,
      mediaInserts,
      getReconcileCalls: () => reconcileCalls,
    };
  }

  it("reconciles a late committed post instead of inserting a duplicate post and media row (#671 retry)", async () => {
    let committedPostId = "";
    const { postInserts, mediaInserts, getReconcileCalls } = mockReconcilingPosts({
      insertSingle: async () => ({
        data: null,
        error: { message: "504 Gateway Time-out" },
      }),
      maybeSingle: async () => ({
        data: { id: committedPostId, status: "processing", scheduled_at: null },
        error: null,
      }),
    });

    const { result } = renderWorkflow();

    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });

    expect(postInserts).toHaveLength(1);
    expect(mediaInserts).toHaveLength(2);
    committedPostId = String(postInserts[0].id);
    expect(committedPostId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    // The original transaction committed after the acknowledgement was lost, so the
    // retry reconciles that row instead of publishing the content twice.
    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "submitted",
        postId: committedPostId,
      });
    });

    expect((supabase.functions.invoke as Mock).mock.calls.filter(([name]) => name === "media-direct-upload"))
      .toEqual([["media-direct-upload", batchRequest]]);
    expect(getReconcileCalls()).toBe(1);
    expect(postInserts).toHaveLength(1);
    expect(mediaInserts).toHaveLength(2);
  });

  it("keeps the publish outcome unknown when the reconciliation read itself fails (#671 retry)", async () => {
    const { postInserts, getReconcileCalls } = mockReconcilingPosts({
      insertSingle: async () => ({
        data: null,
        error: { message: "504 Gateway Time-out" },
      }),
      maybeSingle: async () => ({
        data: null,
        error: { message: "statement timeout" },
      }),
    });

    const { result } = renderWorkflow();

    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });
    expect(postInserts).toHaveLength(1);

    // A failed read says nothing about the row, so the retry must not insert again.
    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });

    expect(getReconcileCalls()).toBe(1);
    expect(postInserts).toHaveLength(1);
    expect(supabase.functions.invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", batchRequest);
  });

  it("reuses the same post id when the reconciliation read confirms the row is absent (#671 retry)", async () => {
    let insertCount = 0;
    let reconcileCount = 0;
    const { postInserts, mediaInserts } = mockReconcilingPosts({
      insertSingle: async () => {
        insertCount += 1;
        if (insertCount === 1) {
          return { data: null, error: { message: "504 Gateway Time-out" } };
        }
        // The original transaction committed between the read and this insert.
        return {
          data: null,
          error: { message: 'duplicate key value violates unique constraint "posts_pkey"', code: "23505" },
        };
      },
      maybeSingle: async () => {
        reconcileCount += 1;
        if (reconcileCount === 1) {
          return { data: null, error: null };
        }
        return {
          data: { id: String(postInserts[0].id), status: "processing", scheduled_at: null },
          error: null,
        };
      },
    });

    const { result } = renderWorkflow();

    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });
    expect(postInserts).toHaveLength(1);
    expect(mediaInserts).toHaveLength(2);

    await act(async () => {
      expect(await result.current.executeWorkflow(publishFailureNodes, publishFailureEdges, undefined, "p-1")).toEqual({
        status: "submitted",
        postId: String(postInserts[0].id),
      });
    });

    // The same client generated id and the already persisted media rows are reused.
    expect(postInserts).toHaveLength(2);
    expect(postInserts[1].id).toBe(postInserts[0].id);
    expect(mediaInserts).toHaveLength(2);
  });
});

describe("Canvas workflow save generation guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetPendingCanvasSubmissionsForTests();
  });

  it("does not rebind currentWorkflowId when a slow insert resolves after Clear/New or Load", async () => {
    let resolveInsert!: (value: { data: { id: string }; error: null }) => void;
    const insertSingle = vi.fn(
      () =>
        new Promise<{ data: { id: string }; error: null }>((resolve) => {
          resolveInsert = resolve;
        }),
    );

    const loadSingle = vi.fn().mockResolvedValue({
      data: { id: "wf-loaded", name: "Loaded", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      error: null,
    });

    (supabase.from as Mock).mockReturnValue({
      insert: () => ({ select: () => ({ single: insertSingle }) }),
      select: () => ({ eq: () => ({ eq: () => ({ single: loadSingle }) }) }),
    });

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    // Scenario A: insert in flight, user triggers Clear/New -> setCurrentWorkflowId(null)
    let pendingSave!: Promise<string | null>;
    act(() => {
      pendingSave = result.current.saveWorkflow({ name: "Draft A", nodes: [], edges: [] });
    });
    act(() => {
      result.current.setCurrentWorkflowId(null);
    });
    await act(async () => {
      resolveInsert({ data: { id: "wf-stale-a" }, error: null });
      await pendingSave;
    });
    expect(result.current.currentWorkflowId).toBeNull();

    // Scenario B: insert in flight, user loads and commits another workflow -> currentWorkflowId stays "wf-loaded"
    act(() => {
      pendingSave = result.current.saveWorkflow({ name: "Draft B", nodes: [], edges: [] });
    });
    await act(async () => {
      const loaded = await result.current.loadWorkflow("wf-loaded");
      expect(loaded?.id).toBe("wf-loaded");
    });
    expect(result.current.currentWorkflowId).toBeNull();
    act(() => {
      result.current.commitLoadedWorkflowId("wf-loaded");
    });
    expect(result.current.currentWorkflowId).toBe("wf-loaded");

    await act(async () => {
      resolveInsert({ data: { id: "wf-stale-b" }, error: null });
      await pendingSave;
    });
    expect(result.current.currentWorkflowId).toBe("wf-loaded");
  });

  it("uses a single load epoch so overlapping loads never pair one graph with another workflow id", async () => {
    let resolveLoadA!: (value: { data: Record<string, unknown>; error: null }) => void;
    let resolveLoadB!: (value: { data: Record<string, unknown>; error: null }) => void;

    const single = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
            resolveLoadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
            resolveLoadB = resolve;
          }),
      );

    (supabase.from as Mock).mockReturnValue({
      select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
    });

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let promiseA!: ReturnType<typeof result.current.loadWorkflow>;
    let promiseB!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      promiseA = result.current.loadWorkflow("wf-a");
      promiseB = result.current.loadWorkflow("wf-b");
    });

    // Resolve stale Load A first: must return null and leave currentWorkflowId unset.
    await act(async () => {
      resolveLoadA({
        data: { id: "wf-a", name: "A", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
      });
      expect(await promiseA).toBeNull();
    });
    expect(result.current.currentWorkflowId).toBeNull();

    // Resolve winning Load B second: returns B's data without prematurely mutating currentWorkflowId.
    await act(async () => {
      resolveLoadB({
        data: {
          id: "wf-b",
          name: "B",
          nodes: [
            { id: "n1", type: "caption", position: { x: 0, y: 0 }, dragging: true, selected: true, data: {} },
            { id: "n2", type: "platform", position: { x: 100, y: 0 }, data: {} },
          ],
          edges: [{ id: "e1", source: "n1", target: "n2", selected: true }],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
        error: null,
      });
      const loaded = await promiseB;
      expect(loaded?.id).toBe("wf-b");
      expect(loaded?.nodes[0]).not.toHaveProperty("dragging");
      expect(loaded?.nodes[0]).not.toHaveProperty("selected");
      expect(loaded?.edges[0]).not.toHaveProperty("selected");
    });
    expect(result.current.currentWorkflowId).toBeNull();
    act(() => {
      result.current.commitLoadedWorkflowId("wf-b");
    });
    expect(result.current.currentWorkflowId).toBe("wf-b");
  });

  it.each([
    { label: "non-array nodes", nodes: "corrupt", edges: [] },
    { label: "null node entry", nodes: [null], edges: [] },
    { label: "non-array edges", nodes: [], edges: null },
    { label: "null edge entry", nodes: [], edges: [null] },
    { label: "node missing position (r4782966580)", nodes: [{ id: "n1" }], edges: [] },
    { label: "node non-finite position (r4782966580)", nodes: [{ id: "n1", position: { x: Number.NaN, y: 0 } }], edges: [] },
    {
      label: "edge with dangling endpoint (r4782966580)",
      nodes: [{ id: "n1", position: { x: 0, y: 0 }, data: {} }],
      edges: [{ id: "e1", source: "n1", target: "missing" }],
    },
  ])(
    "rejects invalid loaded graph ($label) before changing currentWorkflowId and toasts an error (r4782870093)",
    async ({ nodes, edges }) => {
      const single = vi.fn()
        .mockResolvedValueOnce({
          data: { id: "wf-valid", name: "Valid", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
          error: null,
        })
        .mockResolvedValueOnce({
          data: { id: "wf-corrupt", name: "Corrupt", nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } },
          error: null,
        });

      (supabase.from as Mock).mockReturnValue({
        select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
      });

      const client = new QueryClient();
      const { result } = renderHook(() => useCanvasWorkflow(), {
        wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
      });

      await act(async () => {
        const valid = await result.current.loadWorkflow("wf-valid");
        expect(valid?.id).toBe("wf-valid");
      });
      act(() => {
        result.current.commitLoadedWorkflowId("wf-valid");
      });
      expect(result.current.currentWorkflowId).toBe("wf-valid");

      vi.spyOn(console, "error").mockImplementation(() => {});
      await act(async () => {
        expect(await result.current.loadWorkflow("wf-corrupt")).toBeNull();
      });

      expect(result.current.currentWorkflowId).toBe("wf-valid");
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Load failed",
          description: "Invalid workflow graph data",
          variant: "destructive",
        }),
      );
    },
  );

  it("clears isLoading on cancelPendingLoad and does not let stale loads clear a newer load's isLoading (r4782966610)", async () => {
    let resolveLoadA!: (value: { data: Record<string, unknown>; error: null }) => void;
    let resolveLoadB!: (value: { data: Record<string, unknown>; error: null }) => void;

    const single = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
            resolveLoadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
            resolveLoadB = resolve;
          }),
      );

    (supabase.from as Mock).mockReturnValue({
      select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
    });

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let promiseA!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      promiseA = result.current.loadWorkflow("wf-a");
    });
    expect(result.current.isLoading).toBe(true);

    // Canceling pending load (New/Clear) bumps epoch and clears isLoading immediately
    act(() => {
      result.current.cancelPendingLoad();
    });
    expect(result.current.isLoading).toBe(false);

    // Starting Load B sets isLoading true; settling stale Load A must not clear Load B's isLoading
    let promiseB!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      promiseB = result.current.loadWorkflow("wf-b");
    });
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      resolveLoadA({
        data: { id: "wf-a", name: "A", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
      });
      expect(await promiseA).toBeNull();
    });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.currentWorkflowId).toBeNull();

    await act(async () => {
      resolveLoadB({
        data: { id: "wf-b", name: "B", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
      });
      const loadedB = await promiseB;
      expect(loadedB?.id).toBe("wf-b");
    });
    expect(result.current.isLoading).toBe(false);
    act(() => {
      result.current.commitLoadedWorkflowId("wf-b");
    });
    expect(result.current.currentWorkflowId).toBe("wf-b");
  });

  it("suppresses error toasts and logs when a cancelled or superseded load fails (#578)", async () => {
    let resolveLoadA!: (value: { data: null; error: { message: string } }) => void;
    let rejectLoadB!: (reason?: unknown) => void;
    let resolveLoadC!: (value: { data: Record<string, unknown>; error: null }) => void;

    const single = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ data: null; error: { message: string } }>((resolve) => {
            resolveLoadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectLoadB = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
            resolveLoadC = resolve;
          }),
      );

    (supabase.from as Mock).mockReturnValue({
      select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let promiseA!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      promiseA = result.current.loadWorkflow("wf-a");
    });
    act(() => {
      result.current.cancelPendingLoad();
    });

    await act(async () => {
      resolveLoadA({ data: null, error: { message: "cancelled request failed" } });
      expect(await promiseA).toBeNull();
    });
    expect(toast).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    let promiseB!: ReturnType<typeof result.current.loadWorkflow>;
    let promiseC!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      promiseB = result.current.loadWorkflow("wf-b");
      promiseC = result.current.loadWorkflow("wf-c");
    });

    await act(async () => {
      rejectLoadB(new Error("superseded rejection"));
      expect(await promiseB).toBeNull();
    });
    expect(result.current.isLoading).toBe(true);
    expect(toast).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveLoadC({
        data: { id: "wf-c", name: "C", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
      });
      const loadedC = await promiseC;
      expect(loadedC?.id).toBe("wf-c");
    });
    expect(result.current.isLoading).toBe(false);
    errorSpy.mockRestore();
  });

  it("suppresses Autosave stopped toast inside saveWorkflow for permanent autosave errors and classifies 5xx as retryable (#577)", async () => {
    const single = vi.fn()
      .mockResolvedValueOnce({
        data: null,
        status: 403,
        error: { message: "Forbidden", code: "42501" },
      })
      .mockResolvedValueOnce({
        data: null,
        status: 403,
        error: { message: "Forbidden", code: "42501" },
      })
      .mockResolvedValueOnce({
        data: null,
        status: 503,
        error: { message: "Service unavailable" },
      });

    (supabase.from as Mock).mockReturnValue({
      update: () => ({ eq: () => ({ select: () => ({ single }) }) }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    await act(async () => {
      expect(
        await result.current.saveWorkflow({ id: "wf-1", name: "Flow", nodes: [], edges: [] }, { isAutoSave: true }),
      ).toBeNull();
    });
    expect(result.current.getLastSaveFailure()).toMatchObject({ permanent: true, status: 403 });
    expect(toast).not.toHaveBeenCalled();

    await act(async () => {
      expect(
        await result.current.saveWorkflow({ id: "wf-1", name: "Flow", nodes: [], edges: [] }),
      ).toBeNull();
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Save failed", description: "Forbidden", variant: "destructive" }),
    );

    await act(async () => {
      expect(
        await result.current.saveWorkflow({ id: "wf-1", name: "Flow", nodes: [], edges: [] }, { isAutoSave: true }),
      ).toBeNull();
    });
    expect(result.current.getLastSaveFailure()).toMatchObject({ permanent: false, status: 503 });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Save failed", description: "Service unavailable", variant: "destructive" }),
    );
  });

  it("suppresses Login required toast on unauthenticated autosave while still toasting manual saves (ezP3)", async () => {
    authState.user = null;
    try {
      const client = new QueryClient();
      const { result } = renderHook(() => useCanvasWorkflow(), {
        wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
      });

      await act(async () => {
        expect(
          await result.current.saveWorkflow({ id: "wf-1", name: "Flow", nodes: [], edges: [] }, { isAutoSave: true }),
        ).toBeNull();
      });
      expect(result.current.getLastSaveFailure()).toEqual({
        message: "Login required",
        permanent: true,
        status: 401,
      });
      expect(toast).not.toHaveBeenCalled();

      await act(async () => {
        expect(
          await result.current.saveWorkflow({ id: "wf-1", name: "Flow", nodes: [], edges: [] }),
        ).toBeNull();
      });
      expect(toast).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Login required", variant: "destructive" }),
      );
    } finally {
      authState.user = { id: "user-1" };
    }
  });

  it.each([
    { label: "null viewport (fjvi)", viewport: null },
    { label: "empty object viewport (fjvK)", viewport: {} },
    { label: "zero zoom viewport (fjvK)", viewport: { x: 0, y: 0, zoom: 0 } },
  ])("returns undefined viewport on load when stored viewport is $label", async ({ viewport }) => {
    const single = vi.fn().mockResolvedValue({
      data: { id: "wf-1", name: "Flow", nodes: [], edges: [], viewport },
      error: null,
    });
    (supabase.from as Mock).mockReturnValue({
      select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
    });

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let loaded!: Awaited<ReturnType<typeof result.current.loadWorkflow>>;
    await act(async () => {
      loaded = await result.current.loadWorkflow("wf-1");
    });
    expect(loaded).not.toBeNull();
    expect(loaded?.viewport).toBeUndefined();
  });

  it("ignores late loadWorkflow rejection after unmount without emitting toast or console.error (gb9j)", async () => {
    let rejectLoad!: (reason?: unknown) => void;
    const single = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectLoad = reject;
        }),
    );
    (supabase.from as Mock).mockReturnValue({
      select: () => ({ eq: () => ({ eq: () => ({ single }) }) }),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const client = new QueryClient();
    const { result, unmount } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let pendingLoad!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      pendingLoad = result.current.loadWorkflow("wf-unmount");
    });

    unmount();

    await act(async () => {
      rejectLoad(new Error("network failed after unmount"));
      expect(await pendingLoad).toBeNull();
    });

    expect(toast).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it.each([
    {
      label: "duplicate node IDs",
      nodes: [
        { id: "dup-1", type: "caption", position: { x: 0, y: 0 }, data: {} },
        { id: "dup-1", type: "media", position: { x: 20, y: 20 }, data: {} },
      ],
      edges: [],
    },
    {
      label: "invalid node entry",
      nodes: [{ id: "", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
    },
    {
      label: "dangling edge endpoint",
      nodes: [{ id: "n1", type: "caption", position: { x: 0, y: 0 }, data: {} }],
      edges: [{ id: "e1", source: "n1", target: "missing" }],
    },
  ])("fails closed without writing to DB when saveWorkflow receives $label (gb9n)", async ({ nodes, edges }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    await act(async () => {
      expect(
        await result.current.saveWorkflow({
          id: "wf-1",
          name: "Invalid Graph",
          nodes: nodes as never,
          edges: edges as never,
        }),
      ).toBeNull();
    });

    expect(supabase.from).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Save failed",
        description: "Invalid workflow graph data",
        variant: "destructive",
      }),
    );
    expect(result.current.getLastSaveFailure()).toMatchObject({
      message: "Invalid workflow graph data",
      permanent: true,
    });
    errorSpy.mockRestore();
  });

  it("invalidates an in-flight insert via invalidateSaveSession without cancelling a pending loadWorkflow (sHvC)", async () => {
    let resolveInsert!: (value: { data: { id: string }; error: null }) => void;
    let resolveLoad!: (value: { data: Record<string, unknown>; error: null }) => void;

    const insertSingle = vi.fn(
      () =>
        new Promise<{ data: { id: string }; error: null }>((resolve) => {
          resolveInsert = resolve;
        }),
    );
    const loadSingle = vi.fn(
      () =>
        new Promise<{ data: Record<string, unknown>; error: null }>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    (supabase.from as Mock).mockReturnValue({
      insert: () => ({ select: () => ({ single: insertSingle }) }),
      select: () => ({ eq: () => ({ eq: () => ({ single: loadSingle }) }) }),
    });

    const client = new QueryClient();
    const { result } = renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    });

    let pendingSave!: Promise<string | null>;
    let pendingLoad!: ReturnType<typeof result.current.loadWorkflow>;
    act(() => {
      pendingSave = result.current.saveWorkflow({ name: "Draft B", nodes: [], edges: [] });
      pendingLoad = result.current.loadWorkflow("wf-2");
    });

    act(() => {
      result.current.invalidateSaveSession();
    });

    await act(async () => {
      resolveInsert({ data: { id: "wf-b-stale" }, error: null });
      await pendingSave;
    });
    expect(result.current.currentWorkflowId).toBeNull();

    await act(async () => {
      resolveLoad({
        data: { id: "wf-2", name: "Workflow 2", nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
      });
      const loaded = await pendingLoad;
      expect(loaded?.id).toBe("wf-2");
    });
  });
});

describe("Canvas pending publish reconciliation across remounts and branches", () => {
  interface CommittedPost {
    id: string;
    status: string | null;
    scheduled_at: string | null;
  }

  interface InsertOutcome {
    error?: { message: string; code?: string };
    commit?: boolean;
  }

  // The pending submissions live outside React state, so the store is mocked at
  // the database boundary: every insert can commit or fail on its own, and the
  // committed rows are what a reconciliation read finds.
  function mockPendingPostStore(options: { insertOutcomes?: InsertOutcome[] } = {}) {
    const postInserts: Array<Record<string, unknown>> = [];
    const mediaInserts: Array<Record<string, unknown>> = [];
    const workflowInserts: Array<Record<string, unknown>> = [];
    const committed = new Map<string, CommittedPost>();
    const insertOutcomes = options.insertOutcomes ?? [];
    let mediaCounter = 0;
    let insertCall = 0;

    (supabase.from as Mock).mockImplementation((table: string) => {
      if (table === "media_files") {
        return {
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            mediaInserts.push(...rows);
            const records = rows.map(() => ({ id: `media-row-${++mediaCounter}` }));
            return { select: async () => ({ data: records, error: null }) };
          },
          delete: () => ({ in: async () => ({ error: null }) }),
        };
      }
      if (table === "workflows") {
        return {
          insert: (payload: Record<string, unknown>) => {
            workflowInserts.push(payload);
            return { select: () => ({ single: async () => ({ data: { id: "wf-new" }, error: null }) }) };
          },
          update: () => ({
            eq: () => ({ select: () => ({ single: async () => ({ data: { id: "wf-new" }, error: null }) }) }),
          }),
        };
      }
      return {
        insert: (payload: Record<string, unknown>) => {
          postInserts.push(payload);
          insertCall += 1;
          const outcome = insertOutcomes[insertCall - 1] ?? {};
          if (outcome.commit) {
            committed.set(String(payload.id), {
              id: String(payload.id),
              status: "processing",
              scheduled_at: null,
            });
          }
          return {
            select: () => ({
              single: async () =>
                outcome.error
                  ? { data: null, error: outcome.error }
                  : { data: { id: payload.id }, error: null },
            }),
          };
        },
        select: () => ({
          eq: (_column: string, value: string) => ({
            maybeSingle: async () => {
              const row = committed.get(value);
              return {
                data: row ? { id: row.id, status: row.status, scheduled_at: row.scheduled_at } : null,
                error: null,
              };
            },
          }),
        }),
      };
    });

    return {
      postInserts,
      mediaInserts,
      workflowInserts,
      setCommittedRow: (id: string, status: string | null, scheduledAt: string | null = null) => {
        committed.set(id, { id, status, scheduled_at: scheduledAt });
      },
    };
  }

  const publishNodes = [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Reconcile me" } },
    {
      id: "m-1",
      type: "media",
      position: { x: 0, y: 120 },
      data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
    },
    {
      id: "p-1",
      type: "platform",
      position: { x: 250, y: 0 },
      data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
    },
  ];
  const publishEdges = [
    { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
    { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
  ];

  // Two platform nodes that carry exactly the same content: only the node id
  // tells their submissions apart.
  const twinBranchNodes = [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Same caption" } },
    {
      id: "p-1",
      type: "platform",
      position: { x: 250, y: 0 },
      data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
    },
    {
      id: "p-2",
      type: "platform",
      position: { x: 250, y: 200 },
      data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
    },
  ];
  const twinBranchEdges = [
    { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
    { id: "e2", source: "tc-1", target: "p-2", sourceHandle: "caption", targetHandle: "caption" },
  ];

  function renderWorkflow() {
    const client = new QueryClient();
    return {
      client,
      ...renderHook(() => useCanvasWorkflow(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetPendingCanvasSubmissionsForTests();
    quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: "post-1", status: "processing" },
      error: null,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("keeps an unconfirmed submission across a remount so the retry reconciles the committed row (PRRT_kwDOTBx00c7AOHZu)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [{ error: { message: "504 Gateway Time-out" }, commit: true }],
    });

    const firstVisit = renderWorkflow();
    await act(async () => {
      expect(
        await firstVisit.result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(1);
    const committedPostId = String(store.postInserts[0].id);

    // Leaving the canvas to check History remounts the hook.
    firstVisit.unmount();

    const secondVisit = renderWorkflow();
    await act(async () => {
      expect(
        await secondVisit.result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: committedPostId });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("keeps the pending submissions of two identical branches apart (PRRT_kwDOTBx00c7AOHZu, PRRT_kwDOTBx00c7AOHZy)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [
        { error: { message: "504 Gateway Time-out" }, commit: true },
        { error: { message: "504 Gateway Time-out" }, commit: true },
      ],
    });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(twinBranchNodes, twinBranchEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    await act(async () => {
      expect(
        await result.current.executeWorkflow(twinBranchNodes, twinBranchEdges, undefined, "p-2"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(2);

    // The retry of the first branch reconciles the first branch only.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(twinBranchNodes, twinBranchEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
    });

    expect(store.postInserts).toHaveLength(2);
    expect(store.mediaInserts).toHaveLength(0);
  });

  it("keeps the retry identity when the publish handoff is not confirmed (PRRT_kwDOTBx00c7AOHZv)", async () => {
    const store = mockPendingPostStore();
    (supabase.functions.invoke as Mock).mockResolvedValue({ data: null, error: new Error("offline") });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1")).toEqual({
        status: "failed",
        errors: ["Could not confirm the publish request. Check History for its status."],
      });
    });
    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);

    // The post row is there, so the retry reconciles it instead of inserting a
    // second post and a second media batch.
    const postId = String(store.postInserts[0].id);
    store.setCommittedRow(postId, "pending");
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: { accepted: true, post_id: postId, status: "processing" },
      error: null,
    });

    await act(async () => {
      expect(await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1")).toEqual({
        status: "submitted",
        postId,
      });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("names the limit the owner reached when the quota refuses the publish handoff", async () => {
    const store = mockPendingPostStore();
    (supabase.functions.invoke as Mock).mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(Response.json({
        error: "quota_exceeded",
        code: "POST_QUOTA_DAILY_EXCEEDED",
        quota: {
          allowed: false,
          scope: "daily",
          plan_name: "Pro",
          daily: { limit: 30, used: 30, day: "2026-12-04" },
          monthly: { limit: 900, used: 412, month: "2026-12" },
          tiktok: [],
        },
      }, { status: 409 })),
    });

    const { result } = renderWorkflow();
    await act(async () => {
      const outcome = await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
      // A refusal of the quota is a decision, not a lost acknowledgement: the
      // owner is told the limit they reached.
      expect(outcome.status).toBe("failed");
      expect(outcome.errors?.[0]).toContain("Daily limit reached");
      expect(outcome.errors?.[0]).not.toContain("Could not confirm");
    });

    // The post row stays, so a later retry reconciles the same post instead of
    // creating a second one.
    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("reports a failed previous attempt instead of a scheduled or submitted post (PRRT_kwDOTBx00c7AOHZx)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [{ error: { message: "504 Gateway Time-out" }, commit: true }],
    });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });

    // A scheduled post that failed while publishing keeps its scheduled time,
    // so only the status tells the two apart.
    const postId = String(store.postInserts[0].id);
    store.setCommittedRow(postId, "failed", "2026-12-01T10:00:00.000Z");

    await act(async () => {
      expect(await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1")).toEqual({
        status: "failed",
        errors: ["The previous post attempt failed during publishing. Check History before retrying."],
      });
    });

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Execution failed",
        description: "The previous post attempt failed during publishing. Check History before retrying.",
      }),
    );
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Submitted, publishing" }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Post scheduled!" }));
    expect(store.postInserts).toHaveLength(1);
  });

  it("reconciles a committed post before the quota is checked (PRRT_kwDOTBx00c7AOHZ0)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [{ error: { message: "504 Gateway Time-out" }, commit: true }],
    });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });

    quotaState.canCreatePost.mockImplementation(async () => ({
      allowed: false,
      message: "Post limit reached",
    }));
    quotaState.canCreatePost.mockClear();

    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
    });

    // The ambiguous insert already consumed the last quota slot, so the
    // reconciliation must not be blocked by the quota.
    expect(quotaState.canCreatePost).not.toHaveBeenCalled();
    expect(store.postInserts).toHaveLength(1);
  });

  it("keeps the outcome unknown when the retry insert is rejected and the row stays absent (PRRT_kwDOTBx00c7AOHZ2)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [
        { error: { message: "504 Gateway Time-out" } },
        { error: { message: "duplicate key value violates unique constraint", code: "23505" } },
      ],
    });

    const { result, client } = renderWorkflow();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });

    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });

    expect(store.postInserts).toHaveLength(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["posts"] });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Execution failed" }));
  });

  it("keeps the pending submission reachable after the draft is saved as a workflow (PRRT_kwDOTBx00c7AOHZy)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [{ error: { message: "504 Gateway Time-out" }, commit: true }],
    });
    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    const committedPostId = String(store.postInserts[0].id);

    await act(async () => {
      expect(
        await result.current.saveWorkflow({
          name: "Saved draft",
          nodes: publishNodes as never,
          edges: publishEdges as never,
        }),
      ).toBe("wf-new");
    });
    expect(store.workflowInserts).toHaveLength(1);

    // The scope of the submission moved with the draft, so the retry still
    // reconciles the committed row instead of publishing the content twice.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: committedPostId });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("drops the pending submissions of the owner that signed out (PRRT_kwDOTBx00c7AOHZu)", async () => {
    const store = mockPendingPostStore({
      insertOutcomes: [
        { error: { message: "504 Gateway Time-out" }, commit: true },
        { error: { message: "504 Gateway Time-out" }, commit: true },
      ],
    });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(1);

    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    // The owner is gone, so the retry starts a new post instead of reconciling
    // the row of the previous owner.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(2);
  });
});

describe("Canvas shared publish attempt store", () => {
  const publishNodes = [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption: "Shared attempt" } },
    {
      id: "m-1",
      type: "media",
      position: { x: 0, y: 120 },
      data: { mediaFiles: [{ id: "f1", url: "https://cdn.example.com/a.jpg", type: "image" }] },
    },
    {
      id: "p-1",
      type: "platform",
      position: { x: 250, y: 0 },
      data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] },
    },
  ];
  const publishEdges = [
    { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
    { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
  ];

  interface CommittedRow {
    id: string;
    status: string | null;
    scheduled_at: string | null;
  }

  // The publish attempt is mocked at the database boundary: a post insert can
  // stay pending, the publish handoff can stay pending, and only a committed
  // row is found by a reconciliation read.
  function createDeferredStore() {
    const postInserts: Array<Record<string, unknown>> = [];
    const mediaInserts: Array<Record<string, unknown>> = [];
    const committed = new Map<string, CommittedRow>();
    let pendingInsert: ((outcome: unknown) => void) | null = null;
    let queuedOutcome: unknown = null;
    let hasQueuedOutcome = false;

    (supabase.from as Mock).mockImplementation((table: string) => {
      if (table === "media_files") {
        return {
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            mediaInserts.push(...rows);
            return {
              select: async () => ({
                data: rows.map((_, idx) => ({ id: `media-row-${idx + 1}` })),
                error: null,
              }),
            };
          },
          delete: () => ({ in: async () => ({ error: null }) }),
        };
      }
      if (table === "workflows") {
        return {
          insert: () => ({
            select: () => ({ single: async () => ({ data: { id: "wf-saved" }, error: null }) }),
          }),
          update: () => ({
            eq: () => ({
              select: () => ({ single: async () => ({ data: { id: "wf-saved" }, error: null }) }),
            }),
          }),
        };
      }
      return {
        insert: (payload: Record<string, unknown>) => {
          postInserts.push(payload);
          const applyOutcome = (outcome: unknown) =>
            typeof outcome === "function"
              ? (outcome as (row: Record<string, unknown>) => unknown)(payload)
              : outcome;
          return {
            select: () => ({
              single: async () => {
                if (hasQueuedOutcome) {
                  hasQueuedOutcome = false;
                  const outcome = queuedOutcome;
                  queuedOutcome = null;
                  return applyOutcome(outcome);
                }
                return new Promise((resolve) => {
                  pendingInsert = (outcome) => resolve(applyOutcome(outcome));
                });
              },
            }),
          };
        },
        select: () => ({
          eq: (_column: string, value: string) => ({
            maybeSingle: async () => {
              const row = committed.get(value);
              return { data: row ?? null, error: null };
            },
          }),
        }),
      };
    });

    return {
      postInserts,
      mediaInserts,
      committed,
      resolveNextInsert: (outcome: unknown) => {
        if (pendingInsert) {
          const resolve = pendingInsert;
          pendingInsert = null;
          resolve(outcome);
          return;
        }
        queuedOutcome = outcome;
        hasQueuedOutcome = true;
      },
    };
  }

  function renderWorkflow() {
    const client = new QueryClient();
    return {
      client,
      ...renderHook(() => useCanvasWorkflow(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetPendingCanvasSubmissionsForTests();
    quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
    // The publish handoff echoes the post id it was called with, so the
    // acknowledgement of a real attempt is confirmed.
    (supabase.functions.invoke as Mock).mockImplementation(
      async (_name: string, options?: { body?: { post_id?: string } }) => ({
        data: {
          accepted: true,
          post_id: options?.body?.post_id ?? "post-1",
          status: "processing",
        },
        error: null,
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("reconciles the same post when the draft is saved while the post insert is pending (PRRT_kwDOTBx00c7AOhBQ)", async () => {
    const store = createDeferredStore();
    const { result } = renderWorkflow();

    let firstRun!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      firstRun = result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    // The draft is saved while the post insert of the first attempt is still
    // in flight.
    await act(async () => {
      expect(
        await result.current.saveWorkflow({
          name: "Saved draft",
          nodes: publishNodes as never,
          edges: publishEdges as never,
        }),
      ).toBe("wf-saved");
    });

    // The acknowledgement of the insert is lost, so the outcome is unknown.
    await act(async () => {
      store.resolveNextInsert({ data: null, error: { message: "504 Gateway Time-out" } });
      expect(await firstRun).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });

    const committedPostId = String(store.postInserts[0].id);
    store.committed.set(committedPostId, {
      id: committedPostId,
      status: "processing",
      scheduled_at: null,
    });

    // The retry from the saved workflow reconciles the very same post instead
    // of creating a second post and a second media batch.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: committedPostId });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("creates a brand new post when the publish handoff is confirmed after the draft was saved (PRRT_kwDOTBx00c7AOhBU)", async () => {
    const store = createDeferredStore();
    let enqueueCalls = 0;
    let resolveEnqueue: ((value: unknown) => void) | null = null;
    (supabase.functions.invoke as Mock).mockImplementation(
      (_name: string, options?: { body?: { post_id?: string } }) => {
        enqueueCalls += 1;
        const accepted = {
          data: {
            accepted: true,
            post_id: options?.body?.post_id ?? "post-1",
            status: "processing",
          },
          error: null,
        };
        if (enqueueCalls === 1) {
          return new Promise((resolve) => {
            resolveEnqueue = resolve;
          });
        }
        return Promise.resolve(accepted);
      },
    );

    const { result } = renderWorkflow();

    let firstRun!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      firstRun = result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    // The insert is confirmed, so the attempt moves on to the publish handoff,
    // which stays pending.
    await act(async () => {
      store.resolveNextInsert((row) => ({ data: { id: row.id }, error: null }));
    });
    await waitFor(() => expect(supabase.functions.invoke).toHaveBeenCalledTimes(1));

    // The draft is saved while the publish handoff is still pending.
    await act(async () => {
      expect(
        await result.current.saveWorkflow({
          name: "Saved draft",
          nodes: publishNodes as never,
          edges: publishEdges as never,
        }),
      ).toBe("wf-saved");
    });

    const firstPostId = String(store.postInserts[0].id);
    await act(async () => {
      resolveEnqueue?.({
        data: { accepted: true, post_id: firstPostId, status: "processing" },
        error: null,
      });
      expect(await firstRun).toEqual({ status: "submitted", postId: firstPostId });
    });

    // The confirmed handoff removed the attempt for both scopes, so the next
    // intentional publish creates a brand new post.
    store.resolveNextInsert((row) => ({ data: { id: row.id }, error: null }));
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[1].id) });
    });

    expect(store.postInserts).toHaveLength(2);
    expect(store.postInserts[1].id).not.toBe(store.postInserts[0].id);
    expect(store.mediaInserts).toHaveLength(2);
  });

  it("joins the running attempt after a remount instead of creating a second post (PRRT_kwDOTBx00c7AOhBW)", async () => {
    const store = createDeferredStore();
    const firstVisit = renderWorkflow();

    let firstRun!: ReturnType<typeof firstVisit.result.current.executeWorkflow>;
    act(() => {
      firstRun = firstVisit.result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    // The owner leaves the canvas while the post insert is still pending and
    // comes back to the same draft.
    firstVisit.unmount();
    const secondVisit = renderWorkflow();

    let secondRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
    act(() => {
      secondRun = secondVisit.result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
    });

    // The remounted canvas joins the running attempt, so it neither inserts a
    // second post nor writes a second media batch.
    const joinedPostId = String(store.postInserts[0].id);
    await act(async () => {
      store.resolveNextInsert((row) => ({ data: { id: row.id }, error: null }));
      const [firstOutcome, secondOutcome] = await Promise.all([firstRun, secondRun]);
      expect(firstOutcome).toEqual({ status: "submitted", postId: joinedPostId });
      expect(secondOutcome).toEqual({ status: "submitted", postId: joinedPostId });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
    expect(quotaState.canCreatePost).toHaveBeenCalledTimes(1);
  });

  it("does not repopulate the store of a new session when a late response arrives after the owner signed out (PRRT_kwDOTBx00c7AOhBY)", async () => {
    const store = createDeferredStore();
    const { result } = renderWorkflow();

    let firstRun!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      firstRun = result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    const signedOutPostId = String(store.postInserts[0].id);

    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    // The late ambiguous response must not write into the store again.
    await act(async () => {
      store.resolveNextInsert({ data: null, error: { message: "504 Gateway Time-out" } });
      expect(await firstRun).toEqual({
        status: "unknown",
        errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE],
      });
    });

    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
    });

    store.committed.set(signedOutPostId, {
      id: signedOutPostId,
      status: "processing",
      scheduled_at: null,
    });
    store.resolveNextInsert((row) => ({ data: { id: row.id }, error: null }));

    // The same owner signs back in, but the stale attempt was dropped with the
    // session, so the next publish starts a new post.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[1].id) });
    });

    expect(store.postInserts).toHaveLength(2);
    expect(store.postInserts[1].id).not.toBe(signedOutPostId);
  });

  it("keeps the retry identity of an unsaved draft when another draft is saved (PRRT_kwDOTBx00c7AOhBb)", async () => {
    const store = createDeferredStore();
    const { result } = renderWorkflow();

    const draftAScope = result.current.getUnsavedDraftScope();

    // Draft A publishes and the outcome stays unknown.
    await act(async () => {
      store.resolveNextInsert({ data: null, error: { message: "504 Gateway Time-out" } });
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    const draftAPostId = String(store.postInserts[0].id);
    store.committed.set(draftAPostId, {
      id: draftAPostId,
      status: "processing",
      scheduled_at: null,
    });

    // Clear starts Draft B, which is saved as its own workflow.
    act(() => {
      result.current.createNewWorkflow();
    });
    const draftBScope = result.current.getUnsavedDraftScope();
    expect(draftBScope).not.toBe(draftAScope);

    await act(async () => {
      expect(
        await result.current.saveWorkflow({
          name: "Saved draft B",
          nodes: publishNodes as never,
          edges: publishEdges as never,
        }),
      ).toBe("wf-saved");
    });

    // Undo brings Draft A back, including its own scope.
    act(() => {
      result.current.setCurrentWorkflowId(null);
      result.current.restoreUnsavedDraftScope(draftAScope);
    });
    expect(result.current.getUnsavedDraftScope()).toBe(draftAScope);

    // The retry of Draft A still reconciles the post of Draft A.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes, publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: draftAPostId });
    });

    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
  });
});

describe("Canvas shared attempt settlement and store fencing", () => {
  // The content of an attempt. The caption and the media url are part of the
  // fingerprint, so every caption describes its own submission.
  const publishNodes = (caption: string) => [
    { id: "tc-1", type: "text_caption", position: { x: 0, y: 0 }, data: { caption } },
    {
      id: "m-1",
      type: "media",
      position: { x: 0, y: 120 },
      data: { mediaFiles: [{ id: "f1", url: `https://cdn.example.com/${caption}.jpg`, type: "image" }] },
    },
    { id: "p-1", type: "platform", position: { x: 250, y: 0 }, data: { enabledPlatforms: ["facebook"], selectedAccountIds: ["fb-acc-1"] } },
  ];
  const publishEdges = [
    { id: "e1", source: "tc-1", target: "p-1", sourceHandle: "caption", targetHandle: "caption" },
    { id: "e2", source: "m-1", target: "p-1", sourceHandle: "media", targetHandle: "media" },
  ];

  // The report of a publish attempt.
  type WorkflowOutcome = Awaited<
    ReturnType<ReturnType<typeof renderWorkflow>["result"]["current"]["executeWorkflow"]>
  >;

  interface AttemptStoreState {
    insertCall: number;
    mediaCall: number;
    readCalls: number;
    // Post inserts that never settle until the test releases them.
    hangInsert: (call: number) => boolean;
    // Post inserts that fail with a lost acknowledgement.
    failInsert: (call: number) => { message: string; code?: string } | null;
    // Media inserts that fail.
    failMedia: (call: number) => { message: string } | null;
    // A promise every reconciliation read waits for.
    readBarrier: Promise<void> | null;
    // A promise every media insert waits for.
    mediaBarrier: Promise<void> | null;
    // The post row a reconciliation read finds. It stays null while the read
    // must not find a post.
    foundRow: { id: string; status: string; scheduled_at: string | null } | null;
    // The media rows a cleanup delete removed.
    mediaDeletes: number;
    // Whether an AbortSignal firing rejects the pending query promise (like real fetch).
    rejectOnAbort: boolean;
  }

  interface PendingInsert {
    payloadId: string;
    resolve: (outcome: { data: { id: string } | null; error: { message: string } | null }) => void;
  }

  // The shared attempt store is mocked at the database boundary: a post insert
  // can stay pending, lose its acknowledgement or fail, and a reconciliation
  // read can be delayed.
  function createAttemptStore() {
    const postInserts: Array<Record<string, unknown>> = [];
    const mediaInserts: Array<Record<string, unknown>> = [];
    const pendingInserts: PendingInsert[] = [];
    const postInsertSignals: AbortSignal[] = [];
    const postReadSignals: AbortSignal[] = [];
    const mediaSignals: AbortSignal[] = [];
    let mediaCounter = 0;
    const state: AttemptStoreState = {
      insertCall: 0,
      mediaCall: 0,
      readCalls: 0,
      hangInsert: () => false,
      failInsert: () => null,
      failMedia: () => null,
      readBarrier: null,
      mediaBarrier: null,
      foundRow: null,
      mediaDeletes: 0,
      rejectOnAbort: false,
    };

    const raceBarrierWithAbort = async (barrier: Promise<void>, signal?: AbortSignal) => {
      if (!signal || !state.rejectOnAbort) {
        await barrier;
        return;
      }
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted.", "AbortError")),
            { once: true },
          );
        }),
      ]);
    };

    (supabase.from as Mock).mockImplementation((table: string) => {
      if (table === "media_files") {
        return {
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            state.mediaCall += 1;
            mediaInserts.push(...rows);
            const failure = state.failMedia(state.mediaCall);
            const builder = {
              abortSignal: (signal: AbortSignal) => {
                mediaSignals.push(signal);
                return builder;
              },
              select: async () => {
                if (state.mediaBarrier) await state.mediaBarrier;
                return {
                  data: failure ? null : rows.map(() => ({ id: `media-row-${++mediaCounter}` })),
                  error: failure,
                };
              },
            };
            return builder;
          },
          delete: () => {
            state.mediaDeletes += 1;
            return { in: async () => ({ error: null }) };
          },
        };
      }
      if (table === "workflows") {
        return {
          insert: () => ({
            select: () => ({ single: async () => ({ data: { id: "wf-saved" }, error: null }) }),
          }),
          update: () => ({
            eq: () => ({
              select: () => ({ single: async () => ({ data: { id: "wf-saved" }, error: null }) }),
            }),
          }),
        };
      }
      return {
        insert: (payload: Record<string, unknown>) => {
          postInserts.push(payload);
          state.insertCall += 1;
          const call = state.insertCall;
          let attachedSignal: AbortSignal | undefined;
          const builder = {
            abortSignal: (signal: AbortSignal) => {
              attachedSignal = signal;
              postInsertSignals.push(signal);
              return builder;
            },
            select: () => ({
              single: async () => {
                if (state.hangInsert(call)) {
                  return new Promise((resolve, reject) => {
                    pendingInserts.push({
                      payloadId: String(payload.id),
                      resolve: (outcome) => resolve(outcome),
                    });
                    if (attachedSignal && state.rejectOnAbort) {
                      const onAbort = () =>
                        reject(new DOMException("The operation was aborted.", "AbortError"));
                      if (attachedSignal.aborted) onAbort();
                      else attachedSignal.addEventListener("abort", onAbort, { once: true });
                    }
                  });
                }
                const failure = state.failInsert(call);
                return failure
                  ? { data: null, error: failure }
                  : { data: { id: payload.id }, error: null };
              },
            }),
          };
          return builder;
        },
        select: () => ({
          eq: () => {
            let attachedSignal: AbortSignal | undefined;
            const query = {
              abortSignal: (signal: AbortSignal) => {
                attachedSignal = signal;
                postReadSignals.push(signal);
                return query;
              },
              maybeSingle: async () => {
                state.readCalls += 1;
                if (state.readBarrier) {
                  await raceBarrierWithAbort(state.readBarrier, attachedSignal);
                }
                return { data: state.foundRow, error: null };
              },
            };
            return query;
          },
        }),
      };
    });

    return {
      postInserts,
      mediaInserts,
      postInsertSignals,
      postReadSignals,
      mediaSignals,
      state,
      releaseInserts: (mode: "success" | "unknown" = "success") => {
        const resolvers = pendingInserts.splice(0, pendingInserts.length);
        resolvers.forEach(({ payloadId, resolve }) =>
          resolve(
            mode === "success"
              ? { data: { id: payloadId }, error: null }
              : { data: null, error: { message: "504 Gateway Time-out" } },
          ),
        );
      },
    };
  }

  function renderWorkflow() {
    const client = new QueryClient();
    return renderHook(() => useCanvasWorkflow(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
  }

  // Lets every pending microtask run, so a promise that cannot settle is
  // proven to be waiting instead of finished.
  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  // Advances the fake clock past the timeout of a step. The steps of an
  // attempt run one after another and each of them starts its own timeout, so
  // the clock is advanced a few times to let every step reach its own timeout.
  async function advancePastStepTimeout() {
    for (let round = 0; round < 4; round += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });
    }
  }

  // Lets every pending promise settle without waiting for a real timer.
  async function flushPendingPromises() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetPendingCanvasSubmissionsForTests();
    translationState.overrides = {};
    quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
    // The publish handoff echoes the post id it was called with, so the
    // acknowledgement of a real attempt is confirmed.
    (supabase.functions.invoke as Mock).mockImplementation(
      async (_name: string, options?: { body?: { post_id?: string } }) => ({
        data: {
          accepted: true,
          post_id: options?.body?.post_id ?? "post-1",
          status: "processing",
        },
        error: null,
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("claims an unknown attempt with a fresh settlement and restores it when the reconciliation fails (PRRT_kwDOTBx00c7AOusH)", async () => {
    const store = createAttemptStore();
    store.state.failInsert = (call) => (call === 1 ? { message: "504 Gateway Time-out" } : null);

    const firstVisit = renderWorkflow();
    await act(async () => {
      expect(
        await firstVisit.result.current.executeWorkflow(publishNodes("settle me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(1);
    const postId = String(store.postInserts[0].id);
    firstVisit.unmount();

    // The reconciliation of the claimed attempt cannot read the row yet.
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    store.state.readBarrier = readBarrier;
    quotaState.canCreatePost.mockImplementation(async () => {
      throw new Error("quota lookup failed");
    });

    const secondVisit = renderWorkflow();
    let secondRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
    act(() => {
      secondRun = secondVisit.result.current.executeWorkflow(publishNodes("settle me"), publishEdges, undefined, "p-1");
    });
    await flush();

    // A third instance joins the claimed attempt instead of reconciling it.
    const thirdVisit = renderWorkflow();
    let thirdSettled = false;
    let thirdRun!: ReturnType<typeof thirdVisit.result.current.executeWorkflow>;
    act(() => {
      thirdRun = thirdVisit.result.current.executeWorkflow(
        publishNodes("settle me"),
        publishEdges,
        undefined,
        "p-1",
      ).then((outcome) => {
        thirdSettled = true;
        return outcome;
      });
    });
    await flush();

    // The joiner waits for the outcome of the claim, so it cannot have read
    // the settled result of the run that ended before it.
    expect(thirdSettled).toBe(false);

    // The reconciliation fails unexpectedly.
    store.state.readBarrier = null;
    releaseRead();
    await act(async () => {
      expect(await secondRun).toEqual({ status: "failed", errors: ["quota lookup failed"] });
      expect(await thirdRun).toEqual({ status: "failed", errors: ["quota lookup failed"] });
    });

    // The attempt was not stranded in flight, so a later retry reconciles it.
    quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
    await act(async () => {
      expect(
        await secondVisit.result.current.executeWorkflow(publishNodes("settle me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId });
    });
    expect(store.postInserts).toHaveLength(2);
    expect(store.postInserts[1].id).toBe(postId);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("surfaces the unknown outcome of a joined attempt instead of reconciling it again (PRRT_kwDOTBx00c7AOusJ)", async () => {
    const store = createAttemptStore();
    store.state.hangInsert = (call) => call === 1;

    const firstVisit = renderWorkflow();
    let firstRun!: ReturnType<typeof firstVisit.result.current.executeWorkflow>;
    act(() => {
      firstRun = firstVisit.result.current.executeWorkflow(publishNodes("join me"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    // The owner leaves the canvas while the post insert is still pending.
    firstVisit.unmount();
    const secondVisit = renderWorkflow();
    let secondRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
    act(() => {
      secondRun = secondVisit.result.current.executeWorkflow(publishNodes("join me"), publishEdges, undefined, "p-1");
    });

    // The acknowledgement of the insert is lost, so the attempt ends with an
    // unknown outcome.
    await act(async () => {
      store.releaseInserts("unknown");
      expect(await firstRun).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(await secondRun).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });

    // The joiner neither read the post row nor wrote a second post or media
    // batch: the warning of the owner is surfaced as it is.
    expect(store.state.readCalls).toBe(0);
    expect(store.postInserts).toHaveLength(1);
    expect(store.mediaInserts).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Publish status unconfirmed", description: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE }),
    );

    // Only a later click reconciles the attempt.
    await act(async () => {
      expect(
        await secondVisit.result.current.executeWorkflow(publishNodes("join me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
    });
    expect(store.postInserts).toHaveLength(2);
    expect(store.mediaInserts).toHaveLength(1);
  });

  it("drops the reservation when the attempt fails before the post insert and retries with its media (PRRT_kwDOTBx00c7AOusN)", async () => {
    const store = createAttemptStore();

    // The quota check rejects before anything was written.
    quotaState.canCreatePost.mockImplementation(async () => {
      throw new Error("quota lookup failed");
    });

    const { result } = renderWorkflow();
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes("media me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "failed", errors: ["quota lookup failed"] });
    });
    expect(store.mediaInserts).toHaveLength(0);
    expect(store.postInserts).toHaveLength(0);

    // The media of the attempt cannot be persisted.
    quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
    store.state.failMedia = (call) => (call === 1 ? { message: "media storage unavailable" } : null);

    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes("media me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "failed", errors: ["media storage unavailable"] });
    });
    expect(store.postInserts).toHaveLength(0);

    // The retry runs the media persistence again and inserts the post with its
    // media ids, because the failed attempt left no reservation behind.
    store.state.failMedia = () => null;
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes("media me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
    });
    expect(store.mediaInserts).toHaveLength(2);
    expect(store.postInserts).toHaveLength(1);
    expect(store.postInserts[0].media_file_ids).toEqual(["media-row-1"]);
  });

  it("never drops an unresolved attempt when the shared store is full (PRRT_kwDOTBx00c7AOusP)", async () => {    const store = createAttemptStore();
    store.state.hangInsert = (call) => call === 1;
    // The 31 attempts after the running one lose their acknowledgement, so
    // their outcome stays unresolved. The reconciliation of one of them
    // succeeds later, so the inserts after them are not failed.
    store.state.failInsert = (call) =>
      call >= 2 && call <= 32 ? { message: "504 Gateway Time-out" } : null;

    // The oldest attempt of the owner stays in flight.
    const runningVisit = renderWorkflow();
    let runningRun!: ReturnType<typeof runningVisit.result.current.executeWorkflow>;
    act(() => {
      runningRun = runningVisit.result.current.executeWorkflow(publishNodes("running"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));
    const runningPostId = String(store.postInserts[0].id);

    // Every other attempt of the owner ended with an unknown outcome, so the
    // store holds its maximum of 32 entries.
    const sequentialVisit = renderWorkflow();
    for (let index = 0; index < 31; index += 1) {
      await act(async () => {
        expect(
          await sequentialVisit.result.current.executeWorkflow(
            publishNodes(`unknown-${index}`),
            publishEdges,
            undefined,
            "p-1",
          ),
        ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
    }
    expect(store.postInserts).toHaveLength(32);

    // The next attempt is refused: an unresolved attempt keeps the post id and
    // the media rows a reconciliation needs, so none of them is dropped.
    await act(async () => {
      expect(
        await sequentialVisit.result.current.executeWorkflow(
          publishNodes("evict me"),
          publishEdges,
          undefined,
          "p-1",
        ),
      ).toEqual({ status: "failed", errors: [CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE] });
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Too many unconfirmed publish attempts",
        description: CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE,
        variant: "destructive",
      }),
    );
    expect(toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ description: CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE }),
    );
    // The refused attempt wrote nothing, and every unresolved attempt kept
    // its identity.
    expect(store.postInserts).toHaveLength(32);
    expect(store.mediaInserts).toHaveLength(32);

    // The unresolved attempt is reconciled instead of dropped: it reuses its
    // own post id and its own media rows.
    const unresolvedPostId = String(store.postInserts[1].id);
    await act(async () => {
      expect(
        await sequentialVisit.result.current.executeWorkflow(
          publishNodes("unknown-0"),
          publishEdges,
          undefined,
          "p-1",
        ),
      ).toEqual({ status: "submitted", postId: unresolvedPostId });
    });
    expect(store.postInserts).toHaveLength(33);
    expect(String(store.postInserts[32].id)).toBe(unresolvedPostId);
    // The media batch of the reconciled attempt was not written a second time.
    expect(store.mediaInserts).toHaveLength(32);

    // The reconciliation freed the slot of the resolved attempt, so a new
    // attempt succeeds again.
    await act(async () => {
      expect(
        await sequentialVisit.result.current.executeWorkflow(
          publishNodes("brand new"),
          publishEdges,
          undefined,
          "p-1",
        ),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[33].id) });
    });
    expect(store.postInserts).toHaveLength(34);
    expect(store.mediaInserts).toHaveLength(33);

    // The running attempt kept its reservation, so a second instance joins it
    // instead of publishing the content a second time.
    const joinVisit = renderWorkflow();
    let joinRun!: ReturnType<typeof joinVisit.result.current.executeWorkflow>;
    act(() => {
      joinRun = joinVisit.result.current.executeWorkflow(publishNodes("running"), publishEdges, undefined, "p-1");
    });
    await flush();
    expect(store.postInserts).toHaveLength(34);
    expect(store.mediaInserts).toHaveLength(33);

    await act(async () => {
      store.releaseInserts("success");
      expect(await runningRun).toEqual({ status: "submitted", postId: runningPostId });
      expect(await joinRun).toEqual({ status: "submitted", postId: runningPostId });
    });

    // Every reserved attempt of the owner is running now, so a new attempt is
    // refused instead of dropping one of them.
    __resetPendingCanvasSubmissionsForTests();
    const fullStore = createAttemptStore();
    fullStore.state.hangInsert = () => true;

    const runningAttempts: Array<ReturnType<ReturnType<typeof renderWorkflow>["result"]["current"]["executeWorkflow"]>> = [];
    for (let index = 0; index < 32; index += 1) {
      const visit = renderWorkflow();
      act(() => {
        runningAttempts.push(
          visit.result.current.executeWorkflow(publishNodes(`busy-${index}`), publishEdges, undefined, "p-1"),
        );
      });
    }
    await flush();
    expect(fullStore.postInserts).toHaveLength(32);

    const refusedVisit = renderWorkflow();
    await act(async () => {
      expect(
        await refusedVisit.result.current.executeWorkflow(publishNodes("one too many"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "failed", errors: [CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE] });
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE }),
    );
    // The refused attempt wrote nothing, and every running attempt kept its
    // reservation.
    expect(fullStore.postInserts).toHaveLength(32);
    expect(fullStore.mediaInserts).toHaveLength(32);

    await act(async () => {
      fullStore.releaseInserts("success");
      const outcomes = await Promise.all(runningAttempts);
      expect(outcomes).toHaveLength(32);
      outcomes.forEach((outcome) => expect(outcome.status).toBe("submitted"));
    });
  });

  it("stops a superseded attempt from writing after the session changed (PRRT_kwDOTBx00c7AO7Yr)", async () => {
    const store = createAttemptStore();
    let resolveQuota!: (value: { allowed: boolean }) => void;
    quotaState.canCreatePost.mockImplementationOnce(
      () =>
        new Promise<{ allowed: boolean }>((resolve) => {
          resolveQuota = resolve;
        }),
    );

    const { result } = renderWorkflow();
    let run!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      run = result.current.executeWorkflow(publishNodes("superseded"), publishEdges, undefined, "p-1");
    });

    // The owner signs out while the attempt still waits for the quota.
    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    await act(async () => {
      resolveQuota({ allowed: true });
      expect(await run).toEqual({
        status: "failed",
        errors: ["The publish attempt was replaced by a newer session."],
      });
    });

    // The superseded attempt wrote neither media nor a post, so a newer
    // session cannot publish the content a second time.
    expect(store.mediaInserts).toHaveLength(0);
    expect(store.postInserts).toHaveLength(0);
  });

  it("surfaces the report of the owner of a joined attempt, including its message (PRRT_kwDOTBx00c7AO7ZA)", async () => {
    const store = createAttemptStore();
    const translatedMessage = "Die Publish-Anfrage konnte nicht bestätigt werden.";
    translationState.overrides["publishing.unconfirmed"] = translatedMessage;
    // The publish handoff of the first attempt stays pending, so the second
    // instance joins it instead of starting a new attempt.
    let resolveHandoff!: (value: unknown) => void;
    let handoffCalls = 0;
    (supabase.functions.invoke as Mock).mockImplementation(() => {
      handoffCalls += 1;
      if (handoffCalls === 1) {
        return new Promise((resolve) => {
          resolveHandoff = resolve;
        });
      }
      return Promise.resolve({ data: null, error: new Error("offline") });
    });

    const firstVisit = renderWorkflow();
    let firstRun!: ReturnType<typeof firstVisit.result.current.executeWorkflow>;
    act(() => {
      firstRun = firstVisit.result.current.executeWorkflow(publishNodes("join me"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));
    await waitFor(() => expect(handoffCalls).toBe(1));

    // The owner leaves the canvas while the publish handoff is still running.
    firstVisit.unmount();
    const secondVisit = renderWorkflow();
    let secondRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
    act(() => {
      secondRun = secondVisit.result.current.executeWorkflow(publishNodes("join me"), publishEdges, undefined, "p-1");
    });

    // The acknowledgement of the handoff is lost.
    await act(async () => {
      resolveHandoff({ data: null, error: new Error("offline") });
      expect(await firstRun).toEqual({ status: "failed", errors: [translatedMessage] });
      expect(await secondRun).toEqual({ status: "failed", errors: [translatedMessage] });
    });

    // The joiner wrote no second post and shows the very same message as the
    // owner of the attempt, so the outcome is not derived from the text of the
    // error any more.
    expect(store.postInserts).toHaveLength(1);
    const reportedToasts = toast.mock.calls.filter(
      (call) => (call[0] as { description?: string } | undefined)?.description === translatedMessage,
    );
    expect(reportedToasts).toHaveLength(2);
  });

  it("reports a committed post as unconfirmed instead of failed when the owner signed out before the publish handoff (PRRT_kwDOTBx00c7APBz-)", async () => {
    const store = createAttemptStore();
    // The post insert stays pending until the test releases it.
    store.state.hangInsert = (call) => call === 1;

    const { result } = renderWorkflow();
    let run!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      run = result.current.executeWorkflow(publishNodes("signed out"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.postInserts).toHaveLength(1));

    // The owner signs out while the post row is still being written.
    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    // The insert of the post row commits after the sign out, so the row is
    // durable and the server scheduler can still pick it up.
    await act(async () => {
      store.releaseInserts("success");
      expect(await run).toEqual({
        status: "unknown",
        errors: [CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE],
      });
    });

    // The publish handoff was never dispatched under the superseded lease, and
    // the durable post is never reported as a failure.
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Execution failed" }));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Publish status unconfirmed",
      description: CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE,
    }));

    // The store of the signed out owner stays empty, so a retry starts a fresh
    // attempt instead of reconciling the committed post.
    await act(async () => {
      expect(
        await result.current.executeWorkflow(publishNodes("signed out"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[1].id) });
    });
    expect(store.postInserts).toHaveLength(2);
    expect(String(store.postInserts[1].id)).not.toBe(String(store.postInserts[0].id));
  });

  it("reports a reconciled pending post as unconfirmed instead of failed when the lease expired before the publish handoff (PRRT_kwDOTBx00c7APBz-)", async () => {
    const store = createAttemptStore();
    // The first attempt loses the acknowledgement of its insert, so the post
    // row stays unconfirmed and a later attempt reconciles it.
    store.state.failInsert = (call) => (call === 1 ? { message: "504 Gateway Time-out" } : null);

    const firstVisit = renderWorkflow();
    await act(async () => {
      expect(
        await firstVisit.result.current.executeWorkflow(publishNodes("reconcile me"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    expect(store.postInserts).toHaveLength(1);
    const postId = String(store.postInserts[0].id);

    // The reconciliation reads a row that is still pending.
    store.state.foundRow = { id: postId, status: "pending", scheduled_at: null };
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    store.state.readBarrier = readBarrier;

    const secondVisit = renderWorkflow();
    let secondRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
    act(() => {
      secondRun = secondVisit.result.current.executeWorkflow(publishNodes("reconcile me"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.state.readCalls).toBe(1));

    // The owner signs out while the reconciliation read is pending, so the
    // lease of the attempt expires before the publish handoff.
    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    store.state.readBarrier = null;
    await act(async () => {
      releaseRead();
      expect(await secondRun).toEqual({
        status: "unknown",
        errors: [CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE],
      });
    });

    // The pending row was never handed over under the expired lease, and it is
    // not reported as a failure.
    expect(supabase.functions.invoke).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Execution failed" }));
  });

  it("never deletes the media rows of a superseded attempt under a replaced session (PRRT_kwDOTBx00c7APB0D)", async () => {
    const store = createAttemptStore();
    // The media rows stay pending until the test releases them.
    let releaseMedia!: () => void;
    const mediaBarrier = new Promise<void>((resolve) => {
      releaseMedia = resolve;
    });
    store.state.mediaBarrier = mediaBarrier;

    const { result } = renderWorkflow();
    let run!: ReturnType<typeof result.current.executeWorkflow>;
    act(() => {
      run = result.current.executeWorkflow(publishNodes("media me"), publishEdges, undefined, "p-1");
    });
    await waitFor(() => expect(store.mediaInserts).toHaveLength(1));

    // The owner signs out while the media rows are still being written.
    await act(async () => {
      authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
      authListenerState.handler?.("SIGNED_OUT", null);
    });

    store.state.mediaBarrier = null;
    await act(async () => {
      releaseMedia();
      expect(await run).toEqual({
        status: "failed",
        errors: ["The publish attempt was replaced by a newer session."],
      });
    });

    // The post was never written, and the media rows are not deleted through
    // the session that replaced the owner: the delete would run with the
    // credentials of the wrong user.
    expect(store.postInserts).toHaveLength(0);
    expect(store.state.mediaDeletes).toBe(0);
  });

  it("releases the reservation of a fresh attempt when its quota lookup times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      quotaState.canCreatePost.mockImplementation(() => new Promise<{ allowed: boolean }>(() => {}));

      const { result } = renderWorkflow();
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("quota timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({ status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] });
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: "Execution failed",
        description: CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE,
        variant: "destructive",
      }));
      // Nothing was written, so the attempt left no reservation behind.
      expect(store.postInserts).toHaveLength(0);
      expect(store.mediaInserts).toHaveLength(0);

      // The released slot lets the next attempt publish again.
      quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("quota timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
      });
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the identity of an unresolved attempt when the quota lookup of its reconciliation times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.failInsert = (call) => (call === 1 ? { message: "504 Gateway Time-out" } : null);

      const { result } = renderWorkflow();
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("reconcile timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
      const postId = String(store.postInserts[0].id);
      expect(store.mediaInserts).toHaveLength(1);

      // The reconciliation of the unresolved attempt never gets its quota.
      quotaState.canCreatePost.mockImplementation(() => new Promise<{ allowed: boolean }>(() => {}));
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("reconcile timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);

      // The attempt kept its post id and its media rows, so the next retry
      // reconciles the same post instead of publishing it a second time.
      quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("reconcile timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId });
      });
      expect(store.postInserts).toHaveLength(2);
      expect(String(store.postInserts[1].id)).toBe(postId);
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("frees the reservation and cleans up late media rows when the media insert times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      let releaseMedia!: () => void;
      const mediaBarrier = new Promise<void>((resolve) => {
        releaseMedia = resolve;
      });
      store.state.mediaBarrier = mediaBarrier;

      const { result } = renderWorkflow();
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("media timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({ status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] });
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: "Execution failed",
        description: CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE,
        variant: "destructive",
      }));
      // The post row was never written, so the reservation is released instead
      // of being kept as an unresolved attempt without media.
      expect(store.postInserts).toHaveLength(0);
      expect(store.state.mediaDeletes).toBe(0);

      // The insert answers after the timeout, so its rows are cleaned up:
      // no post references them.
      store.state.mediaBarrier = null;
      releaseMedia();
      await flushPendingPromises();
      expect(store.state.mediaDeletes).toBe(1);

      // The released slot lets the next attempt publish again.
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("media timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
      });
      expect(store.postInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the identity of an attempt when its post insert times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.hangInsert = () => true;

      const { result } = renderWorkflow();
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("insert timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);

      // The attempt kept its post id and its media rows, so the next retry
      // reconciles the same post instead of publishing it a second time.
      store.state.hangInsert = () => false;
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("insert timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
      });
      expect(store.postInserts).toHaveLength(2);
      expect(String(store.postInserts[1].id)).toBe(String(store.postInserts[0].id));
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the in flight locks of every hanging post insert when the step times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.hangInsert = () => true;

      const attempts: Array<ReturnType<ReturnType<typeof renderWorkflow>["result"]["current"]["executeWorkflow"]>> = [];
      for (let index = 0; index < 32; index += 1) {
        const visit = renderWorkflow();
        act(() => {
          attempts.push(
            visit.result.current.executeWorkflow(publishNodes(`busy-${index}`), publishEdges, undefined, "p-1"),
          );
        });
      }

      await advancePastStepTimeout();

      let outcomes!: WorkflowOutcome[];
      await act(async () => {
        outcomes = await Promise.all(attempts);
      });
      outcomes.forEach((outcome) => {
        expect(outcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
      expect(store.postInserts).toHaveLength(32);

      // Every attempt is unresolved now, so a new attempt is refused instead
      // of dropping one of them.
      const refusedVisit = renderWorkflow();
      await act(async () => {
        expect(
          await refusedVisit.result.current.executeWorkflow(
            publishNodes("one too many"),
            publishEdges,
            undefined,
            "p-1",
          ),
        ).toEqual({ status: "failed", errors: [CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE] });
      });
      expect(store.postInserts).toHaveLength(32);
      expect(store.mediaInserts).toHaveLength(32);

      // One of the unresolved attempts is reconciled, which frees its slot.
      store.state.hangInsert = () => false;
      await act(async () => {
        expect(
          await refusedVisit.result.current.executeWorkflow(
            publishNodes("busy-0"),
            publishEdges,
            undefined,
            "p-1",
          ),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
      });
      expect(store.postInserts).toHaveLength(33);
      // The media batch of the reconciled attempt was not written a second time.
      expect(store.mediaInserts).toHaveLength(32);

      // The freed slot lets a new attempt publish again.
      await act(async () => {
        expect(
          await refusedVisit.result.current.executeWorkflow(
            publishNodes("brand new"),
            publishEdges,
            undefined,
            "p-1",
          ),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[33].id) });
      });
      expect(store.postInserts).toHaveLength(34);
      expect(store.mediaInserts).toHaveLength(33);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the identity of an attempt when its publish handoff times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      (supabase.functions.invoke as Mock).mockImplementation(() => new Promise(() => {}));

      const { result } = renderWorkflow();
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("handoff timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({
        status: "failed",
        errors: ["Could not confirm the publish request. Check History for its status."],
      });
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);

      // The attempt kept its post id and its media rows, so the next retry
      // reconciles the same post.
      (supabase.functions.invoke as Mock).mockImplementation(
        async (_name: string, options?: { body?: { post_id?: string } }) => ({
          data: {
            accepted: true,
            post_id: options?.body?.post_id ?? "post-1",
            status: "processing",
          },
          error: null,
        }),
      );
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("handoff timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId: String(store.postInserts[0].id) });
      });
      expect(store.postInserts).toHaveLength(2);
      expect(String(store.postInserts[1].id)).toBe(String(store.postInserts[0].id));
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the identity of an unresolved attempt when its reconciliation read times out (PRRT_kwDOTBx00c7AO7Y2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.failInsert = (call) => (call === 1 ? { message: "504 Gateway Time-out" } : null);

      const { result } = renderWorkflow();
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("read timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
      const postId = String(store.postInserts[0].id);

      // The reconciliation read never answers.
      store.state.readBarrier = new Promise<void>(() => {});
      let run!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        run = result.current.executeWorkflow(publishNodes("read timeout"), publishEdges, undefined, "p-1");
      });

      await advancePastStepTimeout();

      let outcome!: WorkflowOutcome;
      await act(async () => {
        outcome = await run;
      });
      expect(outcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);

      // The attempt kept its post id and its media rows, so the next retry
      // reconciles the same post.
      store.state.readBarrier = null;
      await act(async () => {
        expect(
          await result.current.executeWorkflow(publishNodes("read timeout"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "submitted", postId });
      });
      expect(store.postInserts).toHaveLength(2);
      expect(String(store.postInserts[1].id)).toBe(postId);
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      step: "canCreatePost",
      expectedOutcome: { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] } as WorkflowOutcome,
      expectedPostInserts: 0,
      expectedMediaInserts: 0,
      setupHang: () => {
        quotaState.canCreatePost.mockImplementation(() => new Promise<{ allowed: boolean }>(() => {}));
      },
    },
    {
      step: "persistWorkflowMediaFiles",
      expectedOutcome: { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] } as WorkflowOutcome,
      expectedPostInserts: 0,
      expectedMediaInserts: 1,
      setupHang: (store: ReturnType<typeof createAttemptStore>) => {
        store.state.mediaBarrier = new Promise<void>(() => {});
      },
    },
    {
      step: "insertPendingPost",
      expectedOutcome: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] } as WorkflowOutcome,
      expectedPostInserts: 1,
      expectedMediaInserts: 1,
      setupHang: (store: ReturnType<typeof createAttemptStore>) => {
        store.state.hangInsert = () => true;
      },
    },
    {
      step: "enqueuePostPublish",
      expectedOutcome: {
        status: "failed",
        errors: ["Could not confirm the publish request. Check History for its status."],
      } as WorkflowOutcome,
      expectedPostInserts: 1,
      expectedMediaInserts: 1,
      setupHang: () => {
        (supabase.functions.invoke as Mock).mockImplementation(() => new Promise(() => {}));
      },
    },
  ])(
    "settles both primary caller and remounted joiner identically when $step times out (#705)",
    async ({ step, expectedOutcome, expectedPostInserts, expectedMediaInserts, setupHang }) => {
      vi.useFakeTimers();
      try {
        const store = createAttemptStore();
        setupHang(store);

        const firstVisit = renderWorkflow();
        let primaryRun!: ReturnType<typeof firstVisit.result.current.executeWorkflow>;
        act(() => {
          primaryRun = firstVisit.result.current.executeWorkflow(
            publishNodes(`joiner-${step}`),
            publishEdges,
            undefined,
            "p-1",
          );
        });
        await flushPendingPromises();

        // A remounted canvas joins the in-flight attempt while the step is hanging.
        firstVisit.unmount();
        const secondVisit = renderWorkflow();
        let joinerSettled = false;
        let joinerRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
        act(() => {
          joinerRun = secondVisit.result.current
            .executeWorkflow(publishNodes(`joiner-${step}`), publishEdges, undefined, "p-1")
            .then((outcome) => {
              joinerSettled = true;
              return outcome;
            });
        });
        await flushPendingPromises();
        expect(joinerSettled).toBe(false);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
        });

        let primaryOutcome!: WorkflowOutcome;
        let joinerOutcome!: WorkflowOutcome;
        await act(async () => {
          [primaryOutcome, joinerOutcome] = await Promise.all([primaryRun, joinerRun]);
        });
        expect(joinerSettled).toBe(true);
        expect(primaryOutcome).toEqual(expectedOutcome);
        expect(joinerOutcome).toEqual(expectedOutcome);
        expect(store.postInserts).toHaveLength(expectedPostInserts);
        expect(store.mediaInserts).toHaveLength(expectedMediaInserts);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("settles both reconciling caller and remounted joiner identically when readPostRow times out (#705)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.failInsert = (call) => (call === 1 ? { message: "504 Gateway Time-out" } : null);

      const firstVisit = renderWorkflow();
      await act(async () => {
        expect(
          await firstVisit.result.current.executeWorkflow(publishNodes("joiner-read"), publishEdges, undefined, "p-1"),
        ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
      firstVisit.unmount();

      // Reconciling the unresolved attempt hangs in readPostRow.
      store.state.readBarrier = new Promise<void>(() => {});
      const secondVisit = renderWorkflow();
      let reconcileRun!: ReturnType<typeof secondVisit.result.current.executeWorkflow>;
      act(() => {
        reconcileRun = secondVisit.result.current.executeWorkflow(
          publishNodes("joiner-read"),
          publishEdges,
          undefined,
          "p-1",
        );
      });
      await flushPendingPromises();
      expect(store.state.readCalls).toBe(1);

      // A third mount joins the in-flight reconciliation claim.
      secondVisit.unmount();
      const thirdVisit = renderWorkflow();
      let joinerSettled = false;
      let joinerRun!: ReturnType<typeof thirdVisit.result.current.executeWorkflow>;
      act(() => {
        joinerRun = thirdVisit.result.current
          .executeWorkflow(publishNodes("joiner-read"), publishEdges, undefined, "p-1")
          .then((outcome) => {
            joinerSettled = true;
            return outcome;
          });
      });
      await flushPendingPromises();
      expect(joinerSettled).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });

      let reconcileOutcome!: WorkflowOutcome;
      let joinerOutcome!: WorkflowOutcome;
      await act(async () => {
        [reconcileOutcome, joinerOutcome] = await Promise.all([reconcileRun, joinerRun]);
      });
      expect(joinerSettled).toBe(true);
      expect(reconcileOutcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(joinerOutcome).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      expect(store.state.readCalls).toBe(1);
      expect(store.postInserts).toHaveLength(1);
      expect(store.mediaInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      step: "canCreatePost",
      expectedOutcome: { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] } as WorkflowOutcome,
      setupHang: () => {
        quotaState.canCreatePost.mockImplementation(() => new Promise<{ allowed: boolean }>(() => {}));
        return () => {
          quotaState.canCreatePost.mockImplementation(async () => ({ allowed: true }));
        };
      },
    },
    {
      step: "persistWorkflowMediaFiles",
      expectedOutcome: { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] } as WorkflowOutcome,
      setupHang: (store: ReturnType<typeof createAttemptStore>) => {
        let releaseMedia!: () => void;
        store.state.mediaBarrier = new Promise<void>((resolve) => {
          releaseMedia = resolve;
        });
        return () => {
          store.state.mediaBarrier = null;
          releaseMedia();
        };
      },
    },
    {
      step: "insertPendingPost",
      expectedOutcome: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] } as WorkflowOutcome,
      setupHang: (store: ReturnType<typeof createAttemptStore>) => {
        store.state.hangInsert = () => true;
        return () => {
          store.state.hangInsert = () => false;
        };
      },
    },
  ])(
    "keeps signed-out owner store empty and skips late media delete when SIGNED_OUT fires before $step timeout (#705)",
    async ({ step, expectedOutcome, setupHang }) => {
      vi.useFakeTimers();
      try {
        const store = createAttemptStore();
        const releaseHang = setupHang(store);

        const { result } = renderWorkflow();
        let run!: ReturnType<typeof result.current.executeWorkflow>;
        act(() => {
          run = result.current.executeWorkflow(publishNodes(`signout-${step}`), publishEdges, undefined, "p-1");
        });
        await flushPendingPromises();

        // Owner signs out at 10_000ms while the network step is still pending.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
          authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
          authListenerState.handler?.("SIGNED_OUT", null);
        });

        // Step reaches CANVAS_PUBLISH_STEP_TIMEOUT_MS (30_000ms).
        await act(async () => {
          await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS - 10_000);
        });

        let outcome!: WorkflowOutcome;
        await act(async () => {
          outcome = await run;
        });
        expect(outcome).toEqual(expectedOutcome);

        // Release any late server response (e.g. media_files.insert resolving late):
        // cleanupLateMediaRows must NOT delete rows under a replaced authSessionGeneration.
        releaseHang();
        await flushPendingPromises();
        expect(store.state.mediaDeletes).toBe(0);

        // Even if the same user signs back in, the signed-out store was not
        // repopulated by the timeout handler, so publishing starts a fresh post.
        await act(async () => {
          authListenerState.handler?.("SIGNED_IN", { user: { id: "user-1" } });
        });
        const priorPostCount = store.postInserts.length;
        const priorPostId = priorPostCount > 0 ? String(store.postInserts[0].id) : null;
        if (priorPostId) {
          store.state.foundRow = { id: priorPostId, status: "processing", scheduled_at: null };
        }
        await act(async () => {
          const freshOutcome = await result.current.executeWorkflow(
            publishNodes(`signout-${step}`),
            publishEdges,
            undefined,
            "p-1",
          );
          expect(freshOutcome.status).toBe("submitted");
          if (priorPostId) {
            expect(freshOutcome.postId).not.toBe(priorPostId);
          }
        });
        expect(store.postInserts).toHaveLength(priorPostCount + 1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reconciles an aliased unsaved draft across saveWorkflow even when all 32 capacity slots are unresolved (#705)", async () => {
    const store = createAttemptStore();
    store.state.failInsert = (call) => (call <= 32 ? { message: "504 Gateway Time-out" } : null);

    const draftVisit = renderWorkflow();
    await act(async () => {
      expect(
        await draftVisit.result.current.executeWorkflow(publishNodes("aliased-draft"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
    });
    const originalPostId = String(store.postInserts[0].id);
    expect(store.mediaInserts).toHaveLength(1);

    // Fill the remaining 31 slots in the owner's store with unresolved attempts.
    const fillerVisit = renderWorkflow();
    for (let index = 0; index < 31; index += 1) {
      await act(async () => {
        expect(
          await fillerVisit.result.current.executeWorkflow(
            publishNodes(`capacity-filler-${index}`),
            publishEdges,
            undefined,
            "p-1",
          ),
        ).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });
    }
    expect(store.postInserts).toHaveLength(32);
    expect(store.mediaInserts).toHaveLength(32);

    // New distinct submission is blocked at capacity_unresolved.
    await act(async () => {
      expect(
        await fillerVisit.result.current.executeWorkflow(publishNodes("over-capacity"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "failed", errors: [CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE] });
    });

    // Save the unsaved draft so its scope aliases to "wf-saved" while the store is at 32/32.
    await act(async () => {
      expect(
        await draftVisit.result.current.saveWorkflow({
          name: "Saved from draft",
          nodes: publishNodes("aliased-draft") as never,
          edges: publishEdges as never,
        }),
      ).toBe("wf-saved");
    });

    // Retrying the saved workflow matches the aliased entry instead of hitting capacity_unresolved,
    // reuses the original postId and mediaFileIds, and frees the slot.
    await act(async () => {
      expect(
        await draftVisit.result.current.executeWorkflow(publishNodes("aliased-draft"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: originalPostId });
    });
    expect(store.postInserts).toHaveLength(33);
    expect(String(store.postInserts[32].id)).toBe(originalPostId);
    expect(store.postInserts[32].media_file_ids).toEqual(["media-row-1"]);
    expect(store.mediaInserts).toHaveLength(32);

    // A new distinct submission now succeeds in the freed slot.
    await act(async () => {
      expect(
        await fillerVisit.result.current.executeWorkflow(publishNodes("over-capacity"), publishEdges, undefined, "p-1"),
      ).toEqual({ status: "submitted", postId: String(store.postInserts[33].id) });
    });
    expect(store.postInserts).toHaveLength(34);
    expect(store.mediaInserts).toHaveLength(33);
  });

  it("aborts AbortSignal on insertPendingPost and readPostRow timeouts while keeping persistWorkflowMediaFiles un-aborted for late cleanup (#705)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      store.state.rejectOnAbort = true;

      // 1) insertPendingPost timeout aborts its AbortSignal at CANVAS_PUBLISH_STEP_TIMEOUT_MS.
      store.state.hangInsert = () => true;
      const { result } = renderWorkflow();
      let insertRun!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        insertRun = result.current.executeWorkflow(publishNodes("abort-proof"), publishEdges, undefined, "p-1");
      });
      await flushPendingPromises();
      expect(store.postInsertSignals).toHaveLength(1);
      expect(store.postInsertSignals[0].aborted).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });
      expect(store.postInsertSignals[0].aborted).toBe(true);
      await act(async () => {
        expect(await insertRun).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });

      // 2) readPostRow timeout aborts its AbortSignal at CANVAS_PUBLISH_STEP_TIMEOUT_MS.
      store.state.hangInsert = () => false;
      store.state.readBarrier = new Promise<void>(() => {});
      let readRun!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        readRun = result.current.executeWorkflow(publishNodes("abort-proof"), publishEdges, undefined, "p-1");
      });
      await flushPendingPromises();
      expect(store.postReadSignals).toHaveLength(1);
      expect(store.postReadSignals[0].aborted).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });
      expect(store.postReadSignals[0].aborted).toBe(true);
      await act(async () => {
        expect(await readRun).toEqual({ status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] });
      });

      // 3) persistWorkflowMediaFiles does NOT attach/abort an AbortSignal so a late response triggers cleanupLateMediaRows.
      store.state.readBarrier = null;
      let releaseMedia!: () => void;
      store.state.mediaBarrier = new Promise<void>((resolve) => {
        releaseMedia = resolve;
      });
      let mediaRun!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        mediaRun = result.current.executeWorkflow(publishNodes("media-no-abort"), publishEdges, undefined, "p-1");
      });
      await flushPendingPromises();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });
      await act(async () => {
        expect(await mediaRun).toEqual({ status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] });
      });
      expect(store.mediaSignals).toHaveLength(0);
      expect(store.mediaSignals.every((signal) => !signal.aborted)).toBe(true);
      expect(store.state.mediaDeletes).toBe(0);

      store.state.mediaBarrier = null;
      releaseMedia();
      await flushPendingPromises();
      expect(store.state.mediaDeletes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts and bounds a hung compensating media DELETE so executingRef and the reservation release (#705 P2-1/P2-2)", async () => {
    vi.useFakeTimers();
    try {
      const store = createAttemptStore();
      const baseFrom = (supabase.from as Mock).getMockImplementation();
      if (!baseFrom) throw new Error("Expected base supabase.from mock");

      const invoke = supabase.functions.invoke as Mock;
      const enqueue = invoke.getMockImplementation();
      invoke.mockImplementation((name: string, options: unknown) => name === "media-direct-upload"
        ? Promise.resolve({ data: { success: true, allowed: true }, error: null })
        : enqueue?.(name, options));
      const deleteSignals: AbortSignal[] = [];
      let simulatePartialHangingDelete = true;
      (supabase.from as Mock).mockImplementation((table: string) => {
        if (table === "media_files" && simulatePartialHangingDelete) {
          return {
            insert: () => ({
              select: async () => ({
                data: [{ id: "partial-1" }],
                error: null,
              }),
            }),
            delete: () => ({
              in: () => {
                let attachedSignal: AbortSignal | undefined;
                let deletePromise: Promise<unknown> | null = null;
                const getDeletePromise = () => {
                  if (!deletePromise) {
                    deletePromise = new Promise((_resolve, reject) => {
                      if (attachedSignal) {
                        const onAbort = () =>
                          reject(new DOMException("The operation was aborted.", "AbortError"));
                        if (attachedSignal.aborted) onAbort();
                        else attachedSignal.addEventListener("abort", onAbort, { once: true });
                      }
                    });
                  }
                  return deletePromise;
                };
                const query = {
                  abortSignal: (signal: AbortSignal) => {
                    attachedSignal = signal;
                    deleteSignals.push(signal);
                    return query;
                  },
                  then: (
                    onFulfilled?: ((value: unknown) => unknown) | null,
                    onRejected?: ((reason: unknown) => unknown) | null,
                  ) => getDeletePromise().then(onFulfilled, onRejected),
                };
                return query;
              },
            }),
          };
        }
        return baseFrom(table);
      });

      const twoMediaNodes = publishNodes("partial-delete-timeout").map((node) =>
        node.id === "m-1"
          ? {
              ...node,
              data: {
                mediaFiles: [
                  { id: "f1", url: "https://cdn.example.com/1.jpg", type: "image" },
                  { id: "f2", url: "https://cdn.example.com/2.jpg", type: "image" },
                ],
              },
            }
          : node,
      );

      const { result } = renderWorkflow();
      let failedRun!: ReturnType<typeof result.current.executeWorkflow>;
      act(() => {
        failedRun = result.current.executeWorkflow(twoMediaNodes, publishEdges, undefined, "p-1");
      });
      await flushPendingPromises();
      expect(result.current.isExecuting).toBe(true);
      expect(deleteSignals).toHaveLength(1);
      expect(deleteSignals[0].aborted).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CANVAS_PUBLISH_STEP_TIMEOUT_MS);
      });
      expect(deleteSignals[0].aborted).toBe(true);
      await act(async () => {
        expect(await failedRun).toEqual({
          status: "failed",
          errors: ["Failed to save media attachment."],
        });
      });
      expect(result.current.isExecuting).toBe(false);
      expect(store.postInserts).toHaveLength(0);

      // Both executingRef and the reservation slot were freed cleanly, so the same hook
      // instance can publish immediately once the backend recovers.
      simulatePartialHangingDelete = false;
      await act(async () => {
        const nextOutcome = await result.current.executeWorkflow(
          publishNodes("recovered-after-delete-timeout"),
          publishEdges,
          undefined,
          "p-1",
        );
        expect(nextOutcome.status).toBe("submitted");
      });
      expect(store.postInserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
