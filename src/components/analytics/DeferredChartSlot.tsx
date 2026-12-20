import { memo, useEffect, useRef, useState } from "react";
import { startTransition } from "react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

interface DeferredChartSlotProps {
  /** 1-based mount order; each extra index defers the mount one more frame. */
  staggerIndex: number;
  /** Chart heading shown by the placeholder so the skeleton matches the real card. */
  title?: string;
  children: React.ReactNode;
}

/**
 * Mounts its child chart only once it is near the viewport, so navigating to
 * /analytics paints in one commit instead of laying out seven charts and
 * running seven concurrent Recharts animation loops at once.
 *
 * The placeholder is sized exactly like the real card (title row + h-64 body),
 * so swapping placeholder for chart causes no layout shift. An observer with a
 * 200px pre-roll fires while the user scrolls toward the chart; the mount is
 * then staggered `staggerIndex` animation frames apart — on tall viewports all
 * five deferred slots can be near the viewport at once, and staggering keeps
 * them out of a single frame. Once mounted a slot stays mounted.
 */
export const DeferredChartSlot = memo(function DeferredChartSlot({
  staggerIndex,
  title,
  children,
}: DeferredChartSlotProps) {
  const [ready, setReady] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (ready) return;

    let frame: number | null = null;
    let observer: IntersectionObserver | null = null;

    const scheduleMount = () => {
      let remainingFrames = staggerIndex;
      const step = () => {
        if (remainingFrames > 0) {
          remainingFrames -= 1;
          frame = requestAnimationFrame(step);
          return;
        }
        startTransition(() => setReady(true));
      };
      step();
    };

    if (typeof IntersectionObserver === "undefined") {
      scheduleMount();
    } else {
      observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          observer?.disconnect();
          observer = null;
          scheduleMount();
        },
        { rootMargin: "200px 0px" },
      );
      if (hostRef.current) observer.observe(hostRef.current);
    }

    return () => {
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [ready, staggerIndex]);

  if (ready) return <>{children}</>;

  return (
    <div ref={hostRef}>
      <Card className="p-6 bg-card/50 border-border">
        {title && (
          <div className="flex items-center gap-2 mb-6">
            <h3 className="font-semibold">{title}</h3>
          </div>
        )}
        <div className="h-64">
          <Skeleton className="h-full w-full" />
        </div>
      </Card>
    </div>
  );
});
