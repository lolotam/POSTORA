import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  assertPublicMediaUrl,
  DEFAULT_MEDIA_PROBE_MAX_BYTES,
  DEFAULT_MEDIA_PROBE_PREFIX_BYTES,
  type DnsResolver,
  fetchWithPinnedDestination,
  MEDIA_URL_NOT_ALLOWED,
  MEDIA_URL_TIMEOUT,
  MEDIA_URL_TOO_LARGE,
  MediaUrlSecurityError,
  type PinnedDialer,
  type PinnedSocket,
  probeMediaUrl,
  redactMediaUrlForDiagnostics,
  redactUrlsInMessage,
  resolvePublicMediaUrl,
  validateMediaUrlDestination,
} from "./mediaUrlSecurity.ts";
import { getLoopbackTlsFixtures } from "./mediaUrlSecurityTestCerts.ts";

const publicDns: DnsResolver = (_host, recordType) =>
  Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function enc(text: string): Uint8Array {
  return encoder.encode(text);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function requestOf(socket: { written: Uint8Array[] }): string {
  return decoder.decode(concatBytes(socket.written));
}

/** Duplex socket that replays a fixed script and records what was written. */
class MockSocket implements PinnedSocket {
  readonly written: Uint8Array[] = [];
  closed = false;
  private readonly chunks: Uint8Array[];
  private readonly offsets: number[];

  constructor(chunks: Uint8Array[]) {
    this.chunks = [...chunks];
    this.offsets = chunks.map(() => 0);
  }

  read(p: Uint8Array): Promise<number | null> {
    while (this.chunks.length > 0) {
      const head = this.chunks[0];
      const offset = this.offsets[0];
      const available = head.byteLength - offset;
      if (available === 0) {
        this.chunks.shift();
        this.offsets.shift();
        continue;
      }
      const count = Math.min(available, p.byteLength);
      p.set(head.subarray(offset, offset + count), 0);
      this.offsets[0] = offset + count;
      if (this.offsets[0] === head.byteLength) {
        this.chunks.shift();
        this.offsets.shift();
      }
      return Promise.resolve(count);
    }
    return Promise.resolve(null);
  }

  write(p: Uint8Array): Promise<number> {
    this.written.push(p.slice());
    return Promise.resolve(p.byteLength);
  }

  close(): void {
    this.closed = true;
  }
}

/** Socket whose reads never settle until `close()` rejects them. */
class StalledSocket implements PinnedSocket {
  readonly written: Uint8Array[] = [];
  readonly readEntered = Promise.withResolvers<void>();
  closed = false;
  private rejectRead: ((err: Error) => void) | null = null;

  read(_p: Uint8Array): Promise<number | null> {
    return new Promise<number | null>((_resolve, reject) => {
      this.rejectRead = reject;
      this.readEntered.resolve();
    });
  }

  write(p: Uint8Array): Promise<number> {
    this.written.push(p.slice());
    return Promise.resolve(p.byteLength);
  }

  close(): void {
    this.closed = true;
    this.rejectRead?.(new Error("socket closed"));
  }
}

function recordingDialer(
  sockets: PinnedSocket[],
  connects: Array<{ hostname: string; port: number }>,
  tlsCalls: Array<{ hostname: string; alpnProtocols?: string[] }>,
): PinnedDialer {
  let index = 0;
  return {
    connectTcp: (options) => {
      connects.push({ hostname: options.hostname, port: options.port });
      const socket = sockets[index++];
      if (!socket) return Promise.reject(new Error("no scripted socket left"));
      return Promise.resolve(socket);
    },
    startTls: (conn, options) => {
      tlsCalls.push({ hostname: options.hostname, alpnProtocols: options.alpnProtocols });
      return Promise.resolve(conn);
    },
  };
}

function pinnedRequest(
  overrides: Partial<Parameters<typeof fetchWithPinnedDestination>[0]> = {},
): Parameters<typeof fetchWithPinnedDestination>[0] {
  return {
    url: new URL("https://cdn.example.com/clip.mp4"),
    resolvedIps: ["93.184.216.34"],
    method: "GET",
    signal: new AbortController().signal,
    fetcher: () => Promise.reject(new Error("the injected fetcher must not run")),
    useDefaultFetch: true,
    ...overrides,
  };
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes.slice().buffer as ArrayBuffer]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const loopbackNetGranted = (() => {
  try {
    return Deno.permissions.querySync({ name: "net", host: "127.0.0.1" }).state === "granted";
  } catch {
    return false;
  }
})();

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

Deno.test("resolvePublicMediaUrl pins IP-literal destinations to themselves", async () => {
  const literal = await resolvePublicMediaUrl("https://93.184.216.34/clip.mp4", { resolveDns: publicDns });
  assertEquals(literal.resolvedIps, ["93.184.216.34"]);

  const v6 = await resolvePublicMediaUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/clip.mp4", {
    resolveDns: publicDns,
  });
  assertEquals(v6.resolvedIps, ["2606:2800:220:1:248:1893:25c8:1946"]);

  // Only an explicit `resolveDns: null` opts a pure static test out of pinning.
  const staticOnly = await resolvePublicMediaUrl("https://93.184.216.34/clip.mp4", { resolveDns: null });
  assertEquals(staticOnly.resolvedIps, []);
});

Deno.test("fetchWithPinnedDestination fails closed when no pinned IP is available", async () => {
  const err = await assertRejects(
    () =>
      fetchWithPinnedDestination(pinnedRequest({
        resolvedIps: [],
        fetcher: () => {
          throw new Error("an unpinned fetch must never run");
        },
      })),
    MediaUrlSecurityError,
  );
  assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
});

Deno.test("pinned transport dials the validated IP, verifies TLS against the original hostname, and writes origin-form HTTP/1.1", async () => {
  const socket = new MockSocket([
    enc("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 4\r\n\r\nabcd"),
  ]);
  const connects: Array<{ hostname: string; port: number }> = [];
  const tlsCalls: Array<{ hostname: string; alpnProtocols?: string[] }> = [];
  const dialer = recordingDialer([socket], connects, tlsCalls);

  const { response, client } = await fetchWithPinnedDestination(pinnedRequest({
    url: new URL("https://cdn.example.com/clip.mp4?sig=1"),
    dialer,
  }));

  assertEquals(response.status, 200);
  assertEquals(response.headers.get("content-type"), "video/mp4");
  assertEquals(connects, [{ hostname: "93.184.216.34", port: 443 }]);
  // The certificate is verified against the ORIGINAL destination hostname, never the IP.
  assertEquals(tlsCalls, [{ hostname: "cdn.example.com", alpnProtocols: ["http/1.1"] }]);

  const wire = requestOf(socket);
  assertEquals(wire.startsWith("GET /clip.mp4?sig=1 HTTP/1.1\r\n"), true, wire);
  assertEquals(wire.includes("Host: cdn.example.com\r\n"), true, wire);
  assertEquals(wire.includes("Accept-Encoding: identity\r\n"), true, wire);
  assertEquals(wire.includes("Connection: close\r\n"), true, wire);
  assertEquals(wire.endsWith("\r\n\r\n"), true, wire);

  assertEquals(decoder.decode(await response.arrayBuffer()), "abcd");
  client?.close();
  assertEquals(socket.closed, true);
});

Deno.test("pinned transport skips 1xx interim responses and decodes chunked bodies across read boundaries", async () => {
  const socket = new MockSocket([
    enc("HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"),
    enc("5\r\nhel"),
    enc("lo\r\n6\r\n worl"),
    enc("d\r\n0\r\n\r\n"),
  ]);
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([socket], [], []),
  }));

  assertEquals(response.status, 200);
  assertEquals(decoder.decode(await response.arrayBuffer()), "hello world");
  assertEquals(socket.closed, true);
});

Deno.test("pinned transport returns no body for HEAD, 204, and 304 and closes the socket", async () => {
  const cases: Array<{ method: "HEAD" | "GET"; head: string }> = [
    { method: "HEAD", head: "HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n" },
    { method: "GET", head: "HTTP/1.1 204 No Content\r\n\r\n" },
    { method: "GET", head: "HTTP/1.1 304 Not Modified\r\n\r\n" },
  ];

  for (const testCase of cases) {
    const socket = new MockSocket([enc(testCase.head)]);
    const { response } = await fetchWithPinnedDestination(pinnedRequest({
      method: testCase.method,
      dialer: recordingDialer([socket], [], []),
    }));
    assertEquals(response.body, null, testCase.head);
    assertEquals(socket.closed, true, testCase.head);
  }
});

Deno.test("pinned transport errors the body on premature EOF and rejects conflicting framing", async () => {
  const truncated = new MockSocket([enc("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabcd")]);
  const truncatedResult = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([truncated], [], []),
  }));
  await assertRejects(() => truncatedResult.response.arrayBuffer(), MediaUrlSecurityError);
  assertEquals(truncated.closed, true);

  const truncatedChunked = new MockSocket([
    enc("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"),
  ]);
  const chunkedResult = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([truncatedChunked], [], []),
  }));
  await assertRejects(() => chunkedResult.response.arrayBuffer(), MediaUrlSecurityError);

  for (const head of [
    "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Length: 5\r\n\r\nabcd",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\nabcd",
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n",
    "not-an-http-response\r\n\r\n",
  ]) {
    const bad = new MockSocket([enc(head)]);
    const err = await assertRejects(
      () =>
        fetchWithPinnedDestination(pinnedRequest({
          dialer: recordingDialer([bad], [], []),
        })),
      MediaUrlSecurityError,
      undefined,
      head,
    );
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED, head);
  }
});

Deno.test("pinned HTTP framing accepts SP and HTAB around Content-Length", async () => {
  const socket = new MockSocket([enc("HTTP/1.1 200 OK\r\nContent-Length:\t 4 \t\r\n\r\nbody")]);
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([socket], [], []),
  }));
  assertEquals(await response.text(), "body");
  assertEquals(socket.closed, true);
});

for (const [header, value, body] of [
  ["Content-Length", "4", "body"],
  ["Transfer-Encoding", "chunked", "4\r\nbody\r\n0\r\n\r\n"],
]) {
  Deno.test(`pinned HTTP framing rejects non-OWS around ${header}`, async () => {
    const socket = new MockSocket([concatBytes([
      enc(`HTTP/1.1 200 OK\r\n${header}: `),
      Uint8Array.of(0xa0),
      enc(`${value}\r\n\r\n${body}`),
    ])]);
    const err = await assertRejects(async () => {
      const { response } = await fetchWithPinnedDestination(pinnedRequest({
        dialer: recordingDialer([socket], [], []),
      }));
      await response.arrayBuffer();
    }, MediaUrlSecurityError);
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
    assertEquals(socket.closed, true);
  });
}

Deno.test("pinned HTTP framing rejects non-OWS in a chunk size", async () => {
  const socket = new MockSocket([concatBytes([
    enc("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4"),
    Uint8Array.of(0xa0),
    enc("\r\nbody\r\n0\r\n\r\n"),
  ])]);
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([socket], [], []),
  }));
  const err = await assertRejects(() => response.arrayBuffer(), MediaUrlSecurityError);
  assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
  assertEquals(socket.closed, true);
});

Deno.test("pinned HEAD enforces the byte cap on repeated identical Content-Length", async () => {
  const socket = new MockSocket([enc(
    "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 101\r\nContent-Length: 101\r\n\r\n",
  )]);
  const connects: Array<{ hostname: string; port: number }> = [];
  const err = await assertRejects(() => probeMediaUrl("https://cdn.example.com/clip.mp4", {
    resolveDns: publicDns,
    dialer: recordingDialer([socket], connects, []),
    maxBytes: 100,
  }), MediaUrlSecurityError);
  assertEquals(err.code, MEDIA_URL_TOO_LARGE);
  assertEquals(connects.length, 1);
  assertEquals(requestOf(socket).startsWith("HEAD /clip.mp4 HTTP/1.1\r\n"), true);
  assertEquals(socket.closed, true);
});

Deno.test("pinned transport rejects a response header block over 64 KiB", async () => {
  const padding = "x".repeat(70 * 1024);
  const socket = new MockSocket([
    enc(`HTTP/1.1 200 OK\r\nX-Pad: ${padding}\r\nContent-Length: 0\r\n\r\n`),
  ]);
  const err = await assertRejects(
    () => fetchWithPinnedDestination(pinnedRequest({ dialer: recordingDialer([socket], [], []) })),
    MediaUrlSecurityError,
  );
  assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
});

Deno.test("pinned transport decompresses gzip when the origin ignores Accept-Encoding: identity", async () => {
  const plain = enc("hello gzip world");
  const compressed = await gzipBytes(plain);
  const socket = new MockSocket([
    concatBytes([
      enc(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${compressed.byteLength}\r\n\r\n`),
      compressed,
    ]),
  ]);
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([socket], [], []),
  }));

  assertEquals(response.headers.get("content-encoding"), null);
  assertEquals(response.headers.get("content-length"), null);
  assertEquals(decoder.decode(await response.arrayBuffer()), "hello gzip world");
});

Deno.test("pinned transport falls back to the next validated IP when a dial fails", async () => {
  const refusing: PinnedSocket = {
    read: () => Promise.resolve(null),
    write: () => Promise.reject(new Error("ECONNREFUSED")),
    close() {},
  };
  const good = new MockSocket([enc("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")]);
  const connects: Array<{ hostname: string; port: number }> = [];
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    resolvedIps: ["93.184.216.34", "198.51.101.7"],
    dialer: recordingDialer([refusing, good], connects, []),
  }));

  assertEquals(connects.map((entry) => entry.hostname), ["93.184.216.34", "198.51.101.7"]);
  assertEquals(decoder.decode(await response.arrayBuffer()), "ok");
});

Deno.test("probeMediaUrl re-validates and re-pins every redirect hop", async () => {
  const first = new MockSocket([
    enc("HTTP/1.1 302 Found\r\nLocation: https://cdn.example.com/clip.mp4\r\nContent-Length: 0\r\n\r\n"),
  ]);
  const second = new MockSocket([
    enc("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 0\r\n\r\n"),
  ]);
  const connects: Array<{ hostname: string; port: number }> = [];
  const tlsCalls: Array<{ hostname: string; alpnProtocols?: string[] }> = [];
  const dialer = recordingDialer([first, second], connects, tlsCalls);
  const resolver: DnsResolver = (host, recordType) =>
    host === "short.example.com"
      ? Promise.resolve(recordType === "A" ? ["93.184.216.34"] : [])
      : Promise.resolve(recordType === "A" ? ["198.51.101.7"] : []);

  const result = await probeMediaUrl("https://short.example.com/start", { resolveDns: resolver, dialer });

  assertEquals(result, {
    ok: true,
    contentType: "video/mp4",
    finalUrl: "https://cdn.example.com/clip.mp4",
  });
  assertEquals(connects, [
    { hostname: "93.184.216.34", port: 443 },
    { hostname: "198.51.101.7", port: 443 },
  ]);
  assertEquals(tlsCalls.map((entry) => entry.hostname), ["short.example.com", "cdn.example.com"]);
});

Deno.test("aborting a pinned request closes the socket while it is still reading", async () => {
  const socket = new StalledSocket();
  const controller = new AbortController();
  const pending = fetchWithPinnedDestination(pinnedRequest({
    signal: controller.signal,
    dialer: recordingDialer([socket], [], []),
  }));
  await Promise.race([
    socket.readEntered.promise,
    pending.then(() => { throw new Error("request completed before entering socket.read"); }),
  ]);
  controller.abort(new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out"));

  const err = await assertRejects(() => pending, MediaUrlSecurityError);
  assertEquals(err.code, MEDIA_URL_TIMEOUT);
  assertEquals(socket.closed, true);
});

Deno.test({
  name: "pinned transport completes a real loopback HTTP exchange over the default dialer",
  ignore: !loopbackNetGranted,
  async fn() {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = (listener.addr as Deno.NetAddr).port;
    const served = (async () => {
      const conn = await listener.accept();
      const buffer = new Uint8Array(4096);
      const read = await conn.read(buffer);
      const request = decoder.decode(buffer.subarray(0, read ?? 0));
      await conn.write(enc("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 5\r\n\r\nhello"));
      conn.close();
      return request;
    })();

    try {
      const { response } = await fetchWithPinnedDestination(pinnedRequest({
        url: new URL(`http://127.0.0.1:${port}/clip.mp4`),
        resolvedIps: ["127.0.0.1"],
      }));
      assertEquals(response.status, 200);
      assertEquals(decoder.decode(await response.arrayBuffer()), "hello");
      const request = await served;
      assertEquals(request.startsWith("GET /clip.mp4 HTTP/1.1\r\n"), true, request);
      assertEquals(request.includes(`Host: 127.0.0.1:${port}\r\n`), true, request);
    } finally {
      listener.close();
    }
  },
});

Deno.test({
  name: "pinned transport verifies the real TLS certificate against the destination hostname",
  ignore: !loopbackNetGranted,
  async fn() {
    const fixtures = await getLoopbackTlsFixtures();
    const listener = Deno.listenTls({
      hostname: "127.0.0.1",
      port: 0,
      cert: fixtures.goodCert,
      key: fixtures.goodKey,
      alpnProtocols: ["http/1.1"],
    });
    const port = (listener.addr as Deno.NetAddr).port;
    const served = (async () => {
      try {
        const conn = await listener.accept();
        try {
          const buffer = new Uint8Array(4096);
          await conn.read(buffer);
          await conn.write(enc("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\ntls"));
        } finally {
          try {
            conn.close();
          } catch {
            // Already closed.
          }
        }
      } catch {
        // A rejected handshake is an expected outcome for the wrong-SAN case.
      }
    })();

    // Trust only the generated ephemeral Root CA, and verify against `localhost`
    // (covered by the good certificate's DNS SAN).
    const dialer: PinnedDialer = {
      connectTcp: (options) => Deno.connect(options) as unknown as Promise<PinnedSocket>,
      startTls: (conn, options) =>
        Deno.startTls(conn as unknown as Deno.TcpConn, {
          hostname: options.hostname,
          alpnProtocols: options.alpnProtocols,
          caCerts: [fixtures.caCert],
        }) as unknown as Promise<PinnedSocket>,
    };

    try {
      const { response } = await fetchWithPinnedDestination(pinnedRequest({
        url: new URL(`https://localhost:${port}/clip.mp4`),
        resolvedIps: ["127.0.0.1"],
        dialer,
      }));
      assertEquals(response.status, 200);
      assertEquals(decoder.decode(await response.arrayBuffer()), "tls");
    } finally {
      await served;
      listener.close();
    }
  },
});

Deno.test({
  name: "pinned transport rejects a real TLS certificate whose SAN does not cover the destination",
  ignore: !loopbackNetGranted,
  async fn() {
    const fixtures = await getLoopbackTlsFixtures();
    const listener = Deno.listenTls({
      hostname: "127.0.0.1",
      port: 0,
      cert: fixtures.wrongCert,
      key: fixtures.wrongKey,
      alpnProtocols: ["http/1.1"],
    });
    const port = (listener.addr as Deno.NetAddr).port;
    const served = (async () => {
      try {
        const conn = await listener.accept();
        try {
          const buffer = new Uint8Array(4096);
          await conn.read(buffer);
        } finally {
          try {
            conn.close();
          } catch {
            // Already closed.
          }
        }
      } catch {
        // The client aborts the handshake; the accept/read simply fails.
      }
    })();

    const dialer: PinnedDialer = {
      connectTcp: (options) => Deno.connect(options) as unknown as Promise<PinnedSocket>,
      startTls: (conn, options) =>
        Deno.startTls(conn as unknown as Deno.TcpConn, {
          hostname: options.hostname,
          alpnProtocols: options.alpnProtocols,
          caCerts: [fixtures.caCert],
        }) as unknown as Promise<PinnedSocket>,
    };

    try {
      const err = await assertRejects(
        () =>
          fetchWithPinnedDestination(pinnedRequest({
            url: new URL(`https://localhost:${port}/clip.mp4`),
            resolvedIps: ["127.0.0.1"],
            dialer,
          })),
        Error,
      );
      assertEquals(
        /certificate not valid for name|wrong\.example\.test|NotValidForName/i.test(err.message),
        true,
        err.message,
      );
    } finally {
      await served;
      listener.close();
    }
  },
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

Deno.test("pinned transport aborts stalled connectTcp and startTls immediately, stops trying next IP, and closes late sockets", async () => {
  // 1. Timeout during connectTcp
  const lateTcpSocket = new MockSocket([]);
  const connectsTcp: string[] = [];
  let tlsCalledOnConnectTimeout = false;
  let pendingTcpResolveTimer: Promise<void> | null = null;
  const multiIpDns: DnsResolver = (_host, rt) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34", "198.51.101.7"] : []);

  const tcpDialer: PinnedDialer = {
    connectTcp: ({ hostname }) => {
      connectsTcp.push(hostname);
      return new Promise<PinnedSocket>((resolve) => {
        pendingTcpResolveTimer = new Promise((done) => {
          setTimeout(() => {
            resolve(lateTcpSocket);
            done();
          }, 220);
        });
      });
    },
    startTls: (conn) => {
      tlsCalledOnConnectTimeout = true;
      return Promise.resolve(conn);
    },
  };

  const startedTcp = Date.now();
  const tcpErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/clip.mp4", {
        timeoutMs: 35,
        resolveDns: multiIpDns,
        dialer: tcpDialer,
      }),
    MediaUrlSecurityError,
  );
  const elapsedTcp = Date.now() - startedTcp;
  assertEquals(tcpErr.code, MEDIA_URL_TIMEOUT);
  assertEquals(elapsedTcp < 150, true, `connectTcp abort took too long: ${elapsedTcp}ms`);
  assertEquals(tlsCalledOnConnectTimeout, false);
  assertEquals(connectsTcp, ["93.184.216.34"]);
  await pendingTcpResolveTimer;
  await Promise.resolve();
  assertEquals(lateTcpSocket.closed, true);

  // 2. Timeout during startTls closes the already-connected TCP socket AND any late TLS socket
  const tcpSocket = new MockSocket([]);
  const lateTlsSocket = new MockSocket([]);
  const connectsTls: string[] = [];
  let pendingTlsResolveTimer: Promise<void> | null = null;
  const tlsDialer: PinnedDialer = {
    connectTcp: ({ hostname }) => {
      connectsTls.push(hostname);
      return Promise.resolve(tcpSocket);
    },
    startTls: () =>
      new Promise<PinnedSocket>((resolve) => {
        pendingTlsResolveTimer = new Promise((done) => {
          setTimeout(() => {
            resolve(lateTlsSocket);
            done();
          }, 220);
        });
      }),
  };

  const startedTls = Date.now();
  const tlsErr = await assertRejects(
    () =>
      probeMediaUrl("https://cdn.example.com/clip.mp4", {
        timeoutMs: 35,
        resolveDns: multiIpDns,
        dialer: tlsDialer,
      }),
    MediaUrlSecurityError,
  );
  const elapsedTls = Date.now() - startedTls;
  assertEquals(tlsErr.code, MEDIA_URL_TIMEOUT);
  assertEquals(elapsedTls < 150, true, `startTls abort took too long: ${elapsedTls}ms`);
  assertEquals(tcpSocket.closed, true);
  assertEquals(connectsTls, ["93.184.216.34"]);
  await pendingTlsResolveTimer;
  await Promise.resolve();
  assertEquals(lateTlsSocket.closed, true);
});

Deno.test("pinned transport decodes ISO-8859-1 obs-text and UTF-8 headers as ByteString and rejects malformed header tokens", async () => {
  const wireBytes = concatBytes([
    enc("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Disposition: inline; filename=\""),
    enc("صورة.png"),
    enc("\"\r\nX-Raw-Obs: caf"),
    new Uint8Array([0xe9, 0x80]),
    enc("\r\nX-Nbsp: "),
    new Uint8Array([0xa0]),
    enc("val"),
    new Uint8Array([0xa0]),
    enc("\r\nContent-Length: 4\r\n\r\nbody"),
  ]);
  const socket = new MockSocket([wireBytes]);
  const { response } = await fetchWithPinnedDestination(pinnedRequest({
    dialer: recordingDialer([socket], [], []),
  }));
  assertEquals(response.status, 200);
  assertEquals(response.headers.get("x-raw-obs"), "caf\u00e9\u0080");
  assertEquals(response.headers.get("x-nbsp"), "\u00a0val\u00a0");
  assertEquals(decoder.decode(await response.arrayBuffer()), "body");

  for (
    const badHead of [
      enc("HTTP/1.1 200 OK\r\nBad Name: x\r\nContent-Length: 0\r\n\r\n"),
      enc("HTTP/1.1 200 OK\r\nName : x\r\nContent-Length: 0\r\n\r\n"),
      concatBytes([enc("HTTP/1.1 200 OK\r\nX-Null: a"), new Uint8Array([0x00]), enc("b\r\n\r\n")]),
    ]
  ) {
    const badSocket = new MockSocket([badHead]);
    const err = await assertRejects(
      () => fetchWithPinnedDestination(pinnedRequest({ dialer: recordingDialer([badSocket], [], []) })),
      MediaUrlSecurityError,
    );
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED);
  }
});
