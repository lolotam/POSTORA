import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  UNSAFE_DataRouterContext,
  useBlocker,
  useLocation,
  type BlockerFunction,
} from "react-router-dom";
import {
  ShellChromeStateContext,
  type ShellChromeRegistration,
  type ShellNavigationGuard,
} from "@/components/layout/shellChromeHooks";

function ActiveDataRouterBlocker() {
  const location = useLocation();
  const ctx = useContext(ShellChromeStateContext);
  const navigationGuard = ctx?.navigationGuard ?? null;
  const navigationGuardRef = ctx?.navigationGuardRef;
  const consumeNavigationBypass = ctx?.consumeNavigationBypass;
  const registerBlockerReset = ctx?.registerBlockerReset;

  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      if (consumeNavigationBypass?.()) {
        return false;
      }
      const activeGuard = navigationGuardRef?.current ?? navigationGuard;
      if (!activeGuard || !activeGuard.isDirty) {
        return false;
      }
      if (activeGuard.ownerPathname !== currentLocation.pathname) {
        return false;
      }
      if (
        currentLocation.pathname === nextLocation.pathname &&
        currentLocation.search === nextLocation.search &&
        currentLocation.hash === nextLocation.hash
      ) {
        return false;
      }
      return true;
    },
    [consumeNavigationBypass, navigationGuard, navigationGuardRef],
  );

  const blocker = useBlocker(shouldBlock);
  const lastHandledBlockerRef = useRef<typeof blocker | null>(null);
  // Tracks blockers already settled via proceed()/reset() so an urgent React render
  // (e.g. setDirty(false)) committing before RouterProvider's startTransition update
  // never calls proceed()/reset() a second time on the stale blocker snapshot.
  const settledBlockerRef = useRef<typeof blocker | null>(null);

  const proceedBlocker = useCallback((target: typeof blocker) => {
    if (target.state !== "blocked" || settledBlockerRef.current === target) {
      return;
    }
    settledBlockerRef.current = target;
    target.proceed();
  }, []);

  const resetBlocker = useCallback((target: typeof blocker) => {
    if (target.state !== "blocked" || settledBlockerRef.current === target) {
      return;
    }
    settledBlockerRef.current = target;
    target.reset();
  }, []);

  useEffect(() => () => registerBlockerReset?.(null), [registerBlockerReset]);

  useEffect(() => {
    if (blocker.state !== "blocked") {
      registerBlockerReset?.(null);
      lastHandledBlockerRef.current = null;
      settledBlockerRef.current = null;
      return;
    }

    registerBlockerReset?.(() => resetBlocker(blocker));

    if (!navigationGuard || navigationGuard.ownerPathname !== location.pathname) {
      resetBlocker(blocker);
      return;
    }

    if (!navigationGuard.isDirty) {
      proceedBlocker(blocker);
      return;
    }

    if (lastHandledBlockerRef.current === blocker) {
      return;
    }
    lastHandledBlockerRef.current = blocker;

    const destination = `${blocker.location.pathname}${blocker.location.search}${blocker.location.hash}`;
    const blocked = navigationGuard.requestDiscard(
      () => proceedBlocker(blocker),
      destination,
      () => resetBlocker(blocker),
    );
    if (blocked === false) {
      proceedBlocker(blocker);
    }
  }, [
    blocker,
    location.pathname,
    navigationGuard,
    proceedBlocker,
    registerBlockerReset,
    resetBlocker,
  ]);

  return null;
}

/** Guards history/router navigations only when mounted inside a Data Router. */
function ShellNavigationBlocker() {
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  if (!dataRouterContext) return null;
  return <ActiveDataRouterBlocker />;
}

/** Provides pathname-scoped layout chrome overrides and unsaved-navigation guards for active routes. */
export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<ShellChromeRegistration | null>(null);
  const [navigationGuard, setNavigationGuardState] = useState<ShellNavigationGuard | null>(null);
  const navigationGuardRef = useRef<ShellNavigationGuard | null>(null);
  const bypassNextNavigationRef = useRef(false);
  const bypassClearScheduledRef = useRef(false);
  const blockerResetRef = useRef<(() => void) | null>(null);

  const setNavigationGuard = useCallback((next: ShellNavigationGuard | null) => {
    navigationGuardRef.current = next;
    setNavigationGuardState(next);
  }, []);

  const allowNextNavigation = useCallback(() => {
    bypassNextNavigationRef.current = true;
    if (!bypassClearScheduledRef.current) {
      bypassClearScheduledRef.current = true;
      queueMicrotask(() => {
        bypassClearScheduledRef.current = false;
        bypassNextNavigationRef.current = false;
      });
    }
  }, []);

  const consumeNavigationBypass = useCallback(() => {
    if (!bypassNextNavigationRef.current) return false;
    bypassNextNavigationRef.current = false;
    return true;
  }, []);

  const registerBlockerReset = useCallback((reset: (() => void) | null) => {
    blockerResetRef.current = reset;
  }, []);

  const resetBlockedNavigation = useCallback(() => {
    blockerResetRef.current?.();
  }, []);

  const value = useMemo(
    () => ({
      registration,
      setRegistration,
      navigationGuard,
      setNavigationGuard,
      navigationGuardRef,
      allowNextNavigation,
      consumeNavigationBypass,
      registerBlockerReset,
      resetBlockedNavigation,
    }),
    [
      registration,
      navigationGuard,
      setNavigationGuard,
      allowNextNavigation,
      consumeNavigationBypass,
      registerBlockerReset,
      resetBlockedNavigation,
    ],
  );
  return (
    <ShellChromeStateContext.Provider value={value}>
      <ShellNavigationBlocker />
      {children}
    </ShellChromeStateContext.Provider>
  );
}
