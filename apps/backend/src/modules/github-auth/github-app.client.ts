import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { githubIdBigInt, parseGitHubId } from './github-id';

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2026-03-10';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGES = 100;

function encodeBase64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export interface GitHubAppConfiguration {
  appId: string;
  privateKey: string;
}

export interface InstallationAccessToken {
  token: string;
  expiresAt: Date;
}

export interface InstallationRepository {
  id: string;
  ownerLogin: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  htmlUrl: string;
  defaultBranch: string | null;
  archived: boolean;
}

const identifierSchema = z.union([
  z.number().int().positive().refine(Number.isSafeInteger).transform(String),
  z.string().regex(/^[1-9]\d{0,18}$/),
]).refine((value) => parseGitHubId(value) !== undefined);

const repositorySchema = z.object({
  id: identifierSchema,
  name: z.string().min(1).max(255),
  full_name: z.string().min(1).max(511),
  owner: z.object({ login: z.string().min(1).max(255) }).passthrough(),
  private: z.boolean(),
  html_url: z.string().url().refine((value) => {
    try { return new URL(value).origin === 'https://github.com'; } catch { return false; }
  }),
  default_branch: z.string().max(255).nullable().optional(),
  archived: z.boolean(),
}).passthrough();
const repositoryPageSchema = z.object({ total_count: z.number().int().nonnegative(), repositories: z.array(repositorySchema) });
const accessTokenSchema = z.object({ token: z.string().min(1), expires_at: z.string().datetime({ offset: true }) }).passthrough();
const appInstallationSchema = z.object({
  id: identifierSchema,
  app_id: identifierSchema,
  account: z.object({ id: identifierSchema, login: z.string().min(1).max(255), type: z.enum(['User', 'Organization']) }).passthrough(),
  repository_selection: z.enum(['all', 'selected']),
  suspended_at: z.string().datetime({ offset: true }).nullable().optional(),
}).passthrough();

export type GitHubAppClientFailure = 'rate_limited' | 'timeout' | 'unauthorized' | 'unavailable' | 'suspended' | 'provider' | 'invalid_id';

export class GitHubAppClientError extends Error {
  constructor(readonly kind: GitHubAppClientFailure) {
    super('GitHub App request failed');
    this.name = 'GitHubAppClientError';
  }
}

function rateLimited(response: Response): boolean {
  return response.status === 429
    || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
}

function mapRequestError(error: unknown): GitHubAppClientError {
  if (error instanceof GitHubAppClientError) return error;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return new GitHubAppClientError('timeout');
  return new GitHubAppClientError('provider');
}

function decodePem(privateKey: string): string {
  return privateKey.replace(/\\n/g, '\n');
}

export function createGitHubAppJwt(configuration: GitHubAppConfiguration, now = Math.floor(Date.now() / 1000)): string {
  let key: KeyObject;
  try {
    // The env schema validates the PEM on startup; parsing again keeps injected configs safe.
    key = createPrivateKey(decodePem(configuration.privateKey));
  } catch {
    throw new GitHubAppClientError('provider');
  }
  if (key.asymmetricKeyType !== 'rsa' || parseGitHubId(configuration.appId) === undefined) {
    throw new GitHubAppClientError('provider');
  }
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({ iat: now - 60, exp: now + 8 * 60, iss: configuration.appId }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  return `${signingInput}.${signer.sign(key).toString('base64url')}`;
}

export class GitHubAppClient {
  constructor(
    private readonly configuration: GitHubAppConfiguration,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  async createInstallationAccessToken(installationId: string): Promise<InstallationAccessToken> {
    let installationBigInt: bigint;
    try { installationBigInt = githubIdBigInt(installationId); } catch { throw new GitHubAppClientError('invalid_id'); }
    const jwt = createGitHubAppJwt(this.configuration, Math.floor(this.clock() / 1000));
    let response: Response;
    try {
      response = await this.fetchImpl(`${GITHUB_API}/app/installations/${installationBigInt.toString()}/access_tokens`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'Content-Type': 'application/json',
          'User-Agent': 'CodeSentinel',
        },
        body: '{}',
      });
    } catch (error: unknown) { throw mapRequestError(error); }
    if (rateLimited(response)) throw new GitHubAppClientError('rate_limited');
    if (response.status === 401) throw new GitHubAppClientError('unauthorized');
    if (response.status === 404) throw new GitHubAppClientError('unavailable');
    if (!response.ok) throw new GitHubAppClientError('provider');
    let payload: unknown;
    try { payload = await response.json() as unknown; } catch { throw new GitHubAppClientError('provider'); }
    const token = accessTokenSchema.safeParse(payload);
    const expiresAt = token.success ? new Date(token.data.expires_at) : undefined;
    if (!token.success || !expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= this.clock()) {
      throw new GitHubAppClientError('provider');
    }
    return { token: token.data.token, expiresAt };
  }

  async getInstallation(installationId: string) {
    let numericId: bigint;
    try { numericId = githubIdBigInt(installationId); } catch { throw new GitHubAppClientError('invalid_id'); }
    const jwt = createGitHubAppJwt(this.configuration, Math.floor(this.clock() / 1000));
    let response: Response;
    try {
      response = await this.fetchImpl(`${GITHUB_API}/app/installations/${numericId.toString()}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'User-Agent': 'CodeSentinel',
        },
      });
    } catch (error: unknown) { throw mapRequestError(error); }
    if (rateLimited(response)) throw new GitHubAppClientError('rate_limited');
    if (response.status === 401) throw new GitHubAppClientError('unauthorized');
    if (response.status === 404) throw new GitHubAppClientError('unavailable');
    if (!response.ok) throw new GitHubAppClientError('provider');
    let payload: unknown;
    try { payload = await response.json() as unknown; } catch { throw new GitHubAppClientError('provider'); }
    const result = appInstallationSchema.safeParse(payload);
    if (!result.success || result.data.id !== installationId || result.data.app_id !== this.configuration.appId) {
      throw new GitHubAppClientError('unavailable');
    }
    if (result.data.suspended_at) throw new GitHubAppClientError('suspended');
    return result.data;
  }

  async listInstallationRepositories(installationToken: string): Promise<InstallationRepository[]> {
    const result: InstallationRepository[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(`${GITHUB_API}/installation/repositories?per_page=100&page=${page}`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Authorization: `Bearer ${installationToken}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            'User-Agent': 'CodeSentinel',
          },
        });
      } catch (error: unknown) { throw mapRequestError(error); }
      if (rateLimited(response)) throw new GitHubAppClientError('rate_limited');
      if (response.status === 401) throw new GitHubAppClientError('unauthorized');
      if (response.status === 404) throw new GitHubAppClientError('unavailable');
      if (!response.ok) throw new GitHubAppClientError('provider');
      let payload: unknown;
      try { payload = await response.json() as unknown; } catch { throw new GitHubAppClientError('provider'); }
      const repositories = repositoryPageSchema.safeParse(payload);
      if (!repositories.success) throw new GitHubAppClientError('provider');
      result.push(...repositories.data.repositories.map((repo) => ({
        id: repo.id,
        ownerLogin: repo.owner.login,
        name: repo.name,
        fullName: repo.full_name,
        isPrivate: repo.private,
        htmlUrl: repo.html_url,
        defaultBranch: repo.default_branch ?? null,
        archived: repo.archived,
      })));
      if (result.length >= repositories.data.total_count) return result;
      if (repositories.data.repositories.length === 0) throw new GitHubAppClientError('provider');
    }
    throw new GitHubAppClientError('provider');
  }
}
