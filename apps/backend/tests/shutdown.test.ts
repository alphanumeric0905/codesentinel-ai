import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGracefulShutdown } from '../src/utils/graceful-shutdown';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('graceful shutdown', () => {
  const defaults = {
    forceCloseHttp: vi.fn(),
    httpTimeoutMs: 50,
    timeoutMs: 200,
    onTimeout: vi.fn(),
    onFailure: vi.fn(),
  };

  it('closes HTTP before disconnecting dependencies', async () => {
    const order: string[] = [];
    const result = await runGracefulShutdown({
      closeHttp: async () => { order.push('http'); },
      ...defaults,
      disconnectDatabase: async () => { order.push('database'); },
      quitRedis: async () => { order.push('redis'); },
    });
    expect(order).toEqual(['http', 'database', 'redis']);
    expect(result).toEqual({ timedOut: false, failed: false, errors: [] });
    expect(defaults.onFailure).not.toHaveBeenCalled();
    expect(defaults.onTimeout).not.toHaveBeenCalled();
  });

  it('force-closes HTTP and enters failure exit path when HTTP close rejects', async () => {
    const forceCloseHttp = vi.fn();
    const onFailure = vi.fn();
    const error = new Error('http close');
    const result = await runGracefulShutdown({
      ...defaults,
      forceCloseHttp,
      onFailure,
      closeHttp: vi.fn().mockRejectedValue(error),
      disconnectDatabase: vi.fn().mockResolvedValue(undefined),
      quitRedis: vi.fn().mockResolvedValue(undefined),
    });
    expect(forceCloseHttp).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ timedOut: false, failed: true });
    expect(result.errors).toContain(error);
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('records a Prisma rejection as failure and still attempts Redis cleanup', async () => {
    const error = new Error('database disconnect failed');
    const disconnectDatabase = vi.fn().mockRejectedValue(error);
    const quitRedis = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      onFailure,
      closeHttp: vi.fn().mockResolvedValue(undefined),
      disconnectDatabase,
      quitRedis,
    });
    expect(result).toMatchObject({ timedOut: false, failed: true });
    expect(result.errors).toContain(error);
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('records a Redis rejection as failure and still attempts Prisma cleanup', async () => {
    const error = new Error('Redis quit failed');
    const disconnectDatabase = vi.fn().mockResolvedValue(undefined);
    const quitRedis = vi.fn().mockRejectedValue(error);
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      onFailure,
      closeHttp: vi.fn().mockResolvedValue(undefined),
      disconnectDatabase,
      quitRedis,
    });
    expect(result).toMatchObject({ timedOut: false, failed: true });
    expect(result.errors).toContain(error);
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('attempts each resource once when HTTP, Prisma and Redis cleanup fail', async () => {
    const forceCloseHttp = vi.fn();
    const disconnectDatabase = vi.fn().mockRejectedValue(new Error('database error'));
    const quitRedis = vi.fn().mockRejectedValue(new Error('redis error'));
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      forceCloseHttp,
      onFailure,
      closeHttp: vi.fn().mockRejectedValue(new Error('http error')),
      disconnectDatabase,
      quitRedis,
    });
    expect(result).toMatchObject({ timedOut: false, failed: true });
    expect(result.errors).toHaveLength(3);
    expect(forceCloseHttp).toHaveBeenCalledOnce();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('bounds pending dependency cleanup by the original deadline after another fails', async () => {
    vi.useFakeTimers();
    const redisStarted = deferred<void>();
    const onTimeout = vi.fn();
    const onFailure = vi.fn();
    const disconnectDatabase = vi.fn().mockRejectedValue(new Error('database error'));
    const quitRedis = vi.fn(async () => {
      redisStarted.resolve();
      await new Promise<void>(() => {});
    });
    const resultPromise = runGracefulShutdown({
      ...defaults,
      timeoutMs: 100,
      onTimeout,
      onFailure,
      closeHttp: vi.fn().mockResolvedValue(undefined),
      disconnectDatabase,
      quitRedis,
    });
    await redisStarted.promise;
    await vi.advanceTimersByTimeAsync(100);
    const result = await resultPromise;
    expect(result).toMatchObject({ timedOut: true, failed: true });
    expect(result.errors).toHaveLength(1);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
  });

  it('forces exit at the shutdown deadline when cleanup hangs', async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const onFailure = vi.fn();
    const resultPromise = runGracefulShutdown({
      ...defaults,
      timeoutMs: 100,
      onTimeout,
      onFailure,
      closeHttp: vi.fn().mockResolvedValue(undefined),
      disconnectDatabase: () => new Promise<void>(() => {}),
      quitRedis: vi.fn().mockResolvedValue(undefined),
    });
    await vi.advanceTimersByTimeAsync(100);
    const result = await resultPromise;
    expect(result).toMatchObject({ timedOut: true, failed: true });
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not force exit after successful cleanup', async () => {
    const onTimeout = vi.fn();
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      onTimeout,
      onFailure,
      closeHttp: async () => undefined,
      disconnectDatabase: async () => undefined,
      quitRedis: async () => undefined,
    });
    expect(result).toEqual({ timedOut: false, failed: false, errors: [] });
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('logs only error type metadata before forced exit, not secret error text', async () => {
    const secret = 'postgres-password=do-not-log';
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      onFailure,
      closeHttp: vi.fn().mockResolvedValue(undefined),
      disconnectDatabase: vi.fn().mockRejectedValue(new Error(secret)),
      quitRedis: vi.fn().mockResolvedValue(undefined),
    });
    expect(result.failed).toBe(true);
    expect(onFailure).toHaveBeenCalledOnce();
    const loggedMetadata = onFailure.mock.calls[0]?.[0];
    expect(loggedMetadata).toEqual(['Error']);
    expect(JSON.stringify(loggedMetadata)).not.toContain(secret);
  });

  it('force-closes HTTP after its deadline and still attempts both dependencies', async () => {
    const forceCloseHttp = vi.fn();
    const disconnectDatabase = vi.fn().mockResolvedValue(undefined);
    const quitRedis = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const result = await runGracefulShutdown({
      ...defaults,
      httpTimeoutMs: 10,
      closeHttp: () => new Promise<void>(() => {}),
      forceCloseHttp,
      disconnectDatabase,
      quitRedis,
      onFailure,
    });
    expect(result).toMatchObject({ timedOut: false, failed: true });
    expect(result.errors[0]).toBeInstanceOf(Error);
    expect(forceCloseHttp).toHaveBeenCalledOnce();
    expect(disconnectDatabase).toHaveBeenCalledOnce();
    expect(quitRedis).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
  });
});
