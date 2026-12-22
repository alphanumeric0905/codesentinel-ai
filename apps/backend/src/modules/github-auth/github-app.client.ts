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

export interface GitHubPullRequest {
  number: number; title: string; url: string; state: 'open' | 'closed'; draft: boolean; author: string;
  headSha: string; headBranch: string; baseSha: string; baseBranch: string; changedFiles?: number;
}
export interface GitHubPullRequestFile {
  filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string;
}
export interface GitHubFileAtCommit { content: string; size: number }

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
const pullRequestSchema = z.object({
  number: z.number().int().positive(), title: z.string().max(512), html_url: z.string().url(), state: z.enum(['open', 'closed']),
  draft: z.boolean().optional().default(false), user: z.object({ login: z.string().max(255) }).passthrough(),
  head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/i), ref: z.string().max(255) }).passthrough(),
  base: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/i), ref: z.string().max(255) }).passthrough(),
  changed_files: z.number().int().nonnegative().optional(),
}).passthrough();
const pullRequestPageSchema = z.array(pullRequestSchema);
const pullRequestFilesPageSchema = z.array(z.object({
  filename: z.string().min(1).max(1024), status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
  additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative(), changes: z.number().int().nonnegative(), patch: z.string().optional(),
}).passthrough());
const repositoryContentSchema = z.object({ path: z.string().min(1).max(1024), type: z.literal('file'), encoding: z.literal('base64'), size: z.number().int().nonnegative(), content: z.string() }).passthrough();

export type GitHubAppClientFailure = 'rate_limited' | 'timeout' | 'unauthorized' | 'unavailable' | 'suspended' | 'provider' | 'invalid_id' | 'diff_too_large' | 'file_too_large' | 'binary_file';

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

  async createInstallationAccessToken(installationId: string, overallSignal?: AbortSignal): Promise<InstallationAccessToken> {
    let installationBigInt: bigint;
    try { installationBigInt = githubIdBigInt(installationId); } catch { throw new GitHubAppClientError('invalid_id'); }
    const jwt = createGitHubAppJwt(this.configuration, Math.floor(this.clock() / 1000));
    let response: Response;
    try {
      response = await this.fetchImpl(`${GITHUB_API}/app/installations/${installationBigInt.toString()}/access_tokens`, {
        method: 'POST',
        redirect: 'error',
        signal: this.requestSignal(overallSignal),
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

  async getInstallation(installationId: string, overallSignal?: AbortSignal) {
    let numericId: bigint;
    try { numericId = githubIdBigInt(installationId); } catch { throw new GitHubAppClientError('invalid_id'); }
    const jwt = createGitHubAppJwt(this.configuration, Math.floor(this.clock() / 1000));
    let response: Response;
    try {
      response = await this.fetchImpl(`${GITHUB_API}/app/installations/${numericId.toString()}`, {
        method: 'GET',
        redirect: 'error',
        signal: this.requestSignal(overallSignal),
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

  async getInstallationRepositoryById(installationToken: string, repositoryId: string, overallSignal?: AbortSignal): Promise<InstallationRepository> {
    let numericId: bigint;
    try { numericId = githubIdBigInt(repositoryId); } catch { throw new GitHubAppClientError('invalid_id'); }
    const response = await this.providerRequest(`${GITHUB_API}/repositories/${numericId.toString()}`, installationToken, overallSignal);
    const parsed = repositorySchema.safeParse(await this.readJson(response));
    if (!parsed.success || parsed.data.id !== repositoryId) throw new GitHubAppClientError('provider');
    const repo = parsed.data;
    return { id: repo.id, ownerLogin: repo.owner.login, name: repo.name, fullName: repo.full_name, isPrivate: repo.private,
      htmlUrl: repo.html_url, defaultBranch: repo.default_branch ?? null, archived: repo.archived };
  }

  async listPullRequests(installationToken: string, owner: string, repository: string, state: 'open' | 'closed' | 'all', page: number, perPage: number, overallSignal?: AbortSignal): Promise<GitHubPullRequest[]> {
    const response = await this.providerRequest(`${GITHUB_API}/repos/${this.repositoryPath(owner, repository)}/pulls?state=${state}&per_page=${perPage}&page=${page}`, installationToken, overallSignal);
    const parsed = pullRequestPageSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new GitHubAppClientError('provider');
    return parsed.data.map((item) => ({ number: item.number, title: item.title, url: item.html_url, state: item.state, draft: item.draft,
      author: item.user.login, headSha: item.head.sha, headBranch: item.head.ref, baseSha: item.base.sha, baseBranch: item.base.ref,
      ...(item.changed_files === undefined ? {} : { changedFiles: item.changed_files }) }));
  }

  async getPullRequest(installationToken: string, owner: string, repository: string, number: number, overallSignal?: AbortSignal): Promise<GitHubPullRequest> {
    const response = await this.providerRequest(`${GITHUB_API}/repos/${this.repositoryPath(owner, repository)}/pulls/${number}`, installationToken, overallSignal);
    const parsed = pullRequestSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new GitHubAppClientError('provider');
    const item = parsed.data;
    return { number: item.number, title: item.title, url: item.html_url, state: item.state, draft: item.draft,
      author: item.user.login, headSha: item.head.sha, headBranch: item.head.ref, baseSha: item.base.sha, baseBranch: item.base.ref,
      ...(item.changed_files === undefined ? {} : { changedFiles: item.changed_files }) };
  }

  async getFileAtCommit(installationToken: string, owner: string, repository: string, filePath: string, commitSha: string, overallSignal?: AbortSignal): Promise<GitHubFileAtCommit> {
    if (!/^[0-9a-f]{40}$/i.test(commitSha) || !filePath || filePath.startsWith('/') || filePath.includes('\\')
      || filePath.split('/').some((part) => !part || part === '.' || part === '..') || filePath.includes('\0')) {
      throw new GitHubAppClientError('invalid_id');
    }
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    const response = await this.providerRequest(`${GITHUB_API}/repos/${this.repositoryPath(owner, repository)}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`, installationToken, overallSignal);
    const parsed = repositoryContentSchema.safeParse(await this.readJson(response));
    if (!parsed.success || parsed.data.path !== filePath) throw new GitHubAppClientError('provider');
    if (parsed.data.size > 128 * 1024) throw new GitHubAppClientError('file_too_large');
    const encoded = parsed.data.content.replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new GitHubAppClientError('provider');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > 128 * 1024 || bytes.length !== parsed.data.size) throw new GitHubAppClientError(bytes.length > 128 * 1024 ? 'file_too_large' : 'provider');
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new GitHubAppClientError('binary_file'); }
    if (content.includes('\0')) throw new GitHubAppClientError('binary_file');
    return { content, size: bytes.length };
  }

  async listPullRequestFiles(installationToken: string, owner: string, repository: string, number: number, expectedFiles?: number, overallSignal?: AbortSignal): Promise<GitHubPullRequestFile[]> {
    const result: GitHubPullRequestFile[] = [];
    let totalPatchBytes = 0;
    for (let page = 1; page <= 30; page += 1) {
      const response = await this.providerRequest(`${GITHUB_API}/repos/${this.repositoryPath(owner, repository)}/pulls/${number}/files?per_page=100&page=${page}`, installationToken, overallSignal);
      const parsed = pullRequestFilesPageSchema.safeParse(await this.readJson(response));
      if (!parsed.success) throw new GitHubAppClientError('provider');
      for (const file of parsed.data) {
        if (file.patch !== undefined) {
          const patchBytes = Buffer.byteLength(file.patch, 'utf8');
          if (patchBytes > 64 * 1024) throw new GitHubAppClientError('diff_too_large');
          totalPatchBytes += patchBytes;
          if (totalPatchBytes > 512 * 1024) {
            throw new GitHubAppClientError('diff_too_large');
          }
        }
      }
      result.push(...parsed.data.map((item) => ({
        filename: item.filename, status: item.status, additions: item.additions, deletions: item.deletions, changes: item.changes,
        ...(item.patch === undefined ? {} : { patch: item.patch }),
      })));
      if (parsed.data.length < 100) {
        if (expectedFiles !== undefined && result.length < expectedFiles) throw new GitHubAppClientError('provider');
        return result;
      }
    }
    if (expectedFiles !== undefined && result.length < expectedFiles) throw new GitHubAppClientError('provider');
    return result;
  }

  private repositoryPath(owner: string, repository: string): string {
    if (!/^[A-Za-z0-9_.-]{1,255}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,255}$/.test(repository)) throw new GitHubAppClientError('invalid_id');
    return `${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
  }

  private requestSignal(overallSignal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return overallSignal ? AbortSignal.any([overallSignal, timeout]) : timeout;
  }

  private async providerRequest(url: string, token: string, overallSignal?: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', redirect: 'error', headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': GITHUB_API_VERSION, 'User-Agent': 'CodeSentinel',
      }, signal: this.requestSignal(overallSignal) });
    } catch (error: unknown) { throw mapRequestError(error); }
    if (rateLimited(response)) throw new GitHubAppClientError('rate_limited');
    if (response.status === 401) throw new GitHubAppClientError('unauthorized');
    if (response.status === 404) throw new GitHubAppClientError('unavailable');
    if (!response.ok) throw new GitHubAppClientError('provider');
    return response;
  }

  private async readJson(response: Response): Promise<unknown> {
    try { return await response.json() as unknown; } catch { throw new GitHubAppClientError('provider'); }
  }
}
