export interface ShutdownOperations {
  closeHttp: () => Promise<void>;
  forceCloseHttp: () => void;
  disconnectDatabase: () => Promise<void>;
  quitRedis: () => Promise<void>;
  httpTimeoutMs: number;
  timeoutMs: number;
  onTimeout: (errorNames: readonly string[]) => void;
  onFailure: (errorNames: readonly string[]) => void;
}

export interface ShutdownResult {
  timedOut: boolean;
  failed: boolean;
  errors: unknown[];
}

function errorNames(errors: readonly unknown[]): string[] {
  return errors.map((error) => error instanceof Error ? error.name : 'UnknownError');
}

function waitForTimeout(milliseconds: number, timers: ReturnType<typeof setTimeout>[]): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timers.push(timer);
  });
}

export async function runGracefulShutdown(operations: ShutdownOperations): Promise<ShutdownResult> {
  const deadline = Date.now() + operations.timeoutMs;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const errors: unknown[] = [];

  try {
    const httpBudget = Math.min(operations.httpTimeoutMs, Math.max(1, Math.floor(operations.timeoutMs / 2)));
    const httpClose = Promise.resolve().then(operations.closeHttp).then(
      () => ({ completed: true as const }),
      (error: unknown) => ({ completed: false as const, error }),
    );
    const httpResult = await Promise.race([
      httpClose,
      waitForTimeout(httpBudget, timers).then(() => ({ completed: false as const, timedOut: true as const })),
    ]);

    if ('timedOut' in httpResult) {
      errors.push(new Error('HTTP server close timed out'));
      try {
        operations.forceCloseHttp();
      } catch (error: unknown) {
        errors.push(error);
      }
    } else if (!httpResult.completed) {
      errors.push(httpResult.error);
      try {
        operations.forceCloseHttp();
      } catch (error: unknown) {
        errors.push(error);
      }
    }

    const databaseClose = Promise.resolve().then(operations.disconnectDatabase).then(
      () => undefined,
      (error: unknown) => { errors.push(error); },
    );
    const redisClose = Promise.resolve().then(operations.quitRedis).then(
      () => undefined,
      (error: unknown) => { errors.push(error); },
    );
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining <= 0) {
      try {
        operations.onTimeout(errorNames(errors));
      } catch (error: unknown) {
        errors.push(error);
      }
      return { timedOut: true, failed: true, errors };
    }
    const dependenciesComplete = await Promise.race([
      Promise.all([databaseClose, redisClose]).then(() => true),
      waitForTimeout(remaining, timers).then(() => false),
    ]);

    if (!dependenciesComplete) {
      try {
        operations.onTimeout(errorNames(errors));
      } catch (error: unknown) {
        errors.push(error);
      }
      return { timedOut: true, failed: true, errors };
    }

    if (errors.length > 0) {
      try {
        operations.onFailure(errorNames(errors));
      } catch (error: unknown) {
        errors.push(error);
      }
    }

    return { timedOut: false, failed: errors.length > 0, errors };
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}
