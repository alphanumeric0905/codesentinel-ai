import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redis } from '../../src/lib/redis';
import { sessionMiddleware, SESSION_IDLE_MS } from '../../src/modules/auth/session';

declare module 'express-session' {
  interface SessionData { visits?: number; }
}

describe('Redis-backed application session middleware', () => {
  const app = express();
  let currentSessionId = '';

  app.use(sessionMiddleware);
  app.get('/touch', async (req, res, next) => {
    currentSessionId = req.sessionID;
    req.session.visits = ((req.session.visits as number | undefined) ?? 0) + 1;
    req.session.save((error) => error ? next(error) : res.json({ visits: req.session.visits }));
  });
  app.post('/logout', (req, res, next) => {
    currentSessionId = req.sessionID;
    req.session.destroy((error) => error ? next(error) : res.status(204).end());
  });

  beforeAll(async () => {
    if (redis.status === 'wait') await redis.connect();
    expect(await redis.ping()).toBe('PONG');
  });

  afterAll(async () => {
    if (currentSessionId) await redis.del(`codesentinel:sess:${currentSessionId}`);
  });

  it('creates, retrieves, expires, and destroys a session using the authenticated shared Redis client', async () => {
    const agent = request.agent(app);

    const created = await agent.get('/touch').expect(200);
    expect(created.body).toEqual({ visits: 1 });
    const sessionKey = `codesentinel:sess:${currentSessionId}`;
    const ttlSeconds = await redis.ttl(sessionKey);
    expect(ttlSeconds).toBeGreaterThan(0);
    expect(ttlSeconds).toBeLessThanOrEqual(SESSION_IDLE_MS / 1000);

    const retrieved = await agent.get('/touch').expect(200);
    expect(retrieved.body).toEqual({ visits: 2 });

    await agent.post('/logout').expect(204);
    expect(await redis.exists(sessionKey)).toBe(0);
  });
});
