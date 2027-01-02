import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewDraft } from "../domain/types";
import { createSupabaseReviewGateway } from "./supabaseReviewGateway";

const { getSession, invoke } = vi.hoisted(() => ({
  getSession: vi.fn(),
  invoke: vi.fn<(name: string, options: { body: Record<string, unknown> }) => Promise<{
    data: unknown;
    error: { message: string } | null;
  }>>(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { getSession }, functions: { invoke } },
}));

const ownerId = "11111111-1111-4111-8111-111111111111";
const otherOwnerId = "22222222-2222-4222-8222-222222222222";
const accountId = "33333333-3333-4333-8333-333333333333";
const otherAccountId = "44444444-4444-4444-8444-444444444444";
const draft: ReviewDraft = {
  id: "55555555-5555-4555-8555-555555555555",
  accountId,
  revision: 1,
  state: "pending_review",
  caption: "",
  mediaFileId: null,
  mediaDurationSec: null,
  settings: {
    privacy: null,
    allowComment: false,
    allowDuet: false,
    allowStitch: false,
    disclose: false,
    yourBrand: false,
    brandedContent: false,
    aiGenerated: false,
  },
  rejectionReason: null,
  updatedAt: "2026-12-31T12:00:00.000Z",
  submission: null,
};

function signIn(id: string) {
  getSession.mockResolvedValue({ data: { session: { user: { id } } }, error: null });
}

function sentKey(attempt: number, selectedAccount: string) {
  const requestId = invoke.mock.calls[attempt - 1]?.[1].body.requestId;
  expect(requestId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){2}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
  expect(invoke).toHaveBeenNthCalledWith(attempt, "tiktok-review", {
    body: { action: "create_once", accountId: selectedAccount, requestId },
  });
  return requestId;
}

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  getSession.mockReset();
  invoke.mockReset().mockResolvedValue({ data: null, error: { message: "Response lost" } });
  signIn(ownerId);
});

afterEach(() => vi.unstubAllGlobals());

describe("TikTok review draft creation", () => {
  it("replays a lost response after gateway recreation and starts a fresh intent only after a valid draft", async () => {
    await expect(createSupabaseReviewGateway().create(accountId)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
    const pendingKey = sentKey(1, accountId);

    const gateway = createSupabaseReviewGateway();
    invoke.mockResolvedValueOnce({ data: { ok: true, data: { ...draft, revision: null } }, error: null });
    await expect(gateway.create(accountId)).rejects.toThrow();
    expect(sentKey(2, accountId)).toBe(pendingKey);

    invoke.mockResolvedValueOnce({ data: { ok: true, data: draft }, error: null });
    await expect(gateway.create(accountId)).resolves.toEqual(draft);
    expect(sentKey(3, accountId)).toBe(pendingKey);

    const nextDraft = { ...draft, id: "66666666-6666-4666-8666-666666666666" };
    invoke.mockResolvedValueOnce({ data: { ok: true, data: nextDraft }, error: null });
    await expect(gateway.create(accountId)).resolves.toEqual(nextDraft);
    expect(sentKey(4, accountId)).not.toBe(pendingKey);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("keeps independent pending keys for different owners and accounts in the same tab", async () => {
    const gateway = createSupabaseReviewGateway();
    await expect(gateway.create(accountId)).rejects.toThrow();
    await expect(gateway.create(otherAccountId)).rejects.toThrow();
    signIn(otherOwnerId);
    await expect(gateway.create(accountId)).rejects.toThrow();

    const firstKey = sentKey(1, accountId);
    const otherAccountKey = sentKey(2, otherAccountId);
    const otherOwnerKey = sentKey(3, accountId);
    expect(new Set([firstKey, otherAccountKey, otherOwnerKey]).size).toBe(3);

    signIn(ownerId);
    const recreated = createSupabaseReviewGateway();
    await expect(recreated.create(accountId)).rejects.toThrow();
    await expect(recreated.create(otherAccountId)).rejects.toThrow();
    expect(sentKey(4, accountId)).toBe(firstKey);
    expect(sentKey(5, otherAccountId)).toBe(otherAccountKey);
    expect(invoke).toHaveBeenCalledTimes(5);
  });
});
