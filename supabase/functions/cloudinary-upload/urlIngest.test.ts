import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { openExternalFetch, prefixedStream, readCappedBytes, readPrefix, safeFetchExternal, streamedSourceLength, STREAM_INGEST_MAX_BYTES, streamFailureMessage, streamIngestCap, streamProviders } from "./urlIngest.ts";
import { type DnsResolver, MEDIA_URL_NOT_ALLOWED, MEDIA_URL_TIMEOUT, MediaUrlSecurityError, type PinnedDialer, type PinnedSocket } from "../_shared/mediaUrlSecurity.ts";

const MB = 1024 * 1024;

/** Replays a fixed response script and records the request bytes. */
class ScriptedSocket implements PinnedSocket {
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

function chunked(...chunks: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  return [...new Uint8Array(await new Response(stream).arrayBuffer())];
}

Deno.test("only a declared length over 10 MB is streamed", () => {
  assertEquals(streamedSourceLength(String(10 * MB)), null);
  assertEquals(streamedSourceLength(String(10 * MB + 1)), 10 * MB + 1);
  assertEquals(streamedSourceLength(null), null);
  assertEquals(streamedSourceLength("abc"), null);
});

Deno.test("the streamed cap is the admin's limit, held under Cloudflare's", () => {
  assertEquals(streamIngestCap("video", { image_max_mb: 20, video_max_mb: 50 }), 50 * MB);
  assertEquals(streamIngestCap("video", { image_max_mb: 20, video_max_mb: 500 }), STREAM_INGEST_MAX_BYTES);
  assertEquals(streamIngestCap("image", { image_max_mb: 20, video_max_mb: 500 }), 20 * MB);
  assertEquals(streamIngestCap("document", { image_max_mb: 20, video_max_mb: 500 }), null);
});

Deno.test("the prefix and the rest add back up to the whole body", async () => {
  const reader = chunked([1, 2], [3, 4, 5], [6]).getReader();
  const prefix = await readPrefix(reader, 3);
  assertEquals([...prefix], [1, 2, 3, 4, 5]);
  assertEquals(await collect(prefixedStream(prefix, reader)), [1, 2, 3, 4, 5, 6]);
});

Deno.test("a body shorter than the prefix is read whole", async () => {
  const reader = chunked([9, 8]).getReader();
  const prefix = await readPrefix(reader, 4096);
  assertEquals([...prefix], [9, 8]);
  assertEquals(await collect(prefixedStream(prefix, reader)), [9, 8]);
});

Deno.test("a streamed upload uses Openinary alone, so a failed stream is never retried through Cloudinary", () => {
  assertEquals(streamProviders({ attempted: ["cloudinary", "openinary"], required: ["cloudinary", "openinary"] }), {
    attempted: ["openinary"],
    required: ["openinary"],
  });
  assertEquals(streamProviders({ attempted: ["openinary", "cloudinary"], required: [] }), { attempted: ["openinary"], required: [] });
  // Cloudinary alone leaves nothing to stream to: the caller answers 503 rather than importing the URL.
  assertEquals(streamProviders({ attempted: ["cloudinary"], required: ["cloudinary"] }), { attempted: [], required: [] });
});

Deno.test("the failure message says the stream failed and why", () => {
  assertEquals(
    streamFailureMessage(["openinary: Source sent 5 of the 20 bytes it declared"]),
    "The file could not be streamed to storage (openinary: Source sent 5 of the 20 bytes it declared)",
  );
  assertEquals(streamFailureMessage([]), "The file could not be streamed to storage (unknown error)");
});

Deno.test("safeFetchExternal blocks hex IPv4-mapped, NAT64, 6to4, Teredo, and unsafe redirects before connecting", async () => {
  const publicDns: DnsResolver = (_host, rt) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);
  const unsafeUrls = [
    "http://[::ffff:7f00:1]/clip.mp4",
    "https://[64:ff9b::127.0.0.1]/clip.mp4",
    "https://[64:ff9b:1::1]/clip.mp4",
    "https://[2002:7f00:0001::1]/clip.mp4",
    "https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/clip.mp4",
  ];

  for (const url of unsafeUrls) {
    const requested: string[] = [];
    const err = await assertRejects(
      () =>
        safeFetchExternal(url, {
          resolveDns: publicDns,
          fetcher: (input) => {
            requested.push(String(input));
            return Promise.resolve(new Response(null, { status: 200 }));
          },
        }),
      MediaUrlSecurityError,
      undefined,
      url,
    );
    assertEquals(err.code, MEDIA_URL_NOT_ALLOWED, url);
    assertEquals(requested, [], `Must not fetch ${url}`);

    const redirectRequested: string[] = [];
    const redirectErr = await assertRejects(
      () =>
        safeFetchExternal("https://public.example.com/start.mp4", {
          resolveDns: publicDns,
          fetcher: (input) => {
            redirectRequested.push(String(input));
            return Promise.resolve(new Response(null, { status: 302, headers: { location: url } }));
          },
        }),
      MediaUrlSecurityError,
      undefined,
      `redirect -> ${url}`,
    );
    assertEquals(redirectErr.code, MEDIA_URL_NOT_ALLOWED, `redirect -> ${url}`);
    assertEquals(redirectRequested, ["https://public.example.com/start.mp4"], `Must not follow redirect to ${url}`);
  }

  const okCalls: string[] = [];
  const res = await safeFetchExternal("https://public.example.com/redirect", {
    resolveDns: publicDns,
    fetcher: (input, init) => {
      okCalls.push(`${init?.method}:${String(input)}`);
      if (String(input) === "https://public.example.com/redirect") {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://cdn.example.com/final" } }));
      }
      return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "video/mp4" } }));
    },
  });
  assertEquals(res.status, 200);
  await res.body?.cancel();
  assertEquals(okCalls, [
    "GET:https://public.example.com/redirect",
    "GET:https://cdn.example.com/final",
  ]);
});

Deno.test("openExternalFetch keeps deadline active across readCappedBytes and readPrefix when body stalls after 200 headers", async () => {
  const publicDns: DnsResolver = (_host, rt) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);

  for (const mode of ["capped", "prefix"] as const) {
    let bodyCanceled = false;
    let signalAborted = false;
    const stallingStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        bodyCanceled = true;
      },
    });

    const session = await openExternalFetch("https://public.example.com/stalled.mp4", {
      timeoutMs: 30,
      resolveDns: publicDns,
      fetcher: (_input, init) => {
        init?.signal?.addEventListener("abort", () => {
          signalAborted = true;
        });
        return Promise.resolve(
          new Response(stallingStream, { status: 200, headers: { "content-type": "video/mp4" } }),
        );
      },
    });

    try {
      const err = await assertRejects(
        () =>
          mode === "capped"
            ? readCappedBytes(session.response, 1024 * 1024, session)
            : readPrefix(session.response.body!.getReader(), 4096, session),
        MediaUrlSecurityError,
      );
      assertEquals(err.code, MEDIA_URL_TIMEOUT, mode);
      assertEquals(bodyCanceled, true, mode);
      assertEquals(signalAborted, true, mode);
    } finally {
      session.dispose();
    }
  }
});

Deno.test("readPrefix and readCappedBytes never leave an unhandled rejection when deadline has already expired or signal is aborted", async () => {
  let readCalled = 0;
  let canceled = false;
  const rejectingReader = {
    read() {
      readCalled++;
      return Promise.reject(new Error("boom after abort"));
    },
    cancel() {
      canceled = true;
      return Promise.resolve();
    },
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;

  const controller = new AbortController();
  controller.abort();

  const prefixErr = await assertRejects(
    () => readPrefix(rejectingReader, 4096, { deadline: Date.now() - 10, signal: controller.signal }),
    MediaUrlSecurityError,
  );
  assertEquals(prefixErr.code, MEDIA_URL_TIMEOUT);
  assertEquals(readCalled, 0);
  assertEquals(canceled, true);

  let arrayBufferCalled = 0;
  const fakeResponse = {
    body: null,
    arrayBuffer() {
      arrayBufferCalled++;
      return Promise.reject(new Error("boom arrayBuffer"));
    },
  } as unknown as Response;

  const capErr = await assertRejects(
    () => readCappedBytes(fakeResponse, 1024, { deadline: Date.now() - 10 }),
    MediaUrlSecurityError,
  );
  assertEquals(capErr.code, MEDIA_URL_TIMEOUT);
  assertEquals(arrayBufferCalled, 0);
});

Deno.test("openExternalFetch pins validated IPs on each hop, rejects malformed redirects with coded error, and does not hang on stalled stream cancel", async () => {
  const publicDns: DnsResolver = (_host, rt) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);

  // 1. Malformed redirect Location throws MediaUrlSecurityError without echoing raw header
  const malformedErr = await assertRejects(
    () =>
      openExternalFetch("https://public.example.com/start", {
        resolveDns: publicDns,
        fetcher: () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "http://[::bad-redirect-token" } }),
          ),
      }),
    MediaUrlSecurityError,
  );
  assertEquals(malformedErr.code, MEDIA_URL_NOT_ALLOWED);
  assertEquals(malformedErr.message.includes("bad-redirect-token"), false);

  // 2. Every hop is dialled straight at its validated IP, and the socket is closed on
  //    redirect and on dispose.
  const pins: Array<{ hostname: string; port: number }> = [];
  const tlsHosts: string[] = [];
  const encoder = new TextEncoder();
  const hop1 = new ScriptedSocket([
    encoder.encode("HTTP/1.1 302 Found\r\nLocation: https://cdn.example.com:8443/hop2\r\nContent-Length: 0\r\n\r\n"),
  ]);
  const hop2 = new ScriptedSocket([
    encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n\x01\x02\x03"),
  ]);
  const scripted = [hop1, hop2];
  let dialIndex = 0;
  const dialer: PinnedDialer = {
    connectTcp: (options) => {
      pins.push({ hostname: options.hostname, port: options.port });
      const socket = scripted[dialIndex++];
      if (!socket) return Promise.reject(new Error("no scripted socket left"));
      return Promise.resolve(socket);
    },
    startTls: (conn, options) => {
      tlsHosts.push(options.hostname);
      return Promise.resolve(conn);
    },
  };
  const session = await openExternalFetch("https://public.example.com/hop1", {
    resolveDns: publicDns,
    dialer,
  });
  await session.response.body?.cancel();
  session.dispose();
  assertEquals(pins, [
    { hostname: "93.184.216.34", port: 443 },
    { hostname: "93.184.216.34", port: 8443 },
  ]);
  assertEquals(tlsHosts, ["public.example.com", "cdn.example.com"]);
  assertEquals(hop1.closed, true);
  assertEquals(hop2.closed, true);

  // 3. A stream whose cancel() never settles never blocks timeout or byte-cap errors
  let aborted = false;
  const hangingCancelStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(64));
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  const capRes = new Response(hangingCancelStream, { status: 200 });
  await assertRejects(
    () =>
      readCappedBytes(capRes, 32, {
        deadline: Date.now() + 5000,
        abort: () => {
          aborted = true;
        },
      }),
    Error,
    "byte limit",
  );
  assertEquals(aborted, true);

  const stalledHangingStream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  await assertRejects(
    () =>
      readPrefix(stalledHangingStream.getReader(), 4096, {
        deadline: Date.now() + 15,
      }),
    MediaUrlSecurityError,
  );
});

Deno.test("safeFetchExternal keeps the deadline active across response body consumption", async () => {
  const publicDns: DnsResolver = (_host, rt) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);
  let signalAborted = false;
  const stallingBody = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return Promise.resolve();
    },
  });

  const res = await safeFetchExternal("https://public.example.com/stalled-after-headers.mp4", {
    timeoutMs: 25,
    resolveDns: publicDns,
    fetcher: (_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        signalAborted = true;
      });
      return Promise.resolve(new Response(stallingBody, { status: 200 }));
    },
  });

  const err = await assertRejects(
    () => res.arrayBuffer(),
    MediaUrlSecurityError,
  );
  assertEquals(err.code, MEDIA_URL_TIMEOUT);
  assertEquals(signalAborted, true);
});
