import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PageTransition } from "@/components/PageTransition";
import { ShellInstantMotionProvider } from "@/components/fx/shellMotion";

function wrapperOf(text: string) {
  return screen.getByText(text).parentElement as HTMLElement;
}

describe("PageTransition motion", () => {
  it("fades a route outside the Dashboard shell and drops the fade under reduced motion", () => {
    render(
      <PageTransition>
        <span>page</span>
      </PageTransition>,
    );

    const wrapper = wrapperOf("page");
    expect(wrapper.className).toContain("animate-fade-in");
    expect(wrapper.className).toContain("motion-reduce:animate-none");
  });

  it("renders a route inside the Dashboard shell with no fade at all", () => {
    render(
      <ShellInstantMotionProvider value>
        <PageTransition className="flex min-h-0 flex-1 flex-col">
          <span>page</span>
        </PageTransition>
      </ShellInstantMotionProvider>,
    );

    const wrapper = wrapperOf("page");
    expect(wrapper.className).not.toContain("animate-fade-in");
    expect(wrapper.className).toContain("flex-1");
  });
});
