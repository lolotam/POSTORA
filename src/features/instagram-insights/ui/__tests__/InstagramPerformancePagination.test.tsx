import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import type { OwnerReportCursor, OwnerReportPeriodDays } from "../../domain/types";
import { mediaFixture, reportFixture } from "../../tests/reportFixture";
import { InstagramPerformanceScreen } from "../InstagramPerformanceScreen";
import { PeriodSelector } from "../PeriodSelector";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: vi.fn() } },
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "test-user-id" } }),
}));
vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [
      { id: "acc-123", platform: "instagram", platform_username: "testcreator", is_active: true },
      { id: "acc-456", platform: "instagram", platform_username: "secondcreator", is_active: true },
    ],
    isLoading: false,
  }),
}));

// The media of the fixture are published inside the last day, so every
// offered period (1 day, 30 days, all time) holds all 21 of them and the
// period under test is the only thing that changes between the pages.
const FIXTURE_WINDOW_START_MS = Date.UTC(2026, 9, 28, 23, 0, 0);
const rows = Array.from({ length: 21 }, (_, index) => mediaFixture({
  id: `snapshot-${index}`,
  mediaId: `media-${index}`,
  publishedAt: new Date(FIXTURE_WINDOW_START_MS - index * 5 * 60_000).toISOString(),
}));

function reportPage(periodDays: OwnerReportPeriodDays = 30, cursor: OwnerReportCursor | null = null) {
  return reportFixture({
    request: { periodDays, limit: 20, cursor },
    mediaSnapshots: rows,
  });
}

function renderPerformance() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><InstagramPerformanceScreen /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Instagram performance pagination through the real gateway and report assembler", () => {
  beforeEach(() => {
    vi.mocked(supabase.functions.invoke).mockReset();
  });

  it("accumulates overlapping pages once and hides Load more at the end", async () => {
    vi.mocked(supabase.functions.invoke).mockImplementation(async (_name, options) => {
      const body = options?.body as { period_days: OwnerReportPeriodDays; cursor?: OwnerReportCursor };
      const report = reportPage(body.period_days, body.cursor ?? null);
      if (body.cursor) {
        report.media.page.items.unshift(reportPage().media.page.items[0]);
        report.media.page.returned = report.media.page.items.length;
      }
      return { data: report, error: null };
    });
    renderPerformance();
    expect(await screen.findByText("media-0")).toBeInTheDocument();
    expect(screen.queryByText("media-20")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));

    expect(await screen.findByText("media-20")).toBeInTheDocument();
    expect(screen.getAllByText("media-0")).toHaveLength(1);
    expect(screen.getAllByRole("row")).toHaveLength(22);
    expect(screen.queryByRole("button", { name: /Load more/i })).not.toBeInTheDocument();
  });

  it("starts at the first page for a different period without retaining old media", async () => {
    vi.mocked(supabase.functions.invoke).mockImplementation(async (_name, options) => {
      const body = options?.body as { period_days: OwnerReportPeriodDays; cursor?: OwnerReportCursor };
      return { data: reportPage(body.period_days, body.cursor ?? null), error: null };
    });
    renderPerformance();
    expect(await screen.findByText("media-0")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));
    expect(await screen.findByText("media-20")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^1d$/i }));

    // The new period holds all 21 media again: its first page is the first
    // 20, and the second page loaded for the old period is gone.
    await waitFor(() => {
      expect(screen.queryByText("media-20")).not.toBeInTheDocument();
      expect(screen.getByText("media-0")).toBeInTheDocument();
      expect(screen.getAllByRole("row")).toHaveLength(21);
    });
    expect(screen.getByRole("button", { name: /Load more/i })).toBeInTheDocument();
  });

  it("offers only the periods the report can answer and dispatches 1, 30, and all on click", async () => {
    const onSelectPeriod = vi.fn();
    const { unmount } = render(<PeriodSelector selectedPeriod={1} onSelectPeriod={onSelectPeriod} />);

    // 90 and 365 days have no exact unique reach and no media window the
    // owner can act on, so they are not offered. The report itself keeps
    // serving them to the callers that ask.
    expect(screen.getByRole("button", { name: /^1d$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^30d$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /All time/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^90d$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^365d$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^1d$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^30d$/i }));
    fireEvent.click(screen.getByRole("button", { name: /All time/i }));
    expect(onSelectPeriod.mock.calls).toEqual([[1], [30], ["all"]]);
    unmount();

    vi.mocked(supabase.functions.invoke).mockImplementation(async (_name, options) => {
      const body = options?.body as { period_days: OwnerReportPeriodDays; cursor?: OwnerReportCursor };
      return { data: reportPage(body.period_days, body.cursor ?? null), error: null };
    });
    renderPerformance();
    expect(await screen.findByText("media-0")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^1d$/i }));
    await waitFor(() => {
      expect(supabase.functions.invoke).toHaveBeenCalledWith(
        "instagram-insights-report",
        expect.objectContaining({ body: expect.objectContaining({ period_days: 1 }) }),
      );
      expect(screen.getByRole("button", { name: /All time/i })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: /All time/i }));
    await waitFor(() => {
      expect(supabase.functions.invoke).toHaveBeenCalledWith(
        "instagram-insights-report",
        expect.objectContaining({ body: expect.objectContaining({ period_days: "all" }) }),
      );
    });

    const requestedPeriods = vi.mocked(supabase.functions.invoke).mock.calls.map(
      ([, options]) => (options?.body as { period_days: OwnerReportPeriodDays }).period_days,
    );
    expect(requestedPeriods).toEqual([30, 1, "all"]);
  });

  it("keeps already loaded media visible when the next page fails", async () => {
    vi.mocked(supabase.functions.invoke)
      .mockResolvedValueOnce({ data: reportPage(), error: null })
      .mockResolvedValue({
        data: null,
        error: new FunctionsHttpError(new Response(JSON.stringify({ error: "request_unavailable" }), { status: 503 })),
      });
    renderPerformance();
    expect(await screen.findByText("media-0")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("media-0")).toBeInTheDocument();
    expect(screen.queryByText("media-20")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Load more/i })).not.toBeDisabled();
  });

  it("does not carry loaded pages into a different account", async () => {
    vi.mocked(supabase.functions.invoke).mockImplementation(async (_name, options) => {
      const body = options?.body as { social_account_id: string; cursor?: OwnerReportCursor };
      if (body.social_account_id === "acc-456") {
        return {
          data: reportFixture({
            scope: { ownerId: "test-user-id", socialAccountId: "acc-456", platform: "instagram" },
            mediaSnapshots: [mediaFixture({ mediaId: "second-account-media", socialAccountId: "acc-456" })],
            baselineHistory: [], accountDaily: [], profileObservations: [],
          }),
          error: null,
        };
      }
      return { data: reportPage(30, body.cursor ?? null), error: null };
    });
    renderPerformance();
    expect(await screen.findByText("media-0")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));
    expect(await screen.findByText("media-20")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: /secondcreator/i }));

    expect(await screen.findByText("second-account-media")).toBeInTheDocument();
    expect(screen.queryByText("media-0")).not.toBeInTheDocument();
    expect(screen.queryByText("media-20")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Load more/i })).not.toBeInTheDocument();
  });
});
