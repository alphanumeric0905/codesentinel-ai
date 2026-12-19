import { createHash } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/prisma/client';
import { errorHandler } from '../src/middleware/error-handler';
import { GitHubAccountConflictError, GitHubAccountService } from '../src/modules/github-auth/github-account.service';
import { createGitHubRouter } from '../src/modules/github-auth/github.routes';
import { GitHubOAuthClient, GitHubOAuthClientError } from '../src/modules/github-auth/github-oauth.client';
import { GitHubOAuthStateStore, OAuthStateError, GITHUB_OAUTH_STATE_TTL_SECONDS } from '../src/modules/github-auth/oauth-state';

const principal = { userId: 'a2af7afe-172a-4a2d-8f76-222222222222', sessionId: 'session-bound-id', sessionVersion: 3, authenticatedAt: Date.now(), email: 'person@example.test', emailVerifiedAt: new Date() };
const configuration = { clientId: 'Iv1.unit-test-client', clientSecret: 'unit-test-secret', callbackUrl: 'http://localhost:3001/api/v1/github/callback' };
const authenticated: RequestHandler = (req, _res, next) => { req.principal = principal; next(); };

function testApp(overrides: Parameters<typeof createGitHubRouter>[0] = {}) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/github', createGitHubRouter({ requireUser: authenticated, ...overrides }));
  app.use(errorHandler);
  return app;
}

describe('GitHub OAuth state and PKCE', () => {
  it('creates an S256 challenge and stores a single-use state with a ten-minute NX expiry', async () => {
    const redis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(JSON.stringify({ userId: principal.userId, sessionId: principal.sessionId, codeVerifier: 'a'.repeat(43) })) };
    const store = new GitHubOAuthStateStore(redis);
    const state = await store.create(principal.userId, principal.sessionId);
    const [key, value, expiryMode, expirySeconds, nx] = redis.set.mock.calls[0]!;
    const stored = JSON.parse(value) as { userId: string; sessionId: string; codeVerifier: string };

    expect(key).toContain(state.state);
    expect(expiryMode).toBe('EX');
    expect(expirySeconds).toBe(GITHUB_OAUTH_STATE_TTL_SECONDS);
    expect(nx).toBe('NX');
    expect(stored).toMatchObject({ userId: principal.userId, sessionId: principal.sessionId });
    expect(createHash('sha256').update(state.codeVerifier).digest('base64url')).toBe(state.codeChallenge);
    expect(state.state).not.toContain(principal.userId);
  });

  it('atomically consumes state and rejects missing, mismatched, invalid and replayed state', async () => {
    const record = JSON.stringify({ userId: principal.userId, sessionId: principal.sessionId, codeVerifier: 'v'.repeat(43), purpose: 'account-link' });
    const redis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce('').mockResolvedValueOnce('MISMATCH').mockResolvedValueOnce('INVALID') };
    const store = new GitHubOAuthStateStore(redis);
    expect(await store.consume('one-time-state', principal.userId, principal.sessionId)).toBe('v'.repeat(43));
    await expect(store.consume('one-time-state', principal.userId, principal.sessionId)).rejects.toMatchObject({ reason: 'missing' });
    await expect(store.consume('one-time-state', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', principal.sessionId)).rejects.toMatchObject({ reason: 'mismatch' });
    await expect(store.consume('one-time-state', principal.userId, principal.sessionId)).rejects.toMatchObject({ reason: 'invalid' });
    expect(String(redis.eval.mock.calls[0]?.[0])).toContain("redis.call('DEL', KEYS[1])");
  });

  it('fails safely when Redis cannot persist state', async () => {
    const store = new GitHubOAuthStateStore({ set: vi.fn().mockRejectedValue(new Error('redis unavailable')), eval: vi.fn() });
    await expect(store.create(principal.userId, principal.sessionId)).rejects.toBeInstanceOf(OAuthStateError);
  });
});

describe('GitHub OAuth HTTP client', () => {
  it('exchanges the code with the exact callback and PKCE verifier, then validates the GitHub identity', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      if (calls.length === 1) return new Response(JSON.stringify({ access_token: 'gho-temporary-token', token_type: 'bearer', scope: '' }), { status: 200 });
      return new Response(JSON.stringify({ id: 123456, login: 'safe-login' }), { status: 200 });
    };
    const client = new GitHubOAuthClient(fetcher);
    const token = await client.exchangeCode({ clientId: configuration.clientId, clientSecret: configuration.clientSecret, code: 'one-time-code', redirectUri: configuration.callbackUrl, codeVerifier: 'v'.repeat(43) });
    const identity = await client.getAuthenticatedUser(token);
    const exchangeBody = new URLSearchParams(calls[0]?.init?.body as URLSearchParams);

    expect(calls[0]?.url).toBe('https://github.com/login/oauth/access_token');
    expect(exchangeBody.get('client_id')).toBe(configuration.clientId);
    expect(exchangeBody.get('client_secret')).toBe(configuration.clientSecret);
    expect(exchangeBody.get('code')).toBe('one-time-code');
    expect(exchangeBody.get('redirect_uri')).toBe(configuration.callbackUrl);
    expect(exchangeBody.get('code_verifier')).toBe('v'.repeat(43));
    expect(identity).toEqual({ id: '123456', login: 'safe-login' });
    expect(calls[1]?.url).toBe('https://api.github.com/user');
    expect(calls[1]?.init?.headers).toMatchObject({ Authorization: 'Bearer gho-temporary-token', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' });
  });

  it('maps bad codes, rate limits, invalid identities and timeouts without exposing provider payloads', async () => {
    const badCodeClient = new GitHubOAuthClient(async () => new Response(JSON.stringify({ error: 'bad_verification_code', error_description: 'sensitive body' }), { status: 200 }));
    await expect(badCodeClient.exchangeCode({ clientId: 'id', clientSecret: 'secret', code: 'bad', redirectUri: configuration.callbackUrl, codeVerifier: 'v'.repeat(43) })).rejects.toMatchObject({ kind: 'invalid_code' });

    const invalidClientClient = new GitHubOAuthClient(async () => new Response(JSON.stringify({ error: 'incorrect_client_credentials' }), { status: 200 }));
    await expect(invalidClientClient.exchangeCode({ clientId: 'id', clientSecret: 'secret', code: 'bad', redirectUri: configuration.callbackUrl, codeVerifier: 'v'.repeat(43) })).rejects.toMatchObject({ kind: 'provider' });

    const rateLimitedClient = new GitHubOAuthClient(async () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    await expect(rateLimitedClient.getAuthenticatedUser('token')).rejects.toMatchObject({ kind: 'rate_limited' });

    const malformedClient = new GitHubOAuthClient(async () => new Response(JSON.stringify({ id: Number.MAX_SAFE_INTEGER + 1, login: 'bad' }), { status: 200 }));
    await expect(malformedClient.getAuthenticatedUser('token')).rejects.toBeInstanceOf(GitHubOAuthClientError);

    const timeoutClient = new GitHubOAuthClient(async () => { throw Object.assign(new Error('secret'), { name: 'TimeoutError' }); });
    await expect(timeoutClient.getAuthenticatedUser('token')).rejects.toMatchObject({ kind: 'timeout' });
  });
});

describe('GitHub Account linking ownership', () => {
  it('creates the first GitHub link and treats the same owner as idempotent', async () => {
    const tx = { account: { findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) } };
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<void>) => callback(tx)), account: { findUnique: vi.fn() } } as unknown as PrismaClient;
    const service = new GitHubAccountService(db);
    await service.link(principal.userId, '123456');
    expect(tx.account.create).toHaveBeenCalledWith({ data: { provider: 'github', providerAccountId: '123456', userId: principal.userId } });

    tx.account.findUnique.mockResolvedValue({ userId: principal.userId });
    await service.link(principal.userId, '123456');
    expect(tx.account.create).toHaveBeenCalledOnce();
  });

  it('rejects another owner and a second GitHub identity for the same user', async () => {
    const tx = { account: { findUnique: vi.fn().mockResolvedValue({ userId: 'another-user' }), findFirst: vi.fn().mockResolvedValue({ providerAccountId: 'different-id' }), create: vi.fn() } };
    const db = { $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<void>) => callback(tx)), account: { findUnique: vi.fn() } } as unknown as PrismaClient;
    const service = new GitHubAccountService(db);
    await expect(service.link(principal.userId, '123456')).rejects.toBeInstanceOf(GitHubAccountConflictError);
    tx.account.findUnique.mockResolvedValue(null);
    await expect(service.link(principal.userId, '654321')).rejects.toBeInstanceOf(GitHubAccountConflictError);
    expect(tx.account.create).not.toHaveBeenCalled();
  });

  it('resolves concurrent unique races without ownership transfer', async () => {
    const uniqueError = Object.assign(new Error('duplicate'), { code: 'P2002' });
    const db = {
      $transaction: vi.fn().mockRejectedValue(uniqueError),
      account: { findUnique: vi.fn().mockResolvedValue({ userId: principal.userId }) },
    } as unknown as PrismaClient;
    const service = new GitHubAccountService(db);
    await expect(service.link(principal.userId, '123456')).resolves.toBeUndefined();
    vi.mocked(db.account.findUnique).mockResolvedValue({ userId: 'other-user' } as never);
    await expect(service.link(principal.userId, '654321')).rejects.toBeInstanceOf(GitHubAccountConflictError);
  });

  it('returns only safe connection data and disconnects only the requesting user', async () => {
    const tx = {
      account: { findFirst: vi.fn().mockResolvedValue({ providerAccountId: '123456' }), deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      userRepository: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      userGitHubInstallation: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    const db = {
      account: { findFirst: vi.fn().mockResolvedValue({ providerAccountId: '123456' }) },
      $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<void>) => callback(tx)),
    } as unknown as PrismaClient;
    const service = new GitHubAccountService(db);
    expect(await service.getConnection(principal.userId)).toEqual({ connected: true, githubAccountId: '123456' });
    await service.disconnect(principal.userId);
    expect(tx.userRepository.deleteMany).toHaveBeenCalledWith({ where: { userId: principal.userId } });
    expect(tx.userGitHubInstallation.deleteMany).toHaveBeenCalledWith({ where: { userId: principal.userId } });
    expect(tx.account.deleteMany).toHaveBeenCalledWith({ where: { userId: principal.userId, provider: 'github' } });
  });
});

describe('GitHub account linking routes', () => {
  const states = { create: vi.fn().mockResolvedValue({ state: 's'.repeat(43), codeVerifier: 'v'.repeat(43), codeChallenge: 'c'.repeat(43) }), consume: vi.fn().mockResolvedValue('v'.repeat(43)) };
  const github = { exchangeCode: vi.fn().mockResolvedValue('temporary-token'), getAuthenticatedUser: vi.fn().mockResolvedValue({ id: '123456', login: 'safe-login' }), listUserInstallations: vi.fn().mockResolvedValue([]) };
  const accounts = { link: vi.fn().mockResolvedValue(undefined), getConnection: vi.fn().mockResolvedValue({ connected: false, githubAccountId: null }), disconnect: vi.fn().mockResolvedValue(undefined) };
  const dependencies = { configuration, states, github, accounts };

  it('returns a fixed GitHub authorization URL with state, PKCE and no scope or caller redirect', async () => {
    const response = await request(testApp(dependencies)).post('/api/v1/github/connect').expect(302);
    const location = new URL(response.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('client_id')).toBe(configuration.clientId);
    expect(location.searchParams.get('redirect_uri')).toBe(configuration.callbackUrl);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('code_challenge')).toBe('c'.repeat(43));
    expect(location.searchParams.get('allow_signup')).toBe('false');
    expect(location.searchParams.has('scope')).toBe(false);
    expect(location.searchParams.has('redirect_to')).toBe(false);
    expect(states.create).toHaveBeenCalledWith(principal.userId, principal.sessionId);
  });

  it('returns the same safe authorization URL as JSON for the browser app client', async () => {
    const response = await request(testApp(dependencies)).post('/api/v1/github/connect').set('Accept', 'application/json').expect(200);
    const location = new URL(response.body.authorizationUrl as string);
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.has('redirect_to')).toBe(false);
  });

  it('consumes callback state, verifies the GitHub identity and never returns the temporary token', async () => {
    const response = await request(testApp(dependencies)).get('/api/v1/github/callback').query({ state: 's'.repeat(43), code: 'oauth-code' }).expect(200);
    expect(states.consume).toHaveBeenCalledWith('s'.repeat(43), principal.userId, principal.sessionId);
    expect(github.exchangeCode).toHaveBeenCalledWith({ clientId: configuration.clientId, clientSecret: configuration.clientSecret, code: 'oauth-code', redirectUri: configuration.callbackUrl, codeVerifier: 'v'.repeat(43) });
    expect(github.getAuthenticatedUser).toHaveBeenCalledWith('temporary-token');
    expect(accounts.link).toHaveBeenCalledWith(principal.userId, '123456');
    expect(response.body).toEqual({ connected: true, githubAccountId: '123456' });
    expect(JSON.stringify(response.body)).not.toContain('temporary-token');
  });

  it('returns browser callback navigation to the fixed integrations page without forwarding OAuth data', async () => {
    const response = await request(testApp(dependencies)).get('/api/v1/github/callback').set('Accept', 'text/html')
      .query({ state: 's'.repeat(43), code: 'oauth-code' }).expect(303);
    const location = new URL(response.headers.location as string);
    expect(location.pathname).toBe('/app/integrations');
    expect(location.searchParams.get('github')).toBe('connected');
    expect(location.searchParams.has('code')).toBe(false);
    expect(location.searchParams.has('state')).toBe(false);
  });

  it('rejects denied or invalid state callbacks without calling GitHub', async () => {
    await request(testApp(dependencies)).get('/api/v1/github/callback').query({ state: 's'.repeat(43), error: 'access_denied', error_description: 'untrusted text' }).expect(403);
    states.consume.mockRejectedValueOnce(new OAuthStateError('mismatch'));
    await request(testApp(dependencies)).get('/api/v1/github/callback').query({ state: 's'.repeat(43), code: 'oauth-code' }).expect(400);
    expect(github.exchangeCode).not.toHaveBeenCalled();
  });

  it('returns safe connection status, disconnects idempotently and fails closed when unconfigured', async () => {
    await request(testApp(dependencies)).get('/api/v1/github/connection').expect(200, { connected: false, githubAccountId: null });
    await request(testApp(dependencies)).delete('/api/v1/github/connection').expect(204);
    expect(accounts.disconnect).toHaveBeenCalledWith(principal.userId);
    await request(testApp({ ...dependencies, configuration: {} })).post('/api/v1/github/connect').expect(503);
  });
});
