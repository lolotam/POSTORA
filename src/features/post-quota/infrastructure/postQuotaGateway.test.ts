import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAdminPostQuotaUsage } from "./postQuotaGateway";

// The admin screen shows what the DATABASE counts, so the read of the usage
// must say what it read.
//
// A read that FAILED is not a read that found nothing: an empty list of rows
// is what "these accounts posted nothing" looks like, and a failed read
// answers "nobody read anything". The two must never look the same.

const fixture = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (name: string, args: unknown) => fixture.rpc(name, args),
  },
}));

beforeEach(() => {
  fixture.rpc.mockReset();
});

describe("fetchAdminPostQuotaUsage", () => {
  it("answers the rows the database counted", async () => {
    fixture.rpc.mockResolvedValue({
      data: [
        { user_id: "user-1", daily: { used: 3, limit: 30 }, monthly: { used: 12, limit: 900 } },
        { user_id: "user-2", daily: { used: 0, limit: 30 }, monthly: { used: 0, limit: 900 } },
      ],
      error: null,
    });
    const result = await fetchAdminPostQuotaUsage(["user-1", "user-2"]);
    expect(result).toEqual({
      ok: true,
      rows: [
        { userId: "user-1", dailyUsed: 3, monthlyUsed: 12 },
        { userId: "user-2", dailyUsed: 0, monthlyUsed: 0 },
      ],
    });
  });

  it("answers an empty list when nobody was asked about", async () => {
    const result = await fetchAdminPostQuotaUsage([]);
    expect(result).toEqual({ ok: true, rows: [] });
    expect(fixture.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["the server refused the read", { data: null, error: { message: "permission denied" } }],
    ["the server answered with something else", { data: { unexpected: true }, error: null }],
  ])("answers a failed read when %s", async (_label, answer) => {
    // The empty list would say "these accounts posted nothing". The read
    // failed, so nothing was counted and the screen must say so.
    fixture.rpc.mockResolvedValue(answer);
    const result = await fetchAdminPostQuotaUsage(["user-1"]);
    expect(result.ok).toBe(false);
    expect(result.rows).toEqual([]);
  });
});
