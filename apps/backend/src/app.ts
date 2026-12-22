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
import { createAuthRouter } from './modules/auth/auth.routes';
import { sessionMiddleware } from './modules/auth/session';
import { csrfProtection } from './modules/auth/csrf';
import { createGitHubRouter } from './modules/github-auth/github.routes';
import { createGitHubReviewRouter } from './modules/reviews/github-review.routes';
import { createFixPilotRouter } from './modules/reviews/fixpilot.routes';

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
if (env.TRUST_PROXY) app.set('trust proxy', 1);
// Liveness and readiness should be available independently of session storage.
app.use('/api/v1', healthRouter);
app.use(sessionMiddleware);
app.use(express.json({ limit: '1mb' }));
app.use(csrfProtection());

app.use('/api/v1/auth', createAuthRouter());
app.use('/api/v1/github', createGitHubRouter());
const githubReviewRouter = createGitHubReviewRouter();
app.use('/api/v1/github/repositories', githubReviewRouter);
app.use('/api/v1/reviews', githubReviewRouter);
app.use('/api/v1/reviews', createFixPilotRouter());
app.use(notFoundHandler);
app.use(errorHandler);
