import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../src/middleware/error-handler';

vi.mock('../../src/lib/prisma', () => ({ prisma: { user: { findUnique: vi.fn() } } }));

import { prisma } from '../../src/lib/prisma';
import { createAuthRouter } from '../../src/modules/auth/auth.routes';
import { csrfProtection } from '../../src/modules/auth/csrf';
import { requireAuthenticatedUser, sessionMiddleware } from '../../src/modules/auth/session';
import { GitHubAccountConflictError, GitHubAccountService } from '../../src/modules/github-auth/github-account.service';
import { createGitHubRouter } from '../../src/modules/github-auth/github.routes';
import { GitHubOAuthStateStore } from '../../src/modules/github-auth/oauth-state';
import { redis } from '../../src/lib/redis';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('GitHub integration tests require TEST_DATABASE_URL');
if (decodeURIComponent(new URL(testDatabaseUrl).pathname.replace(/^\//, '')) !== 'codesentinel_test') {
  throw new Error('GitHub integration tests refuse to run outside codesentinel_test');
}

const schemaName = `codesentinel_github_${process.pid}_${randomUUID().replaceAll('-', '')}`;
const pool = new Pool({ connectionString: testDatabaseUrl, max: 1, connectionTimeoutMillis: 5_000 });
const findAuthUser = vi.mocked(prisma.user.findUnique);
const sessionIds = new Set<string>();
const oauthStateKeys = new Set<string>();
const authUserRecords = new Map<string, { id: string; email: string; sessionVersion: number; emailVerifiedAt: Date }>();
let migrationClient: PoolClient | undefined;
let schemaCreated = false;
let database: PrismaClient | undefined;
let githubAccounts: GitHubAccountService;

async function migrationSql(directory: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), `prisma/migrations/${directory}/migration.sql`), 'utf8');
}

async function createUser() {
  const user = await database!.user.create({
    data: {
      email: `${randomUUID()}@example.test`,
      passwordHash: 'integration-test-hash',
      emailVerifiedAt: new Date(),
      sessionVersion: 7,
    },
  });
  authUserRecords.set(user.id, { id: user.id, email: user.email, sessionVersion: user.sessionVersion, emailVerifiedAt: user.emailVerifiedAt! });
  return user;
}

function appFor(userId?: string) {
  const app = express();
  app.use(sessionMiddleware);
  app.use(express.json());
  app.post('/test/session', (req, res, next) => {
    if (!userId) {
      res.status(401).end();
      return;
    }
    req.session.userId = userId;
    req.session.sessionVersion = 7;
    req.session.createdAt = Date.now();
    req.session.csrfToken = 'integration-test-csrf-token';
    sessionIds.add(req.sessionID);
    req.session.save((error) => {
      if (error) return next(error);
      res.status(201).json({ csrfToken: req.session.csrfToken });
    });
  });
  app.use(csrfProtection());
  const stateStore = new GitHubOAuthStateStore(redis);
  app.use('/api/v1/auth', createAuthRouter());
  app.use('/api/v1/github', createGitHubRouter({
    configuration: {
      clientId: 'Iv1.integration-client',
      clientSecret: 'integration-client-secret',
      callbackUrl: 'http://localhost:3001/api/v1/github/callback',
    },
    states: {
      create: async (ownerId, sessionId) => {
        const state = await stateStore.create(ownerId, sessionId);
        oauthStateKeys.add(`codesentinel:github:oauth:state:${state.state}`);
        return state;
      },
      consume: (state, ownerId, sessionId) => stateStore.consume(state, ownerId, sessionId),
    },
    github: {
      exchangeCode: vi.fn().mockResolvedValue('gho-not-persisted-token'),
      getAuthenticatedUser: vi.fn().mockResolvedValue({ id: '987654321', login: 'integration-user' }),
    },
    accounts: githubAccounts,
    requireUser: requireAuthenticatedUser,
  }));
  app.use(errorHandler);
  return app;
}

async function authenticatedAgent(userId: string) {
  const agent = request.agent(appFor(userId));
  const session = await agent.post('/test/session').expect(201);
  return { agent, csrfToken: session.body.csrfToken as string };
}

describe('M3.1 GitHub account-linking integration', () => {
  beforeAll(async () => {
    const databaseIdentity = await pool.query('SELECT current_database() AS name');
    if (databaseIdentity.rows[0]?.name !== 'codesentinel_test') {
      throw new Error('GitHub integration test connection is not codesentinel_test');
    }
    if (redis.status === 'wait') await redis.connect();
    expect(await redis.ping()).toBe('PONG');

    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    schemaCreated = true;
    migrationClient = await pool.connect();
    await migrationClient.query(`SET search_path TO "${schemaName}"`);
    const migrations = [
      '20261216174117_init',
      '20261216190000_m2_integrity_constraints',
      '20261217100000_email_trim_unique_index',
      '20261217110000_email_whitespace_policy',
      '20261217120000_email_ascii_syntax',
      '20261217130000_deterministic_ascii_email_unique_index',
      '20261217150000_m3_auth_foundation',
      '20261218100000_m31_github_account_per_user',
    ];
    for (const migration of migrations) await migrationClient.query(await migrationSql(migration));
    await migrationClient.query('RESET search_path');
    migrationClient.release();
    migrationClient = undefined;

    const adapter = new PrismaPg({ connectionString: testDatabaseUrl, max: 2 }, { schema: schemaName });
    database = new PrismaClient({ adapter });
    await database.$connect();
    githubAccounts = new GitHubAccountService(database);
    findAuthUser.mockImplementation((args) => Promise.resolve(authUserRecords.get(args.where.id!) ?? null) as never);
  }, 30_000);

  afterAll(async () => {
    if (database) await database.$disconnect();
    if (migrationClient) {
      await migrationClient.query('RESET search_path').catch(() => undefined);
      migrationClient.release();
    }
    const keys = [...sessionIds].map((sessionId) => `codesentinel:sess:${sessionId}`);
    const allTestKeys = [...keys, ...oauthStateKeys];
    if (allTestKeys.length) await redis.del(...allTestKeys);
    if (schemaCreated) await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.end();
    findAuthUser.mockReset();
    authUserRecords.clear();
  });

  beforeEach(async () => {
    findAuthUser.mockClear();
    await database!.account.deleteMany({ where: { provider: 'github' } });
  });

  it('requires an authenticated CodeSentinel session and CSRF token to initiate OAuth', async () => {
    await request(appFor()).get('/api/v1/github/connection').expect(401);
    const user = await createUser();
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    await agent.post('/api/v1/github/connect').expect(403);
    await agent.post('/api/v1/github/connect').set('X-CSRF-Token', csrfToken).expect(302);
  });

  it('persists state in Redis, consumes it on callback, and creates only a stable Account identity link', async () => {
    const user = await createUser();
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const initiation = await agent.post('/api/v1/github/connect').set('X-CSRF-Token', csrfToken).expect(302);
    const authorizationUrl = new URL(initiation.headers.location as string);
    const state = authorizationUrl.searchParams.get('state')!;
    const stateKey = `codesentinel:github:oauth:state:${state}`;
    const stateRecord = JSON.parse((await redis.get(stateKey))!) as { userId: string; sessionId: string; codeVerifier: string };
    expect(stateRecord.userId).toBe(user.id);
    expect(stateRecord.sessionId).toBeTruthy();
    expect(stateRecord.codeVerifier).toHaveLength(43);
    expect(await redis.ttl(stateKey)).toBeGreaterThan(0);
    expect(await redis.ttl(stateKey)).toBeLessThanOrEqual(600);

    const callback = await agent.get('/api/v1/github/callback').query({ state, code: 'test-one-time-code' }).expect(200);
    expect(callback.body).toEqual({ connected: true, githubAccountId: '987654321' });
    expect(JSON.stringify(callback.body)).not.toContain('gho-not-persisted-token');
    expect(await redis.exists(stateKey)).toBe(0);
    const linkedAccount = await database!.account.findUnique({ where: { provider_providerAccountId: { provider: 'github', providerAccountId: '987654321' } } });
    expect(linkedAccount).toMatchObject({ userId: user.id, provider: 'github', providerAccountId: '987654321' });
    expect(linkedAccount).not.toHaveProperty('accessToken');

    await agent.get('/api/v1/github/callback').query({ state, code: 'replay' }).expect(400);
  });

  it('binds callback state to the initiating session and rejects callbacks after logout', async () => {
    const user = await createUser();
    const initiatingSession = await authenticatedAgent(user.id);
    const connect = await initiatingSession.agent.post('/api/v1/github/connect').set('X-CSRF-Token', initiatingSession.csrfToken).expect(302);
    const state = new URL(connect.headers.location as string).searchParams.get('state')!;

    const otherSession = await authenticatedAgent(user.id);
    await otherSession.agent.get('/api/v1/github/callback').query({ state, code: 'same-user-different-session' }).expect(400);
    await initiatingSession.agent.get('/api/v1/github/callback').query({ state, code: 'initiating-session' }).expect(200);

    const logoutSession = await authenticatedAgent(user.id);
    const logoutConnect = await logoutSession.agent.post('/api/v1/github/connect').set('X-CSRF-Token', logoutSession.csrfToken).expect(302);
    const logoutState = new URL(logoutConnect.headers.location as string).searchParams.get('state')!;
    await logoutSession.agent.post('/api/v1/auth/logout').set('X-CSRF-Token', logoutSession.csrfToken).expect(204);
    await logoutSession.agent.get('/api/v1/github/callback').query({ state: logoutState, code: 'after-logout' }).expect(401);
  });

  it('supports idempotent reconnects and rejects ownership conflicts without transferring links', async () => {
    const firstUser = await createUser();
    const firstAgent = await authenticatedAgent(firstUser.id);
    const connectFirst = await firstAgent.agent.post('/api/v1/github/connect').set('X-CSRF-Token', firstAgent.csrfToken).expect(302);
    const firstState = new URL(connectFirst.headers.location as string).searchParams.get('state')!;
    await firstAgent.agent.get('/api/v1/github/callback').query({ state: firstState, code: 'first-code' }).expect(200);

    const reconnect = await firstAgent.agent.post('/api/v1/github/connect').set('X-CSRF-Token', firstAgent.csrfToken).expect(302);
    const reconnectState = new URL(reconnect.headers.location as string).searchParams.get('state')!;
    await firstAgent.agent.get('/api/v1/github/callback').query({ state: reconnectState, code: 'reconnect-code' }).expect(200);
    expect(await database!.account.count({ where: { userId: firstUser.id, provider: 'github' } })).toBe(1);

    const secondUser = await createUser();
    const secondAgent = await authenticatedAgent(secondUser.id);
    const connectSecond = await secondAgent.agent.post('/api/v1/github/connect').set('X-CSRF-Token', secondAgent.csrfToken).expect(302);
    const secondState = new URL(connectSecond.headers.location as string).searchParams.get('state')!;
    await secondAgent.agent.get('/api/v1/github/callback').query({ state: secondState, code: 'conflicting-code' }).expect(409);
    const currentOwner = await database!.account.findUnique({ where: { provider_providerAccountId: { provider: 'github', providerAccountId: '987654321' } } });
    expect(currentOwner?.userId).toBe(firstUser.id);
  });

  it('enforces one GitHub identity per user at the database boundary and resolves concurrent identity races safely', async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();
    const results = await Promise.allSettled([
      githubAccounts.link(firstUser.id, 'concurrent-github-id'),
      githubAccounts.link(secondUser.id, 'concurrent-github-id'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected' && result.reason instanceof GitHubAccountConflictError)).toHaveLength(1);

    const owner = await database!.account.findFirst({ where: { provider: 'github', providerAccountId: 'concurrent-github-id' } });
    expect(owner).not.toBeNull();
    await expect(database!.account.create({ data: { userId: owner!.userId, provider: 'github', providerAccountId: 'direct-duplicate-user-link' } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(githubAccounts.link(owner!.userId, 'third-github-id')).rejects.toBeInstanceOf(GitHubAccountConflictError);
  });

  it('reports safe connection state and disconnects only the caller’s GitHub association', async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();
    await githubAccounts.link(firstUser.id, 'first-github-id');
    await githubAccounts.link(secondUser.id, 'second-github-id');
    const { agent, csrfToken } = await authenticatedAgent(firstUser.id);
    await agent.get('/api/v1/github/connection').expect(200, { connected: true, githubAccountId: 'first-github-id' });
    await agent.delete('/api/v1/github/connection').set('X-CSRF-Token', csrfToken).expect(204);
    await agent.delete('/api/v1/github/connection').set('X-CSRF-Token', csrfToken).expect(204);
    expect(await database!.account.findFirst({ where: { userId: firstUser.id, provider: 'github' } })).toBeNull();
    expect(await database!.account.findFirst({ where: { userId: secondUser.id, provider: 'github' } })).toMatchObject({ providerAccountId: 'second-github-id' });
  });
});
