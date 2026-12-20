import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency } from "@/lib/concurrency";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("mapWithConcurrency", () => {
  it("preserves result order regardless of completion order", async () => {
    const items = [1, 2, 3, 4, 5];
    // Later items resolve first; results must still come back in input order.
    const results = await mapWithConcurrency(items, 3, async (item) => {
      await new Promise((resolve) => setTimeout(resolve, (items.length - item) * 5));
      return item * 10;
    });
    expect(results).toEqual([10, 20, 30, 40, 50]);
  });

  it("never runs more workers than the limit", async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 9 }, (_, i) => i);
    await mapWithConcurrency(items, 2, async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await tick();
      active--;
      return item;
    });
    expect(maxActive).toBe(2);
  });

  it("stops scheduling new work after the first failure and rejects with it", async () => {
    const started: number[] = [];
    const items = Array.from({ length: 10 }, (_, i) => i);
    await expect(
      mapWithConcurrency(items, 2, async (item) => {
        started.push(item);
        if (item === 0) {
          await tick();
          throw new Error("first item failed");
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        return item;
      }),
    ).rejects.toThrow("first item failed");
    // Only the two initially in-flight items ever started; the queue stopped.
    expect(started).toHaveLength(2);
  });

  it("returns an empty array for empty input without calling the worker", async () => {
    const worker = vi.fn(async (item: number) => item);
    const results = await mapWithConcurrency([], 3, worker);
    expect(results).toEqual([]);
    expect(worker).not.toHaveBeenCalled();
  });

  it("clamps a non-positive limit to sequential execution", async () => {
    let active = 0;
    let maxActive = 0;
    const results = await mapWithConcurrency([1, 2, 3], 0, async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await tick();
      active--;
      return item;
    });
    expect(results).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
  });

  it("never exceeds the item count even when the limit is larger", async () => {
    let active = 0;
    let maxActive = 0;
    const results = await mapWithConcurrency([1, 2], 8, async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await tick();
      active--;
      return item;
    });
    expect(results).toEqual([1, 2]);
    expect(maxActive).toBe(2);
  });
});
