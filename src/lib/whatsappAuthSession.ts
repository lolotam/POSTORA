/**
 * The auth session a piece of WhatsApp work belongs to.
 *
 * A WhatsApp QR flow starts work that must not outlive the session that
 * started it: a reconnect answer that lands after the owner signed out belongs
 * to a session nobody is in any more, and showing it would put a QR code on
 * screen for an account the owner may no longer own.
 *
 * Three parts of the flow need that answer — the Setup route, the connect card
 * and the QR scanner — and each of them used to read the session on its own.
 * This module holds the shared reading of it, so the rules about what counts as
 * the same session live in one place:
 *
 * - The session id tells two logins of the same owner apart. A refreshed token
 *   keeps the session id; a new login replaces it.
 * - The user id tells one owner apart from another.
 *
 * The module is deliberately free of React and of the Supabase client: it only
 * reads plain values, so it can be unit tested without a browser.
 */

/**
 * Upper bound on the live-session read that guards a QR onboarding.
 *
 * The read is the only thing that can tell the rendered owner apart from the session
 * the request would run under, so it must never be able to hang: a read that never
 * settles would pin the owner's QR slot forever. It fails closed instead, because a
 * session that cannot be read is a session that cannot be confirmed.
 */
export const LIVE_SESSION_READ_TIMEOUT_MS = 5_000;

/**
 * The outcome of a live-session verification.
 *
 * `ended` and `unavailable` both fail closed, but they are not the same thing:
 * `ended` means the session is gone or belongs to somebody else, while
 * `unavailable` means the session could not be read at all and is therefore
 * neither confirmed nor refuted.
 */
export type QrLiveSessionStatus = "active" | "ended" | "unavailable";

/**
 * Why a live session is verified.
 *
 * An onboarding asks whether the session that started it is still the owner's, while
 * a resume asks whether the account that waits to be scanned still belongs to the
 * session it was provisioned under. The two answers differ when a provisioned account
 * is left over from a session that a new login of the same owner replaced: the resume
 * has to drop that account, while the onboarding only has to get it out of the way.
 */
export type QrLiveSessionVerificationMode = "onboarding" | "resume";

/** The outcome of a live-session verification. */
export interface QrLiveSessionCheck {
  /** Why the live session is (not) the session that started the request. */
  status: QrLiveSessionStatus;
  /** True while the live session still belongs to the owner that started the request. */
  active: boolean;
  /** The access token of that verified session, when the client exposes one. */
  accessToken: string | null;
}

/**
 * The parts of a Supabase session this module reads.
 *
 * The typed `Session` of the client satisfies this shape, and so does the plain
 * object an auth callback hands over, which is why the helpers below accept
 * this instead of the client type.
 */
export interface AuthSessionLike {
  user?: { id?: string | null } | null;
  session_id?: unknown;
  access_token?: unknown;
}

/**
 * The auth facts a component tracks about the session it works under.
 *
 * `undefined` means "not observed yet", which is different from `null`, which
 * means "observed and gone".
 */
export interface AuthSessionFacts {
  /** The signed-in user id, or null when the session is gone. */
  userId: string | null | undefined;
  /** The Supabase session id, when the client exposes one. */
  sessionId: string | null | undefined;
}

/** What an auth observation does to the session a component works under. */
export interface AuthSessionChange {
  /**
   * True when the session the tracked work belongs to is over, so a result that
   * belongs to it may no longer be applied.
   */
  changed: boolean;
  /** True while no user is signed in. */
  signedOut: boolean;
  /**
   * True when the owner of the session changed: a different owner signed in, or the
   * owner signed out.
   */
  ownerChanged: boolean;
  /** True when the same owner signed in again with a different session id. */
  sessionChanged: boolean;
  /**
   * The owner whose session ended, when one ended.
   *
   * It is the owner that was signed in before, for an owner change as well as for a
   * replaced session. It is null when no session ended.
   */
  endedUserId: string | null;
}

/**
 * The id of the Supabase session a session object belongs to.
 *
 * Two logins of the same user are two different sessions, so the session id is
 * what tells "the owner refreshed their token" apart from "the owner signed in
 * again and the old session is over". The client exposes that id either
 * directly on the session or inside the access token, so both are read here.
 */
export function extractSupabaseSessionId(
  session: AuthSessionLike | null | undefined,
): string | null {
  if (!session) return null;
  const directSessionId = session.session_id;
  if (typeof directSessionId === "string" && directSessionId.length > 0) {
    return directSessionId;
  }
  const accessToken = session.access_token;
  if (typeof accessToken !== "string") return null;
  const segments = accessToken.split(".");
  if (segments.length !== 3) return null;
  try {
    const normalized = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { session_id?: unknown };
    return typeof payload.session_id === "string" && payload.session_id.length > 0
      ? payload.session_id
      : null;
  } catch {
    return null;
  }
}

/**
 * The user id an auth session belongs to, or null when it belongs to nobody.
 */
export function readAuthSessionUserId(
  session: AuthSessionLike | null | undefined,
): string | null {
  const userId = session?.user?.id;
  return typeof userId === "string" && userId.length > 0 ? userId : null;
}

/**
 * Reads what an auth observation does to the session a component works under.
 *
 * A session is over when the owner signed out, when a different owner signed
 * in, or when the same owner signed in again — the last one replaces the
 * session id, so the work of the previous login does not belong to this one.
 *
 * A sign-in that follows a sign-out is not a change of its own: the sign-out
 * already ended the session that was tracked, so the work that belonged to it
 * stays invalid. The owner is signed in again, though, so the observation
 * reports that nobody is signed out any more.
 *
 * `event` is the auth event the observation came from. Only a sign-out is
 * special: it ends the session even when the client hands over no session at
 * all, which is what a sign-out looks like.
 */
export function readAuthSessionChange(
  previous: AuthSessionFacts,
  next: { userId: string | null; sessionId: string | null },
  event?: string,
): AuthSessionChange {
  const previousUserId =
    typeof previous.userId === "string" && previous.userId.length > 0 ? previous.userId : null;
  const nextUserId =
    typeof next.userId === "string" && next.userId.length > 0 ? next.userId : null;

  // A signed-out owner is not a known owner, so a sign-in after a sign-out is
  // not an owner change: the sign-out already ended the session that was tracked.
  const ownerChanged = previousUserId !== null && previousUserId !== nextUserId;
  const sessionChanged =
    previousUserId !== null &&
    previousUserId === nextUserId &&
    typeof previous.sessionId === "string" &&
    typeof next.sessionId === "string" &&
    previous.sessionId !== next.sessionId;

  return {
    changed: event === "SIGNED_OUT" || ownerChanged || sessionChanged,
    signedOut: nextUserId === null,
    ownerChanged,
    sessionChanged,
    endedUserId: ownerChanged || sessionChanged ? previousUserId : null,
  };
}
