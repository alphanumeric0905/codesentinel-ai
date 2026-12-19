import { z } from 'zod';

const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_API_VERSION = '2026-03-10';
const REQUEST_TIMEOUT_MS = 10_000;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
}).passthrough();

const profileSchema = z.object({
  id: z.number().int().positive().refine(Number.isSafeInteger),
  login: z.string().min(1).max(39).regex(/^[A-Za-z0-9-]+$/),
});
const githubIdSchema = z.union([
  z.number().int().positive().refine(Number.isSafeInteger).transform(String),
  z.string().regex(/^[1-9]\d{0,18}$/).refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n),
]).refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
const installationSchema = z.object({
  id: githubIdSchema,
  app_id: githubIdSchema,
  account: z.object({
    id: githubIdSchema,
    login: z.string().min(1).max(255),
    type: z.enum(['User', 'Organization']),
  }),
  repository_selection: z.enum(['all', 'selected']),
  suspended_at: z.string().datetime({ offset: true }).nullable().optional(),
}).passthrough();
const userInstallationsPageSchema = z.object({ total_count: z.number().int().nonnegative(), installations: z.array(installationSchema) });

export type GitHubOAuthFailure = 'invalid_code' | 'expired_token' | 'rate_limited' | 'timeout' | 'provider';

export class GitHubOAuthClientError extends Error {
  constructor(readonly kind: GitHubOAuthFailure) {
    super('GitHub authorization request failed');
    this.name = 'GitHubOAuthClientError';
  }
}

export interface GitHubIdentity {
  id: string;
  login: string;
}

export interface GitHubUserInstallation {
  id: string;
  appId: string;
  accountId: string;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  repositorySelection: 'all' | 'selected';
  suspendedAt: Date | null;
}

export interface GitHubAuthorizationClient {
  exchangeCode(input: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier: string }): Promise<string>;
  getAuthenticatedUser(accessToken: string): Promise<GitHubIdentity>;
  listUserInstallations(accessToken: string): Promise<GitHubUserInstallation[]>;
}

type FetchFunction = typeof fetch;

function isRateLimited(response: Response): boolean {
  return response.status === 429
    || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    throw new GitHubOAuthClientError('provider');
  }
}

function requestError(error: unknown): GitHubOAuthClientError {
  if (error instanceof GitHubOAuthClientError) return error;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new GitHubOAuthClientError('timeout');
  }
  return new GitHubOAuthClientError('provider');
}

export class GitHubOAuthClient implements GitHubAuthorizationClient {
  constructor(private readonly fetchImpl: FetchFunction = fetch, private readonly timeoutMs = REQUEST_TIMEOUT_MS) {}

  async exchangeCode(input: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier: string }): Promise<string> {
    const body = new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(GITHUB_TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (error: unknown) {
      throw requestError(error);
    }
    if (isRateLimited(response)) throw new GitHubOAuthClientError('rate_limited');
    const payload = await readJson(response);
    if (!response.ok) throw new GitHubOAuthClientError('provider');
    if (typeof payload === 'object' && payload !== null && 'error' in payload) {
      const providerError = payload.error;
      if (providerError === 'bad_verification_code') {
        throw new GitHubOAuthClientError('invalid_code');
      }
      throw new GitHubOAuthClientError('provider');
    }
    const token = tokenResponseSchema.safeParse(payload);
    if (!token.success || token.data.token_type.toLowerCase() !== 'bearer') {
      throw new GitHubOAuthClientError('provider');
    }
    return token.data.access_token;
  }

  async getAuthenticatedUser(accessToken: string): Promise<GitHubIdentity> {
    let response: Response;
    try {
      response = await this.fetchImpl(GITHUB_USER_URL, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
        },
      });
    } catch (error: unknown) {
      throw requestError(error);
    }
    if (isRateLimited(response)) throw new GitHubOAuthClientError('rate_limited');
    if (response.status === 401) throw new GitHubOAuthClientError('expired_token');
    if (!response.ok) throw new GitHubOAuthClientError('provider');
    const profile = profileSchema.safeParse(await readJson(response));
    if (!profile.success) throw new GitHubOAuthClientError('provider');
    return { id: String(profile.data.id), login: profile.data.login };
  }

  async listUserInstallations(accessToken: string): Promise<GitHubUserInstallation[]> {
    const installations: GitHubUserInstallation[] = [];
    for (let page = 1; page <= 100; page += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(`https://api.github.com/user/installations?per_page=100&page=${page}`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
          },
        });
      } catch (error: unknown) {
        throw requestError(error);
      }
      if (isRateLimited(response)) throw new GitHubOAuthClientError('rate_limited');
      if (response.status === 401) throw new GitHubOAuthClientError('expired_token');
      if (!response.ok) throw new GitHubOAuthClientError('provider');
      const pageResult = userInstallationsPageSchema.safeParse(await readJson(response));
      if (!pageResult.success) throw new GitHubOAuthClientError('provider');
      installations.push(...pageResult.data.installations.map((installation) => ({
        id: installation.id,
        appId: installation.app_id,
        accountId: installation.account.id,
        accountLogin: installation.account.login,
        accountType: installation.account.type,
        repositorySelection: installation.repository_selection,
        suspendedAt: installation.suspended_at ? new Date(installation.suspended_at) : null,
      })));
      if (installations.length >= pageResult.data.total_count) return installations;
      if (pageResult.data.installations.length === 0) throw new GitHubOAuthClientError('provider');
    }
    throw new GitHubOAuthClientError('provider');
  }
}

export const githubAuthorizationClient = new GitHubOAuthClient();
