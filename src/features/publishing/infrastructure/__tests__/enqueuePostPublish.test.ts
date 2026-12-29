import { beforeEach, describe, expect, it, vi } from "vitest";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { enqueuePostPublish } from "../enqueuePostPublish";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke } } }));

beforeEach(() => vi.resetAllMocks());

describe("enqueuePostPublish", () => {
  it.each([false, true])("accepts only the server's processing acknowledgement (already=%s)", async (already) => {
    invoke.mockResolvedValue({ data: { accepted: true, post_id: "post-1", status: "processing", already }, error: null, response: new Response(null, { status: 202 }) });
    expect(await enqueuePostPublish({ postId: "post-1", mode: "retry", accountIds: ["account-1"] }))
      .toEqual({ accepted: true, alreadyRunning: already });
    expect(invoke).toHaveBeenCalledWith("enqueue-post-publish", { body: { post_id: "post-1", mode: "retry", account_ids: ["account-1"] } });
  });

  it.each([
    [404, "not_found"], [409, "not_publishable"], [409, "not_retryable"], [409, "no_targets"],
  ])("preserves HTTP %s refusal %s", async (status, reason) => {
    invoke.mockResolvedValue({ data: null, error: new FunctionsHttpError(Response.json({ error: reason }, { status: Number(status) })) });
    expect(await enqueuePostPublish({ postId: "post-1", mode: "publish_now" }))
      .toEqual({ accepted: false, reason });
  });

  const lockRefusal = {
    error: "This retry was not accepted. Please try again shortly.",
    code: "POST_QUOTA_LOCK_UNAVAILABLE",
    retryable: true,
  };

  it("returns the typed retry lock refusal without a quota", async () => {
    invoke.mockResolvedValue({ data: null, error: new FunctionsHttpError(Response.json(lockRefusal, { status: 409 })) });

    expect(await enqueuePostPublish({ postId: "post-1", mode: "retry" })).toStrictEqual({
      accepted: false,
      reason: "POST_QUOTA_LOCK_UNAVAILABLE",
      retryable: true,
    });
  });

  it.each([
    [500, lockRefusal, "retry"],
    [409, { ...lockRefusal, code: "POST_QUOTA_LOCK_UNAVAILABLE_OTHER" }, "retry"],
    [409, { ...lockRefusal, retryable: "true" }, "retry"],
    [409, lockRefusal, "retry_story"],
  ] as const)("keeps a non-matching HTTP %s response unconfirmed (%j, %s)", async (status, body, mode) => {
    invoke.mockResolvedValue({ data: null, error: new FunctionsHttpError(Response.json(body, { status })) });

    expect(await enqueuePostPublish({ postId: "post-1", mode })).toEqual({ accepted: false, reason: "error" });
  });

  it.each([null, { accepted: true }, { accepted: true, post_id: "other", status: "processing" }])("does not report acceptance for a malformed acknowledgement %j", async (data) => {
    invoke.mockResolvedValue({ data, error: null });
    expect(await enqueuePostPublish({ postId: "post-1", mode: "publish_now" })).toEqual({ accepted: false, reason: "error" });
  });

  it.each(["returned", "thrown"])("maps a %s network failure without claiming success", async (kind) => {
    const error = new Error("network unavailable");
    if (kind === "returned") invoke.mockResolvedValue({ data: null, error });
    else invoke.mockRejectedValue(error);
    expect(await enqueuePostPublish({ postId: "post-1", mode: "publish_now" })).toEqual({ accepted: false, reason: "error" });
  });

  it("keeps the refusal of the quota with the quota that names it", async () => {
    // A refusal of the quota is a decision the caller can act on, so the
    // refusal travels with the answer instead of being dropped.
    const quota = {
      allowed: false,
      scope: "daily",
      plan_name: "Pro",
      daily: { limit: 30, used: 30, day: "2026-12-04" },
      monthly: { limit: 900, used: 412, month: "2026-12" },
      tiktok: [],
    };
    invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(Response.json(
        { error: "quota_exceeded", code: "POST_QUOTA_DAILY_EXCEEDED", quota },
        { status: 409 },
      )),
    });
    const acceptance = await enqueuePostPublish({ postId: "post-1", mode: "publish_now" });
    expect(acceptance).toMatchObject({
      accepted: false,
      reason: "quota_exceeded",
      refusal: { code: "POST_QUOTA_DAILY_EXCEEDED", quota: { daily: { day: "2026-12-04" } } },
    });
  });

  it("reads the generic quota code with the window the quota names", async () => {
    invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(Response.json(
        {
          error: "quota_exceeded",
          code: "POST_QUOTA_EXCEEDED",
          quota: {
            allowed: false,
            scope: "monthly",
            plan_name: "Pro",
            daily: { limit: 30, used: 12, day: "2026-12-04" },
            monthly: { limit: 900, used: 900, month: "2026-12" },
            tiktok: [],
          },
        },
        { status: 409 },
      )),
    });
    const acceptance = await enqueuePostPublish({ postId: "post-1", mode: "publish_now" });
    expect(acceptance).toMatchObject({
      accepted: false,
      reason: "quota_exceeded",
      refusal: { code: "POST_QUOTA_MONTHLY_EXCEEDED" },
    });
  });

  it("keeps a queued retry as the refusal it is", async () => {
    invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(Response.json(
        { error: "POST_RETRY_PENDING", code: "POST_RETRY_PENDING" },
        { status: 409 },
      )),
    });
    const acceptance = await enqueuePostPublish({ postId: "post-1", mode: "retry" });
    expect(acceptance).toMatchObject({
      accepted: false,
      refusal: { code: "POST_RETRY_PENDING" },
    });
  });

  it("keeps a post that may no longer change as the refusal it is", async () => {
    // A post that may no longer change state is a decision, not a lost
    // acknowledgement: the owner is told the post is closed.
    invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(Response.json(
        { error: "POST_TRANSITION_NOT_ALLOWED", code: "POST_TRANSITION_NOT_ALLOWED" },
        { status: 409 },
      )),
    });
    const acceptance = await enqueuePostPublish({ postId: "post-1", mode: "publish_now" });
    expect(acceptance).toMatchObject({
      accepted: false,
      refusal: { code: "POST_TRANSITION_NOT_ALLOWED" },
    });
  });
});
