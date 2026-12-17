export type ShutdownSignal = 'SIGINT' | 'SIGTERM';

export interface ShutdownSignalEmitter {
  on(signal: ShutdownSignal, listener: () => void): unknown;
}

export interface ShutdownSignalOperations {
  shutdown: () => Promise<void>;
  onSignal: (signal: ShutdownSignal) => void;
  onComplete: () => void;
  onError: (error: unknown) => void;
}

function notify(callback: () => void): void {
  try {
    callback();
  } catch {
    // A callback failure must not escape a process signal handler.
  }
}

export function registerShutdownSignalHandlers(
  emitter: ShutdownSignalEmitter,
  operations: ShutdownSignalOperations,
): void {
  let sharedShutdown: Promise<void> | undefined;

  const handleSignal = (signal: ShutdownSignal): Promise<void> => {
    if (sharedShutdown) return sharedShutdown;

    let settleSharedShutdown!: () => void;
    sharedShutdown = new Promise<void>((resolve) => { settleSharedShutdown = resolve; });
    notify(() => operations.onSignal(signal));

    let shutdown: Promise<void>;
    try {
      // Invoke synchronously so the lifecycle marks startup cancelled immediately.
      shutdown = operations.shutdown();
    } catch (error: unknown) {
      shutdown = Promise.reject(error);
    }

    void Promise.resolve(shutdown)
      .then(
        () => notify(operations.onComplete),
        (error: unknown) => notify(() => operations.onError(error)),
      )
      .then(settleSharedShutdown, settleSharedShutdown);

    return sharedShutdown;
  };

  emitter.on('SIGINT', () => { void handleSignal('SIGINT'); });
  emitter.on('SIGTERM', () => { void handleSignal('SIGTERM'); });
}
