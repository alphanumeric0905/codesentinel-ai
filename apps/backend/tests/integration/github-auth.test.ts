import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client';
import { Client, Pool, type PoolClient } from 'pg';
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
import { GitHubInstallationService } from '../../src/modules/github-auth/github-installation.service';
import { GitHubAppClientError } from '../../src/modules/github-auth/github-app.client';
import { GitHubOAuthStateStore } from '../../src/modules/github-auth/oauth-state';
import { redis } from '../../src/lib/redis';
import { createGitHubReviewRouter } from '../../src/modules/reviews/github-review.routes';
import { GeminiProviderError, type ReviewGenerator } from '../../src/modules/reviews/gemini.service';
import type { ReviewOutput } from '../../src/modules/reviews/review-contract';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('GitHub integration tests require TEST_DATABASE_URL');
if (decodeURIComponent(new URL(testDatabaseUrl).pathname.replace(/^\//, '')) !== 'codesentinel_test') {
  throw new Error('GitHub integration tests refuse to run outside codesentinel_test');
}

const schemaName = `codesentinel_github_${process.pid}_${randomUUID().replaceAll('-', '')}`;
const pool = new Pool({ connectionString: testDatabaseUrl, max: 1, connectionTimeoutMillis: 5_000 });
const findAuthUser = vi.mocked(prisma.user.findUnique);
const sessionIds = new Set<string>();
const reviewRepoEnumeration = vi.fn();
const oauthStateKeys = new Set<string>();
const authUserRecords = new Map<string, { id: string; email: string; sessionVersion: number; emailVerifiedAt: Date }>();
let migrationClient: PoolClient | undefined;
let schemaCreated = false;
let database: PrismaClient | undefined;
let githubAccounts: GitHubAccountService;
let githubInstallations: GitHubInstallationService;

const installationConfiguration = {
  slug: 'codesentinel-ai',
  appId: '424242',
  privateKey: 'test-private-key',
  setupUrl: 'http://localhost:3001/api/v1/github/installations/setup',
  authorizationCallbackUrl: 'http://localhost:3001/api/v1/github/installations/authorization/callback',
  clientId: 'Iv1.integration-client',
  clientSecret: 'integration-client-secret',
};

interface InstallationScenario {
  reviewPatch?: string;
  providerFailure?: 'unavailable' | 'suspended' | 'transient' | 'unauthorized';
  installationId?: string;
  repositoryId?: string;
  identityId?: string;
  listedInstallation?: {
    id: string;
    appId: string;
    accountId: string;
    accountLogin: string;
    accountType: 'User' | 'Organization';
    repositorySelection: 'all' | 'selected';
    suspendedAt: Date | null;
  } | null;
  appAccountId?: string;
  headChangesDuringReview?: boolean;
  repositories?: Array<{
    id: string;
    ownerLogin: string;
    name: string;
    fullName: string;
    isPrivate: boolean;
    htmlUrl: string;
    defaultBranch: string | null;
    archived: boolean;
  }>;
}

async function migrationSql(directory: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), `prisma/migrations/${directory}/migration.sql`), 'utf8');
}

async function waitForBlockedQuery(queryFragment: string, waitEvent?: string, timeoutMs = 7_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await pool.query<{ query: string; wait_event: string | null }>(`
      SELECT query, wait_event
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
    `);
    if (result.rows.some((row) => row.query.includes(queryFragment) && (!waitEvent || row.wait_event === waitEvent))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for PostgreSQL lock activity: ${queryFragment}`);
}

function reviewOutput(title: string) {
  return { summary: `${title} summary`, overallRisk: 'low' as const, findings: [{
    severity: 'medium' as const, category: 'bug' as const, title, description: 'An issue was detected.',
    recommendation: 'Review the changed line.', filePath: 'src/input.ts', lineNumber: 2,
    evidence: 'const valid = validate(input);', confidence: 'medium' as const,
  }] };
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

function trackedStates() {
  const store = new GitHubOAuthStateStore(redis);
  const track = async <T extends { state: string }>(create: () => Promise<T>) => {
    const value = await create();
    oauthStateKeys.add(`codesentinel:github:oauth:state:${value.state}`);
    return value;
  };
  return {
    create: (ownerId: string, sessionId: string) => track(() => store.create(ownerId, sessionId)),
    consume: (state: string, ownerId: string, sessionId: string) => store.consume(state, ownerId, sessionId),
    createInstallationSetup: (ownerId: string, sessionId: string) => track(() => store.createInstallationSetup(ownerId, sessionId)),
    consumeInstallationSetup: (state: string, ownerId: string, sessionId: string) => store.consumeInstallationSetup(state, ownerId, sessionId),
    createInstallationAuthorization: (ownerId: string, sessionId: string, installationId: string) => track(() => store.createInstallationAuthorization(ownerId, sessionId, installationId)),
    consumeInstallationAuthorization: (state: string, ownerId: string, sessionId: string) => store.consumeInstallationAuthorization(state, ownerId, sessionId),
  };
}

function appFor(userId?: string, scenario: InstallationScenario = {}, reviewGenerator?: ReviewGenerator) {
  const app = express();
  const states = trackedStates();
  const listedInstallation = scenario.listedInstallation === undefined
    ? { id: scenario.installationId ?? '700000001', appId: installationConfiguration.appId, accountId: '200000002', accountLogin: 'acme', accountType: 'Organization' as const, repositorySelection: 'selected' as const, suspendedAt: null }
    : scenario.listedInstallation;
  const repositories = () => scenario.repositories ?? [{
    id: scenario.repositoryId ?? '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
    htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false,
  }];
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
  app.use('/api/v1/auth', createAuthRouter());
  app.use('/api/v1/github', createGitHubRouter({
    configuration: {
      clientId: 'Iv1.integration-client',
      clientSecret: 'integration-client-secret',
      callbackUrl: 'http://localhost:3001/api/v1/github/callback',
    },
    states,
    github: {
      exchangeCode: vi.fn().mockResolvedValue('gho-not-persisted-token'),
      getAuthenticatedUser: vi.fn().mockResolvedValue({ id: '987654321', login: 'integration-user' }),
      listUserInstallations: vi.fn().mockResolvedValue([]),
    },
    accounts: githubAccounts,
    requireUser: requireAuthenticatedUser,
    installationDependencies: {
      configuration: installationConfiguration,
      states,
      github: {
        exchangeCode: vi.fn().mockImplementation(async ({ code }: { code: string }) => `installation-user-token:${code}`),
        getAuthenticatedUser: vi.fn().mockResolvedValue({ id: scenario.identityId ?? '987654321', login: 'integration-user' }),
        listUserInstallations: vi.fn().mockResolvedValue(listedInstallation ? [listedInstallation] : []),
      },
      appClient: {
        getInstallation: vi.fn().mockImplementation(async (id: string) => {
          if (scenario.providerFailure === 'unavailable') throw new GitHubAppClientError('unavailable');
          if (scenario.providerFailure === 'suspended') throw new GitHubAppClientError('suspended');
          if (scenario.providerFailure === 'transient') throw new GitHubAppClientError('timeout');
          if (scenario.providerFailure === 'unauthorized') throw new GitHubAppClientError('unauthorized');
          return {
            id,
            app_id: installationConfiguration.appId,
            account: { id: scenario.appAccountId ?? '200000002', login: 'acme', type: 'Organization' as const },
            repository_selection: 'selected' as const,
            suspended_at: null,
          };
        }),
        createInstallationAccessToken: vi.fn().mockResolvedValue({ token: 'ghs-temporary-install-token', expiresAt: new Date(Date.now() + 60 * 60 * 1000) }),
        listInstallationRepositories: vi.fn().mockImplementation(async () => repositories()),
      },
      installations: githubInstallations,
      accounts: githubAccounts,
      requireUser: requireAuthenticatedUser,
    },
  }));
  const reviewPr = {
    number: 17, title: 'Guard input validation', url: 'https://github.com/acme/engine/pull/17', state: 'open' as const,
    draft: false, author: 'integration-user', headSha: 'a'.repeat(40), headBranch: 'fix/input',
    baseSha: 'b'.repeat(40), baseBranch: 'main', changedFiles: 1,
  };
  let getPullRequestCalls = 0;
  const reviewAppClient = {
    getInstallation: vi.fn().mockResolvedValue({ id: '700000001', app_id: '424242', account: { id: '200000002', login: 'acme', type: 'Organization' }, repository_selection: 'selected', suspended_at: null }),
    createInstallationAccessToken: vi.fn().mockResolvedValue({ token: 'ghs-review-test-token', expiresAt: new Date(Date.now() + 60_000) }),
    getInstallationRepositoryById: vi.fn().mockImplementation(async (_token: string, repositoryId: string) => {
      const repository = repositories().find((item) => item.id === repositoryId);
      if (!repository) throw new GitHubAppClientError('unavailable');
      return repository;
    }),
    listInstallationRepositories: reviewRepoEnumeration.mockImplementation(async () => repositories()),
    listPullRequests: vi.fn().mockResolvedValue([reviewPr]),
    getPullRequest: vi.fn().mockImplementation(async () => {
      getPullRequestCalls += 1;
      if (scenario.headChangesDuringReview && getPullRequestCalls > 1) return { ...reviewPr, headSha: 'c'.repeat(40) };
      return reviewPr;
    }),
    listPullRequestFiles: vi.fn().mockResolvedValue([{ filename: 'src/input.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: scenario.reviewPatch ?? '@@ -1,1 +1,2 @@\n const oldValue = true;\n+const valid = validate(input);' }]),
  };
  const reviewRouter = createGitHubReviewRouter({
    installations: githubInstallations,
    appClient: reviewAppClient,
    generator: reviewGenerator ?? { generate: vi.fn().mockResolvedValue({ summary: 'Input validation was added.', overallRisk: 'low', findings: [{
      severity: 'medium', category: 'bug', title: 'Validation result is not used', description: 'The result should gate the operation.',
      recommendation: 'Return when validation fails.', filePath: 'src/input.ts', lineNumber: 2, evidence: 'const valid = validate(input);', confidence: 'medium',
    }] }) },
    database: database!, redisClient: redis, rateLimit: 100, githubConfigured: true, aiConfigured: true, model: 'test-model',
  });
  app.use('/api/v1/github/repositories', reviewRouter);
  app.use('/api/v1/reviews', reviewRouter);
  app.use(errorHandler);
  return app;
}

async function authenticatedAgent(userId: string, scenario: InstallationScenario = {}, reviewGenerator?: ReviewGenerator) {
  const agent = request.agent(appFor(userId, scenario, reviewGenerator));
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
      '20261218180000_m32_github_app_installations',
      '20261219120000_m4_pr_reviews',
    ];
    for (const migration of migrations) await migrationClient.query(await migrationSql(migration));
    await migrationClient.query('RESET search_path');
    migrationClient.release();
    migrationClient = undefined;

    const adapter = new PrismaPg({ connectionString: testDatabaseUrl, max: 2 }, { schema: schemaName });
    database = new PrismaClient({ adapter });
    await database.$connect();
    githubAccounts = new GitHubAccountService(database);
    githubInstallations = new GitHubInstallationService(database);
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
    reviewRepoEnumeration.mockClear();
    findAuthUser.mockClear();
    await database!.review.deleteMany();
    await database!.userRepository.deleteMany();
    await database!.userGitHubInstallation.deleteMany();
    await database!.gitHubInstallationRepository.deleteMany();
    await database!.gitHubInstallation.deleteMany();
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

  it('preserves completed M4 review history when the owner disconnects GitHub', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, 'disconnect-history-github-id');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const created = await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(201);
    const reviewId = created.body.review.id as string;
    expect(created.body.review.findings).toHaveLength(1);

    const otherUser = await createUser();
    await githubInstallations.associateVerifiedInstallation(otherUser.id, {
      id: '700000002', appId: '424242', accountId: '200000003', accountLogin: 'other-org', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000002n, githubAccountId: 200000003n,
    }, [{ id: '900000002', ownerLogin: 'other-org', name: 'private-engine', fullName: 'other-org/private-engine', isPrivate: true,
      htmlUrl: 'https://github.com/other-org/private-engine', defaultBranch: 'main', archived: false }]);

    const metadataClient = await pool.connect();
    try {
      await metadataClient.query(`SET search_path TO "${schemaName}"`);
      const constraint = await metadataClient.query(`
        SELECT c.confdeltype::text AS action, array_to_string(c.confdelsetcols, ',') AS delete_columns, a.attnum::text AS installation_attnum
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'installationId'
        WHERE c.conname = 'Review_requestedByUserId_installationId_fkey'
          AND c.conrelid = '"${schemaName}"."Review"'::regclass
      `);
      expect(constraint.rows).toHaveLength(1);
      expect(constraint.rows[0]).toMatchObject({ action: 'n' });
      expect(constraint.rows[0]?.delete_columns).toBe(constraint.rows[0]?.installation_attnum);
    } finally {
      await metadataClient.query('RESET search_path');
      metadataClient.release();
    }

    await agent.delete('/api/v1/github/connection').set('X-CSRF-Token', csrfToken).expect(204);
    expect(await database!.account.findFirst({ where: { userId: user.id, provider: 'github' } })).toBeNull();
    expect(await database!.userGitHubInstallation.count({ where: { userId: user.id } })).toBe(0);
    const historical = await database!.review.findUnique({ where: { id: reviewId }, include: { findings: true } });
    expect(historical).toMatchObject({ requestedByUserId: user.id, installationId: null, githubRepositoryId: 900000001n, status: 'COMPLETED' });
    expect(historical!.findings).toHaveLength(1);
    const detail = await agent.get(`/api/v1/reviews/${reviewId}`).expect(200);
    expect(detail.body.review).toMatchObject({ id: reviewId, repositoryFullName: 'acme/engine' });
    expect(detail.body.review.findings).toHaveLength(1);
    const globalHistory = await agent.get('/api/v1/reviews?page=1&perPage=30').expect(200);
    expect(globalHistory.body.total).toBe(1);
    expect(globalHistory.body.reviews[0]).toMatchObject({ id: reviewId, repositoryFullName: 'acme/engine' });
    const otherAgent = await authenticatedAgent(otherUser.id);
    await otherAgent.agent.get(`/api/v1/reviews/${reviewId}`).expect(404);
    await otherAgent.agent.get('/api/v1/reviews?page=1&perPage=30').expect(200).expect((response) => {
      expect(response.body).toMatchObject({ total: 0, reviews: [] });
    });
    for (const pullRequestUrl of [
      'https://github.com.evil/acme/engine/pull/17',
      'http://github.com/acme/engine/pull/17',
      'https://github.com/acme/%2e%2e/pull/17',
      'https://github.com/acme/engine/pull/0',
      'https://user@github.com/acme/engine/pull/17',
    ]) {
      await database!.review.update({ where: { id: reviewId }, data: { pullRequestUrl } });
      const unsafeList = await agent.get('/api/v1/reviews?page=1&perPage=30').expect(200);
      expect(unsafeList.body.reviews[0]?.repositoryFullName).toBeNull();
      const unsafeDetail = await agent.get(`/api/v1/reviews/${reviewId}`).expect(200);
      expect(unsafeDetail.body.review.repositoryFullName).toBeNull();
    }
    expect(await database!.userGitHubInstallation.findUnique({ where: { userId_installationId: { userId: otherUser.id, installationId: (await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: 700000002n } }))!.id } } })).not.toBeNull();
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: (await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: 700000002n } }))!.id, githubRepositoryId: 900000002n } } })).not.toBeNull();
  });

  it('fails an active review on disconnect and rejects its late Gemini response', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const historyAgent = await authenticatedAgent(user.id);
    const completedResponse = await historyAgent.agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews')
      .set('X-CSRF-Token', historyAgent.csrfToken).expect(201);
    const historicalReviewId = completedResponse.body.review.id as string;

    let markStarted!: () => void;
    let releaseGeneration!: (value: ReturnType<typeof reviewOutput>) => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const generation = new Promise<ReturnType<typeof reviewOutput>>((resolve) => { releaseGeneration = resolve; });
    const generator: ReviewGenerator = { generate: async () => { markStarted(); return generation; } };
    const activeAgent = await authenticatedAgent(user.id, {}, generator);
    const reviewResponse = activeAgent.agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews')
      .set('X-CSRF-Token', activeAgent.csrfToken).then((response) => response);
    try {
      await started;
      const activeReview = await database!.review.findFirst({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } });
      expect(activeReview).not.toBeNull();

      await activeAgent.agent.delete('/api/v1/github/connection').set('X-CSRF-Token', activeAgent.csrfToken).expect(204);
      expect(await database!.review.findUnique({ where: { id: activeReview!.id } })).toMatchObject({
        status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', leaseExpiresAt: null,
      });

      releaseGeneration(reviewOutput('Late after disconnect'));
      expect((await reviewResponse).status).toBe(409);
      expect(await database!.review.findUnique({ where: { id: activeReview!.id }, include: { findings: true } })).toMatchObject({
        status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', findings: [],
      });
      const historical = await historyAgent.agent.get(`/api/v1/reviews/${historicalReviewId}`).expect(200);
      expect(historical.body.review.findings).toHaveLength(1);
    } finally {
      releaseGeneration(reviewOutput('Cleanup late response'));
      await Promise.race([reviewResponse.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    }
  }, 30_000);

  it('makes review creation wait for a disconnect that already owns the association lock', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);

    const triggerName = 'pause_disconnect_selection_delete';
    const functionName = 'pause_disconnect_selection_delete_fn';
    await pool.query(`CREATE FUNCTION "${schemaName}"."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(17031, 4711); RETURN OLD; END $$`);
    await pool.query(`CREATE TRIGGER "${triggerName}" BEFORE DELETE ON "${schemaName}"."UserRepository" FOR EACH ROW EXECUTE FUNCTION "${schemaName}"."${functionName}"()`);
    const pauseClient = new Client({ connectionString: testDatabaseUrl });
    await pauseClient.connect();
    await pauseClient.query('SELECT pg_advisory_lock(17031, 4711)');
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const disconnectResponse = agent.delete('/api/v1/github/connection').set('X-CSRF-Token', csrfToken).then((response) => response);
    let reviewResponse: Promise<{ status: number }> | undefined;
    let advisoryLockHeld = true;
    try {
      await waitForBlockedQuery('UserRepository', 'advisory');
      reviewResponse = agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews')
        .set('X-CSRF-Token', csrfToken).then((response) => response);
      await waitForBlockedQuery('UserGitHubInstallation', 'transactionid');

      await pauseClient.query('SELECT pg_advisory_unlock(17031, 4711)');
      advisoryLockHeld = false;
      expect((await disconnectResponse).status).toBe(204);
      expect((await reviewResponse).status).toBe(404);
      expect(await database!.review.count({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } })).toBe(0);
    } finally {
      if (advisoryLockHeld) await pauseClient.query('SELECT pg_advisory_unlock(17031, 4711)').catch(() => undefined);
      await pauseClient.end();
      await Promise.race([disconnectResponse.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (reviewResponse) await Promise.race([reviewResponse.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      await pool.query(`DROP TRIGGER IF EXISTS "${triggerName}" ON "${schemaName}"."UserRepository"`);
      await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}"."${functionName}"()`);
    }
  }, 30_000);

  it('makes disconnect fail a review whose creation transaction acquired the association lock first', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);

    const triggerName = 'pause_review_insert';
    const functionName = 'pause_review_insert_fn';
    await pool.query(`CREATE FUNCTION "${schemaName}"."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(17031, 4712); RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "${schemaName}"."Review" FOR EACH ROW EXECUTE FUNCTION "${schemaName}"."${functionName}"()`);
    const pauseClient = new Client({ connectionString: testDatabaseUrl });
    await pauseClient.connect();
    await pauseClient.query('SELECT pg_advisory_lock(17031, 4712)');
    let advisoryLockHeld = true;
    let markGenerationStarted!: () => void;
    let releaseGeneration!: (value: ReturnType<typeof reviewOutput>) => void;
    const generationStarted = new Promise<void>((resolve) => { markGenerationStarted = resolve; });
    const generation = new Promise<ReturnType<typeof reviewOutput>>((resolve) => { releaseGeneration = resolve; });
    const generator: ReviewGenerator = { generate: async () => { markGenerationStarted(); return generation; } };
    const { agent, csrfToken } = await authenticatedAgent(user.id, {}, generator);
    const reviewResponse = agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews')
      .set('X-CSRF-Token', csrfToken).then((response) => response);
    let disconnectResponse: Promise<{ status: number }> | undefined;
    try {
      await waitForBlockedQuery('INSERT', 'advisory');
      disconnectResponse = agent.delete('/api/v1/github/connection').set('X-CSRF-Token', csrfToken)
        .then((response) => response);
      await waitForBlockedQuery('UserGitHubInstallation', 'transactionid');

      await pauseClient.query('SELECT pg_advisory_unlock(17031, 4712)');
      advisoryLockHeld = false;
      await generationStarted;
      const review = await database!.review.findFirst({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } });
      expect(review).not.toBeNull();
      expect((await disconnectResponse).status).toBe(204);
      expect(await database!.review.findUnique({ where: { id: review!.id } })).toMatchObject({
        status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', leaseExpiresAt: null,
      });
      releaseGeneration(reviewOutput('Late after creation then disconnect'));
      expect((await reviewResponse).status).toBe(409);
      expect(await database!.review.findUnique({ where: { id: review!.id }, include: { findings: true } })).toMatchObject({
        status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', findings: [],
      });
    } finally {
      releaseGeneration(reviewOutput('Cleanup late response'));
      if (advisoryLockHeld) await pauseClient.query('SELECT pg_advisory_unlock(17031, 4712)').catch(() => undefined);
      await pauseClient.end();
      await Promise.race([reviewResponse.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (disconnectResponse) await Promise.race([disconnectResponse.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      await pool.query(`DROP TRIGGER IF EXISTS "${triggerName}" ON "${schemaName}"."Review"`);
      await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}"."${functionName}"()`);
    }
  }, 30_000);

  it('verifies an installation, syncs repositories, and restricts selection and access by CodeSentinel user', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    const scenario: InstallationScenario = {};
    const { agent, csrfToken } = await authenticatedAgent(user.id, scenario);
    const started = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const installUrl = new URL(started.headers.location as string);
    expect(installUrl.origin + installUrl.pathname).toBe('https://github.com/apps/codesentinel-ai/installations/new');
    const setupState = installUrl.searchParams.get('state')!;
    const setupKey = `codesentinel:github:oauth:state:${setupState}`;
    const setupRecord = JSON.parse((await redis.get(setupKey))!) as { userId: string; sessionId: string; purpose: string };
    expect(setupRecord).toMatchObject({ userId: user.id, purpose: 'installation-setup' });

    const setup = await agent.get('/api/v1/github/installations/setup').query({ state: setupState, setup_action: 'install', installation_id: '700000001' }).expect(302);
    await agent.get('/api/v1/github/installations/setup').query({ state: setupState, setup_action: 'install', installation_id: '700000001' }).expect(400);
    const authorizationUrl = new URL(setup.headers.location as string);
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(installationConfiguration.authorizationCallbackUrl);
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const authorizationState = authorizationUrl.searchParams.get('state')!;
    const authorizationKey = `codesentinel:github:oauth:state:${authorizationState}`;
    const authorizationRecord = JSON.parse((await redis.get(authorizationKey))!) as { installationId: string; purpose: string };
    expect(authorizationRecord).toMatchObject({ installationId: '700000001', purpose: 'installation-authorization' });

    const verifiedResponse = await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authorizationState, code: 'temporary-code' }).expect(200, {
      verified: true,
      installationId: '700000001',
      repositoryCount: 1,
    });
    expect(JSON.stringify(verifiedResponse.body)).not.toContain('installation-user-token');
    expect(JSON.stringify(verifiedResponse.body)).not.toContain('ghs-temporary-install-token');
    await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authorizationState, code: 'replay' }).expect(400);
    const installation = await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: 700000001n } });
    expect(installation).toMatchObject({ accountLogin: 'acme', accountType: 'Organization', repositorySelection: 'selected', suspendedAt: null });
    const association = await database!.userGitHubInstallation.findUnique({ where: { installationId: installation!.id } });
    expect(association?.userId).toBe(user.id);
    const storedRepo = await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: 900000001n } } });
    expect(storedRepo).toMatchObject({ fullName: 'acme/engine', isPrivate: true, accessible: true });

    const listed = await agent.get('/api/v1/github/installations').expect(200);
    expect(listed.body.installations[0]).toMatchObject({ githubInstallationId: '700000001', githubAccountId: '200000002' });
    const repositories = await agent.get('/api/v1/github/installations/700000001/repositories').expect(200);
    expect(repositories.body.repositories[0]).toMatchObject({ id: '900000001', fullName: 'acme/engine', accessible: true });
    expect(typeof repositories.body.repositories[0].id).toBe('string');
    await agent.put('/api/v1/github/installations/700000001/repositories/selection').set('X-CSRF-Token', csrfToken).send({ repositoryIds: ['900000001'] }).expect(200);
    const selected = await agent.get('/api/v1/github/repositories/selected').expect(200);
    expect(selected.body.repositories[0]).toMatchObject({ id: '900000001', githubInstallationId: '700000001' });

    await agent.put('/api/v1/github/installations/700000001/repositories/selection').set('X-CSRF-Token', csrfToken).send({ repositoryIds: ['not-a-decimal-id'] }).expect(400);
    await agent.put('/api/v1/github/installations/700000001/repositories/selection').set('X-CSRF-Token', csrfToken).send({ repositoryIds: ['900000002'] }).expect(400);
    const otherUser = await createUser();
    await expect(database!.userGitHubInstallation.create({ data: { userId: otherUser.id, installationId: installation!.id } })).rejects.toMatchObject({ code: 'P2002' });
    const otherAgent = await authenticatedAgent(otherUser.id);
    await otherAgent.agent.get('/api/v1/github/installations/700000001/repositories').expect(404);
    const otherSelection = await otherAgent.agent.get('/api/v1/github/repositories/selected').expect(200);
    expect(otherSelection.body.repositories).toEqual([]);

    await githubInstallations.syncRepositories(user.id, '700000001', [{
      id: '900000001', ownerLogin: 'new-owner', name: 'renamed-engine', fullName: 'new-owner/renamed-engine',
      isPrivate: true, htmlUrl: 'https://github.com/new-owner/renamed-engine', defaultBranch: 'trunk', archived: false,
    }]);
    const renamed = await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: 900000001n } } });
    expect(renamed).toMatchObject({ ownerLogin: 'new-owner', name: 'renamed-engine', fullName: 'new-owner/renamed-engine', defaultBranch: 'trunk', accessible: true });
    await githubInstallations.syncRepositories(user.id, '700000001', []);
    const historical = await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: 900000001n } } });
    expect(historical).toMatchObject({ accessible: false, fullName: 'new-owner/renamed-engine' });
    scenario.repositories = [];
    expect((await agent.get('/api/v1/github/repositories/selected').expect(200)).body.repositories).toEqual([]);
    expect(await database!.userRepository.count({ where: { userId: user.id, installationId: installation!.id } })).toBe(1);
  });

  it('lists pull requests and persists a validated, private-data-safe manual review for selected repositories', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const addedLines = [
      '/**', ' * Restores an optional cached player profile.', ' * Older or partially saved entries may not contain profile or name data.', ' */',
      'function restorePlayerGreeting() {', '    const storedPlayer = localStorage.getItem("simonPlayer");', '    if (!storedPlayer) return;', '',
      '    let player;', '    try {', '        player = JSON.parse(storedPlayer);', '    } catch {', '        return;', '    }',
      '    h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;', '}', '', 'restorePlayerGreeting();',
    ];
    const pr2Patch = ['@@ -3,4 +3,22 @@', ' let gameSeq=[];', ' let userSeq=[];', ' let h=document.querySelector("h4");',
      ...addedLines.map((line) => `+${line}`), ' let colors=["yellow","green","blue","red"];'].join('\n');
    const reviewGenerator: ReviewGenerator = { generate: vi.fn(async (_input, _requestId, _deadlineMs, onProviderSelected): Promise<ReviewOutput> => {
      onProviderSelected?.('ollama', 'qwen2.5-coder:7b-instruct');
      return { summary: 'Profile data can be incomplete.', overallRisk: 'low', findings: [{ severity: 'medium', category: 'bug',
        title: 'Nested profile access can throw', description: 'A missing profile or name can cause a TypeError.',
        recommendation: 'Guard each optional property before trimming.', filePath: 'src/input.ts', lineNumber: 20,
        evidence: '    h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;', confidence: 'medium' }] };
    }) };
    const { agent, csrfToken } = await authenticatedAgent(user.id, { reviewPatch: pr2Patch }, reviewGenerator);
    const pullRequestResponse = await agent.get('/api/v1/github/repositories/900000001/pull-requests').expect(200);
    expect(pullRequestResponse.body.pullRequests).toEqual([expect.objectContaining({ number: 17, headSha: 'a'.repeat(40) })]);
    const response = await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken);
    expect(response.status, response.body.error?.message).toBe(201);
    expect(response.body.review).toMatchObject({ status: 'COMPLETED', filesReviewed: 1, filesSkipped: 0, partialCoverage: false, geminiModel: 'qwen2.5-coder:7b-instruct' });
    expect(response.body.review.findings).toEqual([expect.objectContaining({ filePath: 'src/input.ts', startLine: 20, confidence: 'medium' })]);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('ghs-review-test-token');
    expect(serialized).not.toContain('const oldValue');
    expect(await database!.review.count({ where: { requestedByUserId: user.id } })).toBe(1);
    expect(reviewGenerator.generate).toHaveBeenCalledTimes(1);
    expect(await database!.review.findUnique({ where: { id: response.body.review.id }, include: { findings: true } }))
      .toMatchObject({ geminiModel: 'qwen2.5-coder:7b-instruct', findings: [expect.objectContaining({ startLine: 20, endLine: 20 })] });
    const otherUser = await createUser();
    await agent.get(`/api/v1/reviews/${response.body.review.id}`).expect(200);
    const otherAgent = await authenticatedAgent(otherUser.id);
    await otherAgent.agent.get(`/api/v1/reviews/${response.body.review.id}`).expect(404);
    expect(reviewRepoEnumeration).not.toHaveBeenCalled();
    expect(response.body.analysisDisclaimer).toContain('AI-generated analysis');
  });

  it('recovers expired review leases, refuses live leases, and prevents concurrent active duplicates', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const first = await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(201);
    await database!.review.update({ where: { id: first.body.review.id }, data: { status: 'IN_PROGRESS', leaseExpiresAt: new Date(Date.now() + 60_000), completedAt: null } });
    await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(409);
    await database!.review.update({ where: { id: first.body.review.id }, data: { leaseExpiresAt: new Date(Date.now() - 1) } });
    const recovered = await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(201);
    expect(await database!.review.findUnique({ where: { id: first.body.review.id } })).toMatchObject({ status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', leaseExpiresAt: null });
    expect(await database!.review.findUnique({ where: { id: recovered.body.review.id } })).toMatchObject({ status: 'COMPLETED', leaseExpiresAt: null });
    await database!.review.update({ where: { id: recovered.body.review.id }, data: { status: 'IN_PROGRESS', leaseExpiresAt: new Date(Date.now() - 1), completedAt: null } });
    const expiredDetail = await agent.get(`/api/v1/reviews/${recovered.body.review.id}`).expect(200);
    expect(expiredDetail.body.review).toMatchObject({ status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', leaseExpiresAt: null });

    let markStarted!: () => void;
    let finishGeneration!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const generationGate = new Promise<void>((resolve) => { finishGeneration = resolve; });
    const generator: ReviewGenerator = { generate: async () => {
      markStarted();
      await generationGate;
      return { summary: 'Input validation was added.', overallRisk: 'low', findings: [] };
    } };
    const concurrentAgent = request.agent(appFor(user.id, {}, generator));
    await concurrentAgent.post('/test/session').expect(201);
    const firstRequest = concurrentAgent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', 'integration-test-csrf-token');
    const firstResponsePromise = firstRequest.then((response) => response);
    await started;
    const secondResponse = await concurrentAgent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', 'integration-test-csrf-token');
    expect(secondResponse.status).toBe(409);
    finishGeneration();
    expect((await firstResponsePromise).status).toBe(201);
  });

  it('prevents a reclaimed late worker from writing findings or completing the new review', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    let signalAStarted!: () => void;
    let signalBStarted!: () => void;
    let releaseA!: (value: Awaited<ReturnType<ReviewGenerator['generate']>>) => void;
    let releaseB!: (value: Awaited<ReturnType<ReviewGenerator['generate']>>) => void;
    const startedA = new Promise<void>((resolve) => { signalAStarted = resolve; });
    const startedB = new Promise<void>((resolve) => { signalBStarted = resolve; });
    let generationNumber = 0;
    const generator: ReviewGenerator = { generate: vi.fn().mockImplementation(() => {
      generationNumber += 1;
      if (generationNumber === 1) {
        signalAStarted();
        return new Promise((resolve) => { releaseA = resolve; });
      }
      signalBStarted();
      return new Promise((resolve) => { releaseB = resolve; });
    }) };
    const agentA = request.agent(appFor(user.id, {}, generator));
    const agentB = request.agent(appFor(user.id, {}, generator));
    await agentA.post('/test/session').expect(201);
    await agentB.post('/test/session').expect(201);
    const csrfToken = 'integration-test-csrf-token';
    const reviewAResponse = agentA.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).then((result) => result);
    await startedA;
    const reviewA = await database!.review.findFirst({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } });
    expect(reviewA).not.toBeNull();
    await database!.review.update({ where: { id: reviewA!.id }, data: { leaseExpiresAt: new Date(Date.now() - 1) } });

    const reviewBResponse = agentB.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).then((result) => result);
    await startedB;
    expect(await database!.review.findUnique({ where: { id: reviewA!.id } })).toMatchObject({ status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', leaseExpiresAt: null });
    const reviewB = await database!.review.findFirst({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } });
    expect(reviewB).not.toBeNull();
    const reviewBLease = reviewB!.leaseExpiresAt;
    expect(await database!.review.count({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } })).toBe(1);

    const output = (title: string) => ({ summary: `${title} summary`, overallRisk: 'low' as const, findings: [{
      severity: 'medium' as const, category: 'bug' as const, title, description: 'An issue was detected.',
      recommendation: 'Review the changed line.', filePath: 'src/input.ts', lineNumber: 2,
      evidence: 'const valid = validate(input);', confidence: 'medium' as const,
    }] });
    releaseA(output('Late review A finding'));
    expect((await reviewAResponse).status).toBe(409);
    expect(await database!.review.findUnique({ where: { id: reviewA!.id }, include: { findings: true } })).toMatchObject({
      status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', findings: [],
    });
    expect(await database!.review.findUnique({ where: { id: reviewB!.id } })).toMatchObject({ status: 'IN_PROGRESS', leaseExpiresAt: reviewBLease });
    expect((await database!.review.findUnique({ where: { id: reviewB!.id } }))?.completedAt).toBeNull();

    releaseB(output('Current review B finding'));
    expect((await reviewBResponse).status).toBe(201);
    expect(await database!.review.findUnique({ where: { id: reviewB!.id }, include: { findings: true } })).toMatchObject({
      status: 'COMPLETED', summary: 'Current review B finding summary', findings: [expect.objectContaining({ title: 'Current review B finding' })],
    });
    expect(await database!.review.count({ where: { requestedByUserId: user.id, status: 'IN_PROGRESS' } })).toBe(0);
    expect(await database!.reviewFinding.count({ where: { reviewId: reviewA!.id } })).toBe(0);
  });

  it('persists a safe failed review status for an ordinary Gemini provider failure', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const generator: ReviewGenerator = { generate: vi.fn().mockRejectedValue(new GeminiProviderError('rate_limited')) };
    const { agent, csrfToken } = await authenticatedAgent(user.id, {}, generator);
    await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(503);
    expect(await database!.review.findFirst({ where: { requestedByUserId: user.id } })).toMatchObject({
      status: 'FAILED', failureCode: 'AI_RATE_LIMITED', leaseExpiresAt: null,
    });
  });

  it('rolls back finding writes when the review completion transaction fails', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    await pool.query(`CREATE FUNCTION "${schemaName}".fail_review_finding_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'integration rollback'; END $$`);
    await pool.query(`CREATE TRIGGER fail_review_finding_insert BEFORE INSERT ON "${schemaName}"."ReviewFinding" FOR EACH ROW EXECUTE FUNCTION "${schemaName}".fail_review_finding_insert()`);
    try {
      const { agent, csrfToken } = await authenticatedAgent(user.id);
      await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(503);
      const review = await database!.review.findFirst({ where: { requestedByUserId: user.id }, include: { findings: true } });
      expect(review).toMatchObject({ status: 'FAILED', failureCode: 'REVIEW_PERSISTENCE_FAILED', leaseExpiresAt: null, findings: [] });
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS fail_review_finding_insert ON "${schemaName}"."ReviewFinding"`);
      await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}".fail_review_finding_insert()`);
    }
  });

  it('fails a review when the pull request head changes before persistence', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    await githubInstallations.associateVerifiedInstallation(user.id, {
      id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization',
      repositorySelection: 'selected', suspendedAt: null, githubInstallationId: 700000001n, githubAccountId: 200000002n,
    }, [{ id: '900000001', ownerLogin: 'acme', name: 'engine', fullName: 'acme/engine', isPrivate: true,
      htmlUrl: 'https://github.com/acme/engine', defaultBranch: 'main', archived: false }]);
    await githubInstallations.replaceSelection(user.id, '700000001', ['900000001']);
    const { agent, csrfToken } = await authenticatedAgent(user.id, { headChangesDuringReview: true });
    await agent.post('/api/v1/github/repositories/900000001/pull-requests/17/reviews').set('X-CSRF-Token', csrfToken).expect(409);
    expect(await database!.review.findFirst({ where: { requestedByUserId: user.id } })).toMatchObject({ status: 'FAILED', failureCode: 'PR_HEAD_CHANGED', leaseExpiresAt: null });
  });

  it('restores selected repository access by targeted lookup and denies revoked access without enumeration', async () => {
    const user = await createUser();
    const repositoryId = '900000001';
    const installationId = '700000001';
    const scenario: InstallationScenario = { identityId: '112233445', installationId, repositoryId };
    await githubAccounts.link(user.id, '112233445');
    const { agent, csrfToken } = await authenticatedAgent(user.id, scenario);
    const start = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const setup = await agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: installationId }).expect(302);
    const authState = new URL(setup.headers.location as string).searchParams.get('state')!;
    await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authState, code: 'targeted-access' }).expect(200);
    const installation = await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: BigInt(installationId) } });
    await agent.put(`/api/v1/github/installations/${installationId}/repositories/selection`).set('X-CSRF-Token', csrfToken).send({ repositoryIds: [repositoryId] }).expect(200);
    await database!.gitHubInstallationRepository.update({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: BigInt(repositoryId) } }, data: { accessible: false } });
    await agent.get(`/api/v1/github/repositories/${repositoryId}/pull-requests`).expect(200);
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: BigInt(repositoryId) } } })).toMatchObject({ accessible: true });

    scenario.repositories = [];
    await agent.get(`/api/v1/github/repositories/${repositoryId}/pull-requests`).expect(404);
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: installation!.id, githubRepositoryId: BigInt(repositoryId) } } })).toMatchObject({ accessible: false });
    expect(await database!.userRepository.count({ where: { userId: user.id, installationId: installation!.id } })).toBe(1);
  });

  it('refreshes selected access, excludes confirmed unavailable or suspended installations, and fails closed on transient errors', async () => {
    let scenarioNumber = 0;
    const createSelectedInstallation = async (failure?: InstallationScenario['providerFailure']) => {
      scenarioNumber += 1;
      const user = await createUser();
      const identityId = String(111000000 + scenarioNumber);
      await githubAccounts.link(user.id, identityId);
      const installationId = String(700000000 + scenarioNumber);
      const repositoryId = String(900000000 + scenarioNumber);
      const scenario: InstallationScenario = { identityId, installationId, repositoryId };
      const { agent, csrfToken } = await authenticatedAgent(user.id, scenario);
      const start = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
      const setupState = new URL(start.headers.location as string).searchParams.get('state')!;
      const setup = await agent.get('/api/v1/github/installations/setup').query({ state: setupState, setup_action: 'install', installation_id: installationId }).expect(302);
      const authorizationState = new URL(setup.headers.location as string).searchParams.get('state')!;
      await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authorizationState, code: 'selected-refresh' }).expect(200);
      const installation = await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: BigInt(installationId) } });
      await agent.put(`/api/v1/github/installations/${installationId}/repositories/selection`).set('X-CSRF-Token', csrfToken).send({ repositoryIds: [repositoryId] }).expect(200);
      if (failure) scenario.providerFailure = failure;
      return { user, agent, scenario, installation, repositoryId };
    };

    const unavailable = await createSelectedInstallation('unavailable');
    await unavailable.agent.get('/api/v1/github/repositories/selected').expect(200, { repositories: [] });
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: unavailable.installation!.id, githubRepositoryId: BigInt(unavailable.repositoryId) } } })).toMatchObject({ accessible: false });
    expect(await database!.userRepository.count({ where: { userId: unavailable.user.id, installationId: unavailable.installation!.id } })).toBe(1);

    const suspended = await createSelectedInstallation('suspended');
    await suspended.agent.get('/api/v1/github/repositories/selected').expect(200, { repositories: [] });
    expect(await database!.gitHubInstallation.findUnique({ where: { id: suspended.installation!.id } })).toMatchObject({ suspendedAt: expect.any(Date) });
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: suspended.installation!.id, githubRepositoryId: BigInt(suspended.repositoryId) } } })).toMatchObject({ accessible: false });

    const transient = await createSelectedInstallation('transient');
    await transient.agent.get('/api/v1/github/repositories/selected').expect(503, {
      error: { message: 'GitHub repository access could not be verified', statusCode: 503 },
    });
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: transient.installation!.id, githubRepositoryId: BigInt(transient.repositoryId) } } })).toMatchObject({ accessible: true });
    expect(await database!.userRepository.count({ where: { userId: transient.user.id, installationId: transient.installation!.id } })).toBe(1);

    transient.scenario.providerFailure = 'unauthorized';
    await transient.agent.get('/api/v1/github/repositories/selected').expect(503);
    expect(await database!.gitHubInstallationRepository.findUnique({ where: { installationId_githubRepositoryId: { installationId: transient.installation!.id, githubRepositoryId: BigInt(transient.repositoryId) } } })).toMatchObject({ accessible: true });
  });

  it('rejects an expired installation OAuth state from Redis', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, 'expired-state-github-id');
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const start = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const key = `codesentinel:github:oauth:state:${state}`;
    await redis.expire(key, 1);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: '700000001' }).expect(400);
    expect(await redis.exists(key)).toBe(0);
  });

  it('handles approval requests and rejects unsupported installation setup actions', async () => {
    const user = await createUser();
    const unlinked = await authenticatedAgent(user.id);
    await unlinked.agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', unlinked.csrfToken).expect(409);
    await githubAccounts.link(user.id, '987654321');
    const { agent, csrfToken } = await authenticatedAgent(user.id);
    const requestStart = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const requestState = new URL(requestStart.headers.location as string).searchParams.get('state')!;
    await agent.get('/api/v1/github/installations/setup').query({ state: requestState, setup_action: 'request', installation_id: '700000001' }).expect(202, {
      status: 'pending_approval',
      message: 'Organization approval is pending; the installation is not yet available.',
    });
    expect(await database!.gitHubInstallation.count()).toBe(0);

    const unsupportedStart = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const unsupportedState = new URL(unsupportedStart.headers.location as string).searchParams.get('state')!;
    await agent.get('/api/v1/github/installations/setup').query({ state: unsupportedState, setup_action: 'update', installation_id: '700000001' }).expect(400);
    expect(await database!.gitHubInstallation.count()).toBe(0);
  });

  it('accepts an installation with an empty repository list', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    const { agent, csrfToken } = await authenticatedAgent(user.id, { repositories: [] });
    const start = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const setup = await agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: '700000001' }).expect(302);
    const authorizationState = new URL(setup.headers.location as string).searchParams.get('state')!;
    await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authorizationState, code: 'empty-repositories' }).expect(200, {
      verified: true,
      installationId: '700000001',
      repositoryCount: 0,
    });
    const installation = await database!.gitHubInstallation.findUnique({ where: { githubInstallationId: 700000001n } });
    expect(await database!.gitHubInstallationRepository.count({ where: { installationId: installation!.id } })).toBe(0);
  });

  it('rejects a different GitHub identity, wrong App ID, and installations absent from the user token', async () => {
    const cases: Array<{ scenario: InstallationScenario; status: number; linkedId: string; installationId?: string }> = [
      { scenario: { identityId: '123456789' }, status: 409, linkedId: '987654321' },
      { scenario: { identityId: '987654322', listedInstallation: { id: '700000001', appId: '424243', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization', repositorySelection: 'selected', suspendedAt: null } }, status: 404, linkedId: '987654322' },
      { scenario: { identityId: '987654323', listedInstallation: null }, status: 404, linkedId: '987654323' },
      { scenario: { identityId: '987654324', appAccountId: '300000003' }, status: 404, linkedId: '987654324' },
      { scenario: { identityId: '987654325' }, status: 404, linkedId: '987654325', installationId: '700000999' },
      { scenario: { identityId: '987654326', listedInstallation: { id: '700000001', appId: '424242', accountId: '200000002', accountLogin: 'acme', accountType: 'Organization', repositorySelection: 'selected', suspendedAt: new Date() } }, status: 409, linkedId: '987654326' },
    ];
    for (const [index, item] of cases.entries()) {
      const user = await createUser();
      await githubAccounts.link(user.id, item.linkedId);
      const { agent, csrfToken } = await authenticatedAgent(user.id, item.scenario);
      const start = await agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', csrfToken).expect(302);
      const state = new URL(start.headers.location as string).searchParams.get('state')!;
      const setup = await agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: item.installationId ?? '700000001' }).expect(302);
      const authState = new URL(setup.headers.location as string).searchParams.get('state')!;
      await agent.get('/api/v1/github/installations/authorization/callback').query({ state: authState, code: `bad-case-${index}` }).expect(item.status);
      expect(await database!.gitHubInstallation.count()).toBe(0);
    }
  });

  it('preserves install state across a different session, then rejects callbacks after logout', async () => {
    const user = await createUser();
    await githubAccounts.link(user.id, '987654321');
    const initiating = await authenticatedAgent(user.id);
    const start = await initiating.agent.post('/api/v1/github/installations/start').set('X-CSRF-Token', initiating.csrfToken).expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const other = await authenticatedAgent(user.id);
    await other.agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: '700000001' }).expect(400);
    const setup = await initiating.agent.get('/api/v1/github/installations/setup').query({ state, setup_action: 'install', installation_id: '700000001' }).expect(302);
    const authState = new URL(setup.headers.location as string).searchParams.get('state')!;
    await other.agent.get('/api/v1/github/installations/authorization/callback').query({ state: authState, code: 'wrong-session' }).expect(400);
    await initiating.agent.post('/api/v1/auth/logout').set('X-CSRF-Token', initiating.csrfToken).expect(204);
    await initiating.agent.get('/api/v1/github/installations/authorization/callback').query({ state: authState, code: 'after-logout' }).expect(401);
    expect(await database!.gitHubInstallation.count()).toBe(0);
  });
});
