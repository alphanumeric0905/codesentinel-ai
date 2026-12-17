import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStartupLifecycle } from '../src/utils/startup-lifecycle';
import { runGracefulShutdown } from '../src/utils/graceful-shutdown';
import { registerShutdownSignalHandlers, type ShutdownSignal } from '../src/utils/shutdown-signals';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

class FakeSignalEmitter {
  private readonly listeners = new Map<ShutdownSignal, Array<() => void>>();

  on(signal: ShutdownSignal, listener: () => void): this {
    const listeners = this.listeners.get(signal) ?? [];
    listeners.push(listener);
    this.listeners.set(signal, listeners);
    return this;
  }

  emit(signal: ShutdownSignal): void {
    for (const listener of this.listeners.get(signal) ?? []) listener();
  }

  listenerCount(signal: ShutdownSignal): number {
    return this.listeners.get(signal)?.length ?? 0;
  }
}

afterEach(() => vi.useRealTimers());

describe('shutdown signal handling', () => {
  it.each([
    { name: 'two SIGTERM deliveries', signals: ['SIGTERM', 'SIGTERM'] as const },
    { name: 'two SIGINT deliveries', signals: ['SIGINT', 'SIGINT'] as const },
    { name: 'SIGTERM followed by SIGINT', signals: ['SIGTERM', 'SIGINT'] as const },
  ])('shares one bounded cleanup for $name', async ({ signals }) => {
    const emitter = new FakeSignalEmitter();
    const cleanupGate = deferred<void>();
    const cleanupStarted = deferred<void>();
    const cleanupCompleted = deferred<void>();
    const disconnectDatabase = vi.fn();
    const disconnectRedis = vi.fn();
    const forceExit = vi.fn(() => { throw new Error('unexpected forced exit'); });
    const onSignal = vi.fn();
    const onComplete = vi.fn(() => cleanupCompleted.resolve());
    const onError = vi.fn();
    const cleanup = vi.fn(async () => {
      disconnectDatabase();
      disconnectRedis();
      cleanupStarted.resolve();
      await cleanupGate.promise;
    });
    const lifecycle = createStartupLifecycle({
      connectDatabase: async () => undefined,
      connectRedis: async () => undefined,
      listen: async () => undefined,
      cleanup,
      timeoutMs: 1_000,
      onTimeout: forceExit,
    });
    const shutdown = vi.fn(() => lifecycle.shutdown());

    registerShutdownSignalHandlers(emitter, { shutdown, onSignal, onComplete, onError });
    expect(emitter.listenerCount('SIGINT')).toBe(1);
    expect(emitter.listenerCount('SIGTERM')).toBe(1);

    for (const [index, signal] of signals.entries()) {
      emitter.emit(signal);
      if (index === 0) await cleanupStarted.promise;
    }

    expect(shutdown).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(disconnectRedis).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(forceExit).not.toHaveBeenCalled();
    expect(emitter.listenerCount('SIGINT')).toBe(1);
    expect(emitter.listenerCount('SIGTERM')).toBe(1);

    cleanupGate.resolve(undefined);
    await cleanupCompleted.promise;

    expect(onComplete).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(disconnectRedis).toHaveBeenCalledOnce();
  });

  it('does not reset the shutdown deadline on repeated signals', async () => {
    vi.useFakeTimers();
    const emitter = new FakeSignalEmitter();
    const cleanupGate = deferred<void>();
    const cleanupStarted = deferred<void>();
    const forceExit = vi.fn(() => { throw new Error('forced exit'); });
    const onError = vi.fn();
    const lifecycle = createStartupLifecycle({
      connectDatabase: async () => undefined,
      connectRedis: async () => undefined,
      listen: async () => undefined,
      cleanup: async () => { cleanupStarted.resolve(); await cleanupGate.promise; },
      timeoutMs: 50,
      onTimeout: forceExit,
    });

    registerShutdownSignalHandlers(emitter, {
      shutdown: () => lifecycle.shutdown(),
      onSignal: vi.fn(),
      onComplete: vi.fn(),
      onError,
    });
    emitter.emit('SIGTERM');
    await cleanupStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    emitter.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(20);

    expect(forceExit).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    cleanupGate.resolve(undefined);
  });

  it('performs one cleanup and one forced-exit decision for repeated signals during failure', async () => {
    const emitter = new FakeSignalEmitter();
    const disconnectDatabase = vi.fn().mockRejectedValue(new Error('database close failed'));
    const quitRedis = vi.fn().mockResolvedValue(undefined);
    const forcedExit = vi.fn();
    const cleanup = vi.fn(async () => {
      await runGracefulShutdown({
        closeHttp: async () => undefined,
        forceCloseHttp: vi.fn(),
        disconnectDatabase,
        quitRedis,
        httpTimeoutMs: 50,
        timeoutMs: 200,
        onTimeout: vi.fn(),
        onFailure: forcedExit,
      });
    });
    const lifecycle = createStartupLifecycle({
      connectDatabase: async () => undefined,
      connectRedis: async () => undefined,
      listen: async () => undefined,
      cleanup,
      timeoutMs: 1_000,
      onTimeout: () => { throw new Error('unexpected lifecycle timeout'); },
    });
    const onComplete = vi.fn();
    const onError = vi.fn();

    registerShutdownSignalHandlers(emitter, {
      shutdown: () => lifecycle.shutdown(),
      onSignal: vi.fn(),
      onComplete,
      onError,
    });

    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    await vi.waitFor(() => expect(forcedExit).toHaveBeenCalledOnce());

    expect(cleanup).toHaveBeenCalledOnce();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});
