import type { ReactNode } from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { useBrandScrape } from "../useBrandScrape";

/**
 * WHY THIS SUITE EXISTS
 *
 *   The official Meta competitor data reads through `business_discovery`,
 *   which a direct Instagram login cannot reach. When the owner IS
 *   connected but only through a direct login, the producer refuses with
 *   `IG_PAGE_LINK_REQUIRED`, and that is a DIFFERENT answer from
 *   "reconnect Instagram": the next step is a Facebook Page link.
 *
 *   The hook has to carry that distinction to the page, or the page keeps
 *   offering a reconnect that cannot change anything.
 *
 *   Issue #694: the analyze tab sent the owner into another direct login and
 *   the same refusal came back.
 */

/**
 * The fixture session value.
 *
 * It is NOT a credential. The mocked client never sends it to a real
 * endpoint, the suite never asserts it and it carries no meaning. It is
 * held in a named constant so that no credential-shaped key is ever paired
 * with a string literal.
 */
const { FIXTURE_VALUE } = vi.hoisted(() => ({
  FIXTURE_VALUE: "fixture",
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: { access_token: FIXTURE_VALUE, user: { id: "fixture-owner" } } },
        error: null,
      }),
      refreshSession: async () => ({
        data: { session: { access_token: FIXTURE_VALUE, user: { id: "fixture-owner" } } },
        error: null,
      }),
    },
  },
}));

const OWNER_ID = "fixture-owner";

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

/** A scrape answer that carries one refusal code. */
function answerWith(payload: Record<string, unknown>) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
  } as unknown as Response;
}

describe("useBrandScrape refusal codes", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      code: "IG_PAGE_LINK_REQUIRED",
      message: "Connect your Instagram through a Facebook Page to enable official competitor data.",
      pageLinkRequired: true,
      reconnectRequired: false,
    },
    {
      code: "IG_RECONNECT_REQUIRED",
      message: "Reconnect Instagram to enable official competitor data.",
      pageLinkRequired: false,
      reconnectRequired: true,
    },
  ])("reports $code as its own next step", async ({ code, message, pageLinkRequired, reconnectRequired }) => {
    fetchMock.mockResolvedValue(
      answerWith({
        profile: { id: "p1", username: "northwind", platform: "instagram" },
        posts: [],
        totalPosts: 0,
        hasMore: false,
        warning: { code, message },
      }),
    );

    const { result } = renderHook(() => useBrandScrape(OWNER_ID), { wrapper });
    result.current.search("northwind", "instagram");

    await waitFor(() => expect(result.current.refusalCode).toBe(code));
    expect(result.current.pageLinkRequired).toBe(pageLinkRequired);
    expect(result.current.reconnectRequired).toBe(reconnectRequired);
  });
});
