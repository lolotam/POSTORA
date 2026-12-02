import { useTranslation } from "react-i18next";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

interface BrandScopeStatusProps {
  isError: boolean;
  onRetry: () => void;
}

/**
 * Shared loading / error banner shown by brand-scoped platform pages while
 * `social_profiles` or `social_accounts` are resolving or if the profile query failed.
 */
export function BrandScopeStatus({ isError, onRetry }: BrandScopeStatusProps) {
  const { t } = useTranslation("nav");

  if (isError) {
    return (
      <div
        role="alert"
        className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm"
      >
        <div className="flex items-center gap-2 text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t("platforms.loadError", "Could not load brand profiles. Please retry.")}</span>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry} className="min-h-[44px] w-fit">
          {t("platforms.retry", "Retry")}
        </Button>
      </div>
    );
  }

  return (
    <div
      role="status"
      className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground"
    >
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      <span>{t("platforms.loadingAccounts", "Loading brand accounts...")}</span>
    </div>
  );
}
