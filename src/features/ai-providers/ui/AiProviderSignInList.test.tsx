import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultOAuthCapabilities, fakeOAuthGateway, queryWrapper } from "../tests/fixtures";
import { AiProviderSignInList } from "./AiProviderSignInList";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ toast }));

describe("AiProviderSignInList", () => {
  beforeEach(() => {
    toast.mockClear();
  });

  it("shows explicit error alert and Retry button when capabilities read fails (never Not connected)", async () => {
    const gateway = fakeOAuthGateway();
    gateway.capabilities.mockRejectedValue(Object.assign(new Error("flag_read_failed"), { code: "flag_read_failed" }));

    render(<AiProviderSignInList oauthGateway={gateway} userId="user-1" />, queryWrapper());

    expect(screen.getByText(/connecting your own AI provider subscription/i)).toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load provider sign-in options.");
    expect(screen.queryByText("Not connected")).not.toBeInTheDocument();

    gateway.capabilities.mockResolvedValueOnce(defaultOAuthCapabilities);
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("OpenAI (ChatGPT)")).toBeInTheDocument();
  });

  it("renders all 6 providers with badges, Text only notes, and kill-switch safe Disconnect", async () => {
    const gateway = fakeOAuthGateway({
      enabled: false,
      providers: [
        {
          ...defaultOAuthCapabilities.providers[0],
          enabled: false,
          connection: {
            status: "connected",
            account_label: "alice@example.com",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        {
          ...defaultOAuthCapabilities.providers[1],
          enabled: true,
          connection: {
            status: "reauth_required",
            account_label: "bob@example.com",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        { ...defaultOAuthCapabilities.providers[2], enabled: false, connection: null },
        {
          ...defaultOAuthCapabilities.providers[3],
          enabled: false,
          connection: {
            status: "connected",
            account_label: "zai-user",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        { ...defaultOAuthCapabilities.providers[4], enabled: true, connection: null },
        { ...defaultOAuthCapabilities.providers[5], enabled: true, connection: null },
      ],
    });

    render(<AiProviderSignInList oauthGateway={gateway} userId="user-1" />, queryWrapper());

    await screen.findByText("OpenAI (ChatGPT)");
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    expect(screen.getByText("Needs sign-in again")).toBeInTheDocument();
    expect(screen.getAllByText("Text only")).toHaveLength(5);

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(6);

    // Disabled provider with no connection -> Connect is disabled, badge is Unavailable.
    expect(within(items[2]).getByText("Unavailable")).toBeInTheDocument();
    expect(within(items[2]).getByRole("button", { name: "Connect" })).toBeDisabled();

    // Disabled provider with existing connection -> Disconnect stays ENABLED (kill switch never blocks disconnect).
    const zaiDisconnect = within(items[3]).getByRole("button", { name: "Disconnect" });
    expect(zaiDisconnect).toBeEnabled();
    fireEvent.click(zaiDisconnect);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent(/Z\.ai console/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(gateway.disconnect).toHaveBeenCalledWith("zai-coding"));
  });

  it("handles pkce_callback redirect, pkce_paste, device_code fallback, and test action", async () => {
    const gateway = fakeOAuthGateway({
      enabled: true,
      providers: [
        defaultOAuthCapabilities.providers[0],
        defaultOAuthCapabilities.providers[1],
        defaultOAuthCapabilities.providers[2],
        defaultOAuthCapabilities.providers[3],
        defaultOAuthCapabilities.providers[4],
        {
          ...defaultOAuthCapabilities.providers[5],
          connection: null,
        },
      ],
    });
    const onRedirect = vi.fn();

    render(
      <AiProviderSignInList oauthGateway={gateway} userId="user-1" onRedirect={onRedirect} />,
      queryWrapper(),
    );

    const items = await screen.findAllByRole("listitem");

    // OpenRouter pkce_callback redirects to authorize_url.
    gateway.start.mockResolvedValueOnce({
      authorize_url: "https://openrouter.ai/auth?state=or-1",
      flow: "pkce_callback",
    });
    fireEvent.click(within(items[5]).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(gateway.start).toHaveBeenCalledWith("openrouter"));
    expect(onRedirect).toHaveBeenCalledWith("https://openrouter.ai/auth?state=or-1");

    // Anthropic pkce_paste opens PkcePasteDialog and calls finish.
    gateway.start.mockResolvedValueOnce({
      authorize_url: "https://claude.ai/oauth/authorize?state=cl-1",
      flow: "pkce_paste",
    });
    fireEvent.click(within(items[1]).getByRole("button", { name: "Connect" }));
    const pasteInput = await screen.findByLabelText("Authorization code or redirect URL");
    fireEvent.change(pasteInput, { target: { value: "auth-code-123#cl-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(gateway.finish).toHaveBeenCalledWith("anthropic", "auth-code-123#cl-1"));

    // Codex device_code opens DeviceCodeDialog and allows switching to paste fallback.
    fireEvent.click(within(items[0]).getByRole("button", { name: "Connect" }));
    expect(await screen.findByTestId("device-user-code")).toHaveTextContent("ABCD-1234");
    gateway.start.mockResolvedValueOnce({
      authorize_url: "https://auth.openai.com/oauth/authorize?state=cx-1",
      flow: "pkce_paste",
    });
    fireEvent.click(screen.getByRole("button", { name: "Use a pasted code instead" }));
    await waitFor(() => expect(gateway.start).toHaveBeenCalledWith("openai-codex"));
    expect(await screen.findByLabelText("Authorization code or redirect URL")).toBeInTheDocument();
  });

  it("tests a connected OAuth provider", async () => {
    const gateway = fakeOAuthGateway({
      enabled: true,
      providers: [
        {
          ...defaultOAuthCapabilities.providers[0],
          connection: {
            status: "connected",
            account_label: "alice@example.com",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        ...defaultOAuthCapabilities.providers.slice(1),
      ],
    });
    render(<AiProviderSignInList oauthGateway={gateway} userId="user-1" />, queryWrapper());
    const items = await screen.findAllByRole("listitem");
    fireEvent.click(within(items[0]).getByRole("button", { name: "Test" }));
    await waitFor(() => expect(gateway.test).toHaveBeenCalledWith("openai-codex", undefined));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Provider connection verified" }));
  });
});
