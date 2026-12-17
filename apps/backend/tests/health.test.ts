import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createHealthRouter } from '../src/modules/health/health.routes';
import { checkReadiness, type ReadinessChecks } from '../src/modules/health/health.service';

function testApp(checks: ReadinessChecks, timeoutMs?: number) {
  const app = express();
  app.use('/api/v1', createHealthRouter(checks, timeoutMs));
  return app;
}

describe('health endpoints', () => {
  it('reports liveness without checking dependencies', async () => {
    const checks = { database: vi.fn(), redis: vi.fn() } as unknown as ReadinessChecks;
    const response = await request(testApp(checks)).get('/api/v1/health');
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(checks.database).not.toHaveBeenCalled();
    expect(checks.redis).not.toHaveBeenCalled();
  });

  it('reports readiness when both dependencies respond', async () => {
    const checks: ReadinessChecks = { database: vi.fn().mockResolvedValue(undefined), redis: vi.fn().mockResolvedValue('PONG') };
    const response = await request(testApp(checks)).get('/api/v1/ready');
    expect(response.status).toBe(200);
    expect(response.body.dependencies).toEqual({ database: 'up', redis: 'up' });
  });

  it('returns 503 when a dependency is unavailable', async () => {
    const checks: ReadinessChecks = { database: vi.fn().mockRejectedValue(new Error('offline')), redis: vi.fn().mockResolvedValue(null) };
    const response = await request(testApp(checks)).get('/api/v1/ready');
    expect(response.status).toBe(503);
    expect(response.body.dependencies).toEqual({ database: 'down', redis: 'down' });
    expect(JSON.stringify(response.body)).not.toContain('offline');
  });

  it('returns down for a dependency that never settles', async () => {
    const checks: ReadinessChecks = {
      database: () => new Promise<void>(() => {}),
      redis: vi.fn().mockResolvedValue('PONG'),
    };
    const startedAt = Date.now();
    const result = await checkReadiness(checks, 30);
    expect(result).toEqual({ ready: false, dependencies: { database: 'down', redis: 'up' } });
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it('returns down when Redis never settles', async () => {
    const checks: ReadinessChecks = {
      database: vi.fn().mockResolvedValue(undefined),
      redis: () => new Promise<string>(() => {}),
    };
    const result = await checkReadiness(checks, 30);
    expect(result).toEqual({ ready: false, dependencies: { database: 'up', redis: 'down' } });
  });

  it('returns 503 for concurrent timed-out requests without starting duplicate probes', async () => {
    const checks: ReadinessChecks = {
      database: vi.fn(() => new Promise<void>(() => {})),
      redis: vi.fn(() => new Promise<string>(() => {})),
    };
    const app = testApp(checks, 30);
    const responses = await Promise.all(Array.from({ length: 4 }, () => request(app).get('/api/v1/ready')));
    expect(responses.map((response) => response.status)).toEqual([503, 503, 503, 503]);
    expect(checks.database).toHaveBeenCalledOnce();
    expect(checks.redis).toHaveBeenCalledOnce();
  });
});
