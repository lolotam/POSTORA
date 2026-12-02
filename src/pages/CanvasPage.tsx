import { Canvas } from "@/components/canvas/Canvas";
import { useShellLayoutOptions } from "@/components/layout/shellChromeHooks";

export default function CanvasPage() {
  useShellLayoutOptions({ noPadding: true, hideFooter: true, fullBleed: true });

  return (
    <div className="flex-1 min-h-0 h-full w-full overflow-hidden">
      <Canvas />
    </div>
  );
}
