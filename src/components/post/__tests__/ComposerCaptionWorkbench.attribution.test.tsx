/**
 * Per-editor credit status in the caption workbench (issue #738, US2).
 *
 * Every editor shows the credit state of the caption it publishes: the
 * master editor reports the master copy, and a platform editor reports that
 * platform's effective caption. A valid sibling stays valid while a sibling
 * with a missing credit reports it.
 */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Platform } from "@/lib/types";
import { ComposerCaptionWorkbench } from "../ComposerCaptionWorkbench";
import type { ComposerCopyDescriptor } from "@/features/publishing/domain/composerReadiness";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

// The workbench delegates the editors to CaptionSection; the test observes
// the status each editor received.
vi.mock("@/components/post/CaptionSection", () => ({
  CaptionSection: ({
    caption,
    unsplashAttribution,
    isAttributionValid,
  }: {
    caption: string;
    unsplashAttribution: { photographerName: string } | null;
    isAttributionValid: boolean;
  }) => (
    <div>
      <span data-testid="editor-caption">{caption}</span>
      <span data-testid="editor-attribution-status">
        {unsplashAttribution ? (isAttributionValid ? "valid" : "missing credit") : "no credit required"}
      </span>
    </div>
  ),
}));

vi.mock("@/components/post/PlatformSettingsSection", () => ({
  PlatformSettingsSection: () => null,
}));

const ADA = { photographerName: "Ada Lovelace", photographerProfileUrl: "", unsplashUrl: "" };

function descriptors(platforms: string[]): ComposerCopyDescriptor[] {
  return platforms.map((platform) => ({
    platform: platform as ComposerCopyDescriptor["platform"],
    overridable: true,
    field: null,
    value: "",
    reason: "hasOverrideField",
  }));
}

function WorkbenchHarness({
  statusByPlatform,
  masterValid,
}: {
  statusByPlatform: Record<string, boolean>;
  masterValid: boolean;
}) {
  const [activePlatform, setActivePlatform] = useState<Platform | null>(null);
  return (
    <ComposerCaptionWorkbench
      masterCaption="Master copy"
      setMasterCaption={() => {}}
      copyOverrides={{ instagram: "Custom IG" }}
      onOverrideChange={() => {}}
      copyDescriptors={descriptors(["instagram", "facebook"])}
      activePlatform={activePlatform}
      onActivePlatformChange={setActivePlatform}
      selectedPlatforms={["instagram", "facebook"]}
      showSuccessToast={() => {}}
      unsplashAttribution={ADA}
      masterAttributionValid={masterValid}
      captionCreditStatus={statusByPlatform}
    />
  );
}

function renderWorkbench(statusByPlatform: Record<string, boolean>, masterValid: boolean) {
  return render(<WorkbenchHarness statusByPlatform={statusByPlatform} masterValid={masterValid} />);
}

describe("the workbench routes the credit status of each caption to its editor", () => {
  it("reports the master copy on the master editor", () => {
    renderWorkbench({ instagram: true, facebook: true }, false);
    expect(screen.getByTestId("editor-attribution-status")).toHaveTextContent("missing credit");
  });

  it("reports a missing credit on the affected platform editor and a valid sibling", () => {
    const { container } = renderWorkbench({ instagram: false, facebook: true }, true);
    fireEvent.click(screen.getByTestId("composer-caption-tab-instagram"));
    expect(container.querySelector('[data-testid="editor-attribution-status"]')).toHaveTextContent("missing credit");

    fireEvent.click(screen.getByTestId("composer-caption-tab-facebook"));
    expect(container.querySelector('[data-testid="editor-attribution-status"]')).toHaveTextContent("valid");
  });

  it("reports the credit status of an inheriting platform on its own editor", () => {
    const { container } = renderWorkbench({ instagram: false, facebook: false }, true);
    fireEvent.click(screen.getByTestId("composer-caption-tab-facebook"));
    // The inheriting platform edits an empty override, but its published
    // caption is the master copy, and that is the status it reports.
    expect(container.querySelector('[data-testid="editor-caption"]')).toHaveTextContent("");
    expect(container.querySelector('[data-testid="editor-attribution-status"]')).toHaveTextContent("missing credit");
  });
});
