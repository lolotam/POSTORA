import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { CaptionSection } from "../CaptionSection";
import { supabase } from "@/integrations/supabase/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Mock supabase
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: {
      invoke: vi.fn().mockResolvedValue({ data: { caption: "Generated caption" } }),
    },
  },
}));

// CaptionSection renders HashtagSuggestions, which reads useAuth and therefore
// requires an AuthProvider. Mocking the hook keeps this a focused unit test.
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "user-1", email: "test@example.com" },
    profile: { id: "user-1", full_name: "Test User" },
    session: null,
    loading: false,
  }),
}));

// Mock useFeatureFlags hook
vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: {
      aiCaption: true,
      aiHashtags: true,
      aiImage: true,
      aiThumbnails: true,
      // Gates the "Required for all media posts" label asserted below.
      titleRequired: true,
      imageCrop: true,
      videoCompress: true,
      tiktokTranscode: true,
    },
    isLoading: false,
    broadcastRefresh: vi.fn(),
  }),
}));

// The real hook reads usage through supabase.from, which this file does not mock.
vi.mock("@/hooks/useAIRateLimit", () => ({
  useAIRateLimit: () => ({ captionLimit: { remainingHour: 10, limitPerHour: 10 }, refreshLimits: vi.fn() }),
}));

// Mock the child components
vi.mock("../HashtagSuggestions", () => ({
  HashtagSuggestions: ({ caption, platform, onAddHashtags }: any) => (
    <div data-testid="hashtag-suggestions">
      <span>Caption length: {caption.length}</span>
      <span>Platform: {platform}</span>
      <button onClick={() => onAddHashtags(["#test", "#vitest"])}>
        Add Hashtags
      </button>
    </div>
  ),
}));

vi.mock("../CharacterCounter", () => ({
  CharacterCounter: ({ caption, selectedPlatforms }: any) => (
    <div data-testid="character-counter">
      <span>{caption.length} chars</span>
      <span>{selectedPlatforms.length} platforms</span>
    </div>
  ),
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("CaptionSection", () => {
  const defaultProps = {
    caption: "",
    setCaption: vi.fn(),
    selectedPlatforms: ["instagram"] as any[],
    aiModel: "gpt-4",
    showSuccessToast: vi.fn(),
  };

  it("renders caption textarea", () => {
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    expect(screen.getByPlaceholderText("Enter title for your post")).toBeInTheDocument();
  });

  it("displays current caption in textarea", () => {
    render(<CaptionSection {...defaultProps} caption="Hello world" />, { wrapper: createWrapper() });
    const textarea = screen.getByPlaceholderText("Enter title for your post");
    expect(textarea).toHaveValue("Hello world");
  });

  it("calls setCaption when typing in textarea", () => {
    const setCaption = vi.fn();
    render(<CaptionSection {...defaultProps} setCaption={setCaption} />, { wrapper: createWrapper() });
    
    const textarea = screen.getByPlaceholderText("Enter title for your post");
    fireEvent.change(textarea, { target: { value: "New caption" } });
    
    expect(setCaption).toHaveBeenCalledWith("New caption");
  });

  it("renders HashtagSuggestions component", () => {
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    expect(screen.getByTestId("hashtag-suggestions")).toBeInTheDocument();
  });

  it("renders CharacterCounter component", () => {
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    expect(screen.getByTestId("character-counter")).toBeInTheDocument();
  });

  it("passes caption to child components", () => {
    render(<CaptionSection {...defaultProps} caption="Test caption here" />, { wrapper: createWrapper() });
    expect(screen.getByText("Caption length: 17")).toBeInTheDocument();
    expect(screen.getByText("17 chars")).toBeInTheDocument();
  });

  it("passes first platform to HashtagSuggestions", () => {
    render(
      <CaptionSection
        {...defaultProps}
        selectedPlatforms={["tiktok", "instagram"]}
      />,
      { wrapper: createWrapper() }
    );
    expect(screen.getByText("Platform: tiktok")).toBeInTheDocument();
  });

  it("uses instagram as default platform when none selected", () => {
    render(<CaptionSection {...defaultProps} selectedPlatforms={[]} />, { wrapper: createWrapper() });
    expect(screen.getByText("Platform: instagram")).toBeInTheDocument();
  });

  it("renders AI generate button", () => {
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    expect(screen.getByText("Generate with AI")).toBeInTheDocument();
  });

  it("shows required label for title", () => {
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    expect(screen.getByText("Required for all media posts")).toBeInTheDocument();
  });

  it("updates caption when hashtags are added", () => {
    const setCaption = vi.fn();
    render(
      <CaptionSection {...defaultProps} setCaption={setCaption} caption="My post" />,
      { wrapper: createWrapper() }
    );
    
    const addButton = screen.getByText("Add Hashtags");
    fireEvent.click(addButton);
    
    expect(setCaption).toHaveBeenCalledWith("My post\n\n#test #vitest");
  });

  it("sends webSearch only when the user switches it on", async () => {
    const invoke = vi.mocked(supabase.functions.invoke);
    render(<CaptionSection {...defaultProps} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText("Generate with AI"));
    const prompt = await screen.findByPlaceholderText(/New product launch/);
    fireEvent.change(prompt, { target: { value: "gold prices this week" } });

    const toggle = screen.getByRole("switch", { name: "Use web search" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    // The label comes from the translation files, so match the button by its "5".
    const generate = () => screen.getByRole("button", { name: /5/ });
    fireEvent.click(generate());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    expect((invoke.mock.calls.at(-1)![1] as { body: Record<string, unknown> }).body.webSearch).toBe(false);

    await vi.waitFor(() => expect(generate()).not.toBeDisabled());
    fireEvent.click(toggle);
    fireEvent.click(generate());
    await vi.waitFor(() =>
      expect((invoke.mock.calls.at(-1)![1] as { body: Record<string, unknown> }).body.webSearch).toBe(true)
    );
  });

  // Issue #736: a thread or a long tweet is not bound by the 280 characters of
  // a single tweet, so Twitter alone stops producing the over-limit warning.
  it("warns when a Twitter caption is over the single tweet limit", () => {
    render(
      <CaptionSection {...defaultProps} caption={"a".repeat(300)} selectedPlatforms={["twitter"]} />,
      { wrapper: createWrapper() },
    );

    expect(screen.getByText(/Caption exceeds/)).toBeInTheDocument();
  });

  it("does not warn about the Twitter limit when the tweet is unlimited", () => {
    render(
      <CaptionSection
        {...defaultProps}
        caption={"a".repeat(300)}
        selectedPlatforms={["twitter"]}
        twitterUnlimited
      />,
      { wrapper: createWrapper() },
    );

    expect(screen.queryByText(/Caption exceeds/)).not.toBeInTheDocument();
  });

  it("keeps the limit of the other platforms when Twitter is unlimited", () => {
    render(
      <CaptionSection
        {...defaultProps}
        caption={"a".repeat(350)}
        selectedPlatforms={["twitter", "bluesky"]}
        twitterUnlimited
      />,
      { wrapper: createWrapper() },
    );

    expect(screen.getByText(/Caption exceeds/)).toBeInTheDocument();
  });
});
