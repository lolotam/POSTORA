import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Upload, Link2, MessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { MEDIA_REQUIRED_PLATFORMS } from "@/lib/platformConstants";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

type UploadMethod = "local" | "url" | "text";

interface UploadMethodSelectorProps {
  uploadMethod: UploadMethod;
  setUploadMethod: (method: UploadMethod) => void;
  setSelectedAccountIds: React.Dispatch<React.SetStateAction<string[]>>;
  connectedAccounts: Array<{ id: string; platform: string }>;
  isDragActive?: boolean;
}

/**
 * The source switch of the composer: upload from the device, from a URL or
 * as text only.
 *
 * Cmd/Ctrl+1 to 3 switch the source. The pickers that add media from the
 * library or the stock library live in the media area, next to the shortcuts
 * that open them.
 */
export function UploadMethodSelector({
  uploadMethod,
  setUploadMethod,
  setSelectedAccountIds,
  connectedAccounts,
  isDragActive = false,
}: UploadMethodSelectorProps) {
  const { t } = useTranslation("postmedia");

  // A text-only post cannot carry the platforms that need media, so their
  // accounts are dropped instead of failing the submission later.
  const dropMediaOnlyAccounts = useCallback(
    (previous: string[]) =>
      previous.filter((id) => {
        const account = connectedAccounts.find((entry) => entry.id === id);
        return account && !MEDIA_REQUIRED_PLATFORMS.includes(account.platform as never);
      }),
    [connectedAccounts],
  );

  const handleKeyboardShortcut = useCallback((e: KeyboardEvent) => {
    // Only trigger with Ctrl/Cmd key
    if (!e.ctrlKey && !e.metaKey) return;

    // Never trigger while the creator is typing in a field
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

    switch (e.key) {
      case "1":
        e.preventDefault();
        setUploadMethod("local");
        break;
      case "2":
        e.preventDefault();
        setUploadMethod("url");
        break;
      case "3":
        e.preventDefault();
        setUploadMethod("text");
        setSelectedAccountIds(dropMediaOnlyAccounts);
        break;
    }
  }, [setUploadMethod, setSelectedAccountIds, dropMediaOnlyAccounts]);

  useEffect(() => {
    window.addEventListener("keydown", handleKeyboardShortcut);
    return () => window.removeEventListener("keydown", handleKeyboardShortcut);
  }, [handleKeyboardShortcut]);

  const handleModeChange = (value: UploadMethod) => {
    setUploadMethod(value);
    if (value === "text") {
      setSelectedAccountIds(dropMediaOnlyAccounts);
    }
  };

  const modeButtons = [
    {
      value: "local" as UploadMethod,
      icon: Upload,
      label: t("uploadMethod.uploadLabel", "Upload"),
      description: t("uploadMethod.uploadDesc", "Upload images or videos from your device"),
      shortcut: "1",
    },
    {
      value: "url" as UploadMethod,
      icon: Link2,
      label: t("uploadMethod.urlLabel", "URL"),
      description: t("uploadMethod.urlDesc", "Import media from a direct URL link"),
      shortcut: "2",
    },
    {
      value: "text" as UploadMethod,
      icon: MessageSquare,
      label: t("uploadMethod.textLabel", "Text"),
      description: t("uploadMethod.textDesc", "Create a text-only post without media"),
      shortcut: "3",
    },
  ];

  return (
    <div className="space-y-3">
      {/* Drag and drop overlay indicator */}
      {isDragActive && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-primary/10">
          <div className="flex flex-col items-center gap-2 text-primary">
            <Upload className="h-10 w-10 animate-bounce" />
            <p className="text-sm font-medium">{t("uploadMethod.dropFiles", "Drop files here to upload")}</p>
          </div>
        </div>
      )}

      <TooltipProvider delayDuration={300}>
        <div className="flex flex-wrap items-center gap-2">
          {modeButtons.map((mode) => {
            const isSelected = uploadMethod === mode.value;
            const Icon = mode.icon;
            return (
              <Tooltip key={mode.value}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={isSelected ? "default" : "outline"}
                    size="sm"
                    aria-pressed={isSelected}
                    onClick={() => handleModeChange(mode.value)}
                    className={cn("h-8 gap-1.5 text-xs", isSelected && "font-semibold")}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {mode.label}
                    <span className="text-[10px] opacity-70">{"\u2318"}{mode.shortcut}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[220px]">
                  <p>{mode.description}</p>
                  <p className="text-xs text-muted-foreground">{"\u2318/Ctrl + "}{mode.shortcut}</p>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      </TooltipProvider>
    </div>
  );
}