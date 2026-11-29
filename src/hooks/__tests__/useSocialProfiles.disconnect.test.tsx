import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { useDisconnectAccountFromProfile } from "../useSocialProfiles";
import { supabase } from "@/integrations/supabase/client";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
    functions: {
      invoke: vi.fn(),
    },
  },
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { wrapper, queryClient };
};

function refusal(status: number, code: string) {
  return {
    data: null,
    error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(JSON.stringify({ error: "refused", code }), { status }),
    }),
  };
}

describe("useDisconnectAccountFromProfile — Issue #253 (WhatsApp disconnect & account-scoped connectors)", () => {
  const invoke = supabase.functions.invoke as unknown as Mock;
  const from = supabase.from as unknown as Mock;
  let accountDeleteEq: Mock;

  const mockTables = (
    accountRow: { platform: string; auth_provider?: string; connection_mode?: string | null } | null,
    accountDeleteError: Error | null = null,
  ) => {
    accountDeleteEq = vi.fn(async () => ({ error: accountDeleteError }));

    from.mockImplementation((table: string) => {
      if (table === "ai_agent_tools") {
        // The connectors are cascaded by the account delete. A separate connector delete
        // is a regression, and expectNoConnectorDelete names the table it must never see.
        return {
          delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
        };
      }
      if (table === "social_accounts") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: accountRow,
                error: null,
              })),
            })),
          })),
          delete: vi.fn(() => ({ eq: accountDeleteEq })),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    });
  };

  const actionsInvoked = () => invoke.mock.calls.map(([, options]) => options.body.action);

  const expectNoConnectorDelete = () => {
    expect(from).not.toHaveBeenCalledWith("ai_agent_tools");
  };

  const expectNoDirectDeletes = () => {
    expectNoConnectorDelete();
    expect(accountDeleteEq).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["cloud_api", "coexistence"])(
    "deletes a %s WhatsApp account through whatsapp-oauth once, allowing an active row, with no direct delete",
    async (connectionMode) => {
      mockTables({ platform: "whatsapp", connection_mode: connectionMode });
      invoke.mockResolvedValue({ data: { success: true }, error: null });

      const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
        wrapper: createWrapper().wrapper,
      });
      await result.current.mutateAsync("acc-wa-meta");

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("whatsapp-oauth", {
        body: { action: "delete_disconnected", social_account_id: "acc-wa-meta", allow_active: true },
      });
      expectNoDirectDeletes();
    },
  );

  it("disconnects an Evolution QR WhatsApp account first, then deletes it through whatsapp-oauth, with no direct delete", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "evolution_qr" });
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await result.current.mutateAsync("acc-wa-1");

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0]).toEqual([
      "whatsapp-oauth",
      { body: { action: "disconnect", social_account_id: "acc-wa-1" } },
    ]);
    expect(invoke.mock.calls[1]).toEqual([
      "whatsapp-oauth",
      { body: { action: "delete_disconnected", social_account_id: "acc-wa-1", allow_active: true } },
    ]);
    expectNoDirectDeletes();
  });

  it("aborts deletion when whatsapp-oauth disconnect fails for an Evolution QR account", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "evolution_qr" });
    invoke.mockResolvedValue({ data: null, error: new Error("Not authorized to disconnect") });

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await expect(result.current.mutateAsync("acc-wa-2")).rejects.toThrow("Not authorized to disconnect");

    expect(actionsInvoked()).toEqual(["disconnect"]);
    expectNoDirectDeletes();
  });

  it("maps a 403 from the disconnect to the requires_admin answer the delete path gives", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "evolution_qr" });
    invoke.mockResolvedValue(refusal(403, "requires_admin"));

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await expect(result.current.mutateAsync("acc-wa-5")).rejects.toMatchObject({ code: "requires_admin" });

    expect(actionsInvoked()).toEqual(["disconnect"]);
    expectNoDirectDeletes();
  });

  it("refetches the account lists when the delete fails, so a row the disconnect deactivated does not stay on screen", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "evolution_qr" });
    invoke
      .mockResolvedValueOnce({ data: { success: true }, error: null })
      .mockResolvedValueOnce(refusal(409, "blocked_by_records"));

    const { wrapper, queryClient } = createWrapper();
    const refetch = vi.spyOn(queryClient, "refetchQueries");
    const { result } = renderHook(() => useDisconnectAccountFromProfile(), { wrapper });

    await expect(result.current.mutateAsync("acc-wa-6")).rejects.toMatchObject({ code: "blocked_by_records" });

    await waitFor(() => {
      expect(refetch).toHaveBeenCalledWith({ queryKey: ["social_accounts"] });
      expect(refetch).toHaveBeenCalledWith({ queryKey: ["all_social_accounts"] });
    });
  });

  it("surfaces blocked_by_records as the error code and removes no connector", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "cloud_api" });
    invoke.mockResolvedValue(refusal(409, "blocked_by_records"));

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await expect(result.current.mutateAsync("acc-wa-3")).rejects.toMatchObject({ code: "blocked_by_records" });

    expectNoDirectDeletes();
  });

  it("surfaces requires_admin as the error code", async () => {
    mockTables({ platform: "whatsapp", connection_mode: "cloud_api" });
    invoke.mockResolvedValue(refusal(403, "requires_admin"));

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await expect(result.current.mutateAsync("acc-wa-4")).rejects.toMatchObject({ code: "requires_admin" });

    expectNoDirectDeletes();
  });

  it("deletes the row directly for a non-WhatsApp platform and lets the account delete cascade its connectors", async () => {
    mockTables({ platform: "facebook" });
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });
    await result.current.mutateAsync("acc-fb-1");

    expect(actionsInvoked()).not.toContain("delete_disconnected");
    // No separate connector delete: ai_agent_tools.social_account_id cascades from the
    // account delete, so one statement removes both and nothing is left half-deleted.
    expectNoConnectorDelete();
    expect(accountDeleteEq).toHaveBeenCalledWith("id", "acc-fb-1");
  });

  it("rejects when the account delete fails, and leaves the connectors to the cascade", async () => {
    const accountFailure = new Error("RLS or DB error deleting the account");
    mockTables({ platform: "instagram" }, accountFailure);
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    const { result } = renderHook(() => useDisconnectAccountFromProfile(), {
      wrapper: createWrapper().wrapper,
    });

    await expect(result.current.mutateAsync("acc-ig-1")).rejects.toThrow(
      "RLS or DB error deleting the account",
    );
    expectNoConnectorDelete();
    expect(accountDeleteEq).toHaveBeenCalledWith("id", "acc-ig-1");
  });
});
