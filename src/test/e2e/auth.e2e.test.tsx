import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/toaster";
import Auth from "@/pages/Auth";

const auth = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  signOut: vi.fn(),
  signInWithGoogle: vi.fn(),
  listFactors: vi.fn(),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    signIn: auth.signInWithPassword,
    signUp: auth.signUp,
    signInWithGoogle: auth.signInWithGoogle,
  }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      signInWithPassword: auth.signInWithPassword,
      signOut: auth.signOut,
      mfa: { listFactors: auth.listFactors },
    },
  },
}));

vi.mock("@/components/Logo", () => ({ Logo: () => <span>Logo</span> }));

const email = "auth-fixture@example.invalid";
const password = "synthetic-password";

function renderAuth() {
  render(
    <MemoryRouter initialEntries={["/auth"]}>
      <Routes>
        <Route path="/auth" element={<Auth />} />
        <Route path="/dashboard" element={<h1>Dashboard</h1>} />
      </Routes>
      <Toaster />
    </MemoryRouter>,
  );
}

function enterCredentials(inputPassword = password) {
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: inputPassword } });
}

describe("Auth page", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("renders the sign-in form by default", () => {
    renderAuth();
    expect(screen.getByLabelText("Email")).toBeVisible();
    expect(screen.getByLabelText("Password")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign In" })).toBeVisible();
  });

  it("rejects a short password without calling the sign-in boundary", () => {
    renderAuth();
    enterCredentials("short");
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    expect(screen.getByText("Password must be at least 6 characters")).toBeVisible();
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it("navigates to the dashboard after successful sign-in without MFA", async () => {
    auth.signInWithPassword.mockResolvedValue({ data: { user: { id: "fixture-user" } }, error: null });
    auth.listFactors.mockResolvedValue({ data: { totp: [] }, error: null });
    renderAuth();
    enterCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeVisible();
    expect(auth.signInWithPassword).toHaveBeenCalledExactlyOnceWith({ email, password });
    expect(auth.listFactors).toHaveBeenCalledTimes(1);
  });

  it("displays a rejection and stays on sign-in when credentials are refused", async () => {
    auth.signInWithPassword.mockResolvedValue({ data: null, error: { message: "Invalid login credentials" } });
    renderAuth();
    enterCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    expect(await screen.findByText("Invalid login credentials", { selector: '[role="status"][data-state="open"] *' })).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign In" })).toBeEnabled();
    expect(auth.listFactors).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Dashboard" })).not.toBeInTheDocument();
  });

  it("switches to signup and prompts for email verification after submission", async () => {
    auth.signUp.mockResolvedValue({ error: null });
    auth.signOut.mockResolvedValue({ error: null });
    renderAuth();
    fireEvent.click(screen.getByRole("link", { name: "Sign up" }));
    fireEvent.change(await screen.findByLabelText("Full Name"), { target: { value: "Fixture Person" } });
    enterCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Create Account" }));

    expect(await screen.findByText("We sent a verification link to", { exact: true })).toBeVisible();
    expect(screen.getByText(email, { exact: true })).toBeVisible();
    expect(auth.signUp).toHaveBeenCalledExactlyOnceWith(email, password, "Fixture Person");
    expect(screen.queryByRole("heading", { name: "Dashboard" })).not.toBeInTheDocument();
  });

  it("initiates Google sign-in from the Google button", async () => {
    auth.signInWithGoogle.mockResolvedValue({ error: null });
    renderAuth();
    const button = screen.getByRole("button", { name: "Continue with Google" });
    fireEvent.click(button);

    await waitFor(() => expect(button).toBeEnabled());
    expect(auth.signInWithGoogle).toHaveBeenCalledTimes(1);
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
  });
});
