import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { SocialAccount } from "@/hooks/useSocialAccounts";
import { formatTokenExpiry, isTokenExpired } from "@/lib/tokenUtils";

interface PlatformAccountRowProps {
  account: SocialAccount;
  /** When set, renders a Link instead of calling `onReconnect` (used for WhatsApp setup). */
  reconnectHref?: string;
  onReconnect?: (accountId: string, accountProfileId: string | null) => void;
  reconnectDisabled?: boolean;
  /** When true, hides the Reconnect button on healthy accounts to keep compact lists clean. */
  hideHealthyReconnect?: boolean;
}

/**
 * Displays a connected social account with its avatar, token health badge, expiry
 * summary, and reconnect action.
 */
export function PlatformAccountRow({
  account,
  reconnectHref,
  onReconnect,
  reconnectDisabled = false,
  hideHealthyReconnect = false,
}: PlatformAccountRowProps) {
  const { t } = useTranslation("nav");
  const expired = isTokenExpired(account.token_expires_at);
  const needsAttention = Boolean(account.needs_reauth) || expired;
  const displayName = account.platform_username || account.platform_user_id;
  const showReconnect = !hideHealthyReconnect || needsAttention;

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
      <div className="flex items-center gap-3 min-w-0">
        <Avatar className="h-9 w-9 shrink-0">
          <AvatarImage src={account.avatar_url || ""} alt={displayName} />
          <AvatarFallback className="text-xs font-semibold">
            {displayName.slice(0, 2).toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="text-sm font-medium truncate">{displayName}</p>
          <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
            <Badge variant={needsAttention ? "destructive" : "secondary"} className="text-[11px]">
              {needsAttention && <AlertTriangle className="h-3 w-3 me-1" aria-hidden="true" />}
              {account.needs_reauth
                ? t("platforms.status.reauth", "Reconnect required")
                : expired
                  ? t("platforms.status.expired", "Token expired")
                  : t("common:active", "Active")}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {formatTokenExpiry(account.token_expires_at)}
            </span>
          </div>
        </div>
      </div>

      {showReconnect &&
        (reconnectHref && !reconnectDisabled ? (
          <Button variant="outline" size="sm" asChild className="min-h-[44px] shrink-0">
            <Link to={reconnectHref}>{t("common:reconnect", "Reconnect")}</Link>
          </Button>
        ) : (
          <Button
            type="button"
            variant={needsAttention ? "default" : "outline"}
            size="sm"
            onClick={() => onReconnect?.(account.id, account.social_profile_id)}
            disabled={reconnectDisabled}
            className="min-h-[44px] shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
            {t("common:reconnect", "Reconnect")}
          </Button>
        ))}
    </div>
  );
}
