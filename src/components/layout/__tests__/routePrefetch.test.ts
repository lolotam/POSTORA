import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the allowlist's chunks cheap; routePrefetch imports these exact modules.
vi.mock("@/pages/Dashboard", () => ({ default: () => null }));
vi.mock("@/pages/Calendar", () => ({ default: () => null }));
vi.mock("@/pages/ScheduledPosts", () => ({ default: () => null }));
vi.mock("@/pages/History", () => ({ default: () => null }));
vi.mock("@/pages/Analytics", () => ({ default: () => null }));

type PrefetchModule = typeof import("@/components/layout/routePrefetch");

function setConnection(connection: { effectiveType?: string; saveData?: boolean } | undefined) {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    writable: true,
    value: connection,
  });
}

function setOnLine(onLine: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    writable: true,
    value: onLine,
  });
}

describe("routePrefetch", () => {
  let prefetch: PrefetchModule;

  beforeEach(async () => {
    // The warmed-route set lives on the module, so every case starts from a fresh one.
    vi.resetModules();
    vi.restoreAllMocks();
    setOnLine(true);
    setConnection(undefined);
    prefetch = await import("@/components/layout/routePrefetch");
  });

  afterEach(() => {
    setOnLine(true);
  });

  it("exposes exactly the sidebar allowlist", () => {
    expect(Object.keys(prefetch.routeImportLoaders)).toEqual([
      "/dashboard",
      "/calendar",
      "/scheduled",
      "/history",
      "/analytics",
    ]);
  });

  it("warms an allowlisted route once and ignores every other path", async () => {
    const dashboard = vi.spyOn(prefetch.routeImportLoaders, "/dashboard");
    const calendar = vi.spyOn(prefetch.routeImportLoaders, "/calendar");

    prefetch.prefetchRoute("/dashboard");
    prefetch.prefetchRoute("/dashboard");
    prefetch.prefetchRoute("/profiles");
    prefetch.prefetchRoute("/analytics/instagram");
    prefetch.prefetchRoute("");

    expect(dashboard).toHaveBeenCalledTimes(1);
    expect(calendar).not.toHaveBeenCalled();
    // Await the import so it settles inside the test rather than after it.
    await vi.waitFor(() => expect(dashboard).toHaveResolved());
  });

  it("skips prefetching on data saver and on a slow connection", () => {
    const dashboard = vi.spyOn(prefetch.routeImportLoaders, "/dashboard");
    const calendar = vi.spyOn(prefetch.routeImportLoaders, "/calendar");
    const history = vi.spyOn(prefetch.routeImportLoaders, "/history");
    const scheduled = vi.spyOn(prefetch.routeImportLoaders, "/scheduled");

    setConnection({ saveData: true });
    prefetch.prefetchRoute("/dashboard");

    setConnection({ effectiveType: "slow-2g" });
    prefetch.prefetchRoute("/calendar");

    setConnection({ effectiveType: "2g" });
    prefetch.prefetchRoute("/history");

    setConnection({ effectiveType: "3g" });
    prefetch.prefetchRoute("/scheduled");

    expect(dashboard).not.toHaveBeenCalled();
    expect(calendar).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(scheduled).not.toHaveBeenCalled();
  });

  it("skips prefetching while offline, even on a fast or missing connection report", () => {
    const dashboard = vi.spyOn(prefetch.routeImportLoaders, "/dashboard");
    const calendar = vi.spyOn(prefetch.routeImportLoaders, "/calendar");

    // An offline dynamic import is doomed regardless of what the Network Information
    // API last reported, and in production it would trip vite:preloadError.
    setOnLine(false);
    setConnection({ effectiveType: "4g", saveData: false });
    prefetch.prefetchRoute("/dashboard");

    setConnection(undefined);
    prefetch.prefetchRoute("/calendar");

    expect(dashboard).not.toHaveBeenCalled();
    expect(calendar).not.toHaveBeenCalled();
  });

  it("prefetches on a fast connection and when the Network Information API is missing", () => {
    const dashboard = vi.spyOn(prefetch.routeImportLoaders, "/dashboard");
    const calendar = vi.spyOn(prefetch.routeImportLoaders, "/calendar");

    setConnection({ effectiveType: "4g", saveData: false });
    prefetch.prefetchRoute("/dashboard");

    setConnection(undefined);
    prefetch.prefetchRoute("/calendar");

    expect(dashboard).toHaveBeenCalledTimes(1);
    expect(calendar).toHaveBeenCalledTimes(1);
  });

  it("swallows a failed import and lets the next intent retry", async () => {
    // A deferred loader: the test controls exactly when the first import settles, so the
    // retry never races the settlement handler that clears warmedRoutes.
    let rejectFirst!: (reason: unknown) => void;
    const history = vi
      .spyOn(prefetch.routeImportLoaders, "/history")
      .mockImplementationOnce(
        () =>
          new Promise<typeof import("@/pages/History")>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      );

    // The first intent starts exactly one import, and a second intent while it is still
    // in flight is deduplicated instead of starting a duplicate import.
    prefetch.prefetchRoute("/history");
    expect(history).toHaveBeenCalledTimes(1);
    prefetch.prefetchRoute("/history");
    expect(history).toHaveBeenCalledTimes(1);

    const firstAttempt = history.mock.results[0].value;
    rejectFirst(new Error("chunk load failed"));
    await expect(firstAttempt).rejects.toThrow("chunk load failed");

    // Extra microtask turns guarantee prefetchRoute's settlement handler has cleared
    // warmedRoutes before the retry — otherwise the dedupe would swallow it and the
    // count assertion below would fail deterministically.
    await Promise.resolve();
    await Promise.resolve();

    // The failure cleared the warmed entry, so a later hover retries synchronously
    // instead of leaving the route permanently un-prefetched.
    prefetch.prefetchRoute("/history");
    expect(history).toHaveBeenCalledTimes(2);
    // Await the retry so its import settles inside the test rather than after it.
    await history.mock.results[1].value;
  });

  it("retries after a loader resolves to undefined, as vite:preloadError's preventDefault leaves it", async () => {
    // In production, installStaleChunkListener prevents the vite:preloadError default,
    // which makes the dynamic import resolve to undefined instead of rejecting.
    let resolveFirst!: (mod: typeof import("@/pages/Analytics")) => void;
    const analytics = vi
      .spyOn(prefetch.routeImportLoaders, "/analytics")
      .mockImplementationOnce(
        () =>
          new Promise<typeof import("@/pages/Analytics")>((resolve) => {
            resolveFirst = resolve;
          }),
      );

    prefetch.prefetchRoute("/analytics");
    expect(analytics).toHaveBeenCalledTimes(1);
    // A second intent while the first is still in flight starts no duplicate import.
    prefetch.prefetchRoute("/analytics");
    expect(analytics).toHaveBeenCalledTimes(1);

    const firstAttempt = analytics.mock.results[0].value;
    resolveFirst(undefined);
    await firstAttempt;

    // Extra microtask turns guarantee prefetchRoute's settlement handler has cleared
    // warmedRoutes before the retry.
    await Promise.resolve();
    await Promise.resolve();

    // The empty resolution cleared the warmed entry, so a later hover warms the real chunk.
    prefetch.prefetchRoute("/analytics");
    expect(analytics).toHaveBeenCalledTimes(2);
    await analytics.mock.results[1].value;
  });
});
