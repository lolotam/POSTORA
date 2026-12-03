import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  postWebhook,
  UNSAFE_WEBHOOK_URL,
  validateWebhookTarget,
  WEBHOOK_DNS_UNAVAILABLE,
  WEBHOOK_REDIRECT_LIMIT,
  type DnsResolver,
} from "./webhookSecurity.ts";

const publicDns: DnsResolver = (_host, recordType) =>
  Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []);

Deno.test("postWebhook rejects an internal redirect without requesting it", async () => {
  const requestedUrls: string[] = [];
  await assertRejects(
    () =>
      postWebhook("https://hooks.example.com/start", {}, (input) => {
        requestedUrls.push(String(input));
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://127.0.0.1/internal" },
          }),
        );
      }, { resolveDns: publicDns }),
    Error,
  );
  assertEquals(requestedUrls, ["https://hooks.example.com/start"]);
});

Deno.test("postWebhook aborts an unresponsive hop", async () => {
  let receivedSignal: AbortSignal | undefined;
  await assertRejects(
    () =>
      postWebhook("https://hooks.example.com/slow", {}, (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          receivedSignal?.addEventListener("abort", () =>
            reject(receivedSignal?.reason));
        });
      }, { timeoutMs: 25, resolveDns: publicDns }),
    DOMException,
    "Webhook request timed out",
  );
  assertEquals(receivedSignal instanceof AbortSignal, true);
});

Deno.test("validateWebhookTarget accepts public HTTPS targets", () => {
  assertEquals(validateWebhookTarget("https://hooks.example.com/events"), null);
  assertEquals(validateWebhookTarget("https://8.8.8.8/events"), null);
});

Deno.test("validateWebhookTarget rejects malformed and non-HTTPS targets", () => {
  for (
    const webhookUrl of [
      "not a url",
      "http://hooks.example.com",
      "ftp://hooks.example.com",
    ]
  ) {
    assertEquals(validateWebhookTarget(webhookUrl) !== null, true, webhookUrl);
  }
});

Deno.test("validateWebhookTarget rejects localhost and internal hostnames", () => {
  for (
    const webhookUrl of [
      "https://localhost/hooks",
      "https://localhost./hooks",
      "https://localhost../hooks",
      "https://api.localhost/hooks",
      "https://api.localhost./hooks",
      "https://service.internal/hooks",
      "https://intranet/hooks",
    ]
  ) {
    assertEquals(validateWebhookTarget(webhookUrl) !== null, true, webhookUrl);
  }
});

Deno.test("validateWebhookTarget rejects unsafe IPv4 targets", () => {
  for (
    const webhookUrl of [
      "https://127.0.0.1/hooks",
      "https://127.0.0.1./hooks",
      "https://127.0.0.1../hooks",
      "https://10.0.0.1/hooks",
      "https://172.16.0.1/hooks",
      "https://192.168.0.1/hooks",
      "https://192.168.0.1.../hooks",
      "https://169.254.169.254/hooks",
      "https://224.0.0.1/hooks",
      "https://240.0.0.1/hooks",
      "https://192.0.2.1/hooks",
      "https://192.31.196.1/hooks",
      "https://192.52.193.1/hooks",
      "https://192.88.99.1/hooks",
      "https://192.175.48.1/hooks",
    ]
  ) {
    assertEquals(validateWebhookTarget(webhookUrl) !== null, true, webhookUrl);
  }
});

Deno.test("validateWebhookTarget rejects unsafe IPv6 targets", () => {
  for (
    const webhookUrl of [
      "https://[::1]/hooks",
      "https://[fc00::1]/hooks",
      "https://[fd00::1]/hooks",
      "https://[fe80::1]/hooks",
      "https://[ff02::1]/hooks",
      "https://[2001:db8::1]/hooks",
      "https://[::ffff:127.0.0.1]/hooks",
      "https://[::127.0.0.1]/hooks",
      "https://[::7f00:1]/hooks",
      "https://[::ffff:0:127.0.0.1]/hooks",
    ]
  ) {
    assertEquals(validateWebhookTarget(webhookUrl) !== null, true, webhookUrl);
  }
});

Deno.test("validateWebhookTarget rejects URLs containing embedded credentials", () => {
  assertEquals(
    validateWebhookTarget("https://user:secret@hooks.example.com/events") !== null,
    true,
  );
  assertEquals(
    validateWebhookTarget("https://token@hooks.example.com/events") !== null,
    true,
  );
});

Deno.test("postWebhook allows same-origin redirect and blocks cross-origin redirect", async () => {
  const sameOriginUrls: string[] = [];
  const okResponse = await postWebhook(
    "https://hooks.example.com/start",
    {},
    (input) => {
      const url = String(input);
      sameOriginUrls.push(url);
      if (url.endsWith("/start")) {
        return Promise.resolve(
          new Response(null, { status: 307, headers: { location: "/final" } }),
        );
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    },
    { resolveDns: publicDns },
  );
  assertEquals(okResponse.status, 200);
  assertEquals(sameOriginUrls, [
    "https://hooks.example.com/start",
    "https://hooks.example.com/final",
  ]);

  const crossOriginUrls: string[] = [];
  await assertRejects(
    () =>
      postWebhook("https://hooks.example.com/start", {}, (input) => {
        crossOriginUrls.push(String(input));
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://other.example.com/steal" },
          }),
        );
      }, { resolveDns: publicDns }),
    Error,
    "same origin",
  );
  assertEquals(crossOriginUrls, ["https://hooks.example.com/start"]);
});

Deno.test("postWebhook uses injected resolveDns and enforces default DNS on wrapped fetchers when omitted", async () => {
  const prevResolveDns = Deno.resolveDns;
  let defaultDnsCalled = false;
  Deno.resolveDns = ((_host: string, recordType: Deno.RecordType) => {
    defaultDnsCalled = true;
    return Promise.resolve(recordType === "A" ? ["127.0.0.1"] : []) as Promise<never>;
  }) as unknown as typeof Deno.resolveDns;
  try {
    let wrappedFetched = false;
    function wrappedFetch() {
      wrappedFetched = true;
      return Promise.resolve(new Response("ok", { status: 200 }));
    }
    await assertRejects(
      () => postWebhook("https://wrapped-fetcher.example.com/hook", {}, wrappedFetch),
      Error,
      UNSAFE_WEBHOOK_URL,
    );
    assertEquals(defaultDnsCalled, true);
    assertEquals(wrappedFetched, false);

    defaultDnsCalled = false;
    const okRes = await postWebhook(
      "https://wrapped-fetcher.example.com/hook",
      {},
      wrappedFetch,
      { resolveDns: publicDns },
    );
    assertEquals(okRes.status, 200);
    assertEquals(defaultDnsCalled, false);
    assertEquals(wrappedFetched, true);
  } finally {
    Deno.resolveDns = prevResolveDns;
  }

  let fetched = false;
  await assertRejects(
    () =>
      postWebhook(
        "https://wrapped-fetcher.example.com/hook",
        {},
        () => {
          fetched = true;
          return Promise.resolve(new Response("nope", { status: 200 }));
        },
        {
          resolveDns: (_host, recordType) =>
            Promise.resolve(recordType === "A" ? ["127.0.0.1"] : []),
        },
      ),
    Error,
    UNSAFE_WEBHOOK_URL,
  );
  assertEquals(fetched, false);
});

Deno.test("postWebhook rejects excessive same-origin redirects with WEBHOOK_REDIRECT_LIMIT and extended unsafe IPv6 literals", async () => {
  let hop = 0;
  await assertRejects(
    () =>
      postWebhook(
        "https://hooks.example.com/start",
        {},
        () => {
          hop++;
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: `/hop-${hop}` } }),
          );
        },
        { maxRedirects: 2, resolveDns: publicDns },
      ),
    Error,
    WEBHOOK_REDIRECT_LIMIT,
  );
  assertEquals(hop, 3);

  for (
    const badIpv6 of [
      "https://[fe80::1]/hooks",
      "https://[fec0::1]/hooks",
      "https://[64:ff9b::127.0.0.1]/hooks",
      "https://[2002:7f00:1::]/hooks",
      "https://[2001::1]/hooks",
    ]
  ) {
    assertEquals(validateWebhookTarget(badIpv6) !== null, true, badIpv6);
  }
});

Deno.test("postWebhook rejects hostnames whose DNS resolves to unsafe IPv4/IPv6 (DNS rebinding)", async () => {
  for (const badIp of ["127.0.0.1", "10.0.0.4", "169.254.169.254", "::1", "::ffff:127.0.0.1"]) {
    let fetched = false;
    await assertRejects(
      () =>
        postWebhook(
          "https://rebind.example.com/hook",
          {},
          () => {
            fetched = true;
            return Promise.resolve(new Response("should not fetch", { status: 200 }));
          },
          {
            resolveDns: (_host, recordType) => {
              if (recordType === "A" && !badIp.includes(":")) return Promise.resolve([badIp]);
              if (recordType === "AAAA" && badIp.includes(":")) return Promise.resolve([badIp]);
              return Promise.resolve([]);
            },
          },
        ),
      Error,
      "public HTTPS URL",
    );
    assertEquals(fetched, false, `must not fetch for ${badIp}`);
  }
});

Deno.test("postWebhook re-checks DNS on redirect hop and reports WEBHOOK_DNS_UNAVAILABLE when resolver returns nothing", async () => {
  let hop = 0;
  await assertRejects(
    () =>
      postWebhook(
        "https://hooks.example.com/start",
        {},
        () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "/rebound" } }),
          ),
        {
          resolveDns: (_host, recordType) => {
            if (recordType === "AAAA") return Promise.resolve([]);
            hop++;
            return Promise.resolve(hop === 1 ? ["93.184.216.34"] : ["192.168.1.10"]);
          },
        },
      ),
    Error,
    UNSAFE_WEBHOOK_URL,
  );

  await assertRejects(
    () =>
      postWebhook(
        "https://nxdomain.example.com/hook",
        {},
        () => Promise.resolve(new Response("nope", { status: 200 })),
        { resolveDns: () => Promise.resolve([]) },
      ),
    Error,
    WEBHOOK_DNS_UNAVAILABLE,
  );

  await assertRejects(
    () =>
      postWebhook(
        "https://outage.example.com/hook",
        {},
        () => Promise.resolve(new Response("nope", { status: 200 })),
        { resolveDns: () => Promise.reject(new Error("dns servfail")) },
      ),
    Error,
    WEBHOOK_DNS_UNAVAILABLE,
  );
});

Deno.test("postWebhook applies timeoutMs deadline to DNS resolution", async () => {
  const startedAt = Date.now();
  await assertRejects(
    () =>
      postWebhook(
        "https://slow-dns.example.com/hook",
        {},
        () => Promise.resolve(new Response("never", { status: 200 })),
        {
          timeoutMs: 25,
          resolveDns: () => new Promise(() => {}),
        },
      ),
    DOMException,
    "timed out",
  );
  const elapsedMs = Date.now() - startedAt;
  assertEquals(elapsedMs < 500, true, `Expected DNS timeout under 500ms, got ${elapsedMs}ms`);
});
