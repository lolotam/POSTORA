// @vitest-environment node
// The config module pulls in vite/esbuild, whose runtime checks only hold in
// a plain node environment — this file needs no DOM.
import { describe, expect, it } from "vitest";
import type { HtmlTagDescriptor } from "vite";
import viteConfig, { appVersionPlugin, resolveAppVersion, resolveCommitSha } from "../../vite.config";

type ConfigFactory = (env: { mode: string; command: string }) => unknown;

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
