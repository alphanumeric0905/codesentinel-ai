export interface ReadinessChecks {
  database: () => Promise<void>;
  redis: () => Promise<string | null>;
}

export interface ReadinessResult {
  ready: boolean;
  dependencies: { database: 'up' | 'down'; redis: 'up' | 'down' };
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Readiness check timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function createReadinessChecker(checks: ReadinessChecks, timeoutMs = 1_500): () => Promise<ReadinessResult> {
  let pendingDatabase: Promise<void> | undefined;
  let pendingRedis: Promise<string | null> | undefined;

  const databaseOperation = (): Promise<void> => {
    if (!pendingDatabase) {
      const operation = Promise.resolve().then(checks.database).finally(() => {
        if (pendingDatabase === operation) pendingDatabase = undefined;
      });
      pendingDatabase = operation;
    }
    return pendingDatabase;
  };

  const redisOperation = (): Promise<string | null> => {
    if (!pendingRedis) {
      const operation = Promise.resolve().then(checks.redis).finally(() => {
        if (pendingRedis === operation) pendingRedis = undefined;
      });
      pendingRedis = operation;
    }
    return pendingRedis;
  };

  return async () => {
    const [database, redis] = await Promise.allSettled([
      withTimeout(databaseOperation(), timeoutMs),
      withTimeout(redisOperation().then((response) => {
        if (response !== 'PONG') throw new Error('Redis health check did not return PONG');
      }), timeoutMs),
    ]);

    const dependencies = {
      database: database.status === 'fulfilled' ? 'up' as const : 'down' as const,
      redis: redis.status === 'fulfilled' ? 'up' as const : 'down' as const,
    };

    return { ready: dependencies.database === 'up' && dependencies.redis === 'up', dependencies };
  };
}

export async function checkReadiness(checks: ReadinessChecks, timeoutMs = 1_500): Promise<ReadinessResult> {
  return createReadinessChecker(checks, timeoutMs)();
}
