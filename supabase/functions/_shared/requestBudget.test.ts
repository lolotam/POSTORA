import { assertEquals, assertRejects, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  createOperationBudget,
  isRequestTimeoutError,
  RequestBudgetError,
  runInBoundedBatches,
} from "./requestBudget.ts";

Deno.test("RequestBudgetError and isRequestTimeoutError distinguish timeout from call cap", () => {
  const timeoutErr = new RequestBudgetError("timed out", true);
  assertEquals(timeoutErr.name, "TimeoutError");
  assertEquals(timeoutErr.timedOut, true);
  assertEquals(timeoutErr.message, "timed out");
  assertEquals(isRequestTimeoutError(timeoutErr), true);

  const capErr = new RequestBudgetError("call cap hit", false);
  assertEquals(capErr.name, "RequestBudgetError");
  assertEquals(capErr.timedOut, false);
  assertEquals(isRequestTimeoutError(capErr), false);

  assertEquals(isRequestTimeoutError(new Error("timed out")), false);
  assertEquals(isRequestTimeoutError({ timedOut: true }), false);
  assertEquals(isRequestTimeoutError(null), false);
});

Deno.test("createOperationBudget tracks remainingMs and throws when deadline is exhausted", () => {
  let now = 1000;
  const budget = createOperationBudget({
    budgetMs: 500,
    startMs: 1000,
    getNowMs: () => now,
    timeoutMessage: "request timed out",
  });

  assertEquals(budget.remainingMs(), 500);
  budget.checkBudget();

  now = 1250;
  assertEquals(budget.remainingMs(), 250);
  budget.checkBudget();

  now = 1500;
  assertEquals(budget.remainingMs(), 0);
  const err = assertThrows(() => budget.checkBudget(), RequestBudgetError, "request timed out");
  assertEquals(err.timedOut, true);

  now = 2000;
  assertEquals(budget.remainingMs(), 0);
});

Deno.test("createOperationBudget enforces maxCalls only when countCall is true", async () => {
  const budget = createOperationBudget({
    budgetMs: 5000,
    maxCalls: 2,
    timeoutMessage: "timeout fallback",
    callCapMessage: "too many api calls",
  });

  assertEquals(budget.getCallCount(), 0);
  assertEquals(await budget.run(async () => "free"), "free");
  assertEquals(budget.getCallCount(), 0);

  assertEquals(await budget.run(async () => "one", { countCall: true }), "one");
  assertEquals(await budget.run(async () => "two", { countCall: true }), "two");
  assertEquals(budget.getCallCount(), 2);

  const err = await assertRejects(
    () => budget.run(async () => "three", { countCall: true }),
    RequestBudgetError,
    "too many api calls",
  );
  assertEquals(err.timedOut, false);
  assertEquals(budget.getCallCount(), 2);
});

Deno.test("createOperationBudget falls back to timeoutMessage when callCapMessage is omitted", async () => {
  const budget = createOperationBudget({
    budgetMs: 5000,
    maxCalls: 0,
    timeoutMessage: "shared exhaustion message",
  });

  const err = await assertRejects(
    () => budget.run(async () => "never", { countCall: true }),
    RequestBudgetError,
    "shared exhaustion message",
  );
  assertEquals(err.timedOut, false);
});

Deno.test("createOperationBudget propagates non-budget errors when time remains", async () => {
  const budget = createOperationBudget({
    budgetMs: 5000,
    timeoutMessage: "request timed out",
  });

  await assertRejects(
    () => budget.run(async () => {
      throw new Error("upstream 502");
    }),
    Error,
    "upstream 502",
  );
});

Deno.test("createOperationBudget reports timeout if clock crosses deadline during operation", async () => {
  let now = 0;
  const budget = createOperationBudget({
    budgetMs: 100,
    startMs: 0,
    getNowMs: () => now,
    timeoutMessage: "deadline hit",
  });

  const errOnResolve = await assertRejects(
    () => budget.run(async () => {
      now = 120;
      return "late result";
    }),
    RequestBudgetError,
    "deadline hit",
  );
  assertEquals(errOnResolve.timedOut, true);

  now = 0;
  const errOnReject = await assertRejects(
    () => budget.run(async () => {
      now = 150;
      throw new Error("late non-budget error");
    }),
    RequestBudgetError,
    "deadline hit",
  );
  assertEquals(errOnReject.timedOut, true);
});

Deno.test("createOperationBudget rejects hanging operation once remainingMs elapses", async () => {
  const budget = createOperationBudget({
    budgetMs: 25,
    timeoutMessage: "wall clock expired",
  });

  const err = await assertRejects(
    () => budget.run(() => new Promise<never>(() => {})),
    RequestBudgetError,
    "wall clock expired",
  );
  assertEquals(err.timedOut, true);
});

Deno.test("runInBoundedBatches handles empty input without calling worker or checkBudget", async () => {
  let budgetCalls = 0;
  let workerCalls = 0;
  await runInBoundedBatches([], 3, () => {
    budgetCalls += 1;
  }, async () => {
    workerCalls += 1;
  });
  assertEquals(budgetCalls, 0);
  assertEquals(workerCalls, 0);
});

Deno.test("runInBoundedBatches enforces concurrency cap and deterministic batch order", async () => {
  const items = [1, 2, 3, 4, 5];
  let inFlight = 0;
  let maxInFlight = 0;
  let budgetChecks = 0;
  const started: number[] = [];
  const finished: number[] = [];

  await runInBoundedBatches(items, 2, () => {
    budgetChecks += 1;
  }, async (item) => {
    started.push(item);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((resolve) => setTimeout(resolve, item % 2 === 0 ? 5 : 10));
    inFlight -= 1;
    finished.push(item);
  });

  assertEquals(maxInFlight <= 2, true);
  assertEquals(started, [1, 2, 3, 4, 5]);
  // 3 batches ([1,2], [3,4], [5]) checked before and after each batch.
  assertEquals(budgetChecks, 6);
  // Batch 1 finishes before batch 2 starts (all of [1,2] precede [3,4] and [5]).
  assertEquals(new Set(finished.slice(0, 2)), new Set([1, 2]));
  assertEquals(new Set(finished.slice(2, 4)), new Set([3, 4]));
  assertEquals(finished[4], 5);
});

Deno.test("runInBoundedBatches propagates worker errors and stops later batches", async () => {
  const started: number[] = [];
  await assertRejects(
    () =>
      runInBoundedBatches([1, 2, 3, 4], 2, () => {}, async (item) => {
        started.push(item);
        if (item === 2) throw new Error("batch 1 failed");
      }),
    Error,
    "batch 1 failed",
  );
  assertEquals(started, [1, 2]);
});

Deno.test("runInBoundedBatches stops before starting next batch when checkBudget throws", async () => {
  const started: number[] = [];
  let checks = 0;
  await assertRejects(
    () =>
      runInBoundedBatches([1, 2, 3, 4], 2, () => {
        checks += 1;
        if (checks === 3) throw new RequestBudgetError("budget spent", true);
      }, async (item) => {
        started.push(item);
      }),
    RequestBudgetError,
    "budget spent",
  );
  assertEquals(started, [1, 2]);
});

Deno.test("createOperationBudget rejects invalid budgetMs and maxCalls with RangeError", () => {
  for (const budgetMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assertThrows(
      () => createOperationBudget({ budgetMs, timeoutMessage: "invalid" }),
      RangeError,
      "budgetMs must be a positive finite number",
    );
  }
  for (const maxCalls of [-1, 1.5, Number.NaN]) {
    assertThrows(
      () => createOperationBudget({ budgetMs: 100, maxCalls, timeoutMessage: "invalid" }),
      RangeError,
      "maxCalls must be a non-negative integer",
    );
  }
});

Deno.test("runInBoundedBatches rejects invalid concurrency with RangeError", async () => {
  for (const concurrency of [0, -2, Number.NaN, 0.5]) {
    await assertRejects(
      () => runInBoundedBatches([1], concurrency, () => {}, async () => {}),
      RangeError,
      "concurrency must be a positive integer",
    );
  }
});

Deno.test("createOperationBudget rejects non-finite startMs with RangeError", () => {
  for (const startMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
    assertThrows(
      () => createOperationBudget({ budgetMs: 100, startMs, timeoutMessage: "invalid" }),
      RangeError,
      "startMs must be a finite number",
    );
  }
});

Deno.test("createOperationBudget rejects non-finite getNowMs at init and on later reads", () => {
  assertThrows(
    () =>
      createOperationBudget({
        budgetMs: 100,
        getNowMs: () => Number.NaN,
        timeoutMessage: "invalid",
      }),
    RangeError,
    "getNowMs must return a finite number",
  );

  let now = 1000;
  const budget = createOperationBudget({
    budgetMs: 100,
    startMs: 1000,
    getNowMs: () => now,
    timeoutMessage: "timeout",
  });

  now = Number.NaN;
  assertThrows(
    () => budget.remainingMs(),
    RangeError,
    "getNowMs must return a finite number",
  );
  assertThrows(
    () => budget.checkBudget(),
    RangeError,
    "getNowMs must return a finite number",
  );
});

Deno.test("createOperationBudget enforces single-read pre-flight deadline and post-operation checkBudget", async () => {
  // Default (countCall omitted): clock already at deadline on single pre-flight read
  {
    const clockReads = [0, 100];
    let readIndex = 0;
    let operationCalled = false;
    const budget = createOperationBudget({
      budgetMs: 100,
      getNowMs: () => clockReads[readIndex++] ?? 100,
      timeoutMessage: "clock jump expired",
    });

    const err = await assertRejects(
      () =>
        budget.run(async () => {
          operationCalled = true;
          return "should not run";
        }),
      RequestBudgetError,
      "clock jump expired",
    );
    assertEquals(err.timedOut, true);
    assertEquals(operationCalled, false);
    assertEquals(budget.getCallCount(), 0);
    // 1 read at init + 1 single read inside run()
    assertEquals(readIndex, 2);
  }

  // countCall: true: clock already at deadline on single pre-flight read
  {
    const clockReads = [0, 100];
    let readIndex = 0;
    let operationCalled = false;
    const budget = createOperationBudget({
      budgetMs: 100,
      maxCalls: 2,
      getNowMs: () => clockReads[readIndex++] ?? 100,
      timeoutMessage: "clock jump expired",
    });

    const err = await assertRejects(
      () =>
        budget.run(async () => {
          operationCalled = true;
          return "should not run";
        }, { countCall: true }),
      RequestBudgetError,
      "clock jump expired",
    );
    assertEquals(err.timedOut, true);
    assertEquals(operationCalled, false);
    assertEquals(budget.getCallCount(), 0);
    // 1 read at init + 1 single read inside run()
    assertEquals(readIndex, 2);
  }

  // countCall: true: clock within budget before operation, crosses deadline during/after operation
  {
    const clockReads = [0, 50, 120];
    let readIndex = 0;
    let operationCalls = 0;
    const budget = createOperationBudget({
      budgetMs: 100,
      maxCalls: 2,
      getNowMs: () => clockReads[readIndex++] ?? 120,
      timeoutMessage: "post-op expired",
    });

    const err = await assertRejects(
      () =>
        budget.run(async () => {
          operationCalls += 1;
          return "finished late";
        }, { countCall: true }),
      RequestBudgetError,
      "post-op expired",
    );
    assertEquals(err.name, "TimeoutError");
    assertEquals(err.timedOut, true);
    assertEquals(operationCalls, 1);
    assertEquals(budget.getCallCount(), 1);
    // 1 init + 1 pre-flight + 1 post-op checkBudget() + 1 catch-block checkBudget()
    assertEquals(readIndex, 4);
  }
});
