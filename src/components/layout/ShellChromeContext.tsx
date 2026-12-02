import { useState, type ReactNode } from "react";
import {
  ShellChromeStateContext,
  type ShellChromeRegistration,
} from "@/components/layout/shellChromeHooks";

/** Provides pathname-scoped layout chrome overrides for active routes. */
export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<ShellChromeRegistration | null>(null);
  return (
    <ShellChromeStateContext.Provider value={{ registration, setRegistration }}>
      {children}
    </ShellChromeStateContext.Provider>
  );
}
