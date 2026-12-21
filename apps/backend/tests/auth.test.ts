import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { isSessionExpired, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from '../src/modules/auth/session';
import { ARGON2ID_OPTIONS, AuthService, DUMMY_PASSWORD_HASH, passwordPolicy, type PasswordCrypto } from '../src/modules/auth/auth.service';
import { normalizeEmail } from '../src/modules/users/email';
import type { PrismaClient } from '../src/generated/prisma/client';
import { UserAuthTokenPurpose } from '../src/generated/prisma/client';

describe('M3.0 authentication primitives', () => {
  it('enforces password character and UTF-8 byte limits without trimming', () => {
    expect(passwordPolicy('abcdefghijkl')).toBe(true);
    expect(passwordPolicy(' short-password ')).toBe(true);
    expect(passwordPolicy('short')).toBe(false);
    expect(passwordPolicy('😀'.repeat(33))).toBe(false);
  });

  it('hashes and verifies passwords using Argon2id parameters', async () => {
    const password = 'a sufficiently long test password';
    const digest = await hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    expect(digest).not.toContain(password);
    expect(await verify(digest, password)).toBe(true);
    expect(await verify(digest, `${password}!`)).toBe(false);
  }, 15_000);

  it('reuses the established normalized ASCII email policy', () => {
    expect(normalizeEmail('  PERSON+review@example.test  ')).toBe('person+review@example.test');
    expect(() => normalizeEmail('person@exämple.test')).toThrow();
  });

  it('sets recommended session idle and absolute lifetimes', () => {
    expect(SESSION_IDLE_MS).toBe(30 * 60 * 1000);
    expect(SESSION_ABSOLUTE_MS).toBe(12 * 60 * 60 * 1000);
    expect(isSessionExpired({ createdAt: 1_000 }, 1_000 + SESSION_ABSOLUTE_MS)).toBe(true);
    expect(isSessionExpired({ createdAt: 1_000 }, 1_000 + SESSION_ABSOLUTE_MS - 1)).toBe(false);
  });

  it('keeps the existing Argon2id cost parameters', () => {
    expect(ARGON2ID_OPTIONS).toEqual({ algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    expect(DUMMY_PASSWORD_HASH).toContain('$argon2id$v=19$m=19456,t=2,p=1$');
  });

  it.each([
    ['unknown user', null],
    ['unverified user', { passwordHash: 'real-hash', emailVerifiedAt: null }],
  ])('uses the reusable dummy hash for an %s', async (_label, record) => {
    const verifyPassword = vi.fn(async () => false);
    const crypto: PasswordCrypto = { hash, verify: verifyPassword };
    const db = { user: { findUnique: vi.fn().mockResolvedValue(record) } } as unknown as PrismaClient;
    const service = new AuthService(db, crypto, 'injected-dummy-hash');

    expect(await service.login('person@example.test', 'wrong-password')).toBeNull();
    expect(verifyPassword).toHaveBeenCalledExactlyOnceWith('injected-dummy-hash', 'wrong-password');
  });

  it('verifies a verified user against their actual password hash', async () => {
    const verifyPassword = vi.fn(async () => false);
    const crypto: PasswordCrypto = { hash, verify: verifyPassword };
    const db = { user: { findUnique: vi.fn().mockResolvedValue({ id: 'user-1', email: 'person@example.test', name: null, passwordHash: 'real-hash', emailVerifiedAt: new Date(), sessionVersion: 0 }) } } as unknown as PrismaClient;
    const service = new AuthService(db, crypto, 'injected-dummy-hash');

    expect(await service.login('person@example.test', 'wrong-password')).toBeNull();
    expect(verifyPassword).toHaveBeenCalledExactlyOnceWith('real-hash', 'wrong-password');
    expect(verifyPassword).not.toHaveBeenCalledWith('injected-dummy-hash', 'wrong-password');
  });

  it('creates a new account and its verification token digest in one transaction', async () => {
    const createdUser = { id: 'user-created-in-transaction' };
    const tx = {
      user: { create: vi.fn().mockResolvedValue(createdUser) },
      userAuthToken: { create: vi.fn().mockResolvedValue({}) },
    };
    const db = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)) } as unknown as PrismaClient;
    const service = new AuthService(db);

    const result = await service.registerHashed('Person@example.test', 'argon2id-hash-only');
    const tokenWrite = tx.userAuthToken.create.mock.calls[0]![0];

    expect(result.email).toBe('person@example.test');
    expect(result.verificationToken).toBeTruthy();
    expect(tx.user.create).toHaveBeenCalledWith({ data: { email: 'person@example.test', passwordHash: 'argon2id-hash-only' } });
    expect(tokenWrite.data).toMatchObject({
      userId: createdUser.id,
      purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION,
      tokenDigest: createHash('sha256').update(result.verificationToken!).digest('hex'),
    });
    expect(tokenWrite.data).not.toHaveProperty('token');
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it('does not create a second user or verification token when the unique email already exists', async () => {
    const duplicate = Object.assign(new Error('duplicate email'), { code: 'P2002' });
    const tx = {
      user: { create: vi.fn().mockRejectedValue(duplicate), update: vi.fn() },
      userAuthToken: { create: vi.fn() },
    };
    const db = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)) } as unknown as PrismaClient;
    const service = new AuthService(db);

    await expect(service.registerHashed('person@example.test', 'argon2id-hash-only')).resolves.toEqual({});
    expect(tx.user.create).toHaveBeenCalledOnce();
    expect(tx.userAuthToken.create).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('only rotates verification tokens for an existing unverified account', async () => {
    const tx = {
      userAuthToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn().mockResolvedValue({}) },
    };
    const db = {
      user: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'verified-user', emailVerifiedAt: new Date() }).mockResolvedValueOnce({ id: 'pending-user', emailVerifiedAt: null }) },
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
    } as unknown as PrismaClient;
    const service = new AuthService(db);

    await expect(service.resendVerification('unknown@example.test')).resolves.toEqual({});
    await expect(service.resendVerification('verified@example.test')).resolves.toEqual({});
    expect(tx.userAuthToken.updateMany).not.toHaveBeenCalled();
    expect(tx.userAuthToken.create).not.toHaveBeenCalled();

    const result = await service.resendVerification(' PENDING@example.test ');
    expect(result.email).toBe('pending@example.test');
    expect(result.token).toBeTruthy();
    expect(tx.userAuthToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'pending-user', purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION, consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    expect(tx.userAuthToken.create).toHaveBeenCalledOnce();
    expect(tx.userAuthToken.create.mock.calls[0]![0].data).toMatchObject({
      userId: 'pending-user', purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION,
      tokenDigest: createHash('sha256').update(result.token!).digest('hex'), expiresAt: expect.any(Date),
    });
    expect(tx.userAuthToken.create.mock.calls[0]![0].data).not.toHaveProperty('token');
  });

  it('rejects expired verification tokens and consumes a valid token only once', async () => {
    const tx = {
      userAuthToken: {
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue({ userId: 'pending-user' }),
      },
      user: { update: vi.fn().mockResolvedValue({}) },
    };
    const db = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)) } as unknown as PrismaClient;
    const service = new AuthService(db);

    await expect(service.verifyEmail('expired-or-unknown-token')).resolves.toBe(false);
    await expect(service.verifyEmail('valid-verification-token')).resolves.toBe(true);
    await expect(service.verifyEmail('valid-verification-token')).resolves.toBe(false);
    expect(tx.userAuthToken.updateMany).toHaveBeenCalledTimes(3);
    const consumeWhere = tx.userAuthToken.updateMany.mock.calls[0]![0].where;
    expect(consumeWhere).toMatchObject({
      purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION, consumedAt: null, expiresAt: { gt: expect.any(Date) },
    });
    expect(tx.user.update).toHaveBeenCalledOnce();
  });

  it('invalidates the previous verification token and allows the resent token to verify once', async () => {
    const oldToken = 'previous-verification-token';
    const oldDigest = createHash('sha256').update(oldToken).digest('hex');
    const rows: Array<{ userId: string; purpose: UserAuthTokenPurpose; tokenDigest: string; expiresAt: Date; consumedAt: Date | null }> = [
      { userId: 'pending-user', purpose: UserAuthTokenPurpose.EMAIL_VERIFICATION, tokenDigest: oldDigest, expiresAt: new Date(Date.now() + 60_000), consumedAt: null },
    ];
    const tx = {
      userAuthToken: {
        updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: { consumedAt: Date } }) => {
          const matches = rows.filter((row) => {
            if (where.userId && row.userId !== where.userId) return false;
            if (where.tokenDigest && row.tokenDigest !== where.tokenDigest) return false;
            if (where.purpose && row.purpose !== where.purpose) return false;
            if (where.consumedAt === null && row.consumedAt !== null) return false;
            const expiry = where.expiresAt as { gt?: Date } | undefined;
            if (expiry?.gt && row.expiresAt <= expiry.gt) return false;
            return true;
          });
          for (const row of matches) row.consumedAt = data.consumedAt;
          return { count: matches.length };
        }),
        create: vi.fn(async ({ data }: { data: { userId: string; purpose: UserAuthTokenPurpose; tokenDigest: string; expiresAt: Date } }) => {
          rows.push({ ...data, consumedAt: null });
          return data;
        }),
        findUnique: vi.fn(async ({ where }: { where: { tokenDigest: string } }) => rows.find((row) => row.tokenDigest === where.tokenDigest) ?? null),
      },
      user: { update: vi.fn().mockResolvedValue({}) },
    };
    const db = {
      user: { findUnique: vi.fn().mockResolvedValue({ id: 'pending-user', emailVerifiedAt: null }) },
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
    } as unknown as PrismaClient;
    const service = new AuthService(db);

    const resent = await service.resendVerification('pending@example.test');
    expect(resent.token).toBeTruthy();
    expect(rows.find((row) => row.tokenDigest === oldDigest)?.consumedAt).toBeInstanceOf(Date);
    await expect(service.verifyEmail(oldToken)).resolves.toBe(false);
    await expect(service.verifyEmail(resent.token!)).resolves.toBe(true);
    await expect(service.verifyEmail(resent.token!)).resolves.toBe(false);
    expect(tx.user.update).toHaveBeenCalledOnce();
  });
});
