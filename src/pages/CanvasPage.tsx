import { Canvas } from "@/components/canvas/Canvas";
import { useShellLayoutOptions } from "@/components/layout/ShellChromeContext";

export default function CanvasPage() {
  useShellLayoutOptions({ noPadding: true, hideFooter: true, fullBleed: true });

  return (
    <div className="h-full w-full overflow-hidden">
      <Canvas />
    </div>
  );
}
