import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type DuplicateMergeClient, formatPgTextArray, mergeDuplicateAssociations } from "./dedupeMerge.ts";

function retentionMatches(filters: Record<string, unknown>, retention: string | null): boolean {
  const direct = filters.retention_state;
  if (direct !== undefined && direct !== retention) return false;
  if (typeof filters.or !== "string") return true;
  return filters.or.split(",").some((predicate) =>
    (predicate === "retention_state.is.null" && retention === null) ||
    (predicate === "retention_state.neq.deleting" && retention !== null && retention !== "deleting")
  );
}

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
            or(expression: string) {
              filters.or = expression;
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
              if (platformsMatch && accountsMatch && retentionMatches(filters, null)) {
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

Deno.test("mergeDuplicateAssociations treats a legacy row with duplicate elements as already satisfied", async () => {
  let called = false;
  const mockDb: DuplicateMergeClient = {
    from() {
      called = true;
      throw new Error("Should not query DB when every incoming value is already present");
    },
  };
  // Array-length equality would see 3 !== 1 and write; subset membership sees it is satisfied.
  const result = await mergeDuplicateAssociations(
    mockDb,
    "user-1",
    {
      id: "m-1",
      platforms: ["facebook", "facebook", "tiktok"],
      social_account_ids: ["acc-1", "acc-1"],
    },
    ["facebook"],
    ["acc-1"],
  );
  assertEquals(result, { ok: true });
  assertEquals(called, false);
});

/** Minimal in-memory `media_files` table for the version/retention fences. */
function versionedDb(row: {
  id: string;
  platforms: string[];
  social_account_ids: string[];
  current_object_version: number | null;
  retention_state: string | null;
}) {
  const state = { ...row, patchAttempts: 0, versionFilters: [] as unknown[] };
  const db: DuplicateMergeClient = {
    from() {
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
            or(expression: string) {
              filters.or = expression;
              return chain;
            },
            select() {
              state.patchAttempts++;
              state.versionFilters.push(filters.current_object_version);
              const versionMatches = filters.current_object_version === state.current_object_version;
              if (!versionMatches || !retentionMatches(filters, state.retention_state)) {
                return Promise.resolve({ data: [], error: null });
              }
              state.platforms = payload.platforms;
              state.social_account_ids = payload.social_account_ids;
              return Promise.resolve({ data: [{ id: state.id }], error: null });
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
                  id: state.id,
                  platforms: [...state.platforms],
                  social_account_ids: [...state.social_account_ids],
                  current_object_version: state.current_object_version,
                  retention_state: state.retention_state,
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
  return { db, state };
}

Deno.test("mergeDuplicateAssociations fences the CAS on the observed current_object_version", async () => {
  const { db, state } = versionedDb({
    id: "m-1",
    platforms: ["facebook"],
    social_account_ids: ["acc-1"],
    current_object_version: 4,
    retention_state: null,
  });
  const result = await mergeDuplicateAssociations(
    db,
    "user-1",
    { id: "m-1", platforms: ["facebook"], social_account_ids: ["acc-1"], current_object_version: 4 },
    ["tiktok"],
    ["acc-2"],
  );
  assertEquals(result, { ok: true });
  assertEquals(state.versionFilters, [4]);
  assertEquals(state.platforms, ["facebook", "tiktok"]);
});

Deno.test("#621 uploader association CAS excludes a newly deleting row but still accepts NULL", async (t) => {
  const observed = {
    id: "m-1",
    platforms: ["facebook"],
    social_account_ids: ["acc-1"],
    current_object_version: 4,
    retention_state: null,
  };
  for (const retention of ["deleting", null] as const) {
    await t.step(`retention at PATCH: ${retention}`, async () => {
      const { db, state } = versionedDb({ ...observed, retention_state: retention });
      const result = await mergeDuplicateAssociations(db, "user-1", observed, ["tiktok"], ["acc-2"]);
      assertEquals(state.patchAttempts, 1);
      assertEquals(state.versionFilters, [4]);
      if (retention === "deleting") {
        assertEquals(state.platforms, ["facebook"]);
        assertEquals(state.social_account_ids, ["acc-1"]);
        assertEquals(result.ok, false);
        if (!result.ok) assertEquals(result.reason, "object_changed");
      } else {
        assertEquals(result, { ok: true });
        assertEquals(state.platforms, ["facebook", "tiktok"]);
        assertEquals(state.social_account_ids, ["acc-1", "acc-2"]);
      }
    });
  }
});

Deno.test("mergeDuplicateAssociations reports object_changed when the row version drifted or the row is deleting", async () => {
  const drifted = versionedDb({
    id: "m-1",
    platforms: ["facebook"],
    social_account_ids: ["acc-1"],
    current_object_version: 5,
    retention_state: null,
  });
  const driftResult = await mergeDuplicateAssociations(
    drifted.db,
    "user-1",
    { id: "m-1", platforms: ["facebook"], social_account_ids: ["acc-1"], current_object_version: 4 },
    ["tiktok"],
    ["acc-2"],
  );
  assertEquals(driftResult.ok, false);
  if (!driftResult.ok) {
    assertEquals(driftResult.reason, "object_changed");
    assertEquals(driftResult.status, 409);
  }

  const deleting = versionedDb({
    id: "m-1",
    platforms: ["facebook"],
    social_account_ids: ["acc-1"],
    current_object_version: 4,
    retention_state: "deleting",
  });
  const deletingResult = await mergeDuplicateAssociations(
    deleting.db,
    "user-1",
    {
      id: "m-1",
      platforms: ["facebook"],
      social_account_ids: ["acc-1"],
      current_object_version: 4,
      retention_state: "deleting",
    },
    ["tiktok"],
    ["acc-2"],
  );
  assertEquals(deletingResult.ok, false);
  if (!deletingResult.ok) {
    assertEquals(deletingResult.reason, "object_changed");
  }
  assertEquals(deleting.state.patchAttempts, 0, "a deleting row must not be written at all");
});

Deno.test("mergeDuplicateAssociations refuses a deleting row even on the no-op subset-satisfied branch", async () => {
  const { db, state } = versionedDb({
    id: "m-1",
    platforms: ["facebook"],
    social_account_ids: ["acc-1"],
    current_object_version: 1,
    retention_state: "deleting",
  });
  const result = await mergeDuplicateAssociations(
    db,
    "user-1",
    {
      id: "m-1",
      platforms: ["facebook"],
      social_account_ids: ["acc-1"],
      current_object_version: 1,
      retention_state: "deleting",
    },
    ["facebook"],
    ["acc-1"],
  );
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.reason, "object_changed");
  assertEquals(state.patchAttempts, 0);
});
