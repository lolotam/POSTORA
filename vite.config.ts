import { execSync } from "node:child_process";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { sentryVitePlugin } from "@sentry/vite-plugin";

interface AppBuildInfo {
  version: string;
  commit: string | null;
  builtAt: string;
}

// Versions end up in an HTML attribute (meta tag) and a JSON manifest, so a
// hand-supplied VITE_APP_VERSION or commit sha must stay markup-free and
// attribute-safe.
const SAFE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function resolveCommitSha(buildEnv: Record<string, string>): string | null {
  const fromEnv =
    buildEnv.VITE_APP_COMMIT ||
    process.env.VITE_APP_COMMIT ||
    process.env.GITHUB_SHA ||
    process.env.SOURCE_COMMIT ||
    process.env.DOKPLOY_COMMIT_SHA ||
    process.env.COMMIT_SHA ||
    "";
  const trimmed = fromEnv.trim().slice(0, 8);
  if (trimmed && SAFE_VERSION_PATTERN.test(trimmed)) return trimmed;
  // Docker builds run without git and without the .git directory, so the
  // fallback is best-effort and must never fail the build.
  try {
    const fromGit = execSync("git rev-parse --short=8 HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim()
      .slice(0, 8);
    return fromGit && SAFE_VERSION_PATTERN.test(fromGit) ? fromGit : null;
  } catch {
    return null;
  }
}

export function resolveAppVersion(
  mode: string,
  buildEnv: Record<string, string>,
  commit: string | null,
  buildEpochMs: number,
): string {
  if (mode === "test") return "test";
  if (mode === "development") return "dev";

  const supplied = (buildEnv.VITE_APP_VERSION || process.env.VITE_APP_VERSION || "").trim();
  if (supplied && SAFE_VERSION_PATTERN.test(supplied)) return supplied;
  return commit ? `${commit}-${buildEpochMs}` : `build-${buildEpochMs}`;
}

export function resolveAppBuildInfo(mode: string, buildEnv: Record<string, string>): AppBuildInfo {
  const commit = resolveCommitSha(buildEnv);
  const buildEpochMs = Date.now();
  return {
    version: resolveAppVersion(mode, buildEnv, commit, buildEpochMs),
    commit,
    builtAt: new Date(buildEpochMs).toISOString(),
  };
}

export function appVersionPlugin(appBuildInfo: AppBuildInfo): Plugin {
  return {
    name: "postora-app-version",
    apply: "build",
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: { name: "app-version", content: appBuildInfo.version },
          injectTo: "head",
        },
      ];
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify(appBuildInfo, null, 2)}\n`,
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // Dokploy writes the app's variables into a .env in the build context; Vite only lifts
  // VITE_* from it into import.meta.env, so a build-time secret has to be read explicitly.
  const buildEnv = loadEnv(mode, process.cwd(), "");
  const sentryAuthToken = buildEnv.SENTRY_AUTH_TOKEN;
  // Slugs, not ids: Sentry lets an org or project be renamed, and the upload then fails with
  // "Project not found" until this catches up (happened 2026-09-07). Overridable from the env.
  const sentryOrg = buildEnv.SENTRY_ORG || "lolotam";
  const sentryProject = buildEnv.SENTRY_PROJECT || "postora";

  const appBuildInfo = resolveAppBuildInfo(mode, buildEnv);

  return {
  server: {
    host: "::",
    port: 8080,
  },
  define: {
    __APP_VERSION__: JSON.stringify(appBuildInfo.version),
    __APP_COMMIT__: JSON.stringify(appBuildInfo.commit),
    __APP_BUILT_AT__: JSON.stringify(appBuildInfo.builtAt),
  },
  plugins: [
    appVersionPlugin(appBuildInfo),
    react(),
    mode === "development" && componentTagger(),
    // Uploads the production source maps to Sentry so stack traces are readable, then
    // deletes them from dist so they are not served from postora.cloud. Without a token
    // the plugin is disabled and the Dockerfile still strips the maps.
    mode === "production" && sentryVitePlugin({
      org: sentryOrg,
      project: sentryProject,
      authToken: sentryAuthToken,
      disable: !sentryAuthToken,
      telemetry: false,
      sourcemaps: { filesToDeleteAfterUpload: ["./dist/**/*.map"] },
    }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    sourcemap: true,
    rollupOptions: {
      output: {
        // Function form, not the object form. Rolldown (used by Vite 7+) dropped
        // support for the record shorthand and throws "manualChunks is not a
        // function", while Rollup (Vite 5/6) accepts both — so this spelling builds
        // on either bundler and survives the next Vite bump.
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return;

          if (/[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom)[\\/]/.test(id)) {
            return "vendor-react";
          }
          if (id.includes("@radix-ui")) return "vendor-ui";
          if (id.includes("recharts")) return "vendor-charts";
          if (id.includes("@tanstack/react-query")) return "vendor-query";
          if (id.includes("framer-motion")) return "vendor-motion";
          if (id.includes("date-fns")) return "vendor-dates";
        },
      },
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
    // The Supabase client throws at import time when these are unset, which took
    // three test files down in CI while passing locally purely because a developer
    // has a gitignored .env. Tests mock Supabase and must never reach a real
    // backend, so hermetic placeholders are correct here — and they keep the suite
    // independent of any local .env. Applies to the test run only.
    env: {
      VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    },
    // Vitest's default is 5s, which the heaviest component tests exceed only
    // when the whole suite runs at once. DatabaseConnectorsManager,
    // AiAgentManager and GeneratePartnerKeyDialog drive Radix dialogs through
    // react-query and userEvent; each file passes in isolation in 1-5s, but
    // under full-suite CPU contention a different handful times out on every
    // run — eight files one run, six the next, never the same set. That made
    // the suite unusable as a gate: a red run said nothing about the diff.
    //
    // This buys wall-clock for tests that already pass; it weakens no
    // assertion. A test that hangs still fails, 20s later.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
  };
});
