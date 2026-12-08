import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useUserRole } from "@/hooks/useUserRole";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { AiProvidersGateway, ProviderCode, UserAiOAuthGateway } from "../application/ports";
import { createSupabaseAiProvidersGateway } from "../infrastructure/supabaseAiProvidersGateway";
import { createUserAiOAuthGateway } from "../infrastructure/userAiOAuthGateway";
import { AiProviderKeysCard, type ConnectionMethod } from "./AiProviderKeysCard";
import { AiRoutingCard } from "./AiRoutingCard";
import { useFinishUserAiOAuth } from "./useUserAiOAuth";
import { useUserOAuthErrorMessage } from "./userOAuthMessages";

const SETTINGS_PATH = "/settings";

function AiProvidersPanelContent({
  gateway,
  oauthGateway,
  userId,
}: {
  gateway: AiProvidersGateway;
  oauthGateway: UserAiOAuthGateway;
  userId: string;
}) {
  const [usesKeys, setUsesKeys] = useState(false);
  const [connectionMethod, setConnectionMethod] = useState<ConnectionMethod>("api_key");
  const [apiKeysExpanded, setApiKeysExpanded] = useState(false);
  const draftKeysRef = useRef<Partial<Record<ProviderCode, string>>>({});

  return (
    <div className="space-y-6">
      <AiRoutingCard
        gateway={gateway}
        oauthGateway={oauthGateway}
        userId={userId}
        onUsesKeysChange={setUsesKeys}
        keysSlot={
          usesKeys && (
            <AiProviderKeysCard
              gateway={gateway}
              oauthGateway={oauthGateway}
              userId={userId}
              connectionMethod={connectionMethod}
              onConnectionMethodChange={setConnectionMethod}
              apiKeysExpanded={apiKeysExpanded}
              onApiKeysExpandedChange={setApiKeysExpanded}
              draftKeysRef={draftKeysRef}
            />
          )
        }
      />
    </div>
  );
}

export function AiProvidersPanel() {
  const { t } = useTranslation("accounts");
  const describeError = useUserOAuthErrorMessage();
  const { user } = useAuth();
  const { flags, isLoading } = useFeatureFlags();
  const { isLoading: roleLoading } = useUserRole();
  const gateway = useMemo(() => createSupabaseAiProvidersGateway(user?.id ?? ""), [user?.id]);
  const oauthGateway = useMemo(() => createUserAiOAuthGateway(), []);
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
  return (
    <AiProvidersPanelContent
      key={user.id}
      gateway={gateway}
      oauthGateway={oauthGateway}
      userId={user.id}
    />
  );
}

type CallbackPhase = "working" | "success" | "error";

export function UserOpenRouterCallbackScreen({
  oauthGateway: providedGateway,
}: {
  oauthGateway?: UserAiOAuthGateway;
} = {}) {
  const { t } = useTranslation("accounts");
  const describeError = useUserOAuthErrorMessage();
  const { user } = useAuth();
  const oauthGateway = useMemo(
    () => providedGateway ?? createUserAiOAuthGateway(),
    [providedGateway],
  );
  const finishLogin = useFinishUserAiOAuth(oauthGateway, user?.id ?? "");
  const finishMutateRef = useRef(finishLogin.mutateAsync);
  finishMutateRef.current = finishLogin.mutateAsync;
  const navigate = useNavigate();
  const started = useRef(false);
  const mounted = useRef(true);
  const redirectTimer = useRef<number | undefined>(undefined);

  const [phase, setPhase] = useState<CallbackPhase>("working");
  const [message, setMessage] = useState(() =>
    t("aiProviders.openrouterCallback.connectingMessage", "Connecting OpenRouter…"),
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(redirectTimer.current);
    };
  }, []);

  useEffect(() => {
    // React StrictMode runs effects twice in development, and OpenRouter PKCE codes
    // are single use: a second call would spend the code and fail the connection.
    if (started.current) return;
    started.current = true;

    const code = new URLSearchParams(window.location.search).get("code");
    if (!code) {
      setPhase("error");
      setMessage(
        t(
          "aiProviders.openrouterCallback.missingCode",
          "The redirect carried no login code. Start the sign-in again.",
        ),
      );
      return;
    }

    void finishMutateRef
      .current({ provider: "openrouter", pasted: window.location.href })
      .then(() => {
        toast({
          title: t("aiProviders.openrouterCallback.connectedTitle", "OpenRouter connected"),
        });
        if (!mounted.current) return;
        setPhase("success");
        setMessage(
          t("aiProviders.openrouterCallback.connectedMessage", "OpenRouter is connected."),
        );
        redirectTimer.current = window.setTimeout(
          () => navigate(SETTINGS_PATH, { replace: true }),
          900,
        );
      })
      .catch((error) => {
        if (!mounted.current) return;
        setPhase("error");
        const code = error instanceof Error ? error.message : undefined;
        setMessage(
          describeError(
            code,
            t("aiProviders.openrouterCallback.failedMessage", "Could not connect OpenRouter."),
          ),
        );
      });
  }, [describeError, navigate, t]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="w-full max-w-md space-y-4 rounded-xl border p-8 text-center">
        {phase === "working" ? (
          <Loader2 className="mx-auto h-10 w-10 animate-spin text-primary" aria-hidden="true" />
        ) : phase === "success" ? (
          <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-500" aria-hidden="true" />
        ) : (
          <XCircle className="mx-auto h-10 w-10 text-destructive" aria-hidden="true" />
        )}
        <h1 className="font-semibold">
          {phase === "success"
            ? t("aiProviders.openrouterCallback.connectedTitle", "OpenRouter connected")
            : phase === "error"
              ? t("aiProviders.openrouterCallback.failedTitle", "Connection failed")
              : t("aiProviders.openrouterCallback.connectingTitle", "Connecting OpenRouter")}
        </h1>
        <p className="text-sm text-muted-foreground">{message}</p>
        {phase === "error" && (
          <Button asChild>
            <Link to={SETTINGS_PATH}>
              {t("aiProviders.openrouterCallback.backToSettings", "Back to settings")}
            </Link>
          </Button>
        )}
      </div>
    </div>
  );
}
