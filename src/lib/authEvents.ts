/** Browser event fired when the authenticated session explicitly signs out. */
export const AUTH_SIGNED_OUT_EVENT = "postora:signed-out";

export function emitSignedOutEvent(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(AUTH_SIGNED_OUT_EVENT));
}
