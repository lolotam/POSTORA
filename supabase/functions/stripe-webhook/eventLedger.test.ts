import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimEvent, completeEvent, failEvent, ignoreEvent } from "./eventLedger.ts";

interface RecordedRpc {
  fn: string;
  args: Record<string, unknown>;
}

interface RecordedUpdate {
  table: string;
  payload: Record<string, unknown>;
  filters: Array<[string, unknown]>;
}

function makeFakeSupabase(opts: {
  rpcData?: unknown;
  rpcError?: { message: string; code?: string } | null;
  updateData?: Array<{ event_id: string }> | null;
  updateError?: { message: string; code?: string } | null;
  updateThrows?: Error;
} = {}) {
  const rpcs: RecordedRpc[] = [];
  const updates: RecordedUpdate[] = [];

  const client = {
    rpc: (fn: string, args: Record<string, unknown>) => {
      rpcs.push({ fn, args });
      return Promise.resolve({
        data: opts.rpcData ?? [{ claim_outcome: "claimed", claim_attempts: 1 }],
        error: opts.rpcError ?? null,
      });
    },
    from: (table: string) => ({
      update: (payload: Record<string, unknown>) => {
        const filters: Array<[string, unknown]> = [];
        const builder = {
          eq: (col: string, val: unknown) => {
            filters.push([col, val]);
            return builder;
          },
          select: (_cols: string) => {
            updates.push({ table, payload, filters });
            if (opts.updateThrows) {
              return Promise.reject(opts.updateThrows);
            }
            return Promise.resolve({
              data: opts.updateError ? null : (opts.updateData ?? [{ event_id: "evt_1" }]),
              error: opts.updateError ?? null,
            });
          },
        };
        return builder;
      },
    }),
  };

  return { client: client as unknown as SupabaseClient, rpcs, updates };
}

Deno.test("claimEvent: passes RPC name and arguments and returns claimed/duplicate/in_progress", async () => {
  for (const [outcome, attempts] of [
    ["claimed", 1],
    ["duplicate", 2],
    ["in_progress", 1],
  ] as const) {
    const { client, rpcs } = makeFakeSupabase({
      rpcData: [{ claim_outcome: outcome, claim_attempts: attempts }],
    });
    const res = await claimEvent(client, "evt_1", "checkout.session.completed");
    assertEquals(res, { outcome, attempts });
    assertEquals(rpcs, [
      {
        fn: "claim_stripe_webhook_event",
        args: { p_event_id: "evt_1", p_event_type: "checkout.session.completed" },
      },
    ]);
  }
});

Deno.test("claimEvent: throws on RPC error or empty result", async () => {
  const errFake = makeFakeSupabase({ rpcError: { message: "db down", code: "57P01" } });
  await assertRejects(
    () => claimEvent(errFake.client, "evt_1", "invoice.paid"),
    Error,
    "57P01",
  );

  const emptyFake = makeFakeSupabase({ rpcData: [] });
  await assertRejects(
    () => claimEvent(emptyFake.client, "evt_1", "invoice.paid"),
    Error,
  );
});

Deno.test("completeEvent and ignoreEvent: fence by attempts + status='received' and throw on DB error or lost claim", async () => {
  const okFake = makeFakeSupabase();
  await completeEvent(okFake.client, "evt_ok", 2);
  assertEquals(okFake.updates[0].table, "stripe_webhook_events");
  assertEquals(okFake.updates[0].payload.status, "processed");
  assertEquals(typeof okFake.updates[0].payload.processed_at, "string");
  assertEquals(okFake.updates[0].filters, [
    ["event_id", "evt_ok"],
    ["attempts", 2],
    ["status", "received"],
  ]);

  await ignoreEvent(okFake.client, "evt_ign", 3, "unhandled_type");
  assertEquals(okFake.updates[1].payload.status, "ignored");
  assertEquals(okFake.updates[1].payload.error, "unhandled_type");
  assertEquals(okFake.updates[1].filters, [
    ["event_id", "evt_ign"],
    ["attempts", 3],
    ["status", "received"],
  ]);

  const errFake = makeFakeSupabase({ updateError: { message: "fail", code: "40001" } });
  await assertRejects(() => completeEvent(errFake.client, "evt_err", 1), Error, "40001");
  await assertRejects(() => ignoreEvent(errFake.client, "evt_err", 1, "reason"), Error, "40001");

  const lostFake = makeFakeSupabase({ updateData: [] });
  await assertRejects(() => completeEvent(lostFake.client, "evt_lost", 1), Error, "claim_lost");
  await assertRejects(() => ignoreEvent(lostFake.client, "evt_lost", 1, "reason"), Error, "claim_lost");
});

Deno.test("failEvent: truncates error message to 1000 chars, fences by attempts, and swallows errors", async () => {
  const longMsg = "x".repeat(1500);
  const okFake = makeFakeSupabase();
  await failEvent(okFake.client, "evt_fail", 4, longMsg);
  assertEquals(okFake.updates[0].payload.status, "failed");
  assertEquals((okFake.updates[0].payload.error as string).length, 1000);
  assertEquals(okFake.updates[0].filters, [
    ["event_id", "evt_fail"],
    ["attempts", 4],
    ["status", "received"],
  ]);

  const lostFake = makeFakeSupabase({ updateData: [] });
  await failEvent(lostFake.client, "evt_fail_lost", 1, "boom");

  const errFake = makeFakeSupabase({ updateError: { message: "write failed", code: "57014" } });
  await failEvent(errFake.client, "evt_fail_err", 1, "boom");

  const throwFake = makeFakeSupabase({ updateThrows: new Error("network lost") });
  await failEvent(throwFake.client, "evt_fail_throw", 1, "boom");
});
