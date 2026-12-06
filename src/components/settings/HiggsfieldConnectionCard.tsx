import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Loader2, Unlink } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";
import { useAiImageSource, type AiImageSourceChoice } from "@/hooks/useAiImageSource";
import { HIGGSFIELD_CALLBACK_PATH } from "@/lib/higgsfieldOAuthReturn";

export function HiggsfieldConnectionCard() {
  const { t } = useTranslation("accounts");
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  // The connection and the saved default live in one hook, so the card and
  // the generator always read the same state.
  const { connected, account, saved, save, reload } = useAiImageSource();
  const invoke = async (body: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke("higgsfield-oauth", { body });
    if (error || data?.error) throw error ?? new Error(data.error);
    return data;
  };
  const connect = async () => {
    setBusy(true);
    try {
      const data = await invoke({
        action: "authorize_url",
        scope_kind: "user",
        redirect_uri: `${window.location.origin}${HIGGSFIELD_CALLBACK_PATH}`,
        return_to: "/settings",
      });
      if (typeof data?.url !== "string" || !data.url.trim()) throw new Error(t("higgsfield.errors.noAuthUrl", "Higgsfield did not return an authorization URL"));
      window.location.assign(data.url);
    } catch (e) {
      toast({
        title: t("higgsfield.toast.connectFailed", "Could not connect Higgsfield"),
        description: e instanceof Error ? e.message : t("higgsfield.errors.unknown", "Unknown error"),
        variant: "destructive",
      });
      setBusy(false);
    }
  };
  const disconnect = async () => {
    setBusy(true);
    try {
      await invoke({ action: "disconnect", scope_kind: "user" });
      // The saved default points at an account that no longer exists.
      await save({ imageSource: null });
      await reload();
      toast({ title: t("higgsfield.toast.disconnected", "Higgsfield disconnected") });
    } catch (e) {
      toast({
        title: t("higgsfield.toast.disconnectFailed", "Could not disconnect"),
        description: e instanceof Error ? e.message : t("higgsfield.errors.unknown", "Unknown error"),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("higgsfield.header.title", "Your Higgsfield account")}</CardTitle>
        <CardDescription>
          {t("higgsfield.header.desc", "Use your own Higgsfield account for generation. BYO generation bills Higgsfield and does not consume your Postora plan quota; without it, Postora uses the platform connection and plan quota.")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {connected && account && (
          <p className="text-sm text-muted-foreground">{t("higgsfield.connectedAs", "Connected as {{account}}", { account })}</p>
        )}
        <Button
          onClick={() => void (connected ? disconnect() : connect())}
          variant={connected ? "outline" : "default"}
          disabled={busy}
        >
          {busy ? (
            <Loader2 className="me-2 h-4 w-4 animate-spin" />
          ) : connected ? (
            <Unlink className="me-2 h-4 w-4" />
          ) : (
            <Link2 className="me-2 h-4 w-4" />
          )}
          {connected ? t("higgsfield.actions.disconnect", "Disconnect") : t("higgsfield.actions.connect", "Connect with Higgsfield")}
        </Button>
        {/* Which account pays for the images by default. */}
        {connected && (
          <div className="space-y-2">
            <Label>{t("higgsfield.defaultSource.label", "Default image source")}</Label>
            <RadioGroup
              value={saved.imageSource ?? "automatic"}
              onValueChange={(value) => {
                void save({
                  imageSource: value === "automatic" ? null : (value as AiImageSourceChoice),
                });
              }}
            >
              <div className="flex items-center gap-2">
                <RadioGroupItem value="automatic" id="higgsfield-source-automatic" />
                <Label htmlFor="higgsfield-source-automatic" className="font-normal">
                  {t("higgsfield.defaultSource.automatic", "Automatic — my account is used when a Higgsfield model runs")}
                </Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="platform" id="higgsfield-source-platform" />
                <Label htmlFor="higgsfield-source-platform" className="font-normal">
                  {t("higgsfield.defaultSource.platform", "Postora plan — counts against my plan limits")}
                </Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="byo" id="higgsfield-source-byo" />
                <Label htmlFor="higgsfield-source-byo" className="font-normal">
                  {t("higgsfield.defaultSource.byo", "My own Higgsfield account — does not use my plan")}
                </Label>
              </div>
            </RadioGroup>
            <p className="text-xs text-muted-foreground">
              {t("higgsfield.defaultSource.hint", "This is the default in the image generator. You can still change the source per generation.")}
            </p>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          {t("higgsfield.hint", "Disconnect deletes stored tokens but does not revoke Higgsfield’s grant. Remove the app from your Higgsfield account settings to end the grant.")}
        </p>
      </CardContent>
    </Card>
  );
}
export default HiggsfieldConnectionCard;
