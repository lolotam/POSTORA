import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredChartSlot } from "../DeferredChartSlot";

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

let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
let rafIdCounter = 0;

function stubFrameClock(): void {
  rafQueue = [];
  rafIdCounter = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafIdCounter += 1;
    rafQueue.push({ id: rafIdCounter, cb });
    return rafIdCounter;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafQueue = rafQueue.filter((entry) => entry.id !== id);
  });
}

/** Runs one animation frame's worth of scheduled callbacks. */
function flushFrame(): void {
  act(() => {
    const pending = rafQueue;
    rafQueue = [];
    pending.forEach(({ cb }) => cb(performance.now()));
  });
}

function renderSlot(overrides: Partial<{ staggerIndex: number; title: string }> = {}): void {
  render(
    <DeferredChartSlot staggerIndex={overrides.staggerIndex ?? 1} title={overrides.title ?? "Deferred Chart"}>
      <div data-testid="real-chart">real chart body</div>
    </DeferredChartSlot>,
  );
}

function setWindowIntersectionObserver(value: unknown): void {
  // setup.ts installs the global as a writable but non-configurable property,
  // so it is replaced by assignment rather than redefinition.
  (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = value;
}

const originalIntersectionObserver = window.IntersectionObserver;

describe("DeferredChartSlot", () => {
  beforeEach(() => {
    FakeIntersectionObserver.instances = [];
    stubFrameClock();
    setWindowIntersectionObserver(FakeIntersectionObserver);
  });

  afterEach(() => {
    setWindowIntersectionObserver(originalIntersectionObserver);
    vi.unstubAllGlobals();
    rafQueue = [];
  });

  it("shows a matching skeleton placeholder before the viewport trigger", () => {
    renderSlot();

    expect(screen.getByText("Deferred Chart")).toBeInTheDocument();
    expect(screen.queryByTestId("real-chart")).not.toBeInTheDocument();
    expect(document.querySelector(".h-64 .animate-pulse")).not.toBeNull();
  });

  it("mounts the real chart on intersection and disconnects the observer", () => {
    renderSlot({ staggerIndex: 1 });
    const observer = FakeIntersectionObserver.instances[0];

    observer.trigger();
    flushFrame();

    expect(screen.getByTestId("real-chart")).toBeInTheDocument();
    expect(screen.getByText("real chart body")).toBeInTheDocument();
    expect(screen.queryByText("Deferred Chart")).not.toBeInTheDocument();
    expect(observer.disconnect).toHaveBeenCalled();
  });

  it("delays the mount by staggerIndex frames", () => {
    renderSlot({ staggerIndex: 3 });
    FakeIntersectionObserver.instances[0].trigger();

    flushFrame();
    expect(screen.queryByTestId("real-chart")).not.toBeInTheDocument();
    flushFrame();
    expect(screen.queryByTestId("real-chart")).not.toBeInTheDocument();
    flushFrame();
    expect(screen.getByTestId("real-chart")).toBeInTheDocument();
  });

  it("stays mounted after the slot leaves the viewport again", () => {
    renderSlot({ staggerIndex: 1 });
    const observer = FakeIntersectionObserver.instances[0];
    observer.trigger();
    flushFrame();

    expect(screen.getByTestId("real-chart")).toBeInTheDocument();
    observer.trigger(false);
    flushFrame();
    expect(screen.getByTestId("real-chart")).toBeInTheDocument();
  });

  it("mounts without an observer when IntersectionObserver is unavailable", () => {
    setWindowIntersectionObserver(undefined);
    renderSlot({ staggerIndex: 2 });

    flushFrame();
    expect(screen.queryByTestId("real-chart")).not.toBeInTheDocument();
    flushFrame();
    expect(screen.getByTestId("real-chart")).toBeInTheDocument();
  });

  it("cancels a pending stagger frame and disconnects the observer on unmount", () => {
    const { unmount } = render(
      <DeferredChartSlot staggerIndex={2}>
        <div data-testid="real-chart" />
      </DeferredChartSlot>,
    );
    const observer = FakeIntersectionObserver.instances[0];

    observer.trigger();
    flushFrame();
    expect(rafQueue).toHaveLength(1);

    unmount();
    expect(observer.disconnect).toHaveBeenCalled();
    expect(rafQueue).toHaveLength(0);

    flushFrame();
  });

  it("renders the placeholder card with the same shell classes as the real charts", () => {
    renderSlot();

    const card = document.querySelector(".h-64")?.closest(".rounded-lg, [class*='bg-card/50']");
    expect(card?.className).toContain("bg-card/50");
    expect(card?.className).toContain("border-border");
  });
});
