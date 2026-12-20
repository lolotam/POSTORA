/**
 * Code-only route prefetch for the sidebar's allowlist.
 *
 * Warming a route here loads its JavaScript chunk and nothing else: no query, no RPC, no
 * request the route would not have made on its own click. AnimatedRoutes builds its lazy
 * page components from these same loaders, so a warmed chunk is the exact module the route
 * renders and the click only waits for React to commit.
 */

/** Sidebar entries whose chunk may be warmed ahead of the click. */
export const routeImportLoaders = {
  "/dashboard": () => import("@/pages/Dashboard"),
  "/calendar": () => import("@/pages/Calendar"),
  "/scheduled": () => import("@/pages/ScheduledPosts"),
  "/history": () => import("@/pages/History"),
  "/analytics": () => import("@/pages/Analytics"),
};

type PrefetchableRoutePath = keyof typeof routeImportLoaders;

function isPrefetchableRoute(path: string): path is PrefetchableRoutePath {
  return Object.prototype.hasOwnProperty.call(routeImportLoaders, path);
}

/** Subset of the Network Information API we read; not part of every lib.dom target. */
interface NetworkInformationLike {
  effectiveType?: string;
  saveData?: boolean;
}

/**
 * True when the browser reports an offline tab, data saver, or a slow link. Warming a chunk
 * there costs the user more than the navigation saves — offline it is doomed outright — so
 * intent alone is not enough to prefetch.
 */
function isConstrainedNetwork(): boolean {
  if (typeof navigator === "undefined") return false;
  if (navigator.onLine === false) return true;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return false;
  if (connection.saveData === true) return true;
  return (
    connection.effectiveType === "slow-2g" ||
    connection.effectiveType === "2g" ||
    connection.effectiveType === "3g"
  );
}

const warmedRoutes = new Set<PrefetchableRoutePath>();

/**
 * Warms one allowlisted route chunk on hover/focus intent. Offline and constrained
 * connections are skipped, and the prefetch itself never throws or rejects. In production
 * Vite builds a chunk fetch failure dispatches `vite:preloadError`, where
 * `installStaleChunkListener` (src/lib/staleChunk.tsx) shows the reload prompt and calls
 * `event.preventDefault()`, resolving the dynamic import to `undefined`. Both outcomes — a
 * rejection and an empty/`undefined` resolution — clear `warmedRoutes` here so a later
 * intent retries the chunk instead of remembering a route that never warmed.
 */
export function prefetchRoute(path: string): void {
  if (!isPrefetchableRoute(path)) return;
  if (warmedRoutes.has(path)) return;
  if (isConstrainedNetwork()) return;

  // Mark warmed before invoking the loader so re-entrant calls cannot start a duplicate import.
  warmedRoutes.add(path);
  void routeImportLoaders[path]().then(
    (mod) => {
      if (!mod) warmedRoutes.delete(path);
    },
    () => {
      warmedRoutes.delete(path);
    },
  );
}

/** Test-only reset of the warmed-routes set. */
export function resetWarmedRoutesForTests(): void {
  warmedRoutes.clear();
}
