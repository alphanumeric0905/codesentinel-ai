export interface StartupLifecycleOperations {
  connectDatabase: () => Promise<unknown>;
  connectRedis: () => Promise<unknown>;
  listen: () => Promise<void>;
  cleanup: (remainingTimeoutMs: number) => Promise<void>;
  timeoutMs: number;
  onTimeout: () => never;
}

export interface StartupLifecycle {
  start: () => Promise<void>;
  shutdown: () => Promise<void>;
  isCancelled: () => boolean;
}

async function completesBeforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<boolean> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), remaining); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createStartupLifecycle(operations: StartupLifecycleOperations): StartupLifecycle {
  let cancelled = false;
  let startupPromise: Promise<void> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let connectionAttempts: Promise<PromiseSettledResult<unknown>[]> | undefined;

  const cleanupOnce = (): Promise<void> => {
    if (!cleanupPromise) {
      cancelled = true;
      const deadline = Date.now() + operations.timeoutMs;
      cleanupPromise = (async () => {
        if (connectionAttempts && !(await completesBeforeDeadline(connectionAttempts, deadline))) {
          operations.onTimeout();
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) operations.onTimeout();

        const cleanup = Promise.resolve().then(() => operations.cleanup(remaining));
        if (!(await completesBeforeDeadline(cleanup, deadline))) operations.onTimeout();
      })();
    }
    return cleanupPromise;
  };

  const start = (): Promise<void> => {
    if (startupPromise) return startupPromise;

    startupPromise = (async () => {
      if (cancelled) return;

      try {
        connectionAttempts = Promise.allSettled([
          Promise.resolve().then(() => cancelled ? undefined : operations.connectDatabase()),
          Promise.resolve().then(() => cancelled ? undefined : operations.connectRedis()),
        ]);
        const connections = await connectionAttempts;

        if (cancelled) return;

        const failedConnection = connections.find((connection) => connection.status === 'rejected');
        if (failedConnection?.status === 'rejected') throw failedConnection.reason;

        // No await occurs between this cancellation check and starting the listener.
        if (cancelled) return;
        await operations.listen();
      } catch (error: unknown) {
        await cleanupOnce();
        throw error;
      }
    })();

    return startupPromise;
  };

  const shutdown = (): Promise<void> => cleanupOnce();

  return { start, shutdown, isCancelled: () => cancelled };
}
