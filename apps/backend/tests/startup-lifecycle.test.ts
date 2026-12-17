import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStartupLifecycle, type StartupLifecycleOperations } from '../src/utils/startup-lifecycle';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function lifecycleOperations(
  operations: Omit<StartupLifecycleOperations, 'timeoutMs' | 'onTimeout'>,
): StartupLifecycleOperations {
  return {
    ...operations,
    timeoutMs: 1_000,
    onTimeout: () => { throw new Error('shutdown deadline exceeded'); },
  };
}

afterEach(() => vi.useRealTimers());

describe('startup lifecycle cancellation', () => {
  it('does not begin dependency connections if shutdown precedes initialization callbacks', async () => {
    const connectDatabase = vi.fn().mockResolvedValue(undefined);
    const connectRedis = vi.fn().mockResolvedValue(undefined);
    const listen = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const lifecycle = createStartupLifecycle(lifecycleOperations({ connectDatabase, connectRedis, listen, cleanup }));

    const startup = lifecycle.start();
    await lifecycle.shutdown();
    await startup;

    expect(connectDatabase).not.toHaveBeenCalled();
    expect(connectRedis).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('waits for a pending PostgreSQL connection before one cleanup and never listens', async () => {
    const database = deferred<void>();
    const redis = deferred<void>();
    const databaseStarted = deferred<void>();
    const databaseConnected = deferred<void>();
    const redisStarted = deferred<void>();
    const connected = new Set<string>();
    const listen = vi.fn().mockResolvedValue(undefined);
    const disconnectDatabase = vi.fn(async () => { connected.delete('database'); });
    const disconnectRedis = vi.fn(async () => { connected.delete('redis'); });
    const cleanup = vi.fn(async () => {
      if (connected.has('database')) await disconnectDatabase();
      if (connected.has('redis')) await disconnectRedis();
    });
    const lifecycle = createStartupLifecycle(lifecycleOperations({
      connectDatabase: async () => {
        databaseStarted.resolve();
        await database.promise;
        connected.add('database');
        databaseConnected.resolve();
      },
      connectRedis: async () => { redisStarted.resolve(); await redis.promise; connected.add('redis'); },
      listen,
      cleanup,
    }));

    const startup = lifecycle.start();
    await Promise.all([databaseStarted.promise, redisStarted.promise]);
    const shutdown = lifecycle.shutdown();
    expect(lifecycle.shutdown()).toBe(shutdown);
    expect(cleanup).not.toHaveBeenCalled();

    database.resolve(undefined);
    await databaseConnected.promise;
    expect(connected.has('database')).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();

    redis.resolve(undefined);
    await Promise.all([startup, shutdown]);
    expect(connected.size).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
  });

  it('waits for a pending Redis connection before cleanup and never listens', async () => {
    const redis = deferred<void>();
    const redisStarted = deferred<void>();
    const connected = new Set<string>();
    const listen = vi.fn().mockResolvedValue(undefined);
    const disconnectRedis = vi.fn(async () => { connected.delete('redis'); });
    const cleanup = vi.fn(async () => {
      if (connected.has('database')) connected.delete('database');
      if (connected.has('redis')) await disconnectRedis();
    });
    const lifecycle = createStartupLifecycle(lifecycleOperations({
      connectDatabase: async () => { connected.add('database'); },
      connectRedis: async () => { redisStarted.resolve(); await redis.promise; connected.add('redis'); },
      listen,
      cleanup,
    }));

    const startup = lifecycle.start();
    await redisStarted.promise;
    const shutdown = lifecycle.shutdown();
    expect(cleanup).not.toHaveBeenCalled();
    redis.resolve(undefined);
    await Promise.all([startup, shutdown]);

    expect(connected.size).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(disconnectRedis).toHaveBeenCalledOnce();
  });

  it('observes cancellation immediately before the HTTP listener can start', async () => {
    const redis = deferred<void>();
    const redisStarted = deferred<void>();
    const listen = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const lifecycle = createStartupLifecycle(lifecycleOperations({
      connectDatabase: async () => undefined,
      connectRedis: async () => { redisStarted.resolve(); await redis.promise; },
      listen,
      cleanup,
    }));

    const startup = lifecycle.start();
    await redisStarted.promise;
    const shutdown = lifecycle.shutdown();
    redis.resolve(undefined);
    await Promise.all([startup, shutdown]);

    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('shares cleanup when startup fails after PostgreSQL connects and shutdown races the failure', async () => {
    const connected = new Set<string>();
    const redisStarted = deferred<void>();
    const listen = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn(async () => { connected.clear(); });
    const lifecycle = createStartupLifecycle(lifecycleOperations({
      connectDatabase: async () => { connected.add('database'); },
      connectRedis: async () => { redisStarted.resolve(); throw new Error('Redis connection failed'); },
      listen,
      cleanup,
    }));

    const startup = lifecycle.start();
    await redisStarted.promise;
    const shutdown = lifecycle.shutdown();
    await startup;
    await shutdown;

    expect(connected.size).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('cleans up a connected dependency when startup fails without a signal', async () => {
    const connected = new Set<string>();
    const listen = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn(async () => { connected.clear(); });
    const lifecycle = createStartupLifecycle(lifecycleOperations({
      connectDatabase: async () => { connected.add('database'); },
      connectRedis: async () => { throw new Error('Redis connection failed'); },
      listen,
      cleanup,
    }));

    await expect(lifecycle.start()).rejects.toThrow('Redis connection failed');
    await lifecycle.shutdown();

    expect(connected.size).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('forces the bounded shutdown path if a connection attempt never settles', async () => {
    vi.useFakeTimers();
    const database = deferred<void>();
    const redis = deferred<void>();
    const databaseStarted = deferred<void>();
    const redisStarted = deferred<void>();
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const onTimeout = vi.fn(() => { throw new Error('forced exit'); });
    const lifecycle = createStartupLifecycle({
      connectDatabase: async () => { databaseStarted.resolve(); await database.promise; },
      connectRedis: async () => { redisStarted.resolve(); await redis.promise; },
      listen: vi.fn().mockResolvedValue(undefined),
      cleanup,
      timeoutMs: 50,
      onTimeout,
    });

    const startup = lifecycle.start();
    await Promise.all([databaseStarted.promise, redisStarted.promise]);
    const shutdown = lifecycle.shutdown();
    const shutdownRejection = expect(shutdown).rejects.toThrow('forced exit');
    await vi.advanceTimersByTimeAsync(50);
    await shutdownRejection;
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();

    database.resolve(undefined);
    redis.resolve(undefined);
    await startup;
  });
});
