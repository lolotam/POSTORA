import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellInstantMotionProvider } from "@/components/fx/shellMotion";
import { computeAnalyticsSummary } from "@/lib/analyticsSummary";

const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

const POSTS = [
  {
    id: "p1",
    status: "completed" as const,
    platforms: ["instagram", "facebook"],
    created_at: daysAgo(1),
    platformResults: [{ id: "r1", platform: "instagram", status: "success" as const }],
  },
  {
    id: "p2",
    status: "completed" as const,
    platforms: ["instagram"],
    created_at: daysAgo(2),
    platformResults: [{ id: "r2", platform: "instagram", status: "failed" as const }],
  },
  {
    id: "p3",
    status: "failed" as const,
    platforms: ["tiktok"],
    created_at: daysAgo(2),
    platformResults: [{ id: "r3", platform: "tiktok", status: "failed" as const }],
  },
  {
    id: "p4",
    status: "pending" as const,
    platforms: ["twitter"],
    created_at: daysAgo(0.5),
    scheduled_at: daysAgo(-1),
    platformResults: [],
  },
];

const ACCOUNTS = [
  { id: "a1", platform: "instagram", platform_username: "waleed" },
  { id: "a2", platform: "tiktok", platform_username: null },
  { id: "a3", platform: "pinterest", platform_username: "pins" },
];

// The rolling-window tests swap in a post pinned to the 7-day window edge;
// each of them restores this default fixture in its finally block so sibling
// tests keep rendering the exact counts they assert.
let postsFixture: typeof POSTS = POSTS;

vi.mock("@/hooks/usePosts", () => ({
  usePostsWithResults: () => ({ data: postsFixture, error: null }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: ACCOUNTS, error: null }),
}));

vi.mock("recharts", () => {
  const series = (name: string) =>
    function CapturedSeries(props: Record<string, unknown> & { children?: React.ReactNode }) {
      return (
        <div data-testid={`recharts-${name}`} data-is-animation-active={String(props.isAnimationActive)}>
          {props.children}
        </div>
      );
  };
  const passthrough = () => null;
  return {
    LineChart: series("LineChart"),
    PieChart: series("PieChart"),
    AreaChart: series("AreaChart"),
    BarChart: series("BarChart"),
    Line: series("Line"),
    Pie: series("Pie"),
    Area: series("Area"),
    Bar: series("Bar"),
    XAxis: passthrough,
    YAxis: passthrough,
    CartesianGrid: passthrough,
    Tooltip: passthrough,
    Legend: passthrough,
    Cell: passthrough,
    ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  };
});

vi.mock("@/lib/analyticsSummary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/analyticsSummary")>();
  return { ...actual, computeAnalyticsSummary: vi.fn(actual.computeAnalyticsSummary) };
});

const computeMock = vi.mocked(computeAnalyticsSummary);

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];

  callback: IntersectionObserverCallback;
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  trigger(isIntersecting = true): void {
    this.callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

let rafQueue: Array<() => void> = [];

function stubFrameClock(): void {
  rafQueue = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(() => cb(performance.now()));
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    rafQueue = [];
  });
}

function flushFrames(times = 6): void {
  act(() => {
    for (let i = 0; i < times; i++) {
      const pending = rafQueue;
      rafQueue = [];
      pending.forEach((cb) => cb());
    }
  });
}

function setWindowIntersectionObserver(value: unknown): void {
  (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = value;
}

function statValue(label: string): string | undefined {
  return screen.getByText(label).closest("div")?.querySelector(".text-2xl")?.textContent ?? undefined;
}

function renderPage(withInstantMotion: boolean) {
  let rendered: ReturnType<typeof render>;
  act(() => {
    rendered = render(
      <QueryClientProvider client={new QueryClient()}>
        <ShellInstantMotionProvider value={withInstantMotion}>
          <AnalyticsPage />
        </ShellInstantMotionProvider>
      </QueryClientProvider>,
    );
  });
  return rendered!;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

// jsdom keeps `visibilityState` as a getter on Document.prototype and never
// flips it, so tests override that descriptor and the returned function puts
// the original back.
function setVisibilityState(state: "visible" | "hidden"): () => void {
  const target: object = Object.prototype.hasOwnProperty.call(document, "visibilityState")
    ? document
    : Document.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(target, "visibilityState");
  Object.defineProperty(target, "visibilityState", { configurable: true, get: () => state });
  return () => {
    if (descriptor) Object.defineProperty(target, "visibilityState", descriptor);
    else delete (document as { visibilityState?: string }).visibilityState;
  };
}

// Mounting 30s before local midnight makes the one-minute tick cross the day
// boundary — the scenario the review found broken.
function midnightBoundary(base: Date): Date {
  const boundary = new Date(base);
  boundary.setHours(23, 59, 30, 0);
  return boundary;
}

// A completed post sitting 30s inside the 7-day window edge: still counted at
// the boundary instant, aged out once the clock advances a full minute.
function windowEdgePost(boundary: Date) {
  return {
    id: "p-window-edge",
    status: "completed" as const,
    platforms: ["facebook"],
    created_at: new Date(boundary.getTime() - SEVEN_DAYS_MS + 30_000).toISOString(),
    platformResults: [{ id: "r-window-edge", platform: "facebook", status: "success" as const }],
  };
}

function renderWindowAtMidnightBoundary(): Date {
  const boundary = midnightBoundary(NOW);
  postsFixture = [...POSTS, windowEdgePost(boundary)];
  vi.useFakeTimers();
  vi.setSystemTime(boundary);
  renderPage(true);
  expect(screen.getByText("Total Posts")).toBeInTheDocument();
  expect(statValue("Total Posts")).toBe("5");
  expect(computeMock).toHaveBeenCalledTimes(1);
  return boundary;
}

function restoreWindowTestState(): void {
  postsFixture = POSTS;
  vi.useRealTimers();
}

// Imported after the mocks so the page pulls in the mocked hooks and recharts.
import AnalyticsPage from "@/pages/Analytics";

const originalIntersectionObserver = window.IntersectionObserver;

describe("Analytics page runtime performance", () => {
  beforeEach(() => {
    FakeIntersectionObserver.instances = [];
    computeMock.mockClear();
    stubFrameClock();
    setWindowIntersectionObserver(FakeIntersectionObserver);
  });

  afterEach(() => {
    setWindowIntersectionObserver(originalIntersectionObserver);
    vi.unstubAllGlobals();
  });

  it("renders exact stat and account counts from a single memoized summary pass", async () => {
    const { rerender } = renderPage(true);

    expect(await screen.findByText("Total Posts")).toBeInTheDocument();
    expect(statValue("Total Posts")).toBe("4");
    expect(statValue("Published")).toBe("2");
    expect(statValue("Scheduled")).toBe("1");
    expect(statValue("Failed")).toBe("1");

    // All three connected accounts render with their username or platform
    // fallback name; per-platform post counts are asserted in the
    // analyticsSummary unit tests (the count token stays uninterpolated here).
    expect(screen.getByText("waleed")).toBeInTheDocument();
    expect(screen.getByText("TikTok")).toBeInTheDocument();
    expect(screen.getByText("pins")).toBeInTheDocument();
    expect(screen.getAllByText("{{count}} posts")).toHaveLength(3);

    // One aggregation for the whole initial render — the page used to run
    // seven separate passes per render.
    expect(computeMock).toHaveBeenCalledTimes(1);

    // An unrelated re-render must not recompute the summary.
    await act(async () => {
      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <ShellInstantMotionProvider value>
            <AnalyticsPage />
          </ShellInstantMotionProvider>
        </QueryClientProvider>,
      );
    });
    expect(computeMock).toHaveBeenCalledTimes(1);
  });

  it("mounts Row 1 eagerly and Rows 2-4 behind viewport-triggered deferred slots", async () => {
    renderPage(true);

    expect(await screen.findByTestId("recharts-LineChart")).toBeInTheDocument();
    expect(screen.getByTestId("recharts-PieChart")).toBeInTheDocument();
    expect(screen.queryByTestId("recharts-AreaChart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("recharts-BarChart")).not.toBeInTheDocument();

    // The deferred placeholders occupy the same card shell, so no layout shift.
    expect(document.querySelectorAll(".h-64 .animate-pulse")).toHaveLength(5);

    act(() => {
      FakeIntersectionObserver.instances.forEach((observer) => observer.trigger());
    });
    flushFrames();

    await waitFor(() => {
      expect(screen.getAllByTestId("recharts-AreaChart")).toHaveLength(2);
      expect(screen.getAllByTestId("recharts-BarChart")).toHaveLength(3);
    });
    expect(document.querySelectorAll(".h-64 .animate-pulse")).toHaveLength(0);
  });

  it("disables chart mount animations inside the dashboard shell", async () => {
    renderPage(true);

    act(() => {
      FakeIntersectionObserver.instances.forEach((observer) => observer.trigger());
    });
    flushFrames();

    await waitFor(() => {
      expect(screen.getAllByTestId("recharts-Bar")).toHaveLength(3);
    });

    for (const name of ["Line", "Pie", "Area", "Bar"]) {
      for (const node of screen.getAllByTestId(`recharts-${name}`)) {
        expect(node).toHaveAttribute("data-is-animation-active", "false");
      }
    }
  });

  it("keeps chart mount animations outside the dashboard shell", async () => {
    renderPage(false);

    act(() => {
      FakeIntersectionObserver.instances.forEach((observer) => observer.trigger());
    });
    flushFrames();

    await waitFor(() => {
      expect(screen.getAllByTestId("recharts-Bar")).toHaveLength(3);
    });

    for (const name of ["Line", "Pie", "Area", "Bar"]) {
      for (const node of screen.getAllByTestId(`recharts-${name}`)) {
        expect(node).toHaveAttribute("data-is-animation-active", "true");
      }
    }
  });

  it("recomputes the summary when a visible tab crosses midnight so an aged post drops out", () => {
    const restoreVisibility = setVisibilityState("visible");
    try {
      const boundary = renderWindowAtMidnightBoundary();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });

      expect(computeMock).toHaveBeenCalledTimes(2);
      expect(computeMock.mock.calls[1]?.[2]).toEqual(new Date(boundary.getTime() + 60_000));
      expect(statValue("Total Posts")).toBe("4");
    } finally {
      restoreVisibility();
      restoreWindowTestState();
    }
  });

  it("defers the window refresh while hidden and refreshes immediately on return to visibility", () => {
    const restoreVisibility = setVisibilityState("hidden");
    try {
      const boundary = renderWindowAtMidnightBoundary();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(computeMock).toHaveBeenCalledTimes(1);
      expect(statValue("Total Posts")).toBe("5");

      act(() => {
        restoreVisibility();
        document.dispatchEvent(new Event("visibilitychange"));
      });

      expect(computeMock).toHaveBeenCalledTimes(2);
      expect(computeMock.mock.calls[1]?.[2]).toEqual(new Date(boundary.getTime() + 60_000));
      expect(statValue("Total Posts")).toBe("4");
    } finally {
      restoreVisibility();
      restoreWindowTestState();
    }
  });

  it("keeps unrelated re-renders within the same minute from recomputing the summary", () => {
    try {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { rerender } = renderPage(true);
      expect(computeMock).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      act(() => {
        rerender(
          <QueryClientProvider client={new QueryClient()}>
            <ShellInstantMotionProvider value>
              <AnalyticsPage />
            </ShellInstantMotionProvider>
          </QueryClientProvider>,
        );
      });

      expect(computeMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
