import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const from = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (...args: unknown[]) => from(...args),
  },
}));

import { fetchUnmatchedObservations } from "../webhookObservabilityApi";

type Call = [string, ...unknown[]];

function builder(result: { data: unknown; error: unknown }) {
  const calls: Call[] = [];
  const chain = {
    calls,
    select: (...args: unknown[]) => {
      calls.push(["select", ...args]);
      return chain;
    },
    gte: (...args: unknown[]) => {
      calls.push(["gte", ...args]);
      return chain;
    },
    gt: (...args: unknown[]) => {
      calls.push(["gt", ...args]);
      return chain;
    },
    order: (...args: unknown[]) => {
      calls.push(["order", ...args]);
      return chain;
    },
    limit: (...args: unknown[]) => {
      calls.push(["limit", ...args]);
      return Promise.resolve(result);
    },
  };
  return chain;
}

describe("fetchUnmatchedObservations", () => {
  beforeEach(() => {
    from.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the latest 50 daily groups last seen within the inclusive 168 hours, newest first", async () => {
    const rows = [{ id: "obs-1" }];
    const chain = builder({ data: rows, error: null });
    from.mockReturnValue(chain);

    const result = await fetchUnmatchedObservations(50);

    expect(result).toEqual(rows);
    expect(from).toHaveBeenCalledWith("webhook_unmatched_observations");

    const gteIndex = chain.calls.findIndex(([method]) => method === "gte");
    const limitIndex = chain.calls.findIndex(([method]) => method === "limit");
    expect(gteIndex).toBeGreaterThanOrEqual(0);
    expect(limitIndex).toBeGreaterThanOrEqual(0);
    expect(gteIndex).toBeLessThan(limitIndex);

    expect(chain.calls[gteIndex]).toEqual([
      "gte",
      "last_seen_at",
      "2026-12-21T12:00:00.000Z",
    ]);
    expect(chain.calls[limitIndex]).toEqual(["limit", 50]);

    const orderCall = chain.calls.find(([method]) => method === "order");
    expect(orderCall?.[1]).toBe("last_seen_at");
    expect(orderCall?.[2]).toEqual(expect.objectContaining({ ascending: false }));
  });
});
