import express from 'express';
import { hash } from '@node-rs/argon2';
import session from 'express-session';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../src/middleware/error-handler';

vi.mock('../../src/lib/prisma', () => ({ prisma: { user: { findUnique: vi.fn() } } }));

import { prisma } from '../../src/lib/prisma';
import { SESSION_ABSOLUTE_MS } from '../../src/modules/auth/session';
import { ARGON2ID_OPTIONS } from '../../src/modules/auth/auth.service';
import { createAuthRouter } from '../../src/modules/auth/auth.routes';

const findUser = vi.mocked(prisma.user.findUnique);

function createTestApp() {
  const app = express();
  app.use(session({ secret: 'test-only-session-secret-not-for-production', resave: false, saveUninitialized: true }));
  app.use(express.json());
  app.get('/test/session/:kind', (req, res) => {
    req.session.userId = 'test-user-id';
    req.session.sessionVersion = req.params.kind === 'version-mismatch' ? 1 : 4;
    req.session.createdAt = req.params.kind === 'expired' ? Date.now() - SESSION_ABSOLUTE_MS - 1 : Date.now();
    res.status(204).end();
  });
  app.use('/api/v1/auth', createAuthRouter());
  app.use(errorHandler);
  return app;
}

describe('GET /api/v1/auth/me authenticated route boundary', () => {
  beforeEach(() => findUser.mockReset());

  it('returns a safe DTO for a valid authenticated user', async () => {
    findUser.mockResolvedValue({ id: 'test-user-id', email: 'person@example.test', emailVerifiedAt: new Date('2026-12-17T00:00:00Z'), sessionVersion: 4 } as never);
    const agent = request.agent(createTestApp());
    await agent.get('/test/session/valid').expect(204);
    const response = await agent.get('/api/v1/auth/me').expect(200);
    expect(response.body).toEqual({ user: { id: 'test-user-id', email: 'person@example.test', emailVerifiedAt: '2026-12-17T00:00:00.000Z' } });
    expect(JSON.stringify(response.body)).not.toMatch(/passwordHash|sessionId|tokenDigest|secret/i);
  });

  it('rejects a missing session', async () => {
    await request(createTestApp()).get('/api/v1/auth/me').expect(401);
    expect(findUser).not.toHaveBeenCalled();
  });

  it('rejects an expired absolute-lifetime session', async () => {
    const agent = request.agent(createTestApp());
    await agent.get('/test/session/expired').expect(204);
    await agent.get('/api/v1/auth/me').expect(401);
    expect(findUser).not.toHaveBeenCalled();
  });

  it('rejects an unverified user', async () => {
    findUser.mockResolvedValue({ id: 'test-user-id', email: 'person@example.test', emailVerifiedAt: null, sessionVersion: 4 } as never);
    const agent = request.agent(createTestApp());
    await agent.get('/test/session/unverified').expect(204);
    await agent.get('/api/v1/auth/me').expect(401);
  });

  it('rejects a session-version mismatch', async () => {
    findUser.mockResolvedValue({ id: 'test-user-id', email: 'person@example.test', emailVerifiedAt: new Date(), sessionVersion: 4 } as never);
    const agent = request.agent(createTestApp());
    await agent.get('/test/session/version-mismatch').expect(204);
    await agent.get('/api/v1/auth/me').expect(401);
  });

  it('returns the same generic login response for unknown and verified accounts with a wrong password', async () => {
    const passwordHash = await hash('known test-only password', ARGON2ID_OPTIONS);
    findUser
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'test-user-id', email: 'person@example.test', name: null, passwordHash, emailVerifiedAt: new Date(), sessionVersion: 4 } as never);
    const app = createTestApp();
    const unknown = await request(app).post('/api/v1/auth/login').send({ email: 'unknown@example.test', password: 'incorrect test password' }).expect(401);
    const wrongPassword = await request(app).post('/api/v1/auth/login').send({ email: 'person@example.test', password: 'incorrect test password' }).expect(401);
    expect(unknown.body).toEqual({ error: { message: 'Invalid email or password', statusCode: 401 } });
    expect(wrongPassword.body).toEqual(unknown.body);
  }, 15_000);
});
