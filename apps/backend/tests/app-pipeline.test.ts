import type { RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  findUnique: vi.fn(),
  queryRaw: vi.fn().mockResolvedValue(undefined),
  redisPing: vi.fn().mockResolvedValue('PONG'),
  sessionCalls: 0,
}));

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    $queryRaw: doubles.queryRaw,
    user: { findUnique: doubles.findUnique },
  },
}));

vi.mock('../src/lib/redis', () => ({
  redis: {
    ping: doubles.redisPing,
    eval: vi.fn(),
    on: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    expire: vi.fn(),
    scan: vi.fn(),
  },
}));

vi.mock('../src/modules/auth/session', () => {
  const sessionMiddleware: RequestHandler = (request, _response, next) => {
    doubles.sessionCalls += 1;
    const authenticated = request.get('cookie')?.includes('cs_session=authenticated') ?? false;
    Object.assign(request, {
      sessionID: authenticated ? 'pipeline-session' : 'anonymous-session',
      session: {
        userId: authenticated ? 'pipeline-user' : undefined,
        sessionVersion: authenticated ? 1 : undefined,
        createdAt: authenticated ? Date.now() : undefined,
        csrfToken: authenticated ? 'pipeline-csrf-token' : undefined,
        destroy: (callback: (error?: Error | null) => void) => callback(null),
      },
    });
    next();
  };
  const requireAuthenticatedUser: RequestHandler = (request, response, next) => {
    if (!request.session.userId) {
      response.status(401).json({ error: { message: 'Authentication required', statusCode: 401 } });
      return;
    }
    next();
  };
  return {
    sessionMiddleware,
    requireAuthenticatedUser,
    SESSION_COOKIE_NAME: 'cs_session',
    SESSION_IDLE_MS: 30 * 60 * 1000,
    SESSION_ABSOLUTE_MS: 12 * 60 * 60 * 1000,
    sessionCookieOptions: () => ({ httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 30 * 60 * 1000 }),
    isSessionExpired: (session: { createdAt?: number }) => session.createdAt === undefined,
  };
});

import { app } from '../src/app';

const REQUEST_TIMEOUT_MS = 1_000;

afterEach(() => {
  doubles.findUnique.mockReset();
  doubles.queryRaw.mockReset().mockResolvedValue(undefined);
  doubles.redisPing.mockReset().mockResolvedValue('PONG');
  doubles.sessionCalls = 0;
});

describe('exported application middleware pipeline', () => {
  it('serves liveness promptly without entering session middleware', async () => {
    const response = await request(app).get('/api/v1/health').timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(doubles.sessionCalls).toBe(0);
  });

  it('serves readiness promptly after checking PostgreSQL and Redis', async () => {
    const response = await request(app).get('/api/v1/ready').timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(200);
    expect(response.body.dependencies).toEqual({ database: 'up', redis: 'up' });
    expect(doubles.queryRaw).toHaveBeenCalledOnce();
    expect(doubles.redisPing).toHaveBeenCalledOnce();
    expect(doubles.sessionCalls).toBe(0);
  });

  it('returns 503 promptly when readiness dependencies are unavailable', async () => {
    doubles.redisPing.mockRejectedValueOnce(new Error('unavailable'));

    const response = await request(app).get('/api/v1/ready').timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(503);
    expect(response.body.dependencies).toEqual({ database: 'up', redis: 'down' });
  });

  it('returns 401 for anonymous session inspection without querying Prisma', async () => {
    const response = await request(app).get('/api/v1/auth/session').timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(401);
    expect(doubles.findUnique).not.toHaveBeenCalled();
  });

  it('rejects an unsafe request without a valid CSRF token', async () => {
    const response = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', 'cs_session=authenticated')
      .timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(403);
  });

  it('allows the intended unsafe request with a valid session and CSRF token', async () => {
    const response = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', 'cs_session=authenticated')
      .set('X-CSRF-Token', 'pipeline-csrf-token')
      .timeout({ response: REQUEST_TIMEOUT_MS });

    expect(response.status).toBe(204);
  });

  it('continues ordinary API requests through auth routing and the not-found handler', async () => {
    const protectedResponse = await request(app)
      .get('/api/v1/github/connection')
      .timeout({ response: REQUEST_TIMEOUT_MS });
    const missingResponse = await request(app)
      .get('/api/v1/does-not-exist')
      .timeout({ response: REQUEST_TIMEOUT_MS });

    expect(protectedResponse.status).toBe(401);
    expect(missingResponse.status).toBe(404);
  });
});
