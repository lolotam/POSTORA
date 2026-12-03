import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Facebook, Camera, MessageSquare, Loader2, Plus, AlertTriangle, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Link, useSearchParams } from "react-router-dom";
import { AccountSelector } from "./AccountSelector";
import { ConversationList } from "./ConversationList";
import { ConversationDetail } from "./ConversationDetail";
import { WhatsAppSetup } from "./WhatsAppSetup";
import { NewConversationDialog } from "./NewConversationDialog";
import { LabelFilter } from "./ConversationLabels";
import { useMessagingAccounts, useConversations } from "@/hooks/useMessaging";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useWhatsAppLabels } from "@/hooks/useWhatsAppLabels";
import type { Conversation } from "@/hooks/useMessaging";
import { parseInboxRoute, withInboxRoute } from "@/lib/whatsappInboxRoute";
import { cn } from "@/lib/utils";

export type MessagingInboxPlatform = "facebook" | "instagram";

interface MessagingInboxProps {
  platform?: MessagingInboxPlatform;
  /** Controlled active account id owned by the host page. */
  selectedAccountId?: string | null;
  /** Notified whenever the active account changes or clears. */
  onAccountChange?: (accountId: string | null) => void;
}

type InboxTab = MessagingInboxPlatform | "whatsapp";

export function MessagingInbox({
  platform,
  selectedAccountId: controlledAccountId,
  onAccountChange,
}: MessagingInboxProps) {
  const { t } = useTranslation("inbox");
  const { flags } = useFeatureFlags();
  const { accounts, isLoading: accountsLoading } = useMessagingAccounts();
  const defaultTab: InboxTab = platform || (flags.msgFacebook ? "facebook" : flags.msgInstagram ? "instagram" : flags.msgWhatsapp ? "whatsapp" : "facebook");
  const [platformTab, setPlatformTab] = useState<InboxTab>(defaultTab);
  const isControlledAccount = controlledAccountId !== undefined;
  const [uncontrolledAccountId, setUncontrolledAccountId] = useState<string | null>(null);
  const rawSelectedAccountId = isControlledAccount ? controlledAccountId : uncontrolledAccountId;
  const [selectedConversationState, setSelectedConversationState] = useState<{
    accountId: string;
    conversation: Conversation;
  } | null>(null);

  const setAccountId = useCallback(
    (nextId: string | null) => {
      if (!isControlledAccount) {
        setUncontrolledAccountId(nextId);
      }
      onAccountChange?.(nextId);
    },
    [isControlledAccount, onAccountChange],
  );

  const [searchParams, setSearchParams] = useSearchParams();
  const [newConvOpen, setNewConvOpen] = useState(false);
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const { assignments } = useWhatsAppLabels();

  const platformAccounts = useMemo(
    () => accounts.filter((account) => account.platform === platformTab),
    [accounts, platformTab],
  );
  const selectedAccount =
    platformAccounts.find((account) => account.id === rawSelectedAccountId) ??
    (!accountsLoading ? platformAccounts[0] ?? null : null);
  const selectedAccountId = selectedAccount?.id ?? null;
  // Never pair a stored conversation with a different account during a fallback render.
  const selectedConversation =
    selectedAccountId && selectedConversationState?.accountId === selectedAccountId
      ? selectedConversationState.conversation
      : null;

  const messagingPlatform = platformTab === "facebook" ? "MESSENGER" : platformTab === "instagram" ? "INSTAGRAM" : "WHATSAPP";
  const { data: conversations = [], isLoading: convsLoading, error: convsError } = useConversations(selectedAccountId, messagingPlatform);
  const igMissingScope = platformTab === "instagram"
    && convsError instanceof Error
    && /instagram_manage_messages|instagram_business_manage_messages|MISSING_SCOPE|PERMISSION_ERROR|TOKEN_EXPIRED/i.test(convsError.message);

  const pageId = selectedAccount?.platform_user_id || "";

  const selectConversation = useCallback(
    (conversation: Conversation | null) => {
      setSelectedConversationState(
        conversation && selectedAccountId
          ? { accountId: selectedAccountId, conversation }
          : null,
      );
      if (platformTab !== "whatsapp") return;
      setSearchParams(
        (prev) =>
          withInboxRoute(prev, {
            accountId: selectedAccountId ?? undefined,
            conversationCacheId: conversation?.cache_id,
          }),
        { replace: true },
      );
    },
    [platformTab, selectedAccountId, setSearchParams],
  );

  useEffect(() => {
    if (accountsLoading) return;
    const fallbackId = platformAccounts[0]?.id ?? null;
    const hadEstablishedAccount = rawSelectedAccountId !== null;
    const stillValid = Boolean(
      rawSelectedAccountId && platformAccounts.some((account) => account.id === rawSelectedAccountId),
    );
    if (!stillValid && rawSelectedAccountId !== fallbackId) {
      setAccountId(fallbackId);
      // Only clear chat & deep-link params when an established account disappeared,
      // not on first-time account selection (which would erase ?chat= before conversations load).
      if (hadEstablishedAccount) {
        selectConversation(null);
      }
      return;
    }
    if (selectedConversationState && selectedConversationState.accountId !== selectedAccountId) {
      selectConversation(null);
    }
  }, [
    accountsLoading,
    platformAccounts,
    rawSelectedAccountId,
    selectConversation,
    selectedAccountId,
    selectedConversationState,
    setAccountId,
  ]);

  // Deep links carry messaging_cache.id (`chat`), which is stable, rather than the
  // external conversation string. Restoring from the URL is WhatsApp-only and
  // additive: Facebook and Instagram never publish a cache_id, so they are
  // untouched. An unknown or stale id deliberately selects NOTHING rather than
  // falling back to a neighbouring conversation, which would silently show the
  // wrong chat.
  const routeSelection = parseInboxRoute(searchParams);
  const routeChatId = routeSelection.conversationCacheId;

  useEffect(() => {
    if (platformTab !== "whatsapp" || !routeChatId || !selectedAccountId) return;
    if (selectedConversation?.cache_id === routeChatId) return;
    const target = conversations.find((conv) => conv.cache_id === routeChatId);
    if (target) {
      setSelectedConversationState({ accountId: selectedAccountId, conversation: target });
    }
  }, [conversations, platformTab, routeChatId, selectedAccountId, selectedConversation]);

  const handleAccountChange = (id: string) => {
    setAccountId(id);
    selectConversation(null);
  };

  const handleTabChange = (tab: string) => {
    setPlatformTab(tab as InboxTab);
    setAccountId(null);
    setSelectedConversationState(null);
  };

  if (accountsLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const whatsappAccounts = accounts.filter(a => a.platform === "whatsapp");

  // Phones show the list or the open chat, never both squeezed side by side; this is the way
  // back from the chat. md and up keep both panes, so the button is hidden there.
  const backToList = (
    <Button variant="ghost" size="sm" className="m-2 w-fit shrink-0 gap-1.5 md:hidden" onClick={() => selectConversation(null)}>
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
      {t("common:back", "Back")}
    </Button>
  );

  return (
    <div className="space-y-4">
      <Tabs value={platformTab} onValueChange={handleTabChange}>
        {!platform && (
          <TabsList>
            {flags.msgFacebook && (
              <TabsTrigger value="facebook" className="gap-1.5">
                <Facebook className="w-4 h-4" />
                {t("inbox.facebookMessenger", "Facebook Messenger")}
              </TabsTrigger>
            )}
            {flags.msgInstagram && (
              <TabsTrigger value="instagram" className="gap-1.5">
                <Camera className="w-4 h-4" />
                {t("inbox.instagramDms", "Instagram DMs")}
              </TabsTrigger>
            )}
            {flags.msgWhatsapp && (
              <TabsTrigger value="whatsapp" className="gap-1.5">
                <MessageSquare className="w-4 h-4" />
                {t("inbox.whatsappBusiness", "WhatsApp Business")}
              </TabsTrigger>
            )}
          </TabsList>
        )}

        {/* WhatsApp Tab */}
        <TabsContent value="whatsapp" className="mt-4 space-y-4">
          <WhatsAppSetup connectedAccounts={accounts} />

          {whatsappAccounts.length > 0 && (
            <>
              <div className="flex items-center justify-between mb-3">
                <AccountSelector
                  accounts={accounts}
                  selectedId={selectedAccountId}
                  onSelect={handleAccountChange}
                  platformFilter="whatsapp"
                />
                <Button size="sm" onClick={() => setNewConvOpen(true)} className="gap-1.5">
                  <Plus className="h-4 w-4" />
                  {t("inbox.newConversation", "New Conversation")}
                </Button>
              </div>
              {selectedAccountId && (
                <>
                  <NewConversationDialog
                    open={newConvOpen}
                    onOpenChange={setNewConvOpen}
                    socialAccountId={selectedAccountId}
                    onSelectContact={selectConversation}
                  />
                  <div className="border border-border bg-card rounded-2xl shadow-sm overflow-hidden flex h-[620px]">
                    <div className={cn("w-full md:w-80 border-r border-border bg-card shrink-0 flex-col", selectedConversation ? "hidden md:flex" : "flex")}>
                      {platformTab === "whatsapp" && <LabelFilter selectedLabelId={labelFilter} onSelect={setLabelFilter} />}
                      <div className="flex-1 overflow-hidden">
                        <ConversationList
                          conversations={labelFilter ? conversations.filter(c => assignments.some(a => a.conversation_id === c.id && a.label_id === labelFilter)) : conversations}
                          selectedId={selectedConversation?.id || null}
                          onSelect={selectConversation}
                          isLoading={convsLoading}
                          showLabels={platformTab === "whatsapp"}
                        />
                      </div>
                    </div>
                    <div className={cn("min-w-0 flex-1 flex-col bg-background md:flex", selectedConversation ? "flex" : "hidden")}>
                      {backToList}
                      <div className="min-h-0 flex-1">
                        <ConversationDetail
                          key={`${selectedAccountId}:${selectedConversation?.id ?? "none"}`}
                          conversation={selectedConversation}
                          socialAccountId={selectedAccountId}
                          pageId={pageId}
                          platform="whatsapp"
                        />
                      </div>
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </TabsContent>

        {/* Facebook & Instagram Tabs */}
        <TabsContent value="facebook" className="mt-4 space-y-4">
          <AccountSelector
            accounts={accounts}
            selectedId={selectedAccountId}
            onSelect={handleAccountChange}
            platformFilter="facebook"
          />
          {selectedAccountId && (
            <div className="border border-border bg-card rounded-2xl shadow-sm overflow-hidden flex h-[620px]">
              <div className={cn("w-full md:w-80 border-r border-border bg-card shrink-0 md:block", selectedConversation ? "hidden" : "block")}>
                <ConversationList
                  conversations={conversations}
                  selectedId={selectedConversation?.id || null}
                  onSelect={selectConversation}
                  isLoading={convsLoading}
                />
              </div>
              <div className={cn("min-w-0 flex-1 flex-col bg-background md:flex", selectedConversation ? "flex" : "hidden")}>
                {backToList}
                <div className="min-h-0 flex-1">
                  <ConversationDetail
                    key={`${selectedAccountId}:${selectedConversation?.id ?? "none"}`}
                    conversation={selectedConversation}
                    socialAccountId={selectedAccountId}
                    pageId={pageId}
                  />
                </div>
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="instagram" className="mt-4 space-y-4">
          <AccountSelector
            accounts={accounts}
            selectedId={selectedAccountId}
            onSelect={handleAccountChange}
            platformFilter="instagram"
          />
          {igMissingScope && (
            <div className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-600 dark:text-amber-400 shrink-0" />
              <div className="flex-1">
                <p className="font-medium text-amber-700 dark:text-amber-300">{t("inbox.igNeedPermission", "Instagram DMs need an extra permission")}</p>
                <p className="text-amber-700/80 dark:text-amber-300/80 mt-0.5">
                  {t("inbox.igReconnect", "Reconnect your Instagram account and approve messaging permissions so we can load your inbox.")}
                </p>
              </div>
              <Button asChild size="sm" variant="outline" className="border-amber-500/50">
                <Link to="/profiles">{t("common:reconnect", "Reconnect")}</Link>
              </Button>
            </div>
          )}
          {selectedAccountId && (
            <div className="border border-border bg-card rounded-2xl shadow-sm overflow-hidden flex h-[620px]">
              <div className={cn("w-full md:w-80 border-r border-border bg-card shrink-0 md:block", selectedConversation ? "hidden" : "block")}>
                <ConversationList
                  conversations={conversations}
                  selectedId={selectedConversation?.id || null}
                  onSelect={selectConversation}
                  isLoading={convsLoading}
                />
              </div>
              <div className={cn("min-w-0 flex-1 flex-col bg-background md:flex", selectedConversation ? "flex" : "hidden")}>
                {backToList}
                <div className="min-h-0 flex-1">
                  <ConversationDetail
                    key={`${selectedAccountId}:${selectedConversation?.id ?? "none"}`}
                    conversation={selectedConversation}
                    socialAccountId={selectedAccountId}
                    pageId={pageId}
                  />
                </div>
              </div>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
