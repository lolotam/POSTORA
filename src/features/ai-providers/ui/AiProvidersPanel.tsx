import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { useAuth } from "@/hooks/useAuth";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useUserRole } from "@/hooks/useUserRole";
import { Skeleton } from "@/components/ui/skeleton";
import type { AiProvidersGateway, ProviderCode } from "../application/ports";
import { createSupabaseAiProvidersGateway } from "../infrastructure/supabaseAiProvidersGateway";
import { AiProviderKeysCard, type ConnectionMethod } from "./AiProviderKeysCard";
import { AiRoutingCard } from "./AiRoutingCard";
import { CodexWaitlistCard } from "./CodexWaitlistCard";

function AiProvidersPanelContent({ gateway, userId }: { gateway: AiProvidersGateway; userId: string }) {
  const [usesKeys, setUsesKeys] = useState(false);
  const [connectionMethod, setConnectionMethod] = useState<ConnectionMethod>("api_key");
  const [apiKeysExpanded, setApiKeysExpanded] = useState(false);
  const draftKeysRef = useRef<Partial<Record<ProviderCode, string>>>({});

  return (
    <div className="space-y-6">
      <AiRoutingCard
        gateway={gateway}
        userId={userId}
        onUsesKeysChange={setUsesKeys}
        keysSlot={usesKeys && (
        <AiProviderKeysCard
          gateway={gateway}
          userId={userId}
          connectionMethod={connectionMethod}
          onConnectionMethodChange={setConnectionMethod}
          apiKeysExpanded={apiKeysExpanded}
          onApiKeysExpandedChange={setApiKeysExpanded}
          draftKeysRef={draftKeysRef}
        />
        )}
      />
      <CodexWaitlistCard gateway={gateway} userId={userId} />
    </div>
  );
}

export function AiProvidersPanel() {
  const { t } = useTranslation("accounts");
  const { user } = useAuth();
  const { flags, isLoading } = useFeatureFlags();
  const { isLoading: roleLoading } = useUserRole();
  const gateway = useMemo(() => createSupabaseAiProvidersGateway(user?.id ?? ""), [user?.id]);
  if (isLoading || roleLoading) {
    return (
      <Skeleton
        className="h-48 w-full"
        role="status"
        aria-label={t("aiProviders.loading", "Loading AI provider settings")}
      />
    );
  }
  if (!flags.byokProviders || !user) return null;
  return <AiProvidersPanelContent key={user.id} gateway={gateway} userId={user.id} />;
}
