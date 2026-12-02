import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export interface ShellChromeOptions {
  noPadding?: boolean;
  hideFooter?: boolean;
  fullBleed?: boolean;
}

interface ShellChromeContextValue {
  options: ShellChromeOptions;
  setOptions: (next: ShellChromeOptions) => void;
}

const ShellChromeContext = createContext<ShellChromeContextValue | null>(null);

export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<ShellChromeOptions>({});
  return (
    <ShellChromeContext.Provider value={{ options, setOptions }}>
      {children}
    </ShellChromeContext.Provider>
  );
}

export function useShellChromeOptions(): ShellChromeOptions {
  return useContext(ShellChromeContext)?.options ?? {};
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
  const ctx = useContext(ShellChromeContext);
  const setOptions = ctx?.setOptions;

  useEffect(() => {
    if (!setOptions) return;
    setOptions({ noPadding, hideFooter, fullBleed });
    return () => setOptions({});
  }, [setOptions, noPadding, hideFooter, fullBleed]);
}
