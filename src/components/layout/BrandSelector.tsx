import { useTranslation } from "react-i18next";
import { AlertTriangle, Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useBrandProfile } from "@/hooks/useBrandProfile";

/**
 * Compact brand (`social_profile`) switcher rendered in the shell top bar (or mobile drawer).
 * Selecting a brand scopes the rail workspaces and platform overview pages to that brand's accounts.
 */
export function BrandSelector() {
  const { t } = useTranslation("nav");
  const {
    profiles,
    activeProfileId,
    setSelectedProfileId,
    isError,
    isResolved,
    refetchProfiles,
  } = useBrandProfile();

  if (isError) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        role="alert"
        onClick={() => { void refetchProfiles(); }}
        className="min-h-[44px] gap-1.5 border-destructive/40 text-destructive px-2.5 text-xs"
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{t("brandSelector.loadError", "Retry brands")}</span>
      </Button>
    );
  }

  if (!isResolved || profiles.length === 0 || !activeProfileId) return null;

  return (
    <Select value={activeProfileId} onValueChange={setSelectedProfileId}>
      <SelectTrigger
        aria-label={t("brandSelector.ariaLabel", "Select brand")}
        className="min-h-[44px] w-auto max-w-[160px] sm:max-w-[200px] gap-1.5 border-border bg-background px-2.5 text-xs sm:text-sm font-medium"
      >
        <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <SelectValue placeholder={t("brandSelector.placeholder", "Brand")} />
      </SelectTrigger>
      <SelectContent>
        {profiles.map((profile) => (
          <SelectItem key={profile.id} value={profile.id}>
            {profile.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
