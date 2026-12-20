// @vitest-environment node
// The config module pulls in vite/esbuild, whose runtime checks only hold in
// a plain node environment — this file needs no DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "vite";
import type { HtmlTagDescriptor } from "vite";
import viteConfig, { appVersionPlugin, resolveAppVersion, resolveCommitSha } from "../../vite.config";

type ConfigFactory = (env: { mode: string; command: string }) => unknown;

// The config helpers fall back to ambient process.env when their buildEnv
// argument is empty. A shell or CI runner that exports VITE_APP_VERSION or a
// commit sha would otherwise leak into these assertions, so every run starts
// from a known-empty environment.
const AMBIENT_BUILD_ENV_KEYS = [
  "VITE_APP_VERSION",
  "VITE_APP_COMMIT",
  "GITHUB_SHA",
  "SOURCE_COMMIT",
  "DOKPLOY_COMMIT_SHA",
  "COMMIT_SHA",
] as const;

beforeEach(() => {
  for (const key of AMBIENT_BUILD_ENV_KEYS) vi.stubEnv(key, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Regression guard for the dev-server binding: npm run dev must serve on
// [::]:8080 for Playwright's webServer and the local Edge Function CORS
// allowlist, and must never silently fall back to Vite's default 5173.
describe("vite dev server binding", () => {
  it("binds the dev server to host :: port 8080", async () => {
    const config = (await (viteConfig as unknown as ConfigFactory)({
      mode: "development",
      command: "serve",
    })) as { server?: { host?: string; port?: number } };

    expect(config.server).toEqual({ host: "::", port: 8080 });
  });
});

describe("resolveCommitSha", () => {
  it("accepts a plain build-env commit and trims it to 8 characters", () => {
    expect(resolveCommitSha({ VITE_APP_COMMIT: "abc12345def67890" })).toBe("abc12345");
    expect(resolveCommitSha({ VITE_APP_COMMIT: "  abc12345  " })).toBe("abc12345");
  });

  it("never returns a malformed build-env commit", () => {
    const commit = resolveCommitSha({ VITE_APP_COMMIT: '"><$&_x' });
    // Falls through to the git fallback (a plain sha) or to null in a
    // checkout-less build environment — never the hostile value.
    expect(commit === null || /^[0-9a-f]{8,}$/.test(commit)).toBe(true);
    expect(commit).not.toContain("<");
    expect(commit).not.toContain('"');
  });
});

describe("resolveAppVersion", () => {
  it("keeps a supplied version that is attribute-safe", () => {
    expect(resolveAppVersion("production", { VITE_APP_VERSION: "v1.2.3-rc.1" }, "abc12345", 1766000000000)).toBe(
      "v1.2.3-rc.1",
    );
  });

  it("rejects a malformed VITE_APP_VERSION and falls back to build-<epoch>", () => {
    expect(resolveAppVersion("production", { VITE_APP_VERSION: '"><$&_x' }, null, 1766000000000)).toBe(
      "build-1766000000000",
    );
  });

  it("derives commit-prefixed versions and a build-<epoch> fallback", () => {
    expect(resolveAppVersion("production", {}, "abc12345", 1766000000000)).toBe("abc12345-1766000000000");
    expect(resolveAppVersion("production", {}, null, 1766000000000)).toBe("build-1766000000000");
  });

  it("stays dev/test in non-production modes", () => {
    expect(resolveAppVersion("development", {}, null, 0)).toBe("dev");
    expect(resolveAppVersion("test", {}, null, 0)).toBe("test");
  });
});

describe("appVersionPlugin", () => {
  it("injects the app version as a structured head meta tag", () => {
    const plugin = appVersionPlugin({ version: "v9.9.9", commit: "abc12345", builtAt: "2026-12-20T00:00:00.000Z" });
    const transform = plugin.transformIndexHtml as unknown as (html: string) => HtmlTagDescriptor[];

    expect(transform("<html><head><title>Postora</title></head><body></body></html>")).toEqual([
      { tag: "meta", attrs: { name: "app-version", content: "v9.9.9" }, injectTo: "head" },
    ]);
  });
});

// Regression: a programmatic Vite server started with `configFile: false`
// (e2e/fixtures/instagramReleaseLifecycle.ts does exactly this) never applies
// vite.config.ts's `define` block, so appVersion.ts used to hit a boot-time
// `ReferenceError: __APP_VERSION__ is not defined` in the canonical
// Instagram-auth CI job. The typeof guards in getAppBuildInfo must keep the
// module loadable — with dev/null fallbacks — in a truly define-less runtime.
describe("getAppBuildInfo without vite.config.ts defines", () => {
  it("loads and falls back to dev build info on a define-less Vite server", async () => {
    // Vitest 4 injects the config's `define` block onto the worker's globalThis
    // (observed here as version "test", commit <HEAD>, a timestamp), which would
    // satisfy the module's bare identifiers and mask the regression. Delete those
    // globals for the duration so the module below runs raw, exactly as the
    // fixture's configFile:false server serves it to the browser.
    type DefineGlobals = Partial<Record<"__APP_VERSION__" | "__APP_COMMIT__" | "__APP_BUILT_AT__", unknown>>;
    const defineGlobals = ["__APP_VERSION__", "__APP_COMMIT__", "__APP_BUILT_AT__"] as const;
    const injected = defineGlobals
      .filter((key) => Object.prototype.hasOwnProperty.call(globalThis, key))
      .map((key) => ({ key, value: (globalThis as unknown as DefineGlobals)[key] }));

    for (const { key } of injected) delete (globalThis as unknown as DefineGlobals)[key];

    let server: Awaited<ReturnType<typeof createServer>> | null = null;
    try {
      server = await createServer({
        configFile: false,
        envFile: false,
        server: { middlewareMode: true },
        appType: "custom",
      });
      const { getAppBuildInfo } = (await server.ssrLoadModule("/src/lib/appVersion.ts")) as typeof import("../lib/appVersion");
      expect(getAppBuildInfo()).toEqual({ version: "dev", commit: null, builtAt: null });
    } finally {
      if (server) await server.close();
      for (const { key, value } of injected) (globalThis as unknown as DefineGlobals)[key] = value;
    }
  });
});
