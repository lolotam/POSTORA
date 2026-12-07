import { describe, expect, it } from "vitest";
import {
  extractSupabaseSessionId,
  readAuthSessionChange,
  readAuthSessionUserId,
} from "@/lib/whatsappAuthSession";

/**
 * A JWT whose payload carries a Supabase session id.
 *
 * It is built at runtime, so no credential-shaped literal ends up in the test source.
 */
function fakeJwtWithSessionId(sessionId: string): string {
  const payload = btoa(JSON.stringify({ sub: "user-1", session_id: sessionId }));
  return ["header", payload, "signature"].join(".");
}

describe("extractSupabaseSessionId", () => {
  it("reads the session id the client exposes directly", () => {
    expect(extractSupabaseSessionId({ user: { id: "user-1" }, session_id: "session-1" })).toBe(
      "session-1",
    );
  });

  it("reads the session id out of the access token when the client exposes none", () => {
    expect(
      extractSupabaseSessionId({
        user: { id: "user-1" },
        access_token: fakeJwtWithSessionId("session-from-token"),
      }),
    ).toBe("session-from-token");
  });

  it("has no session id without a session, a session id, or a usable token", () => {
    expect(extractSupabaseSessionId(null)).toBeNull();
    expect(extractSupabaseSessionId(undefined)).toBeNull();
    expect(extractSupabaseSessionId({ user: { id: "user-1" } })).toBeNull();
    expect(extractSupabaseSessionId({ user: { id: "user-1" }, access_token: "not-a-jwt" })).toBeNull();
  });
});

describe("readAuthSessionUserId", () => {
  it("reads the owner of a session and reports no owner for a session without one", () => {
    expect(readAuthSessionUserId({ user: { id: "user-1" } })).toBe("user-1");
    expect(readAuthSessionUserId({ user: { id: "" } })).toBeNull();
    expect(readAuthSessionUserId({ user: null })).toBeNull();
    expect(readAuthSessionUserId(null)).toBeNull();
  });
});

describe("readAuthSessionChange", () => {
  it.each([
    {
      scenario: "the owner signs out",
      previous: { userId: "user-1", sessionId: "session-1" },
      next: { userId: null, sessionId: null },
      event: "SIGNED_OUT",
      expected: {
        changed: true,
        signedOut: true,
        ownerChanged: true,
        sessionChanged: false,
        endedUserId: "user-1",
      },
    },
    {
      scenario: "a different owner signs in",
      previous: { userId: "user-1", sessionId: "session-1" },
      next: { userId: "user-2", sessionId: "session-2" },
      event: "SIGNED_IN",
      expected: {
        changed: true,
        signedOut: false,
        ownerChanged: true,
        sessionChanged: false,
        endedUserId: "user-1",
      },
    },
    {
      scenario: "the same owner signs in again with a new session id",
      previous: { userId: "user-1", sessionId: "session-1" },
      next: { userId: "user-1", sessionId: "session-2" },
      event: "SIGNED_IN",
      expected: {
        changed: true,
        signedOut: false,
        ownerChanged: false,
        sessionChanged: true,
        endedUserId: "user-1",
      },
    },
    {
      scenario: "the owner refreshes their token",
      previous: { userId: "user-1", sessionId: "session-1" },
      next: { userId: "user-1", sessionId: "session-1" },
      event: "TOKEN_REFRESHED",
      expected: {
        changed: false,
        signedOut: false,
        ownerChanged: false,
        sessionChanged: false,
        endedUserId: null,
      },
    },
    {
      scenario: "a sign-in follows a sign-out of the same owner",
      previous: { userId: null, sessionId: null },
      next: { userId: "user-1", sessionId: "session-2" },
      event: "SIGNED_IN",
      expected: {
        // The sign-out already ended the session that was tracked, so the sign-in
        // does not end another one.
        changed: false,
        signedOut: false,
        ownerChanged: false,
        sessionChanged: false,
        endedUserId: null,
      },
    },
    {
      scenario: "an owner that was never observed signs in",
      previous: { userId: undefined, sessionId: undefined },
      next: { userId: "user-1", sessionId: "session-1" },
      event: "SIGNED_IN",
      expected: {
        changed: false,
        signedOut: false,
        ownerChanged: false,
        sessionChanged: false,
        endedUserId: null,
      },
    },
  ])("reads $scenario", ({ previous, next, event, expected }) => {
    expect(readAuthSessionChange(previous, next, event)).toEqual(expected);
  });
});
