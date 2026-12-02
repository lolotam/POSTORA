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
  col: string;
  val: string;
}

function makeFakeSupabase(opts: {
  rpcData?: unknown;
  rpcError?: { message: string; code?: string } | null;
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
      update: (payload: Record<string, unknown>) => ({
        eq: (col: string, val: string) => {
          updates.push({ table, payload, col, val });
          if (opts.updateThrows) {
            return Promise.reject(opts.updateThrows);
          }
          return Promise.resolve({ error: opts.updateError ?? null });
        },
      }),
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

Deno.test("completeEvent and ignoreEvent: update status and throw on DB error", async () => {
  const okFake = makeFakeSupabase();
  await completeEvent(okFake.client, "evt_ok");
  assertEquals(okFake.updates[0].table, "stripe_webhook_events");
  assertEquals(okFake.updates[0].payload.status, "processed");
  assertEquals(typeof okFake.updates[0].payload.processed_at, "string");
  assertEquals(okFake.updates[0].col, "event_id");
  assertEquals(okFake.updates[0].val, "evt_ok");

  await ignoreEvent(okFake.client, "evt_ign", "unhandled_type");
  assertEquals(okFake.updates[1].payload.status, "ignored");
  assertEquals(okFake.updates[1].payload.error, "unhandled_type");

  const errFake = makeFakeSupabase({ updateError: { message: "fail", code: "40001" } });
  await assertRejects(() => completeEvent(errFake.client, "evt_err"), Error, "40001");
  await assertRejects(() => ignoreEvent(errFake.client, "evt_err", "reason"), Error, "40001");
});

Deno.test("failEvent: truncates error message to 1000 chars and swallows errors", async () => {
  const longMsg = "x".repeat(1500);
  const okFake = makeFakeSupabase();
  await failEvent(okFake.client, "evt_fail", longMsg);
  assertEquals(okFake.updates[0].payload.status, "failed");
  assertEquals((okFake.updates[0].payload.error as string).length, 1000);

  const errFake = makeFakeSupabase({ updateError: { message: "write failed", code: "57014" } });
  await failEvent(errFake.client, "evt_fail_err", "boom");

  const throwFake = makeFakeSupabase({ updateThrows: new Error("network lost") });
  await failEvent(throwFake.client, "evt_fail_throw", "boom");
});
