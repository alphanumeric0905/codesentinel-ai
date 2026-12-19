import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { redis } from '../../lib/redis';

const STATE_PREFIX = 'codesentinel:github:oauth:state:';
export const GITHUB_OAUTH_STATE_TTL_SECONDS = 10 * 60;

const oauthStateRecordSchema = z.object({
  userId: z.string().uuid(),
  sessionId: z.string().min(1).max(256),
  codeVerifier: z.string().min(43).max(128),
  purpose: z.enum(['account-link', 'installation-setup', 'installation-authorization']),
  installationId: z.string().regex(/^[1-9]\d{0,18}$/).optional(),
});

const consumeStateScript = `
local value = redis.call('GET', KEYS[1])
if not value then return '' end
local ok, record = pcall(cjson.decode, value)
if not ok then
  redis.call('DEL', KEYS[1])
  return 'INVALID'
end
if record.userId ~= ARGV[1] or record.sessionId ~= ARGV[2] or record.purpose ~= ARGV[3] then
  return 'MISMATCH'
end
redis.call('DEL', KEYS[1])
return value
`;

export interface OAuthStateRedis {
  set(key: string, value: string, expiryMode: 'EX', seconds: number, condition: 'NX'): Promise<'OK' | null>;
  eval(script: string, numberOfKeys: number, key: string, userId: string, sessionId: string, purpose: string): Promise<unknown>;
}

export type GitHubOAuthStatePurpose = 'account-link' | 'installation-setup' | 'installation-authorization';

export interface GitHubOAuthState {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
}

export interface GitHubOAuthStateRecord {
  userId: string;
  sessionId: string;
  codeVerifier: string;
  purpose: GitHubOAuthStatePurpose;
  installationId?: string | undefined;
}

export class OAuthStateError extends Error {
  constructor(readonly reason: 'missing' | 'mismatch' | 'invalid' | 'storage') {
    super('GitHub authorization state could not be validated');
    this.name = 'OAuthStateError';
  }
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export class GitHubOAuthStateStore {
  constructor(private readonly client: OAuthStateRedis = redis) {}

  async create(userId: string, sessionId: string): Promise<GitHubOAuthState> {
    return this.createForPurpose(userId, sessionId, 'account-link');
  }

  async createInstallationSetup(userId: string, sessionId: string): Promise<GitHubOAuthState> {
    return this.createForPurpose(userId, sessionId, 'installation-setup');
  }

  async createInstallationAuthorization(userId: string, sessionId: string, installationId: string): Promise<GitHubOAuthState> {
    return this.createForPurpose(userId, sessionId, 'installation-authorization', installationId);
  }

  private async createForPurpose(
    userId: string,
    sessionId: string,
    purpose: GitHubOAuthStatePurpose,
    installationId?: string,
  ): Promise<GitHubOAuthState> {
    const { codeVerifier, codeChallenge } = createPkcePair();
    const record = JSON.stringify({ userId, sessionId, codeVerifier, purpose, ...(installationId ? { installationId } : {}) });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = randomBytes(32).toString('base64url');
      try {
        const stored = await this.client.set(
          `${STATE_PREFIX}${state}`,
          record,
          'EX',
          GITHUB_OAUTH_STATE_TTL_SECONDS,
          'NX',
        );
        if (stored === 'OK') return { state, codeVerifier, codeChallenge };
      } catch {
        throw new OAuthStateError('storage');
      }
    }
    throw new OAuthStateError('storage');
  }

  async consume(state: string, userId: string, sessionId: string): Promise<string> {
    const record = await this.consumeRecord(state, userId, sessionId, 'account-link');
    return record.codeVerifier;
  }

  async consumeInstallationSetup(state: string, userId: string, sessionId: string): Promise<GitHubOAuthStateRecord> {
    return this.consumeRecord(state, userId, sessionId, 'installation-setup');
  }

  async consumeInstallationAuthorization(state: string, userId: string, sessionId: string): Promise<GitHubOAuthStateRecord> {
    return this.consumeRecord(state, userId, sessionId, 'installation-authorization');
  }

  private async consumeRecord(
    state: string,
    userId: string,
    sessionId: string,
    purpose: GitHubOAuthStatePurpose,
  ): Promise<GitHubOAuthStateRecord> {
    let result: unknown;
    try {
      result = await this.client.eval(consumeStateScript, 1, `${STATE_PREFIX}${state}`, userId, sessionId, purpose);
    } catch {
      throw new OAuthStateError('storage');
    }
    if (result === '') throw new OAuthStateError('missing');
    if (result === 'MISMATCH') throw new OAuthStateError('mismatch');
    if (result === 'INVALID' || typeof result !== 'string') throw new OAuthStateError('invalid');
    let parsed: unknown;
    try {
      parsed = JSON.parse(result);
    } catch {
      throw new OAuthStateError('invalid');
    }
    const record = oauthStateRecordSchema.safeParse(parsed);
    if (!record.success) throw new OAuthStateError('invalid');
    if (record.data.purpose !== purpose) throw new OAuthStateError('mismatch');
    if (purpose === 'installation-authorization' && !record.data.installationId) throw new OAuthStateError('invalid');
    return record.data;
  }
}

export const githubOAuthStateStore = new GitHubOAuthStateStore();
