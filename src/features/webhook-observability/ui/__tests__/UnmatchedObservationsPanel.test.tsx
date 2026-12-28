import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { UnmatchedObservationsPanel } from "../UnmatchedObservationsPanel";
import { useUnmatchedObservations } from "../hooks/useWebhookObservability";
import type { UnmatchedObservationRow } from "../../infrastructure/webhookObservabilityApi";

vi.mock("../hooks/useWebhookObservability", () => ({
  useUnmatchedObservations: vi.fn(),
}));

const mockHook = vi.mocked(useUnmatchedObservations);

function mockResult(overrides: Record<string, unknown>) {
  mockHook.mockReturnValue({
    data: undefined,
    isError: false,
    isPending: true,
    isLoading: true,
    isSuccess: false,
    error: null,
    ...overrides,
  } as ReturnType<typeof useUnmatchedObservations>);
}

const SHARED_RECIPIENT_ID = "17841400000000000";

function makeObservation(
  overrides: Pick<UnmatchedObservationRow, "id" | "attempts"> &
    Partial<UnmatchedObservationRow>,
): UnmatchedObservationRow {
  return {
    id: overrides.id,
    attempts: overrides.attempts,
    platform: "instagram",
    recipient_id: SHARED_RECIPIENT_ID,
    event_kind: "message",
    reason: "unknown_recipient",
    observed_on: "2026-12-27",
    first_seen_at: "2026-12-27T09:00:00.000Z",
    last_seen_at: "2026-12-27T09:00:00.000Z",
    social_account_id: null,
    user_id: null,
    ...overrides,
  };
}

const SYNTHETIC_ROWS: UnmatchedObservationRow[] = [
  makeObservation({
    id: "obs-1",
    attempts: 1,
    platform: "instagram",
    event_kind: "message",
    observed_on: "2026-12-22",
  }),
  makeObservation({
    id: "obs-2",
    attempts: 2,
    platform: "instagram",
    event_kind: "comment",
    observed_on: "2026-12-22",
  }),
  makeObservation({
    id: "obs-3",
    attempts: 1,
    platform: "facebook",
    event_kind: "message",
    reason: "account_inactive",
    observed_on: "2026-12-23",
    social_account_id: "acct-1",
    user_id: "user-1",
  }),
  makeObservation({
    id: "obs-4",
    attempts: 1,
    platform: "facebook",
    event_kind: "comment",
    reason: "account_inactive",
    observed_on: "2026-12-24",
    social_account_id: "acct-1",
    user_id: "user-1",
  }),
  makeObservation({
    id: "obs-5",
    attempts: 2,
    platform: "instagram",
    event_kind: "message",
    observed_on: "2026-12-24",
  }),
  makeObservation({
    id: "obs-6",
    attempts: 2,
    platform: "facebook",
    event_kind: "message",
    reason: "account_inactive",
    observed_on: "2026-12-25",
    social_account_id: "acct-1",
    user_id: "user-1",
  }),
  makeObservation({
    id: "obs-7",
    attempts: 3,
    platform: "instagram",
    event_kind: "comment",
    observed_on: "2026-12-26",
  }),
  makeObservation({
    id: "obs-8",
    attempts: 3,
    platform: "facebook",
    event_kind: "comment",
    reason: "account_inactive",
    observed_on: "2026-12-27",
    social_account_id: "acct-1",
    user_id: "user-1",
  }),
];

const FULL_LIMIT_ROWS: UnmatchedObservationRow[] = Array.from(
  { length: 50 },
  (_, index) =>
    makeObservation({
      id: `obs-full-${index}`,
      attempts: 1,
      platform: index % 2 === 0 ? "instagram" : "facebook",
      observed_on: "2026-12-27",
    }),
);

describe("UnmatchedObservationsPanel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("summarises the displayed groups rather than unique messages", () => {
    mockResult({
      data: SYNTHETIC_ROWS,
      isError: false,
      isPending: false,
      isLoading: false,
      isSuccess: true,
      error: null,
    });

    const { container } = render(<UnmatchedObservationsPanel />);

    expect(mockHook).toHaveBeenCalledWith(50);
    expect(container).toHaveTextContent(/\b2 recipients\b/);
    expect(container).toHaveTextContent(/\b15 attempts\b/);
    expect(container).toHaveTextContent(/\b8 daily groups\b/);
    expect(container).not.toHaveTextContent(/\b(?:latest|limited to) 50\b/i);
  });

  it("marks a full 50-row result as a limited sample", () => {
    mockResult({
      data: FULL_LIMIT_ROWS,
      isError: false,
      isPending: false,
      isLoading: false,
      isSuccess: true,
      error: null,
    });

    const { container } = render(<UnmatchedObservationsPanel />);

    expect(container).toHaveTextContent(/\b(?:latest|limited to) 50\b/i);
  });

  it("shows a non-universal empty state only after a successful empty read", () => {
    mockResult({
      data: [],
      isError: false,
      isPending: false,
      isLoading: false,
      isSuccess: true,
      error: null,
    });

    const { container } = render(<UnmatchedObservationsPanel />);

    expect(container).toHaveTextContent(/\bNo unmatched\b/i);
    expect(container).not.toHaveTextContent(/Every inbound event/i);
  });

  it("shows an alert error when the fetch failed even if empty data is cached", () => {
    mockResult({
      data: [],
      isError: true,
      isPending: false,
      isLoading: false,
      isSuccess: false,
      error: new Error("network failure"),
    });

    const { container } = render(<UnmatchedObservationsPanel />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/\bNo unmatched\b/i);
    expect(container).not.toHaveTextContent(/Every inbound event/i);
  });
});
