import { Router } from 'express';
import type { ReadinessChecks } from './health.service';
import { createReadinessChecker } from './health.service';
import { asyncHandler } from '../../utils/async-handler';

export function createHealthRouter(checks: ReadinessChecks, timeoutMs = 1_500): Router {
  const router = Router();
  const check = createReadinessChecker(checks, timeoutMs);

  router.get('/health', (_request, response) => {
    response.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  router.get('/ready', asyncHandler(async (_request, response) => {
    const result = await check();
    response.status(result.ready ? 200 : 503).json({
      status: result.ready ? 'ready' : 'not_ready',
      ...result,
      timestamp: new Date().toISOString(),
    });
  }));

  return router;
}
