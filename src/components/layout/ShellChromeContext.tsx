import { useMemo, useState, type ReactNode } from "react";
import {
  ShellChromeStateContext,
  type ShellChromeRegistration,
  type ShellNavigationGuard,
} from "@/components/layout/shellChromeHooks";

/** Provides pathname-scoped layout chrome overrides and unsaved-navigation guards for active routes. */
export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<ShellChromeRegistration | null>(null);
  const [navigationGuard, setNavigationGuard] = useState<ShellNavigationGuard | null>(null);
  const value = useMemo(
    () => ({ registration, setRegistration, navigationGuard, setNavigationGuard }),
    [registration, navigationGuard],
  );
  return (
    <ShellChromeStateContext.Provider value={value}>
      {children}
    </ShellChromeStateContext.Provider>
  );
}
