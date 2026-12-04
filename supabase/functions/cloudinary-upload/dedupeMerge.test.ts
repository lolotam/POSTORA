import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type DuplicateMergeClient, formatPgTextArray, mergeDuplicateAssociations } from "./dedupeMerge.ts";

Deno.test("mergeDuplicateAssociations retries CAS conflict and preserves concurrent platform/account additions", async () => {
  let dbPlatforms = ["facebook"];
  let dbAccounts = ["acc-fb"];
  let patchCount = 0;

  const mockDb: DuplicateMergeClient = {
    from(table: string) {
      assertEquals(table, "media_files");
      return {
        update(payload) {
          const filters: Record<string, unknown> = {};
          const chain = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return chain;
            },
            is(col: string, val: null) {
              filters[col] = val;
              return chain;
            },
            select() {
              patchCount++;
              // Simulate a concurrent writer updating the row right before the first PATCH executes.
              if (patchCount === 1) {
                dbPlatforms = ["facebook", "instagram"];
                dbAccounts = ["acc-fb", "acc-ig"];
                return Promise.resolve({ data: [], error: null });
              }
              const platformsMatch = filters.platforms === formatPgTextArray(dbPlatforms);
              const accountsMatch = filters.social_account_ids === formatPgTextArray(dbAccounts);
              if (platformsMatch && accountsMatch) {
                dbPlatforms = payload.platforms;
                dbAccounts = payload.social_account_ids;
                return Promise.resolve({ data: [{ id: "m-1" }], error: null });
              }
              return Promise.resolve({ data: [], error: null });
            },
          };
          return chain;
        },
        select() {
          const chain = {
            eq() {
              return chain;
            },
            maybeSingle() {
              return Promise.resolve({
                data: {
                  id: "m-1",
                  platforms: [...dbPlatforms],
                  social_account_ids: [...dbAccounts],
                },
                error: null,
              });
            },
          };
          return chain;
        },
      };
    },
  };

  const result = await mergeDuplicateAssociations(
    mockDb,
    "user-1",
    { id: "m-1", platforms: ["facebook"], social_account_ids: ["acc-fb"] },
    ["tiktok"],
    ["acc-tt"],
  );

  assertEquals(result, { ok: true });
  assertEquals(patchCount, 2);
  assertEquals(dbPlatforms, ["facebook", "instagram", "tiktok"]);
  assertEquals(dbAccounts, ["acc-fb", "acc-ig", "acc-tt"]);
});

Deno.test("mergeDuplicateAssociations skips DB writes when existing row already contains all incoming associations", async () => {
  let called = false;
  const mockDb: DuplicateMergeClient = {
    from() {
      called = true;
      throw new Error("Should not query DB when already a superset");
    },
  };
  const result = await mergeDuplicateAssociations(
    mockDb,
    "user-1",
    { id: "m-1", platforms: ["facebook", "tiktok"], social_account_ids: ["acc-1"] },
    ["facebook"],
    ["acc-1"],
  );
  assertEquals(result, { ok: true });
  assertEquals(called, false);
});
