import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { useAdminQuotas } from "../useQuotas";
import { supabase } from "@/integrations/supabase/client";

// The admin bulk delete removes a user's rows table by table. A step the database refuses
// used to be ignored, so the success toast reported users as deleted when they were not.

const toastSpy = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

type StepResult = { error: unknown };

// Every table answers a delete().in() with the configured result and records that it was
// asked, in order. posts also answers the select("id").in() that finds the user's posts.
function fakeTables(options: { postsSelect?: { data: unknown; error: unknown }; failing?: Record<string, StepResult> } = {}) {
  const deletedTables: string[] = [];
  (supabase.from as unknown as ReturnType<typeof vi.fn>).mockImplementation((table: string) => ({
    select: () => ({
      in: async () => options.postsSelect ?? { data: [{ id: "post-1" }], error: null },
    }),
    delete: () => ({
      in: async () => {
        deletedTables.push(table);
        return options.failing?.[table] ?? { error: null };
      },
    }),
  }));
  return deletedTables;
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { wrapper, queryClient };
}

describe("useAdminQuotas bulkDeleteUsers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the success toast once when every step succeeds", async () => {
    const deletedTables = fakeTables();
    const { result } = renderHook(() => useAdminQuotas(), { wrapper: createWrapper().wrapper });

    result.current.bulkDeleteUsers(["user-1"]);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Users deleted" }));
    expect(deletedTables).toEqual([
      "platform_posts",
      "posts",
      "social_accounts",
      "social_profiles",
      "user_quotas",
      "user_roles",
      "profiles",
    ]);
  });

  it("reports a refused social_accounts delete as an error and issues no later step", async () => {
    // The step reports an error. A step that RLS empties returns no error and no rows
    // instead, and that case is not detected by the hook.
    const deletedTables = fakeTables({
      failing: { social_accounts: { error: { message: "delete refused" } } },
    });
    const { result } = renderHook(() => useAdminQuotas(), { wrapper: createWrapper().wrapper });

    result.current.bulkDeleteUsers(["user-1"]);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Error", variant: "destructive" }));
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Users deleted" }));
    expect(deletedTables).toEqual(["platform_posts", "posts", "social_accounts"]);
  });

  it("invalidates the admin users list when a step fails, so it does not stay stale", async () => {
    fakeTables({ failing: { social_accounts: { error: { message: "delete refused" } } } });
    const { wrapper, queryClient } = createWrapper();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useAdminQuotas(), { wrapper });

    result.current.bulkDeleteUsers(["user-1"]);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["admin-users"] });
  });

  it("deletes nothing when the first posts select fails", async () => {
    const deletedTables = fakeTables({ postsSelect: { data: null, error: new Error("read failed") } });
    const { result } = renderHook(() => useAdminQuotas(), { wrapper: createWrapper().wrapper });

    result.current.bulkDeleteUsers(["user-1"]);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Error", description: "read failed", variant: "destructive" }),
    );
    expect(deletedTables).toEqual([]);
  });

  it.each(["social_accounts", "social_profiles"])(
    "reports a claimed WhatsApp number as busy when the %s delete is refused with 55P03",
    async (table) => {
      // A WhatsApp row another operation holds claimed refuses the delete with SQLSTATE
      // 55P03, which PostgREST reports as a 500: only the code in the body says so.
      const refusal = Object.assign(new Error("lock not available"), { code: "55P03" });
      fakeTables({ failing: { [table]: { error: refusal } } });
      const { result } = renderHook(() => useAdminQuotas(), { wrapper: createWrapper().wrapper });

      result.current.bulkDeleteUsers(["user-1"]);

      await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Error",
          description:
            "A WhatsApp number in this batch is busy with another action right now. Wait a minute and try again.",
          variant: "destructive",
        }),
      );
    },
  );

  it("does not read a 55P03 on a table that cannot reach a WhatsApp number as busy", async () => {
    // The posts table holds no WhatsApp row, so a claim refusal there is not the
    // WhatsApp one and must not be described as one.
    const refusal = Object.assign(new Error("lock not available"), { code: "55P03" });
    fakeTables({ failing: { posts: { error: refusal } } });
    const { result } = renderHook(() => useAdminQuotas(), { wrapper: createWrapper().wrapper });

    result.current.bulkDeleteUsers(["user-1"]);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Error",
        description: "lock not available",
        variant: "destructive",
      }),
    );
  });
});
