import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ShellChromeStateContext } from "@/components/layout/shellChromeHooks";

/**
 * Intercepts a transition while a form has unsaved edits.
 *
 * The pending transition is held as a closure, so the hook never needs to know what it
 * is guarding — one instance covers the account switch, the platform switch and the
 * surface toggles alike.
 */
export function useUnsavedChangesGuard(isDirty: boolean) {
  const [pending, setPending] = useState(false);
  const heldTransition = useRef<(() => void) | null>(null);
  const guardTokenRef = useRef(0);
  const activeAttemptIdRef = useRef<number | null>(null);
  const shellChrome = useContext(ShellChromeStateContext);
  const allowNextNavigation = shellChrome?.allowNextNavigation;
  const resetBlockedNavigation = shellChrome?.resetBlockedNavigation;
  const registerBlockedDismiss = shellChrome?.registerBlockedDismiss;
  const clearBlockedDismiss = shellChrome?.clearBlockedDismiss;
  const canProceedBlockedAttempt = shellChrome?.canProceedBlockedAttempt;

  const releaseActiveAttempt = useCallback(() => {
    const attemptId = activeAttemptIdRef.current;
    activeAttemptIdRef.current = null;
    if (attemptId !== null) {
      clearBlockedDismiss?.(attemptId);
    }
  }, [clearBlockedDismiss]);

  const clearPendingState = useCallback(() => {
    guardTokenRef.current += 1;
    releaseActiveAttempt();
    heldTransition.current = null;
    setPending(false);
  }, [releaseActiveAttempt]);

  const armPendingGuard = useCallback(
    (proceed: () => void) => {
      releaseActiveAttempt();
      const guardToken = ++guardTokenRef.current;
      heldTransition.current = proceed;
      activeAttemptIdRef.current =
        registerBlockedDismiss?.(() => {
          if (guardTokenRef.current !== guardToken) return;
          activeAttemptIdRef.current = null;
          heldTransition.current = null;
          setPending(false);
        }) ?? null;
      setPending(true);
    },
    [registerBlockedDismiss, releaseActiveAttempt],
  );

  const guard = useCallback(
    (proceed: () => void) => {
      if (!isDirty) {
        proceed();
        return;
      }
      armPendingGuard(proceed);
    },
    [armPendingGuard, isDirty],
  );

  const confirmDiscard = useCallback(
    (beforeProceed?: () => void): boolean => {
      const proceed = heldTransition.current;
      const attemptId = activeAttemptIdRef.current;
      if (!proceed) {
        clearPendingState();
        return false;
      }
      if (canProceedBlockedAttempt && !canProceedBlockedAttempt(attemptId)) {
        clearPendingState();
        return false;
      }
      clearPendingState();
      // Only non-router-owned transitions (links, Finder, editor-local setSearchParams)
      // trigger a fresh router navigation that must bypass shouldBlock.
      if (attemptId === null) {
        allowNextNavigation?.();
      }
      beforeProceed?.();
      proceed();
      return true;
    },
    [allowNextNavigation, canProceedBlockedAttempt, clearPendingState],
  );

  const cancel = useCallback(() => {
    clearPendingState();
    resetBlockedNavigation?.();
  }, [clearPendingState, resetBlockedNavigation]);

  useEffect(() => {
    // Only auto-clear router-owned prompts whose blocker settles separately in ActiveDataRouterBlocker;
    // editor-local transitions stay actionable so saving mid-prompt never drops a pending switch.
    if (!isDirty && pending && activeAttemptIdRef.current !== null) {
      clearPendingState();
    }
  }, [clearPendingState, isDirty, pending]);

  useEffect(() => () => releaseActiveAttempt(), [releaseActiveAttempt]);

  useEffect(() => {
    if (!isDirty) return;
    // Browsers ignore any custom message here and show their own text; preventDefault
    // plus a non-empty returnValue is all that still triggers the prompt.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  return { guard, forceGuard: armPendingGuard, pending, confirmDiscard, cancel };
}
