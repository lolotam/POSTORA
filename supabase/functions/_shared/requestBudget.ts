/**
 * Error thrown when a request-wide time deadline or API call budget is exhausted.
 */
export class RequestBudgetError extends Error {
  readonly timedOut: boolean;

  constructor(message: string, timedOut: boolean) {
    super(message);
    this.name = timedOut ? "TimeoutError" : "RequestBudgetError";
    this.timedOut = timedOut;
  }
}

export function isRequestTimeoutError(error: unknown): boolean {
  return error instanceof RequestBudgetError && error.timedOut;
}

export interface OperationBudgetOptions {
  budgetMs: number;
  startMs?: number;
  getNowMs?: () => number;
  maxCalls?: number;
  timeoutMessage: string;
  callCapMessage?: string;
}

export interface OperationBudget {
  checkBudget: () => void;
  remainingMs: () => number;
  getCallCount: () => number;
  /**
   * Races `operation()` against the remaining wall-clock budget (and optionally
   * reserves one call against `maxCalls`).
   *
   * Note: `Promise.race` stops awaiting `operation()` on timeout without
   * cancelling non-abortable underlying network calls; an in-flight request can
   * still complete in the background. Side-effectful callers must pair `run()`
   * with idempotency keys and/or `AbortSignal` cancellation.
   */
  run: <T>(operation: () => Promise<T>, options?: { countCall?: boolean }) => Promise<T>;
}

/**
 * Enforces a shared request-wide wall-clock deadline (via `Promise.race` with
 * timer cleanup in `finally`) and an optional total operation call budget.
 *
 * `run()` stops awaiting timed-out promises via `Promise.race` without aborting
 * non-abortable underlying network I/O, so side-effectful operations must pass
 * idempotency keys and/or abort signals separately.
 */
export function createOperationBudget(options: OperationBudgetOptions): OperationBudget {
  if (!Number.isFinite(options.budgetMs) || options.budgetMs <= 0) {
    throw new RangeError("budgetMs must be a positive finite number");
  }
  if (
    options.maxCalls !== undefined &&
    (!Number.isInteger(options.maxCalls) || options.maxCalls < 0)
  ) {
    throw new RangeError("maxCalls must be a non-negative integer");
  }

  const getNowMs = options.getNowMs ?? (() => Date.now());
  const readNowMs = (): number => {
    const now = getNowMs();
    if (!Number.isFinite(now)) {
      throw new RangeError("getNowMs must return a finite number");
    }
    return now;
  };
  const startMs = options.startMs ?? readNowMs();
  if (!Number.isFinite(startMs)) {
    throw new RangeError("startMs must be a finite number");
  }
  let callCount = 0;

  const remainingMs = (): number => Math.max(0, options.budgetMs - (readNowMs() - startMs));

  const checkBudget = (): void => {
    if (readNowMs() - startMs >= options.budgetMs) {
      throw new RequestBudgetError(options.timeoutMessage, true);
    }
  };

  const reserveCall = (): void => {
    checkBudget();
    if (options.maxCalls !== undefined && callCount >= options.maxCalls) {
      throw new RequestBudgetError(
        options.callCapMessage ?? options.timeoutMessage,
        false,
      );
    }
    callCount += 1;
  };

  /**
   * Note: `Promise.race` stops awaiting `operation()` on timeout without
   * cancelling non-abortable underlying network calls; side-effectful callers
   * must pair `run()` with idempotency keys and/or abort signals.
   */
  const run = async <T>(
    operation: () => Promise<T>,
    runOptions: { countCall?: boolean } = {},
  ): Promise<T> => {
    if (runOptions.countCall) {
      reserveCall();
    } else {
      checkBudget();
    }
    const msLeft = remainingMs();
    if (msLeft <= 0) {
      throw new RequestBudgetError(options.timeoutMessage, true);
    }
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(new RequestBudgetError(options.timeoutMessage, true));
        }, msLeft);
      });
      const result = await Promise.race([operation(), timeoutPromise]);
      checkBudget();
      return result;
    } catch (error) {
      // Preserve time-budget exhaustion if the clock crossed the deadline during `operation()`.
      checkBudget();
      throw error;
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  };

  return {
    checkBudget,
    remainingMs,
    getCallCount: () => callCount,
    run,
  };
}

/**
 * Processes items in fixed-size concurrent batches while checking the request budget
 * before and after each batch.
 */
export async function runInBoundedBatches<T>(
  items: readonly T[],
  concurrency: number,
  checkBudget: () => void,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }
  for (let i = 0; i < items.length; i += concurrency) {
    checkBudget();
    const batch = items.slice(i, i + concurrency);
    await Promise.all(batch.map(worker));
    checkBudget();
  }
}
