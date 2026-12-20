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

    const modules = await Promise.all(paths.map((path) => routeImportLoaders[path]()));
    for (const mod of modules) {
      expect(typeof mod.default).toBe("function");
    }

    for (const spy of Object.values(supabaseSpies)) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
