import { createHash, randomBytes } from 'node:crypto';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { UserAuthTokenPurpose, type PrismaClient } from '../../generated/prisma/client';
import { normalizeEmail } from '../users/email';

export const ARGON2ID_OPTIONS = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
export const DUMMY_PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$i3zLH7Ka10Wn9/I2ysaOvA$rT7ZQCaSw4sSP0tIp57pxLWxAUOfiGesv6RSNzHbp40';
export interface PasswordCrypto {
  hash(password: string, options: typeof ARGON2ID_OPTIONS): Promise<string>;
  verify(encoded: string, password: string): Promise<boolean>;
}
const defaultPasswordCrypto: PasswordCrypto = { hash, verify };
const tokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');
export const passwordPolicy = (password: string) => password.length >= 12 && Buffer.byteLength(password, 'utf8') <= 128;
export const genericAuthResponse = { message: 'If the account is eligible, instructions will be sent.' };

export class AuthService {
  constructor(
    private readonly db: PrismaClient,
    private readonly passwordCrypto: PasswordCrypto = defaultPasswordCrypto,
    private readonly dummyPasswordHash = DUMMY_PASSWORD_HASH,
  ) {}

  async hashPassword(password: string): Promise<string> {
    return this.passwordCrypto.hash(password, ARGON2ID_OPTIONS);
  }

  async registerHashed(emailInput: string, passwordHash: string): Promise<{ email?: string; verificationToken?: string }> {
    const email = normalizeEmail(emailInput);
    const now = new Date();
    try {
      const token = await this.db.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { email, passwordHash } });
        // Create the raw token only after the unique email insert succeeds.
        const verificationToken = randomBytes(32).toString('base64url');
        await tx.userAuthToken.create({
          data: {
            userId: user.id,
            purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION,
            tokenDigest: tokenDigest(verificationToken),
            expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
          },
        });
        return verificationToken;
      });
      return { email, verificationToken: token };
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') return {};
      throw error;
    }
  }

  private async issueToken(userId: string, purpose: UserAuthTokenPurpose, token: string, lifetimeMs: number) {
    const now = new Date();
    await this.db.$transaction(async (tx) => {
      await tx.userAuthToken.updateMany({ where: { userId, purpose, consumedAt: null }, data: { consumedAt: now } });
      await tx.userAuthToken.create({ data: { userId, purpose, tokenDigest: tokenDigest(token), expiresAt: new Date(now.getTime() + lifetimeMs) } });
    });
  }

  async resendVerification(emailInput: string): Promise<{ email?: string; token?: string }> {
    let email: string;
    try { email = normalizeEmail(emailInput); } catch { return {}; }
    const user = await this.db.user.findUnique({ where: { email } });
    if (!user || user.emailVerifiedAt) return {};
    const token = randomBytes(32).toString('base64url');
    await this.issueToken(user.id, UserAuthTokenPurpose.EMAIL_VERIFICATION, token, 24 * 60 * 60 * 1000);
    return { email, token };
  }

  async verifyEmail(token: string): Promise<boolean> {
    const digest = tokenDigest(token);
    return this.db.$transaction(async (tx) => {
      const now = new Date();
      const consumed = await tx.userAuthToken.updateMany({ where: { tokenDigest: digest, purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
      if (consumed.count !== 1) return false;
      const record = await tx.userAuthToken.findUnique({ where: { tokenDigest: digest } });
      if (!record) return false;
      await tx.user.update({ where: { id: record.userId }, data: { emailVerifiedAt: now } });
      return true;
    });
  }

  async login(emailInput: string, password: string) {
    let email: string;
    try { email = normalizeEmail(emailInput); } catch { return null; }
    const user = await this.db.user.findUnique({ where: { email } });
    if (!user?.passwordHash || !user.emailVerifiedAt) {
      try { await this.passwordCrypto.verify(this.dummyPasswordHash, password); } catch { /* Keep the generic login result. */ }
      return null;
    }
    try {
      if (!await this.passwordCrypto.verify(user.passwordHash, password)) return null;
    } catch { return null; }
    return { id: user.id, email: user.email, name: user.name, sessionVersion: user.sessionVersion };
  }

  async forgotPassword(emailInput: string): Promise<{ email?: string; token?: string }> {
    let email: string;
    try { email = normalizeEmail(emailInput); } catch { return {}; }
    const user = await this.db.user.findUnique({ where: { email } });
    if (!user?.passwordHash) return {};
    const token = randomBytes(32).toString('base64url');
    await this.issueToken(user.id, UserAuthTokenPurpose.PASSWORD_RESET, token, 30 * 60 * 1000);
    return { email, token };
  }

  async resetPassword(token: string, password: string): Promise<boolean> {
    const digest = tokenDigest(token);
    const passwordHash = await this.hashPassword(password);
    return this.db.$transaction(async (tx) => {
      const now = new Date();
      const consumed = await tx.userAuthToken.updateMany({ where: { tokenDigest: digest, purpose: UserAuthTokenPurpose.PASSWORD_RESET, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
      if (consumed.count !== 1) return false;
      const record = await tx.userAuthToken.findUnique({ where: { tokenDigest: digest } });
      if (!record) return false;
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash, sessionVersion: { increment: 1 } } });
      await tx.userAuthToken.updateMany({ where: { userId: record.userId, purpose: UserAuthTokenPurpose.PASSWORD_RESET, consumedAt: null }, data: { consumedAt: now } });
      return true;
    });
  }
}
