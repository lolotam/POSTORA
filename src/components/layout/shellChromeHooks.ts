import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  type MouseEvent,
  type MutableRefObject,
} from "react";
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

export interface ShellNavigationGuard {
  ownerPathname: string;
  isDirty: boolean;
  requestDiscard: (
    proceed: () => void,
    destination?: string,
    cancel?: () => void,
  ) => boolean | void;
}

export interface ShellChromeContextValue {
  registration: ShellChromeRegistration | null;
  setRegistration: (next: ShellChromeRegistration | null) => void;
  navigationGuard: ShellNavigationGuard | null;
  setNavigationGuard: (next: ShellNavigationGuard | null) => void;
  navigationGuardRef?: MutableRefObject<ShellNavigationGuard | null>;
  allowNextNavigation?: () => void;
  consumeNavigationBypass?: () => boolean;
  registerBlockerReset?: (reset: (() => void) | null) => void;
  resetBlockedNavigation?: () => void;
  registerBlockedDismiss?: (dismiss: () => void) => number | null;
  clearBlockedDismiss?: (attemptId: number) => void;
}

function normalizeGuardPathname(pathname: string): string {
  return pathname.replace(/\/+$/, "").toLowerCase();
}

/**
 * Omits the destination string when staying on `/canvas` switches to a different
 * non-empty workflow `id`, so Canvas's same-pathname bypass cannot discard unsaved
 * draft edits during Back/Forward or shell navigation without prompting first.
 */
export function resolveShellGuardDestination(
  currentLocation: { pathname: string; search: string },
  destination?: string,
): string | undefined {
  if (!destination) return undefined;
  const parsed = new URL(destination, "http://local");
  if (
    normalizeGuardPathname(currentLocation.pathname) === "/canvas" &&
    normalizeGuardPathname(parsed.pathname) === "/canvas"
  ) {
    const currentId = new URLSearchParams(currentLocation.search).get("id");
    const nextId = parsed.searchParams.get("id");
    if (nextId && nextId !== currentId) {
      return undefined;
    }
  }
  return destination;
}

export const ShellChromeStateContext = createContext<ShellChromeContextValue | null>(null);

/**
 * Reads shell chrome options only when they were registered for the active pathname,
 * so an outgoing page's fullBleed/noPadding/hideFooter never leaks onto the destination
 * route while its chunk loads or before layout effects clean up.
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
 * the enclosing shell layout. Runs before paint to prevent chrome layout flash.
 */
export function useShellLayoutOptions({
  noPadding = false,
  hideFooter = false,
  fullBleed = false,
}: ShellChromeOptions) {
  const { pathname } = useLocation();
  const ctx = useContext(ShellChromeStateContext);
  const setRegistration = ctx?.setRegistration;

  useLayoutEffect(() => {
    if (!setRegistration) return;
    setRegistration({
      ownerPathname: pathname,
      options: { noPadding, hideFooter, fullBleed },
    });
    return () => setRegistration(null);
  }, [setRegistration, pathname, noPadding, hideFooter, fullBleed]);
}

/**
 * Registers the active page's unsaved-changes discard guard with the enclosing shell
 * so rail links, header shortcuts, and the Ctrl+K page finder prompt before discarding edits.
 */
export function useRegisterShellNavigationGuard(
  isDirty: boolean,
  requestDiscard: (
    proceed: () => void,
    destination?: string,
    cancel?: () => void,
  ) => boolean | void,
) {
  const { pathname } = useLocation();
  const ctx = useContext(ShellChromeStateContext);
  const setNavigationGuard = ctx?.setNavigationGuard;
  const navigationGuardRef = ctx?.navigationGuardRef;

  useLayoutEffect(() => {
    if (!setNavigationGuard) return;
    const nextGuard: ShellNavigationGuard = {
      ownerPathname: pathname,
      isDirty,
      requestDiscard,
    };
    if (navigationGuardRef) {
      navigationGuardRef.current = nextGuard;
    }
    setNavigationGuard(nextGuard);
    return () => {
      if (navigationGuardRef) {
        navigationGuardRef.current = null;
      }
      setNavigationGuard(null);
    };
  }, [setNavigationGuard, navigationGuardRef, pathname, isDirty, requestDiscard]);
}

function isModifiedClick(event: MouseEvent): boolean {
  return (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

/**
 * Returns shell navigation interceptors that yield to an active dirty-form guard
 * registered for the current pathname.
 */
export function useShellNavigationGuard() {
  const { pathname, search } = useLocation();
  const ctx = useContext(ShellChromeStateContext);
  const navigationGuard = ctx?.navigationGuard ?? null;
  const allowNextNavigation = ctx?.allowNextNavigation;

  const interceptNavigation = useCallback(
    (proceed: () => void, destination?: string): boolean => {
      if (!navigationGuard || navigationGuard.ownerPathname !== pathname || !navigationGuard.isDirty) {
        return false;
      }
      const approvedProceed = () => {
        allowNextNavigation?.();
        proceed();
      };
      const guardDestination = resolveShellGuardDestination({ pathname, search }, destination);
      const shouldBlock = navigationGuard.requestDiscard(approvedProceed, guardDestination) !== false;
      if (!shouldBlock) {
        // An unblocked in-shell navigation (e.g. same-editor tab link) proceeds via
        // Link/navigate right after this returns; bypass the Data Router blocker for it.
        allowNextNavigation?.();
      }
      return shouldBlock;
    },
    [allowNextNavigation, navigationGuard, pathname, search],
  );

  const guardLinkClick = useCallback(
    (event: MouseEvent, proceed: () => void, beforeNavigate?: () => void, destination?: string) => {
      if (isModifiedClick(event)) return;
      beforeNavigate?.();
      if (interceptNavigation(proceed, destination)) {
        event.preventDefault();
      }
    },
    [interceptNavigation],
  );

  return { interceptNavigation, guardLinkClick };
}
