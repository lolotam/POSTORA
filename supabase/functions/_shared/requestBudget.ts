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
  run: <T>(operation: () => Promise<T>, options?: { countCall?: boolean }) => Promise<T>;
}

/**
 * Enforces a shared request-wide wall-clock deadline (via `Promise.race` with
 * timer cleanup in `finally`) and an optional total operation call budget.
 */
export function createOperationBudget(options: OperationBudgetOptions): OperationBudget {
  const getNowMs = options.getNowMs ?? (() => Date.now());
  const startMs = options.startMs ?? getNowMs();
  let callCount = 0;

  const remainingMs = (): number => Math.max(0, options.budgetMs - (getNowMs() - startMs));

  const checkBudget = (): void => {
    if (getNowMs() - startMs >= options.budgetMs) {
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
  for (let i = 0; i < items.length; i += concurrency) {
    checkBudget();
    const batch = items.slice(i, i + concurrency);
    await Promise.all(batch.map(worker));
    checkBudget();
  }
}
