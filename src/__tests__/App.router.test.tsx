import { useContext } from "react";
import { render, screen } from "@testing-library/react";
import { UNSAFE_DataRouterContext, useBlocker } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/services/errorTracking", () => ({
  initErrorTracking: vi.fn(),
}));
vi.mock("@/hooks/useAuth", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/stores/notificationHistoryStore", () => ({
  useScopedActivityStore: vi.fn(),
}));
vi.mock("@/hooks/useAuthQueryCacheSync", () => ({
  useAuthQueryCacheSync: vi.fn(),
}));
vi.mock("@/contexts/PublishingContext", () => ({
  PublishingProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/contexts/ProcessingJobsContext", () => ({
  ProcessingJobsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/contexts/VideoProcessingDebugContext", () => ({
  VideoProcessingDebugProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/DirectionProvider", () => ({
  DirectionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/NetworkStatusIndicator", () => ({
  NetworkStatusIndicator: () => null,
}));
vi.mock("@/components/ui/toaster", () => ({
  Toaster: () => null,
}));
vi.mock("@/components/ui/sonner", () => ({
  Toaster: () => null,
}));
vi.mock("@/components/admin/FeatureFlagIndicator", () => ({
  FeatureFlagIndicator: () => null,
}));
vi.mock("@/components/DocumentTitle", () => ({
  DocumentTitle: () => null,
}));
vi.mock("@/components/OAuthReturnHandler", () => ({
  OAuthReturnHandler: () => null,
}));
vi.mock("@/components/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/AnimatedRoutes", () => ({
  AnimatedRoutes: function DataRouterProbe() {
    const dataRouterCtx = useContext(UNSAFE_DataRouterContext);
    const blocker = useBlocker(false);
    return (
      <div
        data-testid="app-data-router-probe"
        data-has-data-router={String(Boolean(dataRouterCtx))}
        data-blocker-state={blocker.state}
      />
    );
  },
}));

import App from "@/App";

describe("App Data Router setup", () => {
  it("mounts AnimatedRoutes inside a React Router Data Router so useBlocker works at runtime", () => {
    render(<App />);
    const probe = screen.getByTestId("app-data-router-probe");
    expect(probe).toHaveAttribute("data-has-data-router", "true");
    expect(probe).toHaveAttribute("data-blocker-state", "unblocked");
  });
});
