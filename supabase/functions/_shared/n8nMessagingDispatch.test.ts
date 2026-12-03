import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  buildCommentPayload,
  buildMessagePayload,
  buildMessagingSender,
  buildMentionEnvelope,
  describeMessagingAccount,
  dispatchMessageEvent,
  dispatchN8nEvent,
  normalizeHandleUsername,
  signMessagePayload,
  shouldDispatchInboundMessage,
} from "./n8nMessagingDispatch.ts";

const messageInput = {
  platform: "whatsapp" as const,
  socialAccountId: "account-1",
  conversationId: "wa_123_96512345678",
  // Built literal, not via buildMessagingSender, so the pass-through of an arbitrary
  // five-field sender is asserted rather than the builder's own output.
  sender: { id: "96512345678", name: "Customer", phone: "+96512345678", username: null, handle: null },
  message: { id: "wamid.1", text: "Hello", type: "text", attachments: [] },
  timestamp: "2026-08-20T03:10:00.000Z",
};
const messagePayload = buildMessagePayload(messageInput);
const allowPublicDns = (_host: string, recordType: "A" | "AAAA") =>
  Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []);

Deno.test("buildMessagePayload emits the shared messaging envelope", () => {
  assertEquals(buildMessagePayload(messageInput), {
    event: "message.received",
    platform: "whatsapp",
    social_account_id: "account-1",
    account: { id: "account-1", platform: "whatsapp", name: "account-1", username: null, handle: null },
    conversation_id: "wa_123_96512345678",
    sender: { id: "96512345678", name: "Customer", phone: "+96512345678", username: null, handle: null },
    message: { id: "wamid.1", text: "Hello", type: "text", attachments: [] },
    timestamp: "2026-08-20T03:10:00.000Z",
  });
});

Deno.test("describeMessagingAccount labels handle platforms with @ and WhatsApp with its number", () => {
  assertEquals(
    describeMessagingAccount({ id: "ig-1", platform: "instagram", platform_user_id: "1789", platform_username: "danatfuture" }),
    { id: "ig-1", platform: "instagram", name: "danatfuture", username: "danatfuture", handle: "@danatfuture" },
  );
  assertEquals(
    describeMessagingAccount({ id: "wa-1", platform: "whatsapp", platform_user_id: "96566980961", platform_username: "" }),
    { id: "wa-1", platform: "whatsapp", name: "96566980961", username: null, handle: null },
  );
});

Deno.test("signMessagePayload signs the exact UTF-8 payload bytes", async () => {
  const payload = JSON.stringify({ text: "مرحبا" });
  const signature = await signMessagePayload(payload, "secret");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  assertEquals(signature, Array.from(new Uint8Array(expected)).map((b) => b.toString(16).padStart(2, "0")).join(""));
});

Deno.test("shouldDispatchInboundMessage suppresses echoes, statuses, and history", () => {
  for (const input of [{ isEcho: true }, { isStatus: true }, { isHistory: true }]) {
    assertEquals(shouldDispatchInboundMessage(input), false);
  }
  assertEquals(shouldDispatchInboundMessage({}), true);
});

Deno.test("dispatchMessageEvent matches aliases, wildcard, and active subscriptions", async () => {
  const requests: string[] = [];
  const updates: Array<{ key: string; value: Record<string, unknown> }> = [];
  const admin = stubAdmin({
    settings: [
      { key: "n8n_webhook_user-1_a", value: { webhook_url: "https://a.example", events: ["message.whatsapp"], is_active: true, failure_count: 0, secret: "a" } },
      { key: "n8n_webhook_user-1_b", value: { webhook_url: "https://b.example", events: ["message.received"], is_active: true, failure_count: 0 } },
      { key: "n8n_webhook_user-1_c", value: { webhook_url: "https://c.example", events: ["message.facebook"], is_active: true, failure_count: 0 } },
      { key: "n8n_webhook_user-1_d", value: { webhook_url: "https://a.example", events: ["*"], is_active: true, failure_count: 0 } },
      { key: "n8n_webhook_user-1_e", value: { webhook_url: "https://inactive.example", events: ["*"], is_active: false, failure_count: 0 } },
    ],
    legacy: [],
    updates,
  });

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    fetcher: async (url) => {
      requests.push(String(url));
      return new Response(null, { status: 204 });
    },
    resolveDns: allowPublicDns,
  });

  assertEquals(requests.sort(), ["https://a.example", "https://b.example"]);
  assertEquals(updates.length, 2);
});

Deno.test("dispatchMessageEvent disables a destination at ten failures", async () => {
  const updates: Array<{ key: string; value: Record<string, unknown> }> = [];
  const admin = stubAdmin({
    settings: [{ key: "n8n_webhook_user-1_a", value: { webhook_url: "https://a.example", events: ["message.received"], is_active: true, failure_count: 9 } }],
    legacy: [],
    updates,
  });

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    fetcher: async () => new Response(null, { status: 500 }),
    resolveDns: allowPublicDns,
  });

  assertEquals((updates[0].value.value as Record<string, unknown>).failure_count, 10);
  assertEquals((updates[0].value.value as Record<string, unknown>).is_active, false);
});

Deno.test("dispatchMessageEvent keeps at most five destinations in flight", async () => {
  let active = 0;
  let maximum = 0;
  const urls = Array.from({ length: 12 }, (_, index) => `https://hook-${index}.example`);
  const admin = stubAdmin({
    settings: urls.map((webhook_url) => ({ key: `n8n_webhook_user-1_${webhook_url}`, value: { webhook_url, events: ["message.received"], is_active: true, failure_count: 0 } })),
    legacy: [],
    updates: [],
  });

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    fetcher: async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return new Response(null, { status: 204 });
    },
    resolveDns: allowPublicDns,
    deadlineMs: 1000,
  });

  assertEquals(maximum <= 5, true);
});

Deno.test("dispatchMessageEvent skips undelivered destinations once the deadline passes", async () => {
  // The deadline stops NEW deliveries from starting; it must not abandon ones
  // already in flight, or they become the detached promises this module avoids.
  const settings = Array.from({ length: 8 }, (_, index) => ({
    key: `n8n_webhook_user-1_${index}`,
    value: {
      webhook_url: `https://host-${index}.example`,
      events: ["message.received"],
      is_active: true,
      failure_count: 0,
    },
  }));
  const admin = stubAdmin({ settings, legacy: [], updates: [] });
  const attempted: string[] = [];
  const started = Date.now();

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    deadlineMs: 50,
    resolveDns: allowPublicDns,
    fetcher: async (url) => {
      attempted.push(String(url));
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response(null, { status: 204 });
    },
  });

  // Only the first in-flight batch runs; the rest are skipped past the deadline.
  assertEquals(attempted.length, 5);
  // And the call waited for that batch rather than returning at the deadline.
  assertEquals(Date.now() - started >= 80, true);
});

Deno.test("legacy whatsapp_webhooks subscribers keep their original body and signature header", async () => {
  // These rows have live external subscribers predating the standardized
  // envelope. Changing their payload or header silently breaks integrations.
  const admin = stubAdmin({
    settings: [],
    legacy: [{ id: "legacy-1", url: "https://legacy.example", secret: "s3cret", events: ["message.received"], failure_count: 0, is_active: true }],
    updates: [],
  });
  let sent: any;

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    resolveDns: allowPublicDns,
    fetcher: async (_url, init) => {
      sent = { body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> };
      return new Response(null, { status: 204 });
    },
  });

  assertEquals(Object.keys(sent.body).sort(), ["data", "event", "timestamp"]);
  assertEquals(sent.body.data.message, messagePayload.message.text);
  assertEquals(sent.body.data.conversation_id, messagePayload.conversation_id);
  assertEquals(typeof sent.headers["X-Webhook-Signature"], "string");
  assertEquals(sent.headers["X-Postora-Signature"], undefined);
});

Deno.test("a legacy row with no events column still receives every message", async () => {
  // Historically a null events column meant "all events"; narrowing it would
  // silently cut off existing subscribers.
  const admin = stubAdmin({
    settings: [],
    legacy: [{ id: "legacy-2", url: "https://legacy2.example", secret: null, events: null, failure_count: 0, is_active: true }],
    updates: [],
  });
  let delivered = false;

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    resolveDns: allowPublicDns,
    fetcher: async () => {
      delivered = true;
      return new Response(null, { status: 204 });
    },
  });

  assertEquals(delivered, true);
});

Deno.test("dispatchMessageEvent names the owner when nothing is subscribed", async () => {
  // The tenancy mismatch this warns about — a webhook registered by one user for an account
  // owned by another — used to need a database dump to spot, because an empty fan-out is
  // indistinguishable from a successful one in the logs.
  //
  // CodeRabbit review on PR #14: this runs for every inbound message, so a user with no
  // webhooks at all would warn on each one. That normal case stays traceable at log level;
  // only a user who HAS webhooks but matches none is warned about.
  const warnings: string[] = [];
  const logs: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (message: string) => { warnings.push(message); };
  console.log = (message: string) => { logs.push(message); };
  try {
    let fetched = false;
    await dispatchMessageEvent(
      stubAdmin({ settings: [], legacy: [], updates: [] }),
      "user-without-webhooks",
      messagePayload,
      { fetcher: (async () => { fetched = true; return new Response("{}"); }) as unknown as typeof fetch },
    );
    assertEquals(fetched, false);
    assertEquals(warnings, []);
    assertEquals(logs, [
      "[n8n-dispatch] no webhook destinations for user user-without-webhooks platform whatsapp",
    ]);
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
});

Deno.test("a webhook that exists but is not subscribed to this platform is warned about", async () => {
  // The actionable half of the empty fan-out: destinations are configured, so the operator
  // can fix the events list, the is_active flag, or the blank url.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  try {
    await dispatchMessageEvent(
      stubAdmin({
        settings: [{
          key: "n8n_webhook_user-1_a",
          value: { webhook_url: "https://example.test/hook", is_active: true, events: ["message.facebook"] },
        }],
        legacy: [],
        updates: [],
      }),
      "user-1",
      messagePayload,
      { fetcher: (async () => new Response("{}")) as unknown as typeof fetch },
    );
    assertEquals(warnings, [
      "[n8n-dispatch] 1 webhook(s) configured for user user-1 but none subscribed to message.whatsapp",
    ]);
  } finally {
    console.warn = originalWarn;
  }
});

Deno.test("an inactive legacy webhook counts as configured, like an inactive settings one", async () => {
  // CodeRabbit round 2 on PR #14: the legacy query used to drop inactive rows in SQL while
  // the settings registry kept them, so the same misconfiguration produced a different log
  // line depending on which table it lived in. Both registries now share one rule.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  try {
    let delivered = false;
    await dispatchMessageEvent(
      stubAdmin({
        settings: [],
        legacy: [{ id: "legacy-off", url: "https://off.example", secret: null, events: null, failure_count: 0, is_active: false }],
        updates: [],
      }),
      "user-1",
      messagePayload,
      { fetcher: (async () => { delivered = true; return new Response("{}"); }) as unknown as typeof fetch },
    );
    assertEquals(delivered, false);
    assertEquals(warnings, [
      "[n8n-dispatch] 1 webhook(s) configured for user user-1 but none subscribed to message.whatsapp",
    ]);
  } finally {
    console.warn = originalWarn;
  }
});

Deno.test("dispatchMessageEvent rejects a missing admin client query result", async () => {
  await assertRejects(() => dispatchMessageEvent({} as any, "user-1", messagePayload));
});

function stubAdmin(input: {
  settings: Array<{ key: string; value: Record<string, unknown> }>;
  legacy: Array<Record<string, unknown>>;
  updates: Array<{ key: string; value: Record<string, unknown> }>;
  inserts?: Array<{ table: string; row: Record<string, unknown> }>;
}) {
  return {
    from(table: string) {
      const rows = table === "app_settings" ? input.settings : input.legacy;
      return new Query(rows, input.updates, table, input.inserts ?? []);
    },
  } as any;
}

class Query {
  constructor(
    private readonly rows: any[],
    private readonly updates: any[],
    private readonly table: string,
    private readonly inserts: Array<{ table: string; row: Record<string, unknown> }>,
  ) {}
  select() { return this; }
  like() { return this; }
  eq() { return this; }
  // dispatchN8nEvent records every fan-out to automation_dispatch_log. The write is
  // wrapped in a try/catch, so a stub without this would still pass -- silently, with
  // the log never exercised. Kept out of `updates` so the webhook-state assertions in
  // the other tests stay about webhook state.
  async insert(row: Record<string, unknown>) {
    this.inserts.push({ table: this.table, row });
    return { data: null, error: null };
  }
  async maybeSingle() { return { data: null, error: null }; }
  async then(resolve: (result: unknown) => unknown) { return resolve({ data: this.rows, error: null }); }
  update(value: Record<string, unknown>) {
    this.updates.push({ key: this.rows[0]?.key, value });
    return this;
  }
}

const commentInput = {
  platform: "instagram" as const,
  socialAccountId: "account-ig",
  account: { id: "account-ig", platform: "instagram", platform_user_id: "1789", platform_username: "mybrand" },
  comment: { id: "c-1", kind: "comment" as const, text: "Nice!", parentCommentId: null, mediaUrl: null },
  post: { id: "m-1", url: "https://instagram.com/p/abc", caption: null },
  author: { id: "fan-1", name: null, username: "fan" },
  timestamp: "2026-08-22T10:00:00.000Z",
};

Deno.test("buildCommentPayload emits the comment envelope", () => {
  assertEquals(buildCommentPayload(commentInput), {
    event: "comment.received",
    platform: "instagram",
    social_account_id: "account-ig",
    account: { id: "account-ig", platform: "instagram", name: "mybrand", username: "mybrand", handle: "@mybrand" },
    comment: { id: "c-1", kind: "comment", text: "Nice!", parent_comment_id: null, media_url: null },
    post: { id: "m-1", url: "https://instagram.com/p/abc", caption: null },
    author: { id: "fan-1", name: null, username: "fan" },
    timestamp: "2026-08-22T10:00:00.000Z",
  });
});

Deno.test("dispatchN8nEvent honours platform and account filters and comment aliases", async () => {
  const requests: string[] = [];
  const admin = stubAdmin({
    settings: [
      { key: "k_a", value: { webhook_url: "https://alias.example", events: ["comment.instagram"], is_active: true } },
      { key: "k_b", value: { webhook_url: "https://generic.example", events: ["comment.received"], is_active: true } },
      { key: "k_c", value: { webhook_url: "https://other-platform.example", events: ["comment.received"], platform: "facebook", is_active: true } },
      { key: "k_d", value: { webhook_url: "https://other-account.example", events: ["comment.received"], social_account_id: "account-x", is_active: true } },
      { key: "k_e", value: { webhook_url: "https://this-account.example", events: ["comment.received"], platform: "instagram", social_account_id: "account-ig", is_active: true } },
      { key: "k_f", value: { webhook_url: "https://messages-only.example", events: ["message.received"], is_active: true } },
    ],
    legacy: [],
    updates: [],
  });
  await dispatchN8nEvent(admin, "user-1", buildCommentPayload(commentInput), {
    resolveDns: allowPublicDns,
    fetcher: async (url) => { requests.push(String(url)); return new Response(null, { status: 204 }); },
  });
  assertEquals(requests.sort(), ["https://alias.example", "https://generic.example", "https://this-account.example"]);
});

Deno.test("legacy whatsapp_webhooks rows never receive non-message events", async () => {
  // toLegacyPayload reshapes the body as a message; a comment envelope would throw
  // mid-reshape, count as a delivery failure, and eventually disable a live WhatsApp hook.
  const requests: string[] = [];
  const updates: Array<{ key: string; value: Record<string, unknown> }> = [];
  const admin = stubAdmin({
    settings: [],
    legacy: [{ id: "legacy-1", url: "https://legacy.example", secret: null, events: null, failure_count: 0, is_active: true }],
    updates,
  });
  await dispatchN8nEvent(admin, "user-1", buildCommentPayload(commentInput), {
    resolveDns: allowPublicDns,
    fetcher: async (url) => { requests.push(String(url)); return new Response(null, { status: 204 }); },
  });
  assertEquals(requests, []);
  assertEquals(updates, []);
});

Deno.test("message filters: a subscription pinned to another account does not receive this message", async () => {
  const requests: string[] = [];
  const admin = stubAdmin({
    settings: [
      { key: "k_a", value: { webhook_url: "https://pinned.example", events: ["message.received"], social_account_id: "account-2", is_active: true } },
    ],
    legacy: [],
    updates: [],
  });
  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    fetcher: async (url) => { requests.push(String(url)); return new Response(null, { status: 204 }); },
  });
  assertEquals(requests, []);
});

Deno.test("threads mention envelope keeps the legacy event/timestamp/data body", async () => {
  // These subscribers predate the standardized envelope. The dispatcher now also signs the
  // request and counts failures for them, which is additive; the body must not move.
  const mention = {
    id: "m-1", social_account_id: "acc-th", mention_author_username: "fan", mention_text: "hi",
    mention_permalink: "https://threads.net/p/1", status: "new", sentiment: null, labels: [],
    assigned_to: null, mentioned_at: "2026-08-22T10:00:00.000Z", source: "webhook",
  };
  const envelope = buildMentionEnvelope("threads.mention.created", "acc-th", mention);
  assertEquals(envelope.event, "threads.mention.created");
  assertEquals(envelope.data, {
    mention_id: "m-1", social_account_id: "acc-th", platform: "threads", author_username: "fan",
    mention_text: "hi", mention_permalink: "https://threads.net/p/1", status: "new", sentiment: null,
    labels: [], assigned_to: null, mentioned_at: "2026-08-22T10:00:00.000Z", source: "webhook",
  });

  const headers: Array<Record<string, string>> = [];
  const admin = stubAdmin({
    settings: [{ key: "k", value: { webhook_url: "https://m.example", events: ["threads.mention.created"], is_active: true } }],
    legacy: [],
    updates: [],
  });
  await dispatchN8nEvent(admin, "user-1", envelope, {
    resolveDns: allowPublicDns,
    fetcher: async (_url, init) => {
      headers.push((init as RequestInit).headers as Record<string, string>);
      return new Response(null, { status: 204 });
    },
  });
  assertEquals(headers[0]["X-Postora-Event"], "threads.mention.created");
});

// --- normalizeHandleUsername: the single username rule (spec R1) ---

Deno.test("normalizeHandleUsername slugifies a spaced display name", () => {
  assertEquals(normalizeHandleUsername("Danat Future Company"), "danat_future_company");
});

Deno.test("normalizeHandleUsername passes space-free input through unchanged, case preserved", () => {
  assertEquals(normalizeHandleUsername("MyBrand"), "MyBrand");
  assertEquals(normalizeHandleUsername("danatfuture"), "danatfuture");
});

Deno.test("normalizeHandleUsername trims surrounding whitespace before the slug branch", () => {
  // The trim happens first, so " Brand " has no internal whitespace and keeps its case.
  assertEquals(normalizeHandleUsername(" Brand "), "Brand");
});

Deno.test("normalizeHandleUsername collapses internal whitespace runs to one underscore, lowercased", () => {
  assertEquals(normalizeHandleUsername("My  Brand"), "my_brand");
  assertEquals(normalizeHandleUsername("a  b   c"), "a_b_c");
});

Deno.test("normalizeHandleUsername treats Unicode whitespace as whitespace", () => {
  assertEquals(normalizeHandleUsername("\u00A0Brand\u00A0"), "Brand"); // non-breaking space
  assertEquals(normalizeHandleUsername("A\u3000B"), "a_b"); // ideographic space
});

Deno.test("normalizeHandleUsername strips every leading @, so handle is never doubled", () => {
  assertEquals(normalizeHandleUsername("@brand"), "brand");
  assertEquals(normalizeHandleUsername("@@@brand"), "brand");
  assertEquals(normalizeHandleUsername("brand"), "brand");
  assertEquals(
    describeMessagingAccount({ id: "ig-1", platform: "instagram", platform_user_id: "1", platform_username: "@@brand" }).handle,
    "@brand",
  );
});

Deno.test("normalizeHandleUsername yields null for empty, whitespace-only, and non-string input", () => {
  assertEquals(normalizeHandleUsername(""), null);
  assertEquals(normalizeHandleUsername("   "), null);
  assertEquals(normalizeHandleUsername("\u00A0\u3000"), null);
  assertEquals(normalizeHandleUsername(undefined), null);
  assertEquals(normalizeHandleUsername(null), null);
  assertEquals(normalizeHandleUsername(123), null);
  assertEquals(normalizeHandleUsername({}), null);
});

// --- platform gating of ig_username (spec R1) ---

Deno.test("ig_username on an instagram row wins over platform_username", () => {
  assertEquals(
    describeMessagingAccount({
      id: "ig-1",
      platform: "instagram",
      platform_user_id: "1789",
      platform_username: "fallback",
      account_metadata: { ig_username: "igbrand" },
    }).username,
    "igbrand",
  );
});

Deno.test("ig_username on a facebook or whatsapp row is ignored", () => {
  assertEquals(
    describeMessagingAccount({
      id: "fb-1",
      platform: "facebook",
      platform_user_id: "102",
      platform_username: "fbbrand",
      account_metadata: { ig_username: "igbrand" },
    }).username,
    "fbbrand",
  );
  assertEquals(
    describeMessagingAccount({
      id: "wa-1",
      platform: "whatsapp",
      platform_user_id: "965",
      platform_username: "wabrand",
      account_metadata: { ig_username: "igbrand" },
    }).username,
    "wabrand",
  );
});

Deno.test("malformed ig_username falls through to platform_username rather than null", () => {
  for (const igUsername of [123, "", "   "]) {
    assertEquals(
      describeMessagingAccount({
        id: "ig-1",
        platform: "instagram",
        platform_user_id: "1789",
        platform_username: "fallback",
        account_metadata: { ig_username: igUsername },
      }).username,
      "fallback",
    );
  }
});

Deno.test("WhatsApp yields handle null regardless of username", () => {
  assertEquals(
    describeMessagingAccount({ id: "wa-1", platform: "whatsapp", platform_user_id: "965", platform_username: "wabrand" }).handle,
    null,
  );
});

// --- account.name regression + spaced display name (spec R1, Codex r2 #1) ---

Deno.test("account.name keeps the trimmed display name while username and handle go space-free", () => {
  assertEquals(
    describeMessagingAccount({
      id: "fb-1",
      platform: "facebook",
      platform_user_id: "102",
      platform_username: " Danat Future Company ",
    }),
    {
      id: "fb-1",
      platform: "facebook",
      // Trimmed, internal spaces intact — today's behaviour, not the raw value.
      name: "Danat Future Company",
      username: "danat_future_company",
      handle: "@danat_future_company",
    },
  );
});

Deno.test("account.name falls back to platform_user_id, then id, when the username is unusable", () => {
  assertEquals(describeMessagingAccount({ id: "wa-1", platform: "whatsapp", platform_user_id: "965", platform_username: "  " }).name, "965");
  assertEquals(describeMessagingAccount({ id: "x-1", platform: "facebook" }).name, "x-1");
});

// --- comment.received asserted in full with a spaced Page name (describeMessagingAccount
// feeds message payloads, comment payloads, and the reply-API response alike) ---

Deno.test("comment.received for a Facebook Page carries the space-free account summary", () => {
  assertEquals(
    buildCommentPayload({
      platform: "facebook",
      socialAccountId: "fb-acc",
      account: { id: "fb-acc", platform: "facebook", platform_user_id: "102", platform_username: "Danat Future Company" },
      comment: { id: "c-2", kind: "comment", text: "Hi", parentCommentId: null, mediaUrl: null },
      post: { id: null, url: null, caption: null },
      author: { id: "999", name: "Jane Doe", username: null },
      timestamp: "2026-08-23T00:00:00.000Z",
    }),
    {
      event: "comment.received",
      platform: "facebook",
      social_account_id: "fb-acc",
      account: {
        id: "fb-acc",
        platform: "facebook",
        name: "Danat Future Company",
        username: "danat_future_company",
        handle: "@danat_future_company",
      },
      comment: { id: "c-2", kind: "comment", text: "Hi", parent_comment_id: null, media_url: null },
      post: { id: null, url: null, caption: null },
      author: { id: "999", name: "Jane Doe", username: null },
      timestamp: "2026-08-23T00:00:00.000Z",
    },
  );
});

// --- sender: five keys, per-webhook mapping (spec R2) ---
// The three webhook paths call buildMessagingSender with exactly the fields each has
// available (facebook-instagram-webhook/index.ts, whatsapp-webhook/index.ts,
// whatsapp-evolution-webhook/index.ts); importing those modules here would start their
// Deno.serve servers, so each path is exercised through the shared builder with its own
// argument shape.

Deno.test("facebook/instagram sender mapping: event.sender.name to name; username, handle, phone null", () => {
  assertEquals(
    buildMessagingSender({ platform: "facebook", id: "psid-1", name: "Jane Doe" }),
    { id: "psid-1", name: "Jane Doe", username: null, handle: null, phone: null },
  );
  // A Meta messaging webhook usually carries only the sender id.
  assertEquals(
    buildMessagingSender({ platform: "instagram", id: "igsid-1" }),
    { id: "igsid-1", name: null, username: null, handle: null, phone: null },
  );
});

Deno.test("whatsapp Cloud sender mapping: from to both id and phone, contactName to name", () => {
  assertEquals(
    buildMessagingSender({ platform: "whatsapp", id: "96512345678", name: "Ahmed", phone: "96512345678" }),
    { id: "96512345678", name: "Ahmed", username: null, handle: null, phone: "96512345678" },
  );
});

Deno.test("whatsapp Evolution sender mapping: remoteNumber to both id and phone, participantName to name", () => {
  assertEquals(
    buildMessagingSender({ platform: "whatsapp", id: "96597950350", name: "Sara", phone: "96597950350" }),
    { id: "96597950350", name: "Sara", username: null, handle: null, phone: "96597950350" },
  );
});

Deno.test("a sender name that is absent, empty, or whitespace-only yields null, not undefined or \"\"", () => {
  assertEquals(buildMessagingSender({ platform: "facebook", id: "x", name: undefined }).name, null);
  assertEquals(buildMessagingSender({ platform: "facebook", id: "x", name: "" }).name, null);
  assertEquals(buildMessagingSender({ platform: "facebook", id: "x", name: "   " }).name, null);
});

// --- legacy and settings wire stability ---

Deno.test("toLegacyPayload body is byte-for-byte unchanged: it reads only sender.id and sender.name", async () => {
  const admin = stubAdmin({
    settings: [],
    legacy: [{ id: "legacy-3", url: "https://legacy3.example", secret: null, events: null, failure_count: 0, is_active: true }],
    updates: [],
  });
  let sent: any;

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    resolveDns: allowPublicDns,
    fetcher: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(null, { status: 204 });
    },
  });

  assertEquals(sent, {
    event: "message.received",
    timestamp: "2026-08-20T03:10:00.000Z",
    data: {
      from: "96512345678",
      contact_name: "Customer",
      message: "Hello",
      message_type: "text",
      conversation_id: "wa_123_96512345678",
      phone_number_id: "account-1",
    },
  });
});

Deno.test("the settings registry body carries the five-key sender untouched", async () => {
  const admin = stubAdmin({
    settings: [{ key: "k", value: { webhook_url: "https://settings.example", events: ["message.received"], is_active: true } }],
    legacy: [],
    updates: [],
  });
  let sent: any;

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    resolveDns: allowPublicDns,
    fetcher: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(null, { status: 204 });
    },
  });

  assertEquals(sent.sender, { id: "96512345678", name: "Customer", username: null, handle: null, phone: "+96512345678" });
});

Deno.test("dispatchMessageEvent validates injected resolveDns and treats unsafe IPs as failures", async () => {
  const updates: Array<{ key: string; value: Record<string, unknown> }> = [];
  const fetched: string[] = [];
  const admin = stubAdmin({
    settings: [{ key: "k", value: { webhook_url: "https://rebind.example", events: ["message.received"], is_active: true, failure_count: 0 } }],
    legacy: [],
    updates,
  });

  await dispatchMessageEvent(admin, "user-1", messagePayload, {
    fetcher: async (url) => {
      fetched.push(String(url));
      return new Response(null, { status: 204 });
    },
    resolveDns: (_host, recordType) => Promise.resolve(recordType === "A" ? ["127.0.0.1"] : []),
  });

  assertEquals(fetched, []);
  assertEquals(updates.length, 1);
  assertEquals((updates[0].value.value as Record<string, unknown>).failure_count, 1);
});

Deno.test("dispatchMessageEvent still enforces default DNS validation when fetcher is wrapped", async () => {
  const prevResolveDns = Deno.resolveDns;
  let dnsCalled = false;
  const fetched: string[] = [];
  Deno.resolveDns = ((_host: string, recordType: Deno.RecordType) => {
    dnsCalled = true;
    return Promise.resolve(recordType === "A" ? ["169.254.169.254"] : []) as Promise<never>;
  }) as unknown as typeof Deno.resolveDns;
  try {
    const updates: Array<{ key: string; value: Record<string, unknown> }> = [];
    const admin = stubAdmin({
      settings: [{ key: "k", value: { webhook_url: "https://wrapped.example", events: ["message.received"], is_active: true, failure_count: 0 } }],
      legacy: [],
      updates,
    });
    await dispatchMessageEvent(admin, "user-1", messagePayload, {
      fetcher: async (url) => {
        fetched.push(String(url));
        return new Response(null, { status: 204 });
      },
    });
    assertEquals(dnsCalled, true);
    assertEquals(fetched, []);
    assertEquals((updates[0].value.value as Record<string, unknown>).failure_count, 1);
  } finally {
    Deno.resolveDns = prevResolveDns;
  }
});
