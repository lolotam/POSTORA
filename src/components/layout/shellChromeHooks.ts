import { createContext, useContext, useEffect } from "react";

export interface ShellChromeOptions {
  noPadding?: boolean;
  hideFooter?: boolean;
  fullBleed?: boolean;
}

export interface ShellChromeContextValue {
  options: ShellChromeOptions;
  setOptions: (next: ShellChromeOptions) => void;
}

export const ShellChromeStateContext = createContext<ShellChromeContextValue | null>(null);

export function useShellChromeOptions(): ShellChromeOptions {
  return useContext(ShellChromeStateContext)?.options ?? {};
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
  const ctx = useContext(ShellChromeStateContext);
  const setOptions = ctx?.setOptions;

  useEffect(() => {
    if (!setOptions) return;
    setOptions({ noPadding, hideFooter, fullBleed });
    return () => setOptions({});
  }, [setOptions, noPadding, hideFooter, fullBleed]);
}
