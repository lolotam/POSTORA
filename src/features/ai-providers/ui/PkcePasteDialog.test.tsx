import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PkcePasteDialog } from "./PkcePasteDialog";

describe("PkcePasteDialog", () => {
  it("opens sign-in link in new tab, submits pasted code without leaking it, and handles cancel", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(
      <PkcePasteDialog
        open
        provider="anthropic"
        authorizeUrl="https://claude.ai/oauth/authorize?state=s1"
        isPending={false}
        errorMessage={null}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );

    const link = screen.getByRole("link", { name: "Open the sign-in page" });
    expect(link).toHaveAttribute("href", "https://claude.ai/oauth/authorize?state=s1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    const finish = screen.getByRole("button", { name: "Finish" });
    expect(finish).toBeDisabled();

    const input = screen.getByLabelText("Authorization code or redirect URL");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.change(input, { target: { value: "  secret-code#state-1  " } });
    expect(finish).toBeEnabled();

    fireEvent.click(finish);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("secret-code#state-1"));
    expect(input).toHaveValue("");

    fireEvent.change(input, { target: { value: "unsaved-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("");
  });

  it("renders error alert when provided", () => {
    render(
      <PkcePasteDialog
        open
        provider="openai-codex"
        authorizeUrl="https://auth.openai.com/oauth/authorize"
        isPending={false}
        errorMessage="That sign-in session is invalid or already used."
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("That sign-in session is invalid or already used.")).toBeInTheDocument();
  });
});
