import { useState, type ReactNode } from "react";
import {
  ShellChromeStateContext,
  type ShellChromeOptions,
} from "@/components/layout/shellChromeHooks";

/** Provides mutable layout chrome overrides (full-bleed, no-padding, hide-footer) for active routes. */
export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<ShellChromeOptions>({});
  return (
    <ShellChromeStateContext.Provider value={{ options, setOptions }}>
      {children}
    </ShellChromeStateContext.Provider>
  );
}
