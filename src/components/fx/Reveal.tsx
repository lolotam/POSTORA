import { createElement, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useShellInstantMotion } from "@/components/fx/shellMotion";

/** IntersectionObserver-driven fade+lift on scroll (no JS animation libs). */
export function Reveal({
  children,
  delay = 0,
  className,
  as: Tag = "div",
}: {
  children: React.ReactNode;
  delay?: number;
  className?: string;
  as?: keyof JSX.IntrinsicElements;
}) {
  const instant = useShellInstantMotion();
  const ref = useRef<HTMLElement | null>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    // Inside the Dashboard shell nothing waits for an observer callback or a stagger delay,
    // so no observer is created at all.
    if (instant) return;
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setInView(true);
          io.disconnect();
        }
      },
      // A ratio threshold can never be met by a block taller than viewport/ratio
      // (0.15 → ~6.7 viewports), which left long pages such as Agent Setup
      // invisible forever. Trigger on any overlap, inset from the bottom instead.
      { threshold: 0, rootMargin: "0px 0px -10% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [instant]);

  return createElement(Tag, {
    ref,
    style: instant ? undefined : { transitionDelay: `${delay}ms` },
    className: cn(
      !instant && "transition-all duration-700 ease-out will-change-transform motion-reduce:transition-none motion-reduce:opacity-100 motion-reduce:translate-y-0",
      instant || inView ? "opacity-100 translate-y-0" : "opacity-0 translate-y-6",
      className,
    ),
  }, children);
}

export default Reveal;
