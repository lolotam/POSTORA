import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ContainerStillProcessing, newDeferral, type ResumeContext } from "./deferredPublish.ts";
import { checkpointThreadsImage, publishThreadsContainer, threadsParentContainer, ThreadsCheckpointUnavailable } from "./threadsPublish.ts";

Deno.test("a resumed parent is reused without creating another container", async () => {
  const resume = { platformPostId: "row", deferral: newDeferral("threads_carousel", "parent-1", new Date(0)) };
  assertEquals(await threadsParentContainer(resume, () => { throw new Error("must not recreate"); }), "parent-1");
});

Deno.test("finishing children checkpoints the parent before returning it for publish", async () => {
  const events: string[] = [];
  const resume: ResumeContext = {
    platformPostId: "row",
    deferral: { ...newDeferral("threads_carousel", "child-1", new Date(0)), carousel_children: ["child-1", "child-2"] },
    checkpointContainer: async (next) => {
      events.push("checkpoint");
      assertEquals(next.container_id, "parent-1");
      assertEquals(next.carousel_children, undefined);
      assertEquals(next.give_up_at, resume.deferral.give_up_at);
    },
  };
  const parent = await threadsParentContainer(resume, async () => { events.push("create"); return "parent-1"; });
  events.push("ready-to-publish");
  assertEquals(parent, "parent-1");
  assertEquals(events, ["create", "checkpoint", "ready-to-publish"]);
  resume.checkpointContainer = () => Promise.reject(new Error("checkpoint unavailable"));
  await assertRejects(() => threadsParentContainer(resume, () => Promise.resolve("parent-2")), ThreadsCheckpointUnavailable, "could not be confirmed");
});

Deno.test("an unanswered Threads publish is deferred with the same ID and never resent inline", async () => {
  let calls = 0;
  const error = await assertRejects(() => publishThreadsContainer(async (timeout) => {
    calls++;
    assertEquals(timeout, 20_000);
    throw new Error("response lost");
  }, "parent-1", "threads_carousel", 50_000, () => 0), ContainerStillProcessing);
  assertEquals(calls, 1);
  assertEquals((error as ContainerStillProcessing).containerId, "parent-1");
});

Deno.test("no publish starts without room to finish, and confirmed results stay distinct", async () => {
  let calls = 0;
  const publish = async () => { calls++; return { id: "published-1" }; };
  await assertRejects(() => publishThreadsContainer(publish, "parent-1", "threads_carousel", 2000, () => 0), ContainerStillProcessing);
  assertEquals(calls, 0);
  assertEquals(await publishThreadsContainer(publish, "parent-1", "threads_carousel", 10_000, () => 0), { id: "published-1" });
  await assertRejects(() => publishThreadsContainer(async () => ({}), "parent-1", "threads_carousel", 10_000, () => 0), ContainerStillProcessing);
  await assertRejects(() => publishThreadsContainer(async () => ({ error: { message: "permission denied" } }), "parent-1", "threads_carousel", 10_000, () => 0), Error, "permission denied");
});


Deno.test("a new image checkpoint requires a stable row UUID and never publishes on uncertainty", async () => {
  const deferral = newDeferral("threads", "image-1", new Date(0), { mediaType: "IMAGE", attemptStartedAt: new Date(0).toISOString() });
  const responseData = { deferred: deferral };
  assertEquals(await checkpointThreadsImage(() => Promise.resolve({ platformPostId: "44000000-0000-4000-8000-000000000001", responseData }), deferral), {
    platformPostId: "44000000-0000-4000-8000-000000000001",
    responseData,
  });
  await assertRejects(() => checkpointThreadsImage(() => Promise.resolve({ platformPostId: "", responseData }), deferral), ThreadsCheckpointUnavailable);
  await assertRejects(() => checkpointThreadsImage(() => Promise.reject(new Error("lost acknowledgement")), deferral), ThreadsCheckpointUnavailable);
  await assertRejects(() => checkpointThreadsImage(undefined, deferral), ThreadsCheckpointUnavailable);
});

Deno.test("the image publish guard runs before sending and marks every unknown outcome", async () => {
  const events: string[] = [];
  await assertRejects(() => publishThreadsContainer(async () => {
    events.push("send");
    throw new Error("lost");
  }, "image-1", "threads", 20_000, () => 0, {
    beforeSend: () => { events.push("mark"); return Promise.resolve(); },
    onUnknown: () => events.push("uncertain"),
  }), ContainerStillProcessing);
  assertEquals(events, ["mark", "send", "uncertain"]);

  let sends = 0;
  await assertRejects(() => publishThreadsContainer(() => {
    sends++;
    return Promise.resolve({ id: "must-not-send" });
  }, "image-1", "threads", 20_000, () => 0, {
    beforeSend: () => Promise.reject(new ThreadsCheckpointUnavailable("mark lost")),
  }), ThreadsCheckpointUnavailable);
  assertEquals(sends, 0);
});

for (const markDelay of [6000, 8000]) Deno.test(`publish uses the budget remaining after a ${markDelay}ms durable marker write`, async () => {
  let clock = 0;
  let releases = 0;
  const observedTimeouts: number[] = [];
  const operation = () => publishThreadsContainer((timeout) => {
    observedTimeouts.push(timeout);
    return Promise.resolve({ id: "published-image" });
  }, "image-1", "threads", 10_000, () => clock, {
    beforeSend: () => { clock += markDelay; return Promise.resolve(); },
    onDefinitelyUnsent: () => { releases++; return Promise.resolve(true); },
  });
  if (markDelay === 8000) {
    await assertRejects(operation, ContainerStillProcessing);
    assertEquals(observedTimeouts, []);
    assertEquals(releases, 1);
  } else {
    assertEquals(await operation(), { id: "published-image" });
    assertEquals(observedTimeouts, [4000]);
    assertEquals(releases, 0);
  }
});

Deno.test("an unconfirmed definitely-unsent release stays fail-closed without sending", async () => {
  for (const released of [false, Promise.reject(new Error("lost release acknowledgement"))]) {
    let sends = 0;
    let clock = 0;
    await assertRejects(() => publishThreadsContainer(() => {
      sends++;
      return Promise.resolve({ id: "must-not-send" });
    }, "image-1", "threads", 10_000, () => clock, {
      beforeSend: () => { clock = 8_000; return Promise.resolve(); },
      onDefinitelyUnsent: () => typeof released === "boolean" ? Promise.resolve(released) : released,
    }), ThreadsCheckpointUnavailable);
    assertEquals(sends, 0);
  }
});

Deno.test("malformed error payloads route to uncertainty; definitive errors reject", async () => {
  const malformedPayloads = [
    { error: "bad" },
    { error: true },
    { error: [] },
    { error: {} },
    { error: { message: "" } },
  ];

  for (const payload of malformedPayloads) {
    let unknownCalls = 0;
    await assertRejects(
      () =>
        publishThreadsContainer(
          () => Promise.resolve(payload),
          "container-malformed",
          "threads",
          10_000,
          () => 0,
          { onUnknown: () => { unknownCalls++; } },
        ),
      ContainerStillProcessing,
    );
    assertEquals(unknownCalls, 1);
  }

  // Definitive explicit provider error throws Error and does NOT call onUnknown
  let unknownCalls = 0;
  await assertRejects(
    () =>
      publishThreadsContainer(
        () => Promise.resolve({ error: { message: "Invalid OAuth access token", code: 190 } }),
        "container-explicit",
        "threads",
        10_000,
        () => 0,
        { onUnknown: () => { unknownCalls++; } },
      ),
    Error,
    "Threads publish error: Invalid OAuth access token",
  );
  assertEquals(unknownCalls, 0);
});

Deno.test("checkpointContainer clears obsolete carousel_children while preserving custom deferred keys across parent checkpoint", async () => {
  const ORIGIN = "https://threads-carousel-checkpoint.invalid";
  const CDN_ORIGIN = "https://media-fixture.invalid";
  const SVC = "fixture-service";
  const OWNER = "11000000-0000-4000-8000-000000000001";
  const ACCOUNT = "22000000-0000-4000-8000-000000000001";
  const POST = "33000000-0000-4000-8000-000000000001";
  const ROW_ID = "44000000-0000-4000-8000-000000000001";
  const M1 = "55000000-0000-4000-8000-000000000001";
  const M2 = "55000000-0000-4000-8000-000000000002";

  const envSnapshot = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].map((k) => [k, Deno.env.get(k)]),
  );
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SVC);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");
  Deno.serve = (() => ({ finished: Promise.resolve(), shutdown: () => Promise.resolve() })) as unknown as typeof Deno.serve;

  try {
    const { handleProcessPostRequest } = await import("./index.ts?threads-carousel-checkpoint");
    let nowMs = Date.now();
    let parentCreates = 0;
    let parentPolls = 0;
    const patchedDeferreds: Array<Record<string, unknown>> = [];
    const customPreserve = { tag: "keep-me", nested: { count: 2 } };
    let row: {
      id: string;
      post_id: string;
      social_account_id: string;
      platform: string;
      status: string;
      platform_post_url: string | null;
      error_message: string | null;
      response_data: Record<string, unknown>;
    } = {
      id: ROW_ID,
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "threads",
      status: "pending",
      platform_post_url: null,
      error_message: null,
      response_data: {
        deferred: {
          ...newDeferral("threads_carousel", "child-1", new Date(nowMs - 60_000)),
          carousel_children: ["child-1", "child-2"],
          claimed_until: new Date(nowMs + 120_000).toISOString(),
          custom_preserve: customPreserve,
        },
        account_username: "th_user",
        account_metadata: {},
      },
    };

    const matchesDeferredEq = (params: URLSearchParams): boolean => {
      const expectedContainer = params.get("response_data->deferred->>container_id");
      if (expectedContainer?.startsWith("eq.")) {
        const current = (row.response_data.deferred as Record<string, unknown>)?.container_id;
        if (String(current) !== expectedContainer.slice(3)) return false;
      }
      return true;
    };

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "graph.threads.net") {
        if (req.method === "POST" && url.pathname === "/v1.0/th-user-1/threads") {
          parentCreates += 1;
          return Response.json({ id: "parent-1" });
        }
        if (req.method === "POST" && url.pathname === "/v1.0/th-user-1/threads_publish") {
          return Response.json({ id: "pub-1" });
        }
        if (url.pathname === "/v1.0/child-1" || url.pathname === "/v1.0/child-2") {
          return Response.json({ status: "FINISHED" });
        }
        if (url.pathname === "/v1.0/parent-1") {
          parentPolls += 1;
          return Response.json({ status: parentPolls === 1 ? "IN_PROGRESS" : "FINISHED" });
        }
        if (url.pathname === "/v1.0/pub-1") {
          return Response.json({ id: "pub-1", permalink: "https://www.threads.com/@th_user/post/pub-1" });
        }
      }
      if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "platform_posts") {
        if (req.method === "PATCH") {
          if (!matchesDeferredEq(url.searchParams)) return Response.json([]);
          const body = await req.json() as { response_data?: Record<string, unknown> };
          if (body.response_data) {
            row = { ...row, response_data: body.response_data };
            patchedDeferreds.push(structuredClone(body.response_data.deferred as Record<string, unknown>));
          }
          return Response.json([row]);
        }
        if (url.searchParams.get("id") === `eq.${ROW_ID}`) return Response.json(row);
        return Response.json([row]);
      }
      if (table === "posts") {
        if (req.method === "PATCH") return Response.json([{ id: POST }]);
        return Response.json({
          id: POST,
          user_id: OWNER,
          caption: "Threads carousel",
          status: "processing",
          platforms: ["threads"],
          created_at: new Date(nowMs).toISOString(),
          media_file_ids: [M1, M2],
          metadata: { selected_account_ids: [ACCOUNT] },
        });
      }
      if (table === "social_accounts") {
        return Response.json([{
          id: ACCOUNT,
          user_id: OWNER,
          platform: "threads",
          platform_user_id: "th-user-1",
          platform_username: "th_user",
          access_token: "tok",
          is_active: true,
          account_metadata: {},
        }]);
      }
      if (table === "media_files") {
        return Response.json([
          { id: M1, user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
          { id: M2, user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
        ]);
      }
      if (table === "media_file_providers") return Response.json([]);
      if (table === "app_settings") {
        return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
          : null);
      }
      if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
      if (table === "rpc/partner_settle_platform_post") {
        const payload = await req.json() as Record<string, unknown>;
        row = { ...row, status: String(payload.p_status), platform_post_url: String(payload.p_provider_post_url ?? "") };
        return Response.json({ platform_post_id: ROW_ID, settled: true });
      }
      if (table === "system_logs") return new Response(null, { status: 201 });
      if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
      return Response.json([]);
    };

    const res1 = await handleProcessPostRequest(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
      }),
      { now: () => nowMs },
    );
    assertEquals(res1.status, 200);
    assertEquals(parentCreates, 1);
    assert(patchedDeferreds.length >= 2, "expected parent checkpoint PATCH and still-processing reschedule PATCH");
    const checkpointed = patchedDeferreds[0];
    assertEquals(checkpointed.container_id, "parent-1");
    assertEquals("carousel_children" in checkpointed, false, "checkpointContainer must delete obsolete carousel_children");
    assertEquals(checkpointed.custom_preserve, customPreserve);

    const finalDeferred = row.response_data.deferred as Record<string, unknown>;
    assertEquals(finalDeferred.container_id, "parent-1");
    assertEquals("carousel_children" in finalDeferred, false);
    assertEquals(finalDeferred.custom_preserve, customPreserve);

    // Subsequent resume must reuse parent-1 without recreating another parent container.
    nowMs += 60_000;
    (row.response_data.deferred as Record<string, unknown>).claimed_until = new Date(nowMs + 120_000).toISOString();
    const res2 = await handleProcessPostRequest(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
        body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
      }),
      { now: () => nowMs },
    );
    assertEquals(res2.status, 200);
    assertEquals(parentCreates, 1, "must reuse checkpointed parent-1 instead of creating a duplicate parent");
    assertEquals(row.status, "success");
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [k, v] of envSnapshot) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
