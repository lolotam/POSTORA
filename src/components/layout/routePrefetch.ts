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
 * True when the browser reports data saver or a slow link. Warming a chunk there costs the
 * user more than the navigation saves, so intent alone is not enough to prefetch.
 */
function isConstrainedNetwork(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return false;
  if (connection.saveData === true) return true;
  return (
    connection.effectiveType === "slow-2g" ||
    connection.effectiveType === "2g" ||
    connection.effectiveType === "3g"
  );
}

const warmedRoutes = new Map<PrefetchableRoutePath, Promise<void>>();

/**
 * Warms one allowlisted route chunk on hover/focus intent.
 *
 * Never throws and never rejects: a failed import is dropped from the warmed set so the
 * next intent retries, while the route's own lazy loader still surfaces the real failure
 * (and its stale-chunk reload) if the user navigates there.
 */
export function prefetchRoute(path: string): void {
  if (!isPrefetchableRoute(path)) return;
  if (warmedRoutes.has(path)) return;
  if (isConstrainedNetwork()) return;

  const warmed = routeImportLoaders[path]().then(
    () => undefined,
    () => {
      warmedRoutes.delete(path);
    },
  );
  warmedRoutes.set(path, warmed);
}
