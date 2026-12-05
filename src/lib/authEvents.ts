/** Browser event fired when the authenticated session explicitly signs out. */
export const AUTH_SIGNED_OUT_EVENT = "postora:signed-out";

export type SignedOutEventDetail = {
  userId?: string | null;
};

let authSessionEpoch = 0;

/** Monotonic counter incremented whenever the active auth session ends or switches user. */
export function getAuthSessionEpoch(): number {
  return authSessionEpoch;
}

export function advanceAuthSessionEpoch(): number {
  authSessionEpoch += 1;
  return authSessionEpoch;
}

export function emitSignedOutEvent(detail?: SignedOutEventDetail): void {
  advanceAuthSessionEpoch();
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<SignedOutEventDetail>(AUTH_SIGNED_OUT_EVENT, { detail }));
}
