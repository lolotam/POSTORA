export interface AppBuildInfo {
  version: string;
  commit: string | null;
  builtAt: string | null;
}

/** The build info baked into this bundle by vite.config.ts's `define`. */
export function getAppBuildInfo(): AppBuildInfo {
  return {
    version: __APP_VERSION__,
    commit: __APP_COMMIT__,
    builtAt: __APP_BUILT_AT__,
  };
}

export function getCurrentAppVersion(): string {
  return getAppBuildInfo().version;
}

/**
 * Validates a payload fetched from /version.json. Returns null for anything
 * that is not a plain object with a usable version — including the HTML
 * document a misconfigured server may return in place of the manifest (a
 * string payload, or a version string that contains markup).
 */
export function parseVersionManifest(payload: unknown): AppBuildInfo | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;

  const version = record.version;
  if (typeof version !== "string" || version.trim().length === 0) return null;
  if (version.includes("<") || version.includes(">")) return null;

  const commit = typeof record.commit === "string" && record.commit.length > 0 ? record.commit : null;
  const builtAt = typeof record.builtAt === "string" && record.builtAt.length > 0 ? record.builtAt : null;
  return { version, commit, builtAt };
}

/**
 * Stamps the build version onto the document element (`data-app-version`),
 * giving support a one-glance answer to "which build is the user on".
 */
export function stampDocumentAppVersion(doc: Document = document): void {
  doc.documentElement.dataset.appVersion = getAppBuildInfo().version;
}
