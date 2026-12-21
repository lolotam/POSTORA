import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sentry } from "@/lib/sentry";
import { logRecoveredSubmissionRefused } from "./recoveryRefusalLog";

// The sink is a factory mock, so @sentry/react never loads in tests and no
// real telemetry can leave.
vi.mock("@/lib/sentry", () => ({
  Sentry: { logger: { warn: vi.fn() } },
}));

const warn = vi.mocked(Sentry.logger.warn);

describe("logRecoveredSubmissionRefused", () => {
  beforeEach(() => {
    warn.mockReset();
  });

  it("sends only the fixed event, fixed reason and verified post id", () => {
    logRecoveredSubmissionRefused("0f2d6b3e-1c4a-4f8e-9a2b-7c5d3e1f0a4b");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("composer.recovered_submission_refused", {
      reason: "attribution_required",
      post_id: "0f2d6b3e-1c4a-4f8e-9a2b-7c5d3e1f0a4b",
    });
    const [, attributes] = warn.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(Object.keys(attributes).sort()).toEqual(["post_id", "reason"]);
  });

  it("never lets a throwing sink escape into the caller", () => {
    warn.mockImplementation(() => {
      throw new Error("sink unavailable");
    });

    expect(() => logRecoveredSubmissionRefused("post-1")).not.toThrow();
  });
});
