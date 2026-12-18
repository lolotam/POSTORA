import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Reveal } from "../Reveal";
import { ShellInstantMotionProvider } from "../shellMotion";

type Callback = (entries: Array<Partial<IntersectionObserverEntry>>) => void;

const original = window.IntersectionObserver;

function captureObserver() {
  const captured: { callback?: Callback; options?: IntersectionObserverInit } = {};
  window.IntersectionObserver = class {
    constructor(callback: Callback, options?: IntersectionObserverInit) {
      captured.callback = callback;
      captured.options = options;
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof IntersectionObserver;
  return captured;
}

describe("Reveal", () => {
  afterEach(() => {
    window.IntersectionObserver = original;
  });

  // A ratio threshold is unreachable for a block taller than viewport/ratio, which
  // kept the whole Agent Setup form at opacity-0 on short screens.
  it("asks for any overlap rather than a share of the block's height", () => {
    const captured = captureObserver();
    render(<Reveal>content</Reveal>);
    expect(captured.options?.threshold).toBe(0);
  });

  it("reveals a tall block once any part of it intersects", () => {
    const captured = captureObserver();
    render(<Reveal>content</Reveal>);
    const block = screen.getByText("content");
    expect(block.className).toContain("opacity-0");

    act(() => captured.callback?.([{ isIntersecting: true, intersectionRatio: 0.05 }]));

    expect(block.className).toContain("opacity-100");
  });

  it("keeps the stagger delay and the hidden start state outside the Dashboard shell", () => {
    const captured = captureObserver();
    render(<Reveal delay={240}>content</Reveal>);
    const block = screen.getByText("content");

    expect(captured.callback).toBeDefined();
    expect(block).toHaveStyle({ transitionDelay: "240ms" });
    expect(block.className).toContain("opacity-0");
    // Reduced motion keeps the reveal without the 700ms transition or the hidden start state.
    expect(block.className).toContain("motion-reduce:transition-none");
    expect(block.className).toContain("motion-reduce:opacity-100");
  });

  it("renders revealed with no observer and no delay inside the Dashboard shell", () => {
    const captured = captureObserver();
    render(
      <ShellInstantMotionProvider value>
        <Reveal delay={240}>content</Reveal>
      </ShellInstantMotionProvider>,
    );
    const block = screen.getByText("content");

    expect(captured.callback).toBeUndefined();
    expect(block.className).toContain("opacity-100");
    expect(block.className).not.toContain("opacity-0");
    expect(block.className).not.toContain("duration-700");
    expect(block).not.toHaveAttribute("style");
  });
});
