import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseVersionManifest } from "@/lib/appVersion";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_MIN_INTERVAL_MS,
  checkForAppUpdate,
  installVersionUpdateChecker,
} from "@/lib/versionCheck";

const VISIBILITY_EVENT = new Event("visibilitychange");

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe("parseVersionManifest", () => {
  it("accepts a plain manifest object with a version", () => {
    expect(parseVersionManifest({ version: "abc12345-1766000000000", commit: "abc12345", builtAt: "2026-12-20T00:00:00.000Z" })).toEqual({
      version: "abc12345-1766000000000",
      commit: "abc12345",
      builtAt: "2026-12-20T00:00:00.000Z",
    });
    expect(parseVersionManifest({ version: "dev" })).toEqual({ version: "dev", commit: null, builtAt: null });
  });

  it.each([
    ["null", null],
    ["a string", "<!DOCTYPE html><html><body>stale</body></html>"],
    ["a number", 42],
    ["an array", ["version"]],
    ["an object with an empty version", { version: "" }],
    ["an object with a whitespace-only version", { version: "   " }],
    ["an object with a non-string version", { version: 7 }],
    ["an HTML document as the version", { version: "<!DOCTYPE html>" }],
  ])("rejects %s", (_name, payload) => {
    expect(parseVersionManifest(payload)).toBeNull();
  });
});

describe("checkForAppUpdate", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports current when the deployed version matches", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ version: "v1" })));
    const result = await checkForAppUpdate({ currentVersion: "v1" });
    expect(result).toEqual({ status: "current", remoteVersion: "v1" });
  });

  it("reports update-available when the deployed version differs", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ version: "v2" })));
    const result = await checkForAppUpdate({ currentVersion: "v1" });
    expect(result).toEqual({ status: "update-available", remoteVersion: "v2" });
  });

  it.each([
    ["a non-2xx response", async () => jsonResponse({ version: "v2" }, false, 404)],
    ["malformed JSON", async () => jsonResponse("<not json{>")],
    ["an HTML body", async () => jsonResponse("<!DOCTYPE html><html></html>")],
  ])("treats %s as unavailable without throwing", async (_name, responder) => {
    vi.stubGlobal("fetch", vi.fn(responder));
    const result = await checkForAppUpdate({ currentVersion: "v1" });
    expect(result).toEqual({ status: "unavailable", remoteVersion: null });
  });

  it("treats a network failure as unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("offline");
    }));
    const result = await checkForAppUpdate({ currentVersion: "v1" });
    expect(result).toEqual({ status: "unavailable", remoteVersion: null });
  });

  it("aborts a probe that exceeds the timeout", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await checkForAppUpdate({ currentVersion: "v1", timeoutMs: 20 });
    expect(result).toEqual({ status: "unavailable", remoteVersion: null });
    expect(fetchMock).toHaveBeenCalledWith(
      "/version.json",
      expect.objectContaining({ cache: "no-store", headers: { "cache-control": "no-cache" } }),
    );
  });

  it("aborts an in-flight probe when the external signal fires", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const external = new AbortController();
    const probe = checkForAppUpdate({ currentVersion: "v1", timeoutMs: 5_000, signal: external.signal });
    external.abort();
    const result = await probe;
    expect(result).toEqual({ status: "unavailable", remoteVersion: null });
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });
});

describe("installVersionUpdateChecker", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(async () => jsonResponse({ version: "v1" }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function settle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
  }

  function dispatchVisibility(): void {
    document.dispatchEvent(VISIBILITY_EVENT);
  }

  it("is inert by default in a non-production build", async () => {
    // vitest runs with import.meta.env.PROD === false, so the default install
    // must not probe even when the tab becomes visible.
    const checker = installVersionUpdateChecker({ currentVersion: "v1" });
    dispatchVisibility();
    await settle();
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 2);
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();
    checker.dispose();
  });

  it("skips probing entirely for dev and test builds", async () => {
    for (const version of ["dev", "test", ""]) {
      const checker = installVersionUpdateChecker({ enabled: true, currentVersion: version });
      dispatchVisibility();
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
      checker.dispose();
    }
  });

  it("makes no fetch at boot and probes on visibility and interval when visible and online", async () => {
    const checker = installVersionUpdateChecker({ enabled: true, currentVersion: "v1" });
    expect(fetchMock).not.toHaveBeenCalled();

    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    checker.dispose();
  });

  it("throttles repeated visibility events to one probe per cooldown window", async () => {
    const checker = installVersionUpdateChecker({ enabled: true, currentVersion: "v1" });

    dispatchVisibility();
    await settle();
    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_MIN_INTERVAL_MS + 1);
    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    checker.dispose();
  });

  it("does not start a second probe while one is in flight", async () => {
    // The throttle is disabled (minCheckIntervalMs: 0) so the second
    // visibility event is only held back by the in-flight guard — the old
    // version ran both dispatches inside the 5-minute throttle and never
    // exercised `inFlight` at all.
    let releaseFirstFetch: ((response: Response) => void) | null = null;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          releaseFirstFetch = resolve;
        }),
    );
    const checker = installVersionUpdateChecker({
      enabled: true,
      currentVersion: "v1",
      minCheckIntervalMs: 0,
    });

    dispatchVisibility();
    await settle();
    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFirstFetch!(jsonResponse({ version: "v1" }));
    await settle();

    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    checker.dispose();
  });

  it("prompts once for a newer build and disposes itself", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ version: "v2" }));
    const onUpdateAvailable = vi.fn();
    const checker = installVersionUpdateChecker({ enabled: true, currentVersion: "v1", onUpdateAvailable });

    dispatchVisibility();
    await vi.waitFor(() => expect(onUpdateAvailable).toHaveBeenCalledTimes(1));
    expect(onUpdateAvailable).toHaveBeenCalledWith("v2");

    // Disposed: later events and intervals probe nothing further.
    dispatchVisibility();
    await settle();
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 3);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    checker.dispose();
  });

  it("skips interval probes while offline", async () => {
    const navigatorState = { onLine: false };
    const checker = installVersionUpdateChecker({
      enabled: true,
      currentVersion: "v1",
      navigator: navigatorState,
    });

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(fetchMock).not.toHaveBeenCalled();

    navigatorState.onLine = true;
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    checker.dispose();
  });

  it("skips visibility probes while offline and probes immediately once back online", async () => {
    const navigatorState = { onLine: false };
    const checker = installVersionUpdateChecker({
      enabled: true,
      currentVersion: "v1",
      navigator: navigatorState,
    });

    // Offline: the visibility probe is skipped without burning the 5-minute
    // cooldown, so going back online must not wait for it.
    dispatchVisibility();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    navigatorState.onLine = true;
    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    checker.dispose();
  });

  it("removes listeners, clears the interval and aborts in-flight probes on dispose", async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}) as unknown as Response);
    const checker = installVersionUpdateChecker({ enabled: true, currentVersion: "v1" });

    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const inFlightSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    expect(inFlightSignal.aborted).toBe(false);

    checker.dispose();
    expect(inFlightSignal.aborted).toBe(true);

    dispatchVisibility();
    await settle();
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 5);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stays installed after an unavailable probe", async () => {
    fetchMock.mockResolvedValue(jsonResponse("<!DOCTYPE html>", true));
    const onUpdateAvailable = vi.fn();
    const checker = installVersionUpdateChecker({ enabled: true, currentVersion: "v1", onUpdateAvailable });

    dispatchVisibility();
    await settle();
    expect(onUpdateAvailable).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_MIN_INTERVAL_MS + 1);
    dispatchVisibility();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onUpdateAvailable).not.toHaveBeenCalled();

    checker.dispose();
  });
});
