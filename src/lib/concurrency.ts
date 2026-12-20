/**
 * Run an async worker over items with at most `limit` workers in flight,
 * preserving result order by input position.
 *
 * - Results are returned as `R[]` aligned with `items`, regardless of
 *   completion order.
 * - The first rejection stops scheduling further work and is rethrown after
 *   every in-flight worker settles; results of already-finished items are
 *   discarded on failure.
 * - `limit` is clamped to at least 1; a limit larger than the item count
 *   simply never runs more workers than items.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const orderedResults = new Array<R>(items.length);
  const maxInFlight = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  let stopped = false;
  let firstError: unknown;

  const runWorker = async (): Promise<void> => {
    while (!stopped && nextIndex < items.length) {
      const index = nextIndex++;
      try {
        orderedResults[index] = await worker(items[index], index);
      } catch (error) {
        if (!stopped) {
          stopped = true;
          firstError = error;
        }
        return;
      }
    }
  };

  // Workers start synchronously in sequence, so up to `maxInFlight` requests
  // are genuinely in flight at once, never more.
  await Promise.all(Array.from({ length: maxInFlight }, () => runWorker()));

  if (stopped) throw firstError;
  return orderedResults;
}
