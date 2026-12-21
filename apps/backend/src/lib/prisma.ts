import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { env } from '../config/env';
import { logger } from '../config/logger';

const adapter = new PrismaPg({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS,
  statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
  query_timeout: env.DATABASE_QUERY_TIMEOUT_MS,
  keepAlive: true,
});

export const prisma = new PrismaClient({
  adapter,
  log: [{ emit: 'event', level: 'error' }],
});

prisma.$on('error', () => {
  logger.error({
    operation: 'prisma_client_engine',
    failureStage: 'unattributed_engine_event',
    errorClass: 'PrismaEngineLogEvent',
  }, 'Prisma emitted an engine error event');
});
