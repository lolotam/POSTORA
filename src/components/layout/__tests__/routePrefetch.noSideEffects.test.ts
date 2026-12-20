import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeImportLoaders } from "@/components/layout/routePrefetch";

// The five allowlisted pages load for real in this suite: its whole point is to prove
// that importing their chunks issues no data call, so mocking a page would defeat the
// test. Only the network boundary is mocked, with spies — a top-level Supabase or fetch
// call in any real page module fails here loudly instead of silently firing in the app.
const supabaseSpies = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  functionsInvoke: vi.fn(),
  authGetSession: vi.fn(),
  authGetUser: vi.fn(),
  storageFrom: vi.fn(),
  channel: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: supabaseSpies.from,
    rpc: supabaseSpies.rpc,
    functions: { invoke: supabaseSpies.functionsInvoke },
    auth: {
      getSession: supabaseSpies.authGetSession,
      getUser: supabaseSpies.authGetUser,
    },
    storage: { from: supabaseSpies.storageFrom },
    channel: supabaseSpies.channel,
  },
}));

describe("routePrefetch allowlist import side effects", () => {
  beforeEach(() => {
    for (const spy of Object.values(supabaseSpies)) spy.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("imports every allowlisted route with zero Supabase or fetch calls", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.reject(new Error("fetch must not run while importing routes")));

    const paths = Object.keys(routeImportLoaders) as (keyof typeof routeImportLoaders)[];
    expect(paths).toEqual(["/dashboard", "/calendar", "/scheduled", "/history", "/analytics"]);

    // Import sequentially: concurrent Promise.all dynamic imports across overlapping
    // CJS/ESM page graphs hit a Node 22.14 ESM loader race ("Cannot read properties
    // of undefined (reading 'getStatus')") in CI, and checking after each route also
    // identifies the offending page immediately if a top-level call is ever added.
    for (const path of paths) {
      const mod = await routeImportLoaders[path]();
      expect(typeof mod.default, `${path} should export a default component`).toBe("function");
      for (const [name, spy] of Object.entries(supabaseSpies)) {
        expect(spy, `${path} called supabase.${name} at import time`).not.toHaveBeenCalled();
      }
      expect(fetchSpy, `${path} called fetch at import time`).not.toHaveBeenCalled();
    }
  });
});
