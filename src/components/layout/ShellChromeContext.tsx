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
  resolveShellGuardDestination,
  ShellChromeStateContext,
  type ShellChromeRegistration,
  type ShellNavigationGuard,
} from "@/components/layout/shellChromeHooks";

interface BlockerAttemptController {
  beginBlockerAttempt: (canProceed: () => boolean) => number;
  endBlockerAttempt: (attemptId: number) => void;
  dismissBlockerAttempt: (attemptId: number) => void;
  registerHasBlockedBlocker: (hasBlocked: (() => boolean) | null) => void;
}

function ActiveDataRouterBlocker({
  beginBlockerAttempt,
  endBlockerAttempt,
  dismissBlockerAttempt,
  registerHasBlockedBlocker,
}: BlockerAttemptController) {
  const location = useLocation();
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const ctx = useContext(ShellChromeStateContext);
  const navigationGuard = ctx?.navigationGuard ?? null;
  const navigationGuardRef = ctx?.navigationGuardRef;
  const consumeNavigationBypass = ctx?.consumeNavigationBypass;
  const registerBlockerReset = ctx?.registerBlockerReset;
  // Incremented on every router navigation check so an older blocked callback cannot
  // replay after a new navigation begins (even before React commits the new state).
  const navigationSeqRef = useRef(0);

  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      navigationSeqRef.current += 1;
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
  const latestBlockerRef = useRef<typeof blocker | null>(null);
  latestBlockerRef.current = blocker;
  const lastHandledBlockerRef = useRef<typeof blocker | null>(null);
  // Tracks blockers already settled via proceed()/reset() so an urgent React render
  // (e.g. setDirty(false)) committing before RouterProvider's startTransition update
  // never calls proceed()/reset() a second time on the stale blocker snapshot.
  const settledBlockerRef = useRef<typeof blocker | null>(null);
  const activePromptRef = useRef<{ blocker: typeof blocker; attemptId: number } | null>(null);

  const isCurrentLiveBlocker = useCallback(
    (target: typeof blocker, expectedSeq?: number) => {
      if (target.state !== "blocked" || settledBlockerRef.current === target) {
        return false;
      }
      if (latestBlockerRef.current !== null && latestBlockerRef.current !== target) {
        return false;
      }
      if (expectedSeq !== undefined && navigationSeqRef.current !== expectedSeq) {
        return false;
      }
      const liveBlockers = dataRouterContext?.router?.state?.blockers;
      if (liveBlockers) {
        for (const liveBlocker of liveBlockers.values()) {
          if (liveBlocker === target) {
            return true;
          }
        }
        return false;
      }
      return true;
    },
    [dataRouterContext],
  );

  const proceedBlocker = useCallback(
    (target: typeof blocker, expectedSeq?: number) => {
      if (!isCurrentLiveBlocker(target, expectedSeq)) {
        return;
      }
      settledBlockerRef.current = target;
      target.proceed();
    },
    [isCurrentLiveBlocker],
  );

  const resetBlocker = useCallback(
    (target: typeof blocker, expectedSeq?: number) => {
      if (!isCurrentLiveBlocker(target, expectedSeq)) {
        return;
      }
      settledBlockerRef.current = target;
      target.reset();
    },
    [isCurrentLiveBlocker],
  );

  const hasBlockedRouterBlocker = useCallback(() => {
    const liveBlockers = dataRouterContext?.router?.state?.blockers;
    if (liveBlockers) {
      for (const liveBlocker of liveBlockers.values()) {
        if (liveBlocker.state === "blocked" && liveBlocker !== settledBlockerRef.current) {
          return true;
        }
      }
      return false;
    }
    return (
      latestBlockerRef.current?.state === "blocked" &&
      settledBlockerRef.current !== latestBlockerRef.current
    );
  }, [dataRouterContext]);

  useEffect(() => {
    registerHasBlockedBlocker(hasBlockedRouterBlocker);
    return () => registerHasBlockedBlocker(null);
  }, [hasBlockedRouterBlocker, registerHasBlockedBlocker]);

  const dismissStalePromptIfSuperseded = useCallback(() => {
    const active = activePromptRef.current;
    if (!active) return;
    activePromptRef.current = null;
    if (settledBlockerRef.current !== active.blocker) {
      dismissBlockerAttempt(active.attemptId);
    }
  }, [dismissBlockerAttempt]);

  useEffect(() => {
    return () => {
      registerBlockerReset?.(null);
      dismissStalePromptIfSuperseded();
    };
  }, [dismissStalePromptIfSuperseded, registerBlockerReset]);

  useEffect(() => {
    if (blocker.state !== "blocked") {
      registerBlockerReset?.(null);
      dismissStalePromptIfSuperseded();
      lastHandledBlockerRef.current = null;
      settledBlockerRef.current = null;
      return;
    }

    if (!isCurrentLiveBlocker(blocker)) {
      registerBlockerReset?.(null);
      dismissStalePromptIfSuperseded();
      return;
    }

    const attemptSeq = navigationSeqRef.current;
    registerBlockerReset?.(() => resetBlocker(blocker, attemptSeq));

    const activeGuard = navigationGuardRef?.current ?? navigationGuard;
    if (!activeGuard || activeGuard.ownerPathname !== location.pathname) {
      dismissStalePromptIfSuperseded();
      resetBlocker(blocker, attemptSeq);
      return;
    }

    if (!activeGuard.isDirty) {
      dismissStalePromptIfSuperseded();
      proceedBlocker(blocker, attemptSeq);
      return;
    }

    if (lastHandledBlockerRef.current === blocker) {
      return;
    }
    lastHandledBlockerRef.current = blocker;

    // Close any open discard prompt from an earlier blocked transition before evaluating the new one.
    dismissStalePromptIfSuperseded();

    const destination = resolveShellGuardDestination(location, blocker.location);
    const attemptId = beginBlockerAttempt(() => isCurrentLiveBlocker(blocker, attemptSeq));
    activePromptRef.current = { blocker, attemptId };

    let blocked: boolean | void;
    try {
      blocked = activeGuard.requestDiscard(
        () => proceedBlocker(blocker, attemptSeq),
        destination,
        () => resetBlocker(blocker, attemptSeq),
      );
    } finally {
      endBlockerAttempt(attemptId);
    }

    if (blocked === false) {
      activePromptRef.current = null;
      dismissBlockerAttempt(attemptId);
      proceedBlocker(blocker, attemptSeq);
    }
  }, [
    beginBlockerAttempt,
    blocker,
    dismissBlockerAttempt,
    dismissStalePromptIfSuperseded,
    endBlockerAttempt,
    isCurrentLiveBlocker,
    location,
    navigationGuard,
    navigationGuardRef,
    proceedBlocker,
    registerBlockerReset,
    resetBlocker,
  ]);

  return null;
}

/** Guards history/router navigations only when mounted inside a Data Router. */
function ShellNavigationBlocker(controller: BlockerAttemptController) {
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  if (!dataRouterContext) return null;
  return <ActiveDataRouterBlocker {...controller} />;
}

/** Provides pathname-scoped layout chrome overrides and unsaved-navigation guards for active routes. */
export function ShellChromeProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<ShellChromeRegistration | null>(null);
  const [navigationGuard, setNavigationGuardState] = useState<ShellNavigationGuard | null>(null);
  const navigationGuardRef = useRef<ShellNavigationGuard | null>(null);
  const bypassNextNavigationRef = useRef(false);
  const bypassClearScheduledRef = useRef(false);
  const blockerResetRef = useRef<(() => void) | null>(null);
  const nextAttemptIdRef = useRef(0);
  const dispatchingAttemptIdRef = useRef<number | null>(null);
  const attemptDismissMapRef = useRef<Map<number, () => void>>(new Map());
  const attemptCanProceedMapRef = useRef<Map<number, () => boolean>>(new Map());
  const hasBlockedBlockerRef = useRef<(() => boolean) | null>(null);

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

  const beginBlockerAttempt = useCallback((canProceed: () => boolean) => {
    const attemptId = ++nextAttemptIdRef.current;
    dispatchingAttemptIdRef.current = attemptId;
    attemptCanProceedMapRef.current.set(attemptId, canProceed);
    return attemptId;
  }, []);

  const endBlockerAttempt = useCallback((attemptId: number) => {
    if (dispatchingAttemptIdRef.current === attemptId) {
      dispatchingAttemptIdRef.current = null;
    }
    if (!attemptDismissMapRef.current.has(attemptId)) {
      attemptCanProceedMapRef.current.delete(attemptId);
    }
  }, []);

  const registerBlockedDismiss = useCallback((dismiss: () => void): number | null => {
    const attemptId = dispatchingAttemptIdRef.current;
    if (attemptId === null) {
      return null;
    }
    attemptDismissMapRef.current.set(attemptId, dismiss);
    return attemptId;
  }, []);

  const clearBlockedDismiss = useCallback((attemptId: number) => {
    attemptDismissMapRef.current.delete(attemptId);
    attemptCanProceedMapRef.current.delete(attemptId);
  }, []);

  const dismissBlockerAttempt = useCallback((attemptId: number) => {
    const dismiss = attemptDismissMapRef.current.get(attemptId);
    attemptDismissMapRef.current.delete(attemptId);
    attemptCanProceedMapRef.current.delete(attemptId);
    dismiss?.();
  }, []);

  const registerHasBlockedBlocker = useCallback((hasBlocked: (() => boolean) | null) => {
    hasBlockedBlockerRef.current = hasBlocked;
  }, []);

  const canProceedBlockedAttempt = useCallback((attemptId: number | null): boolean => {
    if (attemptId !== null) {
      return Boolean(attemptCanProceedMapRef.current.get(attemptId)?.());
    }
    return !(hasBlockedBlockerRef.current?.() ?? false);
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
      registerBlockedDismiss,
      clearBlockedDismiss,
      canProceedBlockedAttempt,
    }),
    [
      registration,
      navigationGuard,
      setNavigationGuard,
      allowNextNavigation,
      consumeNavigationBypass,
      registerBlockerReset,
      resetBlockedNavigation,
      registerBlockedDismiss,
      clearBlockedDismiss,
      canProceedBlockedAttempt,
    ],
  );
  return (
    <ShellChromeStateContext.Provider value={value}>
      <ShellNavigationBlocker
        beginBlockerAttempt={beginBlockerAttempt}
        endBlockerAttempt={endBlockerAttempt}
        dismissBlockerAttempt={dismissBlockerAttempt}
        registerHasBlockedBlocker={registerHasBlockedBlocker}
      />
      {children}
    </ShellChromeStateContext.Provider>
  );
}
