import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "jwt" } } }),
      refreshSession: vi.fn(),
    },
  },
}));

import { callMessagingApi } from "./messagingApiClient";

describe("callMessagingApi", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://api.example.test");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "anon-key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    {
      label: "HTTP 200 with success:false and error string (no error_type)",
      responseInit: { status: 200, headers: { "Content-Type": "application/json" } },
      body: JSON.stringify({ success: false, error: "Media delivery rejected" }),
      expectedError: "Media delivery rejected",
    },
    {
      label: "HTTP 200 with bare success:false",
      responseInit: { status: 200, headers: { "Content-Type": "application/json" } },
      body: JSON.stringify({ success: false }),
      expectedError: "Request failed",
    },
    {
      label: "HTTP 200 with malformed JSON",
      responseInit: { status: 200, headers: { "Content-Type": "text/html" } },
      body: "<html>oops</html>",
      expectedError: "Invalid response from messaging service",
    },
    {
      label: "HTTP 200 with non-object JSON",
      responseInit: { status: 200, headers: { "Content-Type": "application/json" } },
      body: JSON.stringify("ok"),
      expectedError: "Invalid response from messaging service",
    },
  ])("throws immediately without retrying on $label", async ({ responseInit, body, expectedError }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, responseInit));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      callMessagingApi("whatsapp_send_media", { social_account_id: "acct-1" }),
    ).rejects.toThrow(expectedError);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries gateway 502 with non-JSON body and falls back to statusText", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => (
      new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" })
    ));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      callMessagingApi("whatsapp_get_messages", { social_account_id: "acct-1" }),
    ).rejects.toThrow("Bad Gateway");

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
