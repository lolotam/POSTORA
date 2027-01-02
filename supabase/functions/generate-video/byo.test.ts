// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { McpError } from "../_shared/higgsfield-mcp.ts";
import { submitByoVideo } from "./byo.ts";

const owner = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const params = { prompt: "A paper boat" };
const grant = { outcome: "reserved", job_id: jobId };

function fakeDatabase(admission: unknown = grant, writeError: unknown = null) {
  const events: string[] = [];
  const patches: Record<string, unknown>[] = [];
  const filters: Record<string, string> = {};
  const update = {
    eq(column: string, value: string) {
      filters[column] = value;
      return update;
    },
    select(columns: string) {
      assertEquals(columns, "id");
      return { maybeSingle: async () => ({ data: writeError ? null : { id: jobId }, error: writeError }) };
    },
  };
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      events.push(name);
      assertEquals(args.p_kind, "video");
      assertEquals(args.p_user_id, owner);
      assertEquals(args.p_model_id, "fixture-model");
      assertEquals(args.p_params, params);
      return { data: admission, error: null };
    },
    from(table: string) {
      assertEquals(table, "ai_generation_jobs");
      return {
        update(row: Record<string, unknown>) {
          events.push("update");
          patches.push(row);
          return update;
        },
      };
    },
  };
  return { db, events, filters, patches };
}

for (const [label, admission, status] of [
  ["limited", { outcome: "limited", reason: "concurrent" }, 429],
  ["malformed", { outcome: "reserved" }, 503],
  ["non-UUID job id", { outcome: "reserved", job_id: "not-a-uuid" }, 503],
] as const) {
  Deno.test(`${label} BYO video admission never dispatches`, async () => {
    const { db, events } = fakeDatabase(admission);
    const result = await submitByoVideo(db, owner, "fixture-model", params, async () => {
      events.push("submit");
      return "provider-job";
    });
    assert("error" in result);
    assertEquals(result.status, status);
    assertEquals(events, ["reserve_byo_generation_697"]);
  });
}

Deno.test("BYO video reserves first and records the provider id on the owned job", async () => {
  const { db, events, filters, patches } = fakeDatabase();
  const result = await submitByoVideo(db, owner, "fixture-model", params, async () => {
    events.push("submit");
    return "provider-job";
  });
  assertEquals(result, { jobId });
  assertEquals(events, ["reserve_byo_generation_697", "submit", "update"]);
  assertEquals(filters, { id: jobId, user_id: owner });
  assertEquals(patches, [{ provider_job_id: "provider-job" }]);
});

for (const [label, error, definite] of [
  ["definite rejection", new McpError("rejected", undefined, "rejected"), true],
  ["ambiguous error", new Error("connection lost"), false],
  ["missing provider id", null, false],
] as const) {
  Deno.test(`BYO video ${label} only releases on definite rejection`, async () => {
    const { db, events, patches } = fakeDatabase();
    const result = await submitByoVideo(db, owner, "fixture-model", params, async () => {
      events.push("submit");
      if (error) throw error;
      return null;
    });
    assert("error" in result);
    assertEquals(events, ["reserve_byo_generation_697", "submit", "update"]);
    assertEquals(patches[0].status, "failed");
    assertEquals((patches[0].params as Record<string, unknown>)?.failure_class, definite ? "definite" : undefined);
    assertEquals(patches[0].byo_state, undefined);
  });
}

Deno.test("a write failure after BYO video acceptance never resubmits or releases", async () => {
  const { db, events, patches } = fakeDatabase(grant, { message: "connection lost" });
  const result = await submitByoVideo(db, owner, "fixture-model", params, async () => {
    events.push("submit");
    return "provider-job";
  });
  assert("error" in result);
  assertEquals(events, ["reserve_byo_generation_697", "submit", "update"]);
  assertEquals(patches, [{ provider_job_id: "provider-job" }]);
});
