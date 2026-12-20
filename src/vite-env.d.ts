/// <reference types="vite/client" />

// Injected by vite.config.ts via `define`. The commit is null when the build
// environment has neither a CI sha nor a local git checkout (Docker builds).
declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string | null;
declare const __APP_BUILT_AT__: string;
