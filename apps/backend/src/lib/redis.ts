import Redis from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  enableReadyCheck: true,
  connectTimeout: env.REDIS_CONNECT_TIMEOUT_MS,
  commandTimeout: env.REDIS_COMMAND_TIMEOUT_MS,
  socketTimeout: env.REDIS_SOCKET_TIMEOUT_MS,
});

redis.on('error', (error: NodeJS.ErrnoException) => {
  logger.error({ code: error.code }, 'Redis client error');
});
