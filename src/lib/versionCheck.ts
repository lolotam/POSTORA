import { getCurrentAppVersion, parseVersionManifest } from "@/lib/appVersion";
import { promptForNewVersion } from "@/lib/staleChunk";

export type VersionCheckResult =
  | { status: "current"; remoteVersion: string }
  | { status: "update-available"; remoteVersion: string }
  | { status: "unavailable"; remoteVersion: null };

export interface CheckForAppUpdateOptions {
  currentVersion: string;
  timeoutMs?: number;
  /** External signal; disposing the checker aborts an in-flight probe. */
  signal?: AbortSignal;
}

export const UPDATE_CHECK_TIMEOUT_MS = 5_000;
export const UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;
export const UPDATE_CHECK_MIN_INTERVAL_MS = 5 * 60 * 1000;

const MANIFEST_URL = "/version.json";

/**
 * Non-fatal probe of the deployed build manifest.
 *
 * Every failure mode is reported as `{ status: "unavailable" }` and never
 * throws: network errors, timeouts, non-2xx responses and non-JSON/malformed
 * bodies are all expected conditions (offline tab, mid-deploy server) that
 * must not reach the console as errors or Sentry as crashes.
 */
export async function checkForAppUpdate({
  currentVersion,
  timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
  signal,
}: CheckForAppUpdateOptions): Promise<VersionCheckResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let onExternalAbort: (() => void) | null = null;
  if (signal) {
    if (signal.aborted) controller.abort();
    else {
      onExternalAbort = () => controller.abort();
      signal.addEventListener("abort", onExternalAbort);
    }
  }

  try {
    const response = await fetch(MANIFEST_URL, {
      cache: "no-store",
      headers: { "cache-control": "no-cache" },
      signal: controller.signal,
    });
    if (!response.ok) return { status: "unavailable", remoteVersion: null };

    const payload: unknown = JSON.parse(await response.text());
    const manifest = parseVersionManifest(payload);
    if (!manifest) return { status: "unavailable", remoteVersion: null };

    if (manifest.version !== currentVersion) {
      return { status: "update-available", remoteVersion: manifest.version };
    }
    return { status: "current", remoteVersion: manifest.version };
  } catch {
    return { status: "unavailable", remoteVersion: null };
  } finally {
    clearTimeout(timeoutId);
    if (onExternalAbort) signal?.removeEventListener("abort", onExternalAbort);
  }
}

export interface VersionUpdateCheckerOptions {
  currentVersion?: string;
  enabled?: boolean;
  onUpdateAvailable?: (remoteVersion: string) => void;
  checkIntervalMs?: number;
  minCheckIntervalMs?: number;
  navigator?: { onLine: boolean };
}

export interface VersionUpdateChecker {
  dispose: () => void;
}

/**
 * Detects a newer deployed build while this tab is open and, when one exists,
 * shows the existing manual-Reload toast exactly once. It never reloads or
 * navigates on its own, so unsaved user work is never lost.
 *
 * Install-time contract:
 * - no fetch at boot; probes happen only on visibilitychange (when visible)
 *   and on a 10-minute interval (when visible and online);
 * - probes are throttled to one per `minCheckIntervalMs` and deduplicated
 *   while one is in flight;
 * - the checker is inert unless `enabled` and the current build has a real
 *   version (never for "dev"/"test"/empty builds).
 */
export function installVersionUpdateChecker(
  options: VersionUpdateCheckerOptions = {},
): VersionUpdateChecker {
  const {
    currentVersion = getCurrentAppVersion(),
    enabled = import.meta.env.PROD,
    onUpdateAvailable = promptForNewVersion,
    checkIntervalMs = UPDATE_CHECK_INTERVAL_MS,
    minCheckIntervalMs = UPDATE_CHECK_MIN_INTERVAL_MS,
    navigator: navigatorOverride,
  } = options;

  const isDevVersion = !currentVersion || currentVersion === "dev" || currentVersion === "test";
  if (!enabled || isDevVersion) {
    return { dispose: () => {} };
  }

  let disposed = false;
  let inFlight = false;
  let lastCheckAt = Number.NEGATIVE_INFINITY;
  let controller: AbortController | null = null;

  const runCheck = async () => {
    if (disposed || inFlight) return;
    const now = Date.now();
    if (now - lastCheckAt < minCheckIntervalMs) return;
    lastCheckAt = now;

    inFlight = true;
    controller = new AbortController();
    const result = await checkForAppUpdate({ currentVersion, signal: controller.signal });
    inFlight = false;
    controller = null;

    if (disposed) return;
    if (result.status === "update-available") {
      // One prompt, then stop: a stale tab is told once, not nagged.
      dispose();
      onUpdateAvailable(result.remoteVersion);
    }
  };

  const isOnline = () => (navigatorOverride ? navigatorOverride.onLine : window.navigator.onLine);

  // Returning to a visible but offline tab must skip the probe without
  // burning the cooldown `lastCheckAt`, so the first check after the
  // connection returns fires immediately.
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible" && isOnline()) void runCheck();
  };

  const intervalId = setInterval(() => {
    if (document.visibilityState === "visible" && isOnline()) void runCheck();
  }, checkIntervalMs);

  document.addEventListener("visibilitychange", handleVisibilityChange);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    clearInterval(intervalId);
    controller?.abort();
    controller = null;
  };

  return { dispose };
}
