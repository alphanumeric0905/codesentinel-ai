import { generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GitHubAppClient, createGitHubAppJwt } from '../src/modules/github-auth/github-app.client';
import { GitHubOAuthClient } from '../src/modules/github-auth/github-oauth.client';
import { GitHubOAuthStateStore } from '../src/modules/github-auth/oauth-state';

const userId = 'a2af7afe-172a-4a2d-8f76-222222222222';
const sessionId = 'installation-test-session';

function rsaPair() {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: keys.publicKey,
  };
}

describe('GitHub installation OAuth state', () => {
  it('stores the pending installation and consumes state only for its purpose and bound session', async () => {
    const stored: string[] = [];
    const redis = {
      set: vi.fn(async (_key: string, value: string) => { stored.push(value); return 'OK' as const; }),
      eval: vi.fn().mockImplementation(async () => stored[stored.length - 1]),
    };
    const states = new GitHubOAuthStateStore(redis);
    const state = await states.createInstallationAuthorization(userId, sessionId, '700000001');
    expect(JSON.parse(stored[0]!)).toMatchObject({ userId, sessionId, purpose: 'installation-authorization', installationId: '700000001' });
    expect(await states.consumeInstallationAuthorization(state.state, userId, sessionId)).toMatchObject({
      userId, sessionId, purpose: 'installation-authorization', installationId: '700000001', codeVerifier: state.codeVerifier,
    });
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('record.purpose ~= ARGV[3]'), 1, expect.stringContaining(state.state), userId, sessionId, 'installation-authorization');
  });
});

describe('GitHub App JWT and provider client', () => {
  it('creates a signed RS256 App JWT with bounded claims', () => {
    const pair = rsaPair();
    const token = createGitHubAppJwt({ appId: '424242', privateKey: pair.privateKey }, 1_800_000_000);
    const [headerPart, payloadPart, signaturePart] = token.split('.');
    const header = JSON.parse(Buffer.from(headerPart!, 'base64url').toString()) as { alg: string; typ: string };
    const payload = JSON.parse(Buffer.from(payloadPart!, 'base64url').toString()) as { iat: number; exp: number; iss: string };
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({ iat: 1_799_999_940, exp: 1_800_000_480, iss: '424242' });
    expect(verifySignature('RSA-SHA256', Buffer.from(`${headerPart}.${payloadPart}`), pair.publicKey, Buffer.from(signaturePart!, 'base64url'))).toBe(true);
  });

  it('mints an in-memory installation token using the App JWT', async () => {
    const pair = rsaPair();
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/);
      expect(headers['X-GitHub-Api-Version']).toBe('2026-03-10');
      return new Response(JSON.stringify({ token: 'ghs-temporary', expires_at: '2026-12-18T13:00:00Z' }), { status: 201 });
    });
    const client = new GitHubAppClient({ appId: '424242', privateKey: pair.privateKey }, fetcher, 1000, () => now);
    const result = await client.createInstallationAccessToken('700000001');
    expect(result).toEqual({ token: 'ghs-temporary', expiresAt: new Date('2026-12-18T13:00:00Z') });
    expect(fetcher).toHaveBeenCalledWith('https://api.github.com/app/installations/700000001/access_tokens', expect.objectContaining({ method: 'POST' }));
  });

  it('rejects installations belonging to a different App and suspended installations', async () => {
    const pair = rsaPair();
    const base = { id: 700000001, app_id: 424242, account: { id: 200000002, login: 'acme', type: 'Organization' }, repository_selection: 'selected' };
    const wrongApp = new GitHubAppClient({ appId: '424242', privateKey: pair.privateKey }, async () => new Response(JSON.stringify({ ...base, app_id: 424243 }), { status: 200 }));
    await expect(wrongApp.getInstallation('700000001')).rejects.toMatchObject({ kind: 'unavailable' });
    const suspended = new GitHubAppClient({ appId: '424242', privateKey: pair.privateKey }, async () => new Response(JSON.stringify({ ...base, suspended_at: '2026-12-18T12:00:00Z' }), { status: 200 }));
    await expect(suspended.getInstallation('700000001')).rejects.toMatchObject({ kind: 'suspended' });
  });

  it('paginates user installations and maps only validated numeric identities', async () => {
    const calls: string[] = [];
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      const page = new URL(url).searchParams.get('page');
      const item = page === '1'
        ? { id: 700000001, app_id: 424242, account: { id: 200000002, login: 'acme', type: 'Organization' }, repository_selection: 'selected', suspended_at: null }
        : { id: 700000002, app_id: 424242, account: { id: 200000003, login: 'octocat', type: 'User' }, repository_selection: 'all', suspended_at: null };
      return new Response(JSON.stringify({ total_count: 2, installations: [item] }), { status: 200 });
    });
    const client = new GitHubOAuthClient(fetcher);
    const result = await client.listUserInstallations('temporary-user-token');
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!).searchParams.get('per_page')).toBe('100');
    expect(result.map((item) => item.id)).toEqual(['700000001', '700000002']);
    expect(result[0]).toMatchObject({ appId: '424242', accountId: '200000002', accountType: 'Organization' });
  });

  it('paginates repositories and rejects unsafe external numeric IDs', async () => {
    const calls: string[] = [];
    const repo = (id: number) => ({
      id, name: `repo-${id}`, full_name: `acme/repo-${id}`, owner: { login: 'acme' }, private: true,
      html_url: `https://github.com/acme/repo-${id}`, default_branch: 'main', archived: false,
    });
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      const page = new URL(url).searchParams.get('page');
      return new Response(JSON.stringify({ total_count: 2, repositories: [repo(page === '1' ? 900000001 : 900000002)] }), { status: 200 });
    });
    const client = new GitHubAppClient({ appId: '424242', privateKey: 'unused' }, fetcher);
    const repositories = await client.listInstallationRepositories('temporary-installation-token');
    expect(calls).toHaveLength(2);
    expect(repositories.map((repository) => repository.id)).toEqual(['900000001', '900000002']);

    const unsafeFetcher: typeof fetch = vi.fn(async () => new Response(JSON.stringify({ total_count: 1, repositories: [repo(Number.MAX_SAFE_INTEGER + 1)] }), { status: 200 }));
    await expect(new GitHubAppClient({ appId: '424242', privateKey: 'unused' }, unsafeFetcher).listInstallationRepositories('token')).rejects.toMatchObject({ kind: 'provider' });
  });
});
