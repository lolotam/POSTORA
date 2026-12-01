import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { DashboardLayout } from "@/components/layout/DashboardLayout";

const queryMode = vi.hoisted(() => ({ error: false, count: 0 }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === "string" ? fallback : key),
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "user-1" },
    profile: { full_name: "Ada", email: "ada@example.com" },
    signOut: vi.fn(),
  }),
}));

vi.mock("@/hooks/useUserRole", () => ({
  useUserRole: () => ({ isAdmin: false }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ planName: "Free", isPro: false, isBusiness: false, isFree: true }),
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [], isPublishing: false }),
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: new Proxy({}, { get: () => false }), isLoading: false }),
}));

vi.mock("@/components/PublishingStatusWidget", () => ({ PublishingStatusWidget: () => null }));
vi.mock("@/components/CreditBalanceIndicator", () => ({ CreditBalanceIndicator: () => null }));
vi.mock("@/components/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/LanguageToggle", () => ({ LanguageToggle: () => null }));
vi.mock("@/components/Logo", () => ({ Logo: () => null }));

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: vi.fn() } }));

const WARNING = "Couldn't load the scheduled count";

function countBuilder() {
  const builder = {
    select: () => builder,
    eq: () => builder,
    in: () => builder,
    gt: () => builder,
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const outcome = queryMode.error
        ? { count: null, error: { message: "timeout" } }
        : { count: queryMode.count, error: null };
      return Promise.resolve(outcome).then(resolve, reject);
    },
  };
  return builder;
}

function renderLayout() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return { client, ...render(<DashboardLayout><div>page</div></DashboardLayout>, { wrapper }) };
}

describe("scheduled nav count", () => {
  beforeEach(() => {
    queryMode.error = false;
    queryMode.count = 0;
    vi.mocked(supabase.from).mockImplementation(() => countBuilder() as never);
  });

  it("shows a warning when the first count load fails, then keeps the last number", async () => {
    queryMode.error = true;
    const { client } = renderLayout();
    expect(await screen.findByRole("img", { name: WARNING })).toBeInTheDocument();

    queryMode.error = false;
    queryMode.count = 2;
    await client.refetchQueries({ queryKey: ["posts"] });
    await waitFor(() => expect(screen.getByText("4")).toBeInTheDocument());
    expect(screen.queryByRole("img", { name: WARNING })).not.toBeInTheDocument();

    queryMode.error = true;
    await client.refetchQueries({ queryKey: ["posts"] });
    await waitFor(() => expect(screen.getByText("4")).toBeInTheDocument());
    expect(screen.queryByRole("img", { name: WARNING })).not.toBeInTheDocument();
  });
});

describe("sidebar navigation", () => {
  beforeEach(() => {
    queryMode.error = false;
    queryMode.count = 2;
    vi.mocked(supabase.from).mockImplementation(() => countBuilder() as never);
  });

  it("lists the publishing pages directly, with the count beside Scheduled", async () => {
    renderLayout();
    expect(screen.getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    const scheduled = screen.getByRole("link", { name: /Scheduled/ });
    await waitFor(() => expect(scheduled).toHaveTextContent("4"));
  });

  it("collapsing Publishing hides its pages and keeps the count on the group header", async () => {
    renderLayout();
    const group = screen.getByRole("button", { name: /Publishing/ });
    expect(group).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(group);

    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Create Post" })).not.toBeInTheDocument();
    await waitFor(() => expect(group).toHaveTextContent("4"));
  });
});

describe("sidebar tree", () => {
  beforeEach(() => {
    queryMode.error = false;
    queryMode.count = 2;
    vi.mocked(supabase.from).mockImplementation(() => countBuilder() as never);
  });

  it("shows the entries a non-admin sees with the default flags", () => {
    renderLayout();
    const nav = screen.getByRole("navigation", { name: "Main" });

    expect(within(nav).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(within(nav).getByRole("link", { name: "Users" })).toHaveAttribute("href", "/profiles");
    expect(within(nav).getByRole("link", { name: "Pricing" })).toHaveAttribute("href", "/pricing");

    // The Publishing group opens on its own.
    expect(within(nav).getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    expect(within(nav).getByRole("link", { name: "History" })).toHaveAttribute("href", "/history");
    expect(within(nav).getByRole("link", { name: /Scheduled/ })).toHaveAttribute("href", "/scheduled");
    expect(within(nav).getByRole("link", { name: "Calendar" })).toHaveAttribute("href", "/calendar");

    const docs = within(nav).getByRole("link", { name: "Docs" });
    expect(docs).toHaveAttribute("href", "https://postora.cloud/docs");
    expect(docs).toHaveAttribute("target", "_blank");

    // Entries behind a flag stay away while that flag is off.
    expect(within(nav).queryByRole("link", { name: "Canvas" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "Unified Inboxes" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: /Analytics/ })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: /Ad Manager/ })).not.toBeInTheDocument();
  });

  it("opens the Automation group to show the pages inside it", () => {
    renderLayout();
    const nav = screen.getByRole("navigation", { name: "Main" });
    const group = within(nav).getByRole("button", { name: /Automation/ });
    expect(group).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(group);

    expect(group).toHaveAttribute("aria-expanded", "true");
    expect(within(nav).getByRole("link", { name: "Overview" })).toHaveAttribute("href", "/automation");
    expect(within(nav).getByRole("link", { name: "Agent Setup" })).toHaveAttribute("href", "/automation/agents");
  });
});
