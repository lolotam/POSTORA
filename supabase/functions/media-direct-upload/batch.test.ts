import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { checkBatchQuota } from "./batch.ts";

const owner = "00000000-0000-4000-8000-000000000001";

for (const { label, data, expected } of [
  { label: "a shortfall", data: 1, expected: "insufficient" },
  { label: "an exact fit", data: 2, expected: "allowed" },
  { label: "an unlimited allowance", data: null, expected: "allowed" },
  { label: "a missing allowance", data: undefined, expected: "unavailable" },
  { label: "a malformed allowance", data: "2", expected: "unavailable" },
]) {
  Deno.test(`batch quota handles ${label} with one owner-scoped read`, async () => {
    const reads: string[] = [];
    const result = await checkBatchQuota(owner, 2, (ownerId: string) => {
      reads.push(ownerId);
      return Promise.resolve({ data, error: null });
    });
    assertEquals(result, expected);
    assertEquals(reads, [owner]);
  });
}

Deno.test("a failed read with null data is not an unlimited allowance", async () => {
  assertEquals(await checkBatchQuota(owner, 2, () => Promise.resolve({
    data: null,
    error: { message: "synthetic database error" },
  })), "unavailable");
  assertEquals(await checkBatchQuota(owner, 2, () => {
    throw new Error("synthetic read exception");
  }), "unavailable");
});

Deno.test("a hung read is aborted and does not hold the caller after five seconds", async () => {
  let signal: AbortSignal | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      checkBatchQuota(owner, 2, (_ownerId: string, readSignal: AbortSignal) => {
        signal = readSignal;
        return new Promise(() => {});
      }),
      new Promise((resolve) => { watchdog = setTimeout(() => resolve("not bounded"), 5_500); }),
    ]);
    assertEquals(result, "unavailable");
    assertEquals(signal?.aborted, true);
  } finally {
    clearTimeout(watchdog);
  }
});
