import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  assertPublicMediaUrl,
  DEFAULT_MEDIA_PROBE_MAX_BYTES,
  DEFAULT_MEDIA_PROBE_PREFIX_BYTES,
  type DnsResolver,
  type HttpClientFactory,
  MEDIA_URL_NOT_ALLOWED,
  MEDIA_URL_TIMEOUT,
  MEDIA_URL_TOO_LARGE,
  MediaUrlSecurityError,
  probeMediaUrl,
  redactMediaUrlForDiagnostics,
  redactUrlsInMessage,
  resolvePublicMediaUrl,
  validateMediaUrlDestination,
} from "./mediaUrlSecurity.ts";

const publicDns: DnsResolver = (_host, recordType) =>
  Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []);

Deno.test("validateMediaUrlDestination rejects private, reserved, mapped IPv6, internal hosts, credentials, and non-http schemes", () => {
  const blockedUrls = [
    // Private & reserved IPv4
    "http://127.0.0.1/clip.mp4",
    "https://10.0.0.1/clip.mp4",
    "https://172.16.0.1/clip.mp4",
    "https://192.168.1.1/clip.mp4",
    "http://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/clip.mp4",
    "http://0.0.0.0/clip.mp4",
    "http://224.0.0.1/clip.mp4",
    "http://2130706433/clip.mp4",
    "http://0x7f000001/clip.mp4",
    // Private, reserved, benchmarking, documentation, and transition IPv6
    "http://[::1]/clip.mp4",
    "http://[::]/clip.mp4",
    "https://[100::1]/clip.mp4",
    "https://[fc00::1]/clip.mp4",
    "https://[fd12:3456::1]/clip.mp4",
    "https://[fe80::1]/clip.mp4",
    "https://[fec0::1]/clip.mp4",
    "https://[ff02::1]/clip.mp4",
    "https://[5f00::1]/clip.mp4",
    "https://[2001::1]/clip.mp4",
    "https://[2001:2::1]/clip.mp4",
    "https://[2001:10::1]/clip.mp4",
    "https://[2001:20::1]/clip.mp4",
    "https://[2001:db8::1]/clip.mp4",
    "https://[2002:7f00:0001::1]/clip.mp4",
    "https://[2002:5db8:d822::1]/clip.mp4",
    "https://[2620:4f:8000::1]/clip.mp4",
    "https://[3fff::1]/clip.mp4",
    "https://[3fff:0fff::1]/clip.mp4",
    // IPv4-mapped / compatible / translated / NAT64 IPv6
    "http://[::ffff:127.0.0.1]/clip.mp4",
    "http://[::ffff:7f00:1]/clip.mp4",
    "https://[::ffff:93.184.216.34]/clip.mp4",
    "https://[::ffff:10.0.0.1]/clip.mp4",
    "http://[::ffff:169.254.169.254]/clip.mp4",
    "http://[::127.0.0.1]/clip.mp4",
    "https://[64:ff9b::127.0.0.1]/clip.mp4",
    "https://[64:ff9b::93.184.216.34]/clip.mp4",
    // Internal hostnames
    "http://localhost/clip.mp4",
    "https://api.localhost/clip.mp4",
    "http://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/clip.mp4",
    "http://redis/clip.mp4",
    // Embedded credentials
    "https://user:secret@cdn.example.com/clip.mp4",
    "https://token@cdn.example.com/clip.mp4",
    "https://:@cdn.example.com/clip.mp4",
    // Non-http(s) schemes
    "ftp://cdn.example.com/clip.mp4",
    "file:///etc/passwd",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    "gopher://127.0.0.1:6379/_INFO",
  ];

  for (const url of blockedUrls) {
    const res = validateMediaUrlDestination(url);
    assertEquals(res.ok, false, `Expected blocked URL: ${url}`);
    if (!res.ok) assertEquals(res.code, MEDIA_URL_NOT_ALLOWED);
  }

  const allowedUrls = [
    "https://cdn.example.com/clip.mp4",
    "http://cdn.example.com/photo.jpg",
    "https://cdn.example.com/@creator/clip.mp4",
    "https://93.184.216.34/clip.mp4",
    "https://[2606:2800:220:1:248:1893:25c8:1946]/clip.mp4",
    "https://[2001:4860:4860::8888]/clip.mp4",
    "https://[3fff:1000::1]/clip.mp4",
  ];

  for (const url of allowedUrls) {
    const res = validateMediaUrlDestination(url);
    assertEquals(res.ok, true, `Expected allowed URL: ${url}`);
  }
});

Deno.test("assertPublicMediaUrl rejects hostnames resolving to private v4, v6, mapped IPv6, or empty DNS", async () => {
  const cases: Array<{ name: string; resolver: DnsResolver }> = [
    {
      name: "private IPv4",
      resolver: (_h, rt) => Promise.resolve(rt === "A" ? ["10.1.2.3"] : []),
    },
    {
      name: "loopback IPv6 alongside public IPv4",
      resolver: (_h, rt) => Promise.resolve(rt === "A" ? ["93.184.216.34"] : ["::1"]),
    },
    {
      name: "IPv4-mapped private IPv6",
      resolver: (_h, rt) => Promise.resolve(rt === "AAAA" ? ["::ffff:192.168.1.50"] : []),
    },
    {
      name: "benchmarking IPv6 (2001:2::/48)",
      resolver: (_h, rt) => Promise.resolve(rt === "AAAA" ? ["2001:2::1"] : []),
    },
    {
      name: "newer documentation IPv6 (3fff::/20)",
      resolver: (_h, rt) => Promise.resolve(rt === "AAAA" ? ["3fff::1"] : []),
    },
    {
      name: "SRv6 non-global IPv6 (5f00::/16)",
      resolver: (_h, rt) => Promise.resolve(rt === "AAAA" ? ["5f00::1"] : []),
    },
    {
      name: "empty DNS answers",
      resolver: () => Promise.resolve([]),
    },
    {
      name: "DNS failure",
      resolver: () => Promise.reject(new Error("NXDOMAIN")),
    },
    {
      name: "non-NotFound DNS error on AAAA alongside public A record fails closed",
      resolver: (_h, rt) =>
        rt === "A"
          ? Promise.resolve(["93.184.216.34"])
          : Promise.reject(new Error("SERVFAIL")),
    },
  ];

  for (const c of cases) {
    const err = await assertRejects(
      () => assertPublicMediaUrl("https://media.example.com/video.mp4", { resolveDns: c.resolver }),
      MediaUrlSecurityError,
      undefined,
      c.name,
    );
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED, c.name);
  }

  // Missing AAAA (NotFound) when A resolves to a public IP must still succeed
  const ipv4OnlyUrl = await assertPublicMediaUrl("https://media.example.com/video.mp4", {
    resolveDns: (_h, rt) =>
      rt === "A"
        ? Promise.resolve(["93.184.216.34"])
        : Promise.reject(new Deno.errors.NotFound("no AAAA record")),
  });
  assertEquals(ipv4OnlyUrl.hostname, "media.example.com");
});

Deno.test("probeMediaUrl blocks redirects to private IPs, credentials, non-http schemes, and redirect loops before fetching", async () => {
  const unsafeTargets = [
    "http://127.0.0.1/secret",
    "http://[::ffff:169.254.169.254]/latest",
    "https://rebind.example.com/internal",
    "https://user:pass@cdn.example.com/secret",
    "ftp://cdn.example.com/secret",
  ];

  for (const location of unsafeTargets) {
    const requested: string[] = [];
    const resolver: DnsResolver = (host, rt) =>
      host === "rebind.example.com"
        ? Promise.resolve(rt === "A" ? ["172.16.0.10"] : [])
        : publicDns(host, rt);

    const err = await assertRejects(
      () =>
        probeMediaUrl("https://public.example.com/start.mp4", {
          resolveDns: resolver,
          fetcher: (input) => {
            requested.push(String(input));
            return Promise.resolve(new Response(null, { status: 302, headers: { location } }));
          },
        }),
      MediaUrlSecurityError,
    );
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
    assertEquals(requested, ["https://public.example.com/start.mp4"], `Must not connect to ${location}`);
  }

  let hops = 0;
  const loopErr = await assertRejects(
    () =>
      probeMediaUrl("https://public.example.com/loop-0", {
        resolveDns: publicDns,
        maxRedirects: 2,
        fetcher: () => {
          hops++;
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: `/loop-${hops}` } }),
          );
        },
      }),
    MediaUrlSecurityError,
  );
  assertEquals(loopErr.code, MEDIA_URL_NOT_ALLOWED);
  assertEquals(hops, 3);
});

Deno.test("probeMediaUrl follows validated public redirects and falls back from HEAD to capped GET", async () => {
  const calls: string[] = [];
  const res = await probeMediaUrl("https://short.example.com/1", {
    resolveDns: publicDns,
    fetcher: (input, init) => {
      const url = String(input);
      calls.push(`${init?.method}:${url}`);
      if (url === "https://short.example.com/1") {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: "https://cdn.example.com/clip.mp4" } }),
        );
      }
      if (init?.method === "HEAD") {
        return Promise.resolve(new Response(null, { status: 405 }));
      }
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "4" },
        }),
      );
    },
  });

  assertEquals(res, {
    ok: true,
    contentType: "video/mp4",
    finalUrl: "https://cdn.example.com/clip.mp4",
  });
  assertEquals(calls, [
    "HEAD:https://short.example.com/1",
    "HEAD:https://cdn.example.com/clip.mp4",
    "GET:https://short.example.com/1",
    "GET:https://cdn.example.com/clip.mp4",
  ]);
});

Deno.test("probeMediaUrl enforces timeout on slow DNS and slow HTTP hops", async () => {
  const slowFetchErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/slow.mp4", {
        resolveDns: publicDns,
        timeoutMs: 25,
        fetcher: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(slowFetchErr.code, MEDIA_URL_TIMEOUT);

  const slowDnsErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/slow-dns.mp4", {
        resolveDns: () => new Promise(() => {}),
        timeoutMs: 25,
        fetcher: () => Promise.resolve(new Response(null, { status: 200 })),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(slowDnsErr.code, MEDIA_URL_TIMEOUT);
});

Deno.test("probeMediaUrl enforces size cap on Content-Length and streamed bodies", async () => {
  let canceledHeader = false;
  const headerStream = new ReadableStream<Uint8Array>({
    cancel() {
      canceledHeader = true;
    },
  });
  const headerErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/huge-header.mp4", {
        resolveDns: publicDns,
        maxBytes: 100,
        fetcher: (_input, init) => {
          if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
          return Promise.resolve(
            new Response(headerStream, { status: 200, headers: { "content-length": "101" } }),
          );
        },
      }),
    MediaUrlSecurityError,
  );
  assertEquals(headerErr.code, MEDIA_URL_TOO_LARGE);
  assertEquals(canceledHeader, true);

  let chunksPulled = 0;
  let canceledStream = false;
  const chunkedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(new Uint8Array(60));
    },
    cancel() {
      canceledStream = true;
    },
  });
  const streamErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/huge-stream.mp4", {
        resolveDns: publicDns,
        maxBytes: 100,
        fetcher: (_input, init) => {
          if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
          return Promise.resolve(new Response(chunkedStream, { status: 200 }));
        },
      }),
    MediaUrlSecurityError,
  );
  assertEquals(streamErr.code, MEDIA_URL_TOO_LARGE);
  assertEquals(canceledStream, true);
  assertEquals(chunksPulled <= 3, true, `Expected bounded pre-pull <= 3, got ${chunksPulled}`);

  // Exact boundary: maxBytes (100) succeeds
  const exactOk = await probeMediaUrl("https://cdn.example.com/exact.mp4", {
    resolveDns: publicDns,
    maxBytes: 100,
    fetcher: (_input, init) => {
      if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
      return Promise.resolve(
        new Response(new Uint8Array(100), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "100" },
        }),
      );
    },
  });
  assertEquals(exactOk, {
    ok: true,
    contentType: "video/mp4",
    finalUrl: "https://cdn.example.com/exact.mp4",
  });

  // HEAD Content-Length also enforces maxBytes when enforceMaxBytes is enabled (dgnV)
  const headTooLarge = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/head-huge.mp4", {
        resolveDns: publicDns,
        maxBytes: 100,
        fetcher: () =>
          Promise.resolve(
            new Response(null, { status: 200, headers: { "content-length": "101" } }),
          ),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(headTooLarge.code, MEDIA_URL_TOO_LARGE);
});

Deno.test("probeMediaUrl with enforceMaxBytes: false allows >10 MiB HEAD/GET and reads only a bounded prefix on GET", async () => {
  const headLarge = await probeMediaUrl("https://cdn.example.com/large-video.mp4", {
    resolveDns: publicDns,
    enforceMaxBytes: false,
    fetcher: () =>
      Promise.resolve(
        new Response(null, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(50 * 1024 * 1024) },
        }),
      ),
  });
  assertEquals(headLarge, {
    ok: true,
    contentType: "video/mp4",
    finalUrl: "https://cdn.example.com/large-video.mp4",
  });

  let chunksPulled = 0;
  let canceledLargeStream = false;
  const largeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(new Uint8Array(32 * 1024));
    },
    cancel() {
      canceledLargeStream = true;
    },
  });

  const getLarge = await probeMediaUrl("https://cdn.example.com/large-stream.mp4", {
    resolveDns: publicDns,
    enforceMaxBytes: false,
    fetcher: (_input, init) => {
      if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
      return Promise.resolve(
        new Response(largeStream, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(50 * 1024 * 1024) },
        }),
      );
    },
  });
  assertEquals(getLarge, {
    ok: true,
    contentType: "video/mp4",
    finalUrl: "https://cdn.example.com/large-stream.mp4",
  });
  assertEquals(canceledLargeStream, true);
  assertEquals(
    chunksPulled <= Math.ceil(DEFAULT_MEDIA_PROBE_PREFIX_BYTES / (32 * 1024)) + 1,
    true,
    `Expected bounded GET prefix reads, pulled ${chunksPulled} chunks`,
  );
});

Deno.test("redactMediaUrlForDiagnostics and redactUrlsInMessage strip paths, queries, fragments, and credentials", () => {
  assertEquals(
    redactMediaUrlForDiagnostics("https://user:secret@cdn.example.com/signed/secret-token/clip.mp4?token=abc#part1"),
    "https://cdn.example.com",
  );
  assertEquals(
    redactMediaUrlForDiagnostics("https://token@bad host/clip.mp4?X-Amz-Signature=xyz#frag"),
    "[invalid-url]",
  );
  assertEquals(
    redactMediaUrlForDiagnostics("http://user:secret @example.com:8080/path/secret"),
    "http://example.com:8080",
  );
  assertEquals(
    redactMediaUrlForDiagnostics("ftp://user:pass@files.example.com/private/key.pem"),
    "ftp://files.example.com",
  );
  assertEquals(
    redactMediaUrlForDiagnostics("http://user:secret @bad host/path?token=1"),
    "[invalid-url]",
  );
  assertEquals(
    redactUrlsInMessage("Failed fetching https://cdn.example.com/p/secret-sig/video.mp4?sig=1 from upstream"),
    "Failed fetching https://cdn.example.com from upstream",
  );
});

Deno.test("probeMediaUrl enforces default 10 MiB cap on HEAD and GET when maxBytes is omitted", async () => {
  const overLimit = String(DEFAULT_MEDIA_PROBE_MAX_BYTES + 1);
  const headErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/huge-default.mp4", {
        resolveDns: publicDns,
        fetcher: () =>
          Promise.resolve(
            new Response(null, { status: 200, headers: { "content-length": overLimit } }),
          ),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(headErr.code, MEDIA_URL_TOO_LARGE);

  const getHeaderErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/huge-default-get.mp4", {
        resolveDns: publicDns,
        fetcher: (_input, init) => {
          if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
          return Promise.resolve(
            new Response(new Uint8Array(16), { status: 200, headers: { "content-length": overLimit } }),
          );
        },
      }),
    MediaUrlSecurityError,
  );
  assertEquals(getHeaderErr.code, MEDIA_URL_TOO_LARGE);
});

Deno.test("probeMediaUrl binds resolved public IPs onto a TCP-pinned HttpClient per hop and closes clients", async () => {
  const createdProxies: Array<{ hostname: string; port: number }> = [];
  let closedCount = 0;
  const passedClients: unknown[] = [];

  const createHttpClient: HttpClientFactory = (opts) => {
    createdProxies.push({ hostname: opts.proxy.hostname, port: opts.proxy.port });
    const handle = {
      close() {
        closedCount++;
      },
    };
    return handle;
  };

  const resolver: DnsResolver = (host, rt) => {
    if (host === "short.example.com") {
      return Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);
    }
    return Promise.resolve(rt === "AAAA" ? ["2606:2800:220:1:248:1893:25c8:1946"] : []);
  };

  const resolved = await resolvePublicMediaUrl("https://cdn.example.com/clip.mp4", {
    resolveDns: resolver,
  });
  assertEquals(resolved.resolvedIps, ["2606:2800:220:1:248:1893:25c8:1946"]);

  const res = await probeMediaUrl("https://short.example.com/start", {
    resolveDns: resolver,
    createHttpClient,
    fetcher: (input, init) => {
      passedClients.push(init?.client);
      if (String(input) === "https://short.example.com/start") {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: "https://cdn.example.com:8443/clip.mp4" } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "video/mp4" } }));
    },
  });

  assertEquals(res.ok, true);
  assertEquals(createdProxies, [
    { hostname: "93.184.216.34", port: 443 },
    { hostname: "[2606:2800:220:1:248:1893:25c8:1946]", port: 8443 },
  ]);
  assertEquals(passedClients.length, 2);
  assertEquals(passedClients.every((c) => c !== undefined && c !== null), true);
  assertEquals(closedCount, 2);
});

Deno.test("probeMediaUrl rejects malformed redirect Locations with MEDIA_URL_NOT_ALLOWED without leaking raw header", async () => {
  const err = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/start", {
        resolveDns: publicDns,
        fetcher: () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "http://[::bad-secret-redirect" } }),
          ),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
  assertEquals(err.message.includes("bad-secret-redirect"), false);
});
