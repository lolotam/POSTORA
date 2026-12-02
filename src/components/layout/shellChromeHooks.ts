import { createContext, useContext, useEffect } from "react";
import { useLocation } from "react-router-dom";

export interface ShellChromeOptions {
  noPadding?: boolean;
  hideFooter?: boolean;
  fullBleed?: boolean;
}

export interface ShellChromeRegistration {
  ownerPathname: string;
  options: ShellChromeOptions;
}

export interface ShellChromeContextValue {
  registration: ShellChromeRegistration | null;
  setRegistration: (next: ShellChromeRegistration | null) => void;
}

export const ShellChromeStateContext = createContext<ShellChromeContextValue | null>(null);

/**
 * Reads shell chrome options only when they were registered for the active pathname,
 * so an outgoing page's fullBleed/noPadding/hideFooter never leaks onto the destination
 * route while its chunk loads or before passive effects clean up.
 */
export function useShellChromeOptions(): ShellChromeOptions {
  const { pathname } = useLocation();
  const registration = useContext(ShellChromeStateContext)?.registration;
  if (!registration || registration.ownerPathname !== pathname) {
    return {};
  }
  return registration.options;
}

/**
 * Allows an in-shell screen (e.g. Canvas or the WhatsApp sub-app) to opt out of
 * standard padding/footer or claim a full-bleed viewport container without remounting
 * the enclosing shell layout.
 */
export function useShellLayoutOptions({
  noPadding = false,
  hideFooter = false,
  fullBleed = false,
}: ShellChromeOptions) {
  const { pathname } = useLocation();
  const ctx = useContext(ShellChromeStateContext);
  const setRegistration = ctx?.setRegistration;

  useEffect(() => {
    if (!setRegistration) return;
    setRegistration({
      ownerPathname: pathname,
      options: { noPadding, hideFooter, fullBleed },
    });
    return () => setRegistration(null);
  }, [setRegistration, pathname, noPadding, hideFooter, fullBleed]);
}
