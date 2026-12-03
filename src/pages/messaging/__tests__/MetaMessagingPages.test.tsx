import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import FacebookMessaging from "../FacebookMessaging";
import InstagramMessaging from "../InstagramMessaging";

const handlerProps = vi.fn();
const inboxProps = vi.fn();

const flagState = vi.hoisted(() => ({
  flags: {
    msgFacebook: true,
    msgInstagram: true,
  },
  isLoading: false,
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: flagState.flags, isLoading: flagState.isLoading }),
}));

vi.mock("@/components/messaging/AutomationHandlerCard", () => ({
  AutomationHandlerCard: (props: { platform: string; surface?: string }) => {
    handlerProps(props);
    return <div data-testid="automation-handler">{props.platform}</div>;
  },
}));

vi.mock("@/components/messaging/MessagingInbox", () => ({
  MessagingInbox: (props: { platform: string }) => {
    inboxProps(props);
    return <div data-testid="messaging-inbox">{props.platform}</div>;
  },
}));

describe("Dedicated Meta messaging pages", () => {
  beforeEach(() => {
    flagState.flags = { msgFacebook: true, msgInstagram: true };
    flagState.isLoading = false;
    handlerProps.mockClear();
    inboxProps.mockClear();
  });

  it("renders AutomationHandlerCard for DMs above MessagingInbox on FacebookMessaging", () => {
    render(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <Routes>
          <Route path="/messaging/facebook" element={<FacebookMessaging />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(handlerProps).toHaveBeenCalledWith({ platform: "facebook", surface: "dms" });
    expect(inboxProps).toHaveBeenCalledWith({ platform: "facebook" });
    expect(screen.getByRole("link", { name: /ai & automation settings/i })).toHaveAttribute(
      "href",
      "/platforms/facebook/agent?surface=dms",
    );
  });

  it("renders AutomationHandlerCard for DMs above MessagingInbox on InstagramMessaging", () => {
    render(
      <MemoryRouter initialEntries={["/messaging/instagram"]}>
        <Routes>
          <Route path="/messaging/instagram" element={<InstagramMessaging />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(handlerProps).toHaveBeenCalledWith({ platform: "instagram", surface: "dms" });
    expect(inboxProps).toHaveBeenCalledWith({ platform: "instagram" });
    expect(screen.getByRole("link", { name: /ai & automation settings/i })).toHaveAttribute(
      "href",
      "/platforms/instagram/agent?surface=dms",
    );
  });
});
