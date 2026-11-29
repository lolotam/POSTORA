import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import {
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
  useDeleteDisconnectedWhatsApp,
} from "@/hooks/useDeleteDisconnectedWhatsApp";

const auth = vi.hoisted(() => ({ user: { id: "test-user-id" } as { id: string } | null }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: auth.user }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: vi.fn() },
  },
}));

const invoke = supabase.functions.invoke as Mock;

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

function refusal(status: number, code: string) {
  return {
    data: null,
    error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(JSON.stringify({ error: "refused", code }), { status }),
    }),
  };
}

describe("useDeleteDisconnectedWhatsApp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: "test-user-id" };
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  });

  it("asks the server to delete and never sends allow_active", async () => {
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    let deleted: string | undefined;
    await act(async () => {
      deleted = await result.current.mutateAsync("acc-1");
    });

    expect(deleted).toBe("acc-1");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("whatsapp-oauth", {
      body: { action: "delete_disconnected", social_account_id: "acc-1" },
    });
    expect(Object.keys(invoke.mock.calls[0][1].body)).not.toContain("allow_active");
  });

  it("reports a retained-records block apart from a transient failure", async () => {
    invoke.mockResolvedValue(refusal(409, "blocked_by_records"));

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-partner")).rejects.toThrow(DELETE_BLOCKED_BY_RECORDS);
    });
  });

  it.each([
    ["requires_admin", DELETE_REQUIRES_ADMIN],
    ["requires_connector", DELETE_REQUIRES_CONNECTOR],
  ])("reports a %s refusal with its own message", async (code, expected) => {
    invoke.mockResolvedValue(refusal(403, code));

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-1")).rejects.toThrow(expected);
    });
  });

  it("treats a delete that matched no row as a failure, not a success", async () => {
    invoke.mockResolvedValue(refusal(404, "not_deleted"));

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-gone")).rejects.toThrow("not_deleted");
    });
  });

  it("does not call the server when nobody is signed in", async () => {
    auth.user = null;

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-1")).rejects.toThrow("not_signed_in");
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["success", { data: { success: true }, error: null }],
    ["failure", refusal(404, "not_deleted")],
  ])("refreshes every list that shows the number after a %s", async (_label, outcome) => {
    invoke.mockResolvedValue(outcome);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("acc-1").catch(() => undefined);
    });

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(6);
    });
    for (const key of [
      "whatsapp-reconnectable",
      "whatsapp-reconnectable-qr",
      "social_accounts",
      "messaging_accounts",
      "messaging-conversations",
      "accounts-needing-reauth",
    ]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: [key] });
    }
  });
});
