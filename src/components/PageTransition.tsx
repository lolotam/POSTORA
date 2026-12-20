import { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useShellInstantMotion } from "@/components/fx/shellMotion";

interface PageTransitionProps {
  children: ReactNode;
  className?: string;
}

export type TransitionType = "default" | "fade" | "slideUp" | "scale";

interface PageTransitionWithTypeProps extends PageTransitionProps {
  type?: TransitionType;
}

export function PageTransition({ 
  children, 
  className = "",
}: PageTransitionWithTypeProps) {
  // Dashboard shell routes paint as soon as they commit: the 500ms fade-in is marketing
  // motion, and inside the shell it delayed an already-warm page past its chunk load.
  // Reduced-motion users lose the fade everywhere, not only inside the shell.
  const instant = useShellInstantMotion();
  return (
    <div className={cn(instant ? null : "animate-fade-in motion-reduce:animate-none", className)}>
      {children}
    </div>
  );
}

// Staggered children wrapper — CSS-only version
export function StaggerContainer({ 
  children, 
  className = "",
}: PageTransitionProps & { delay?: number }) {
  return (
    <div className={`animate-fade-in ${className}`}>
      {children}
    </div>
  );
}

// Individual stagger item — CSS-only version
export function StaggerItem({ 
  children, 
  className = "" 
}: PageTransitionProps) {
  return (
    <div className={`animate-fade-in ${className}`}>
      {children}
    </div>
  );
}
