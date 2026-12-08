import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeOAuthGateway, queryWrapper } from "../tests/fixtures";
import { DeviceCodeDialog } from "./DeviceCodeDialog";

describe("DeviceCodeDialog", () => {
  beforeEach(() => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it("renders verification link, user code with copy button, countdown, and cancel", async () => {
    const gateway = fakeOAuthGateway();
    const onCancel = vi.fn();
    const attempt = {
      attempt: "att-1",
      verification_uri: "https://auth.openai.com/device",
      user_code: "ABCD-1234",
      interval: 10,
      expires_at: new Date(Date.now() + 125_000).toISOString(),
    };

    render(
      <DeviceCodeDialog
        open
        gateway={gateway}
        userId="user-1"
        provider="openai-codex"
        attempt={attempt}
        fallbackFlow="pkce_paste"
        onConnected={vi.fn()}
        onCancel={onCancel}
        onUsePasteFallback={vi.fn()}
      />,
      queryWrapper(),
    );

    const link = screen.getByRole("link", { name: "Open verification page" });
    expect(link).toHaveAttribute("href", "https://auth.openai.com/device");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    expect(screen.getByTestId("device-user-code")).toHaveTextContent("ABCD-1234");
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("ABCD-1234"));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();

    expect(screen.getByText(/Expires in \d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.getByText("Waiting for confirmation…")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(gateway.cancelDevice).toHaveBeenCalledWith("openai-codex", "att-1"));
    expect(onCancel).toHaveBeenCalled();
  });

  it("shows paste fallback only when fallbackFlow is pkce_paste and cancels device attempt on switch", async () => {
    const gateway = fakeOAuthGateway();
    const onUsePasteFallback = vi.fn();
    const attempt = {
      attempt: "att-2",
      verification_uri: "https://auth.openai.com/device",
      user_code: null,
      interval: 10,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };

    const { rerender } = render(
      <DeviceCodeDialog
        open
        gateway={gateway}
        userId="user-1"
        provider="openai-codex"
        attempt={attempt}
        fallbackFlow="pkce_paste"
        onConnected={vi.fn()}
        onCancel={vi.fn()}
        onUsePasteFallback={onUsePasteFallback}
      />,
      queryWrapper(),
    );

    expect(screen.queryByTestId("device-user-code")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use a pasted code instead" }));
    await waitFor(() => expect(gateway.cancelDevice).toHaveBeenCalledWith("openai-codex", "att-2"));
    expect(onUsePasteFallback).toHaveBeenCalledTimes(1);

    rerender(
      <DeviceCodeDialog
        open
        gateway={gateway}
        userId="user-1"
        provider="kimi-coding"
        attempt={attempt}
        fallbackFlow={null}
        onConnected={vi.fn()}
        onCancel={vi.fn()}
        onUsePasteFallback={onUsePasteFallback}
      />,
    );
    expect(screen.queryByRole("button", { name: "Use a pasted code instead" })).not.toBeInTheDocument();
  });
});
