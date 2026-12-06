/**
 * The competitor search that the Facebook Page link interrupted.
 *
 * WHY THIS EXISTS
 *
 * The official Meta competitor data reads through `business_discovery`, which
 * needs a Facebook Page link. A direct Instagram login is refused with the
 * "link a Page" state, and the Page link navigates away from the SPA: the
 * browser leaves the app and comes back to a fresh page. The search the owner
 * asked for is gone at that point, so the owner has to type the handle again
 * and the search is refused again until the link is finished.
 *
 * The handle is therefore parked in the session storage of the owner before
 * the redirect and the search is asked again as soon as the link completed.
 * The session storage is scoped to the tab of the browser, so a second owner
 * in the same browser never sees the search of the first one.
 */

const KEY_PREFIX = "postora:pending-competitor-search:";

/** The session storage key of the parked search of one owner. */
export function pendingCompetitorSearchKey(userId: string): string {
  return `${KEY_PREFIX}${userId}`;
}

/**
 * Parks the handle of the search that the Page link interrupted.
 *
 * An empty handle parks nothing: there is no search to repeat.
 */
export function savePendingCompetitorSearch(userId: string, handle: string): void {
  const trimmed = handle.trim();
  if (!trimmed) return;
  try {
    window.sessionStorage.setItem(pendingCompetitorSearchKey(userId), trimmed);
  } catch {
    // A browser that refuses the session storage cannot park the search.
    // The owner repeats it by hand; nothing else breaks.
  }
}

/** The handle of the parked search, when there is one. */
export function readPendingCompetitorSearch(userId: string): string | null {
  try {
    return window.sessionStorage.getItem(pendingCompetitorSearchKey(userId));
  } catch {
    return null;
  }
}

/** Clears the parked search. It is asked at most once. */
export function clearPendingCompetitorSearch(userId: string): void {
  try {
    window.sessionStorage.removeItem(pendingCompetitorSearchKey(userId));
  } catch {
    // A browser that refuses the session storage has nothing to clear.
  }
}
