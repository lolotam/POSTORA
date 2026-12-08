import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";

export function useUserOAuthErrorMessage() {
  const { t } = useTranslation("accounts");
  return useCallback(
    (code: string | null | undefined, fallback?: string): string => {
      switch (code) {
        case "429":
        case "rate_limited":
          return t("aiProviders.signIn.errors.rateLimited", "Too many requests. Please wait before trying again.");
        case "too_many_pending":
          return t("aiProviders.signIn.errors.tooManyPending", "You have too many pending sign-in attempts. Wait or cancel one first.");
        case "flag_off":
          return t("aiProviders.signIn.errors.flagOff", "Provider sign-in is currently disabled.");
        case "provider_disabled":
          return t("aiProviders.signIn.errors.providerDisabled", "Sign-in for this provider is currently disabled.");
        case "flag_read_failed":
        case "status_read_failed":
          return t("aiProviders.signIn.errors.readFailed", "Could not verify provider sign-in availability. Please try again.");
        case "state_mismatch":
          return t("aiProviders.signIn.errors.stateMismatch", "That sign-in session is invalid or already used. Start sign-in again.");
        case "state_expired":
        case "expired":
          return t("aiProviders.signIn.errors.stateExpired", "The sign-in session expired before completion. Start again.");
        case "denied":
          return t("aiProviders.signIn.errors.denied", "Sign-in was denied or cancelled at the provider.");
        case "exchange_failed":
          return t("aiProviders.signIn.errors.exchangeFailed", "Could not complete sign-in with the provider. Start again.");
        case "not_connected":
          return t("aiProviders.signIn.errors.notConnected", "This provider is not connected.");
        case "AI_USER_OAUTH_REAUTH_REQUIRED":
          return t("aiProviders.signIn.errors.reauthRequired", "Your sign-in expired or was revoked. Reconnect this provider.");
        default:
          return fallback ?? t("aiProviders.signIn.errors.generic", "Could not complete provider sign-in. Please try again.");
      }
    },
    [t],
  );
}
