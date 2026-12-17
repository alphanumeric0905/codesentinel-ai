import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import { logger } from './config/logger';
import { prisma } from './lib/prisma';
import { redis } from './lib/redis';
import { errorHandler } from './middleware/error-handler';
import { notFoundHandler } from './middleware/not-found';
import { createHealthRouter } from './modules/health/health.routes';

const healthRouter = createHealthRouter({
  database: async () => { await prisma.$queryRaw`SELECT 1`; },
  redis: () => redis.ping(),
}, env.READINESS_TIMEOUT_MS);

export const app = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));
app.use(pinoHttp({
  logger,
  serializers: {
    req: (request) => ({
      id: request.id,
      method: request.method,
      path: new URL(request.url ?? '/', 'http://localhost').pathname,
    }),
  },
}));
app.use(express.json({ limit: '1mb' }));

app.use('/api/v1', healthRouter);
app.use(notFoundHandler);
app.use(errorHandler);
