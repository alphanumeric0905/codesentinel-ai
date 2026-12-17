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
});
