import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/prisma/client';
import { normalizeEmail } from '../src/modules/users/email';
import { UserRepository } from '../src/modules/users/user.repository';
import { disallowedEmailWhitespace, emailBoundaryCases, invalidAsciiEmails, supportedAsciiEmails } from './email-policy-fixtures';

describe('user email identity', () => {
  it('normalizes email for both writes and lookup', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'user-id' });
    const findUnique = vi.fn().mockResolvedValue({ id: 'user-id' });
    const repository = new UserRepository({ user: { create, findUnique } } as unknown as PrismaClient);

    await repository.create({ email: ' USER@Example.com ' });
    await repository.findByEmail('User@Example.com');

    expect(create).toHaveBeenCalledWith({ data: { email: 'user@example.com' } });
    expect(findUnique).toHaveBeenCalledWith({ where: { email: 'user@example.com' } });
  });

  it('trims only surrounding ASCII spaces and rejects other whitespace', () => {
    expect(normalizeEmail('  USER@Example.com  ')).toBe('user@example.com');

    for (const whitespace of disallowedEmailWhitespace) {
      expect(() => normalizeEmail(`${whitespace}user@example.com`)).toThrow();
      expect(() => normalizeEmail(`user@example.com${whitespace}`)).toThrow();
    }
  });

  it('rejects the Kelvin sign before lowercase conversion while preserving ASCII case normalization', () => {
    expect(() => normalizeEmail('Kelvin@example.com')).toThrow('Email must contain ASCII characters only');
    expect(normalizeEmail('KELVIN@example.com')).toBe('kelvin@example.com');
  });

  it.each(supportedAsciiEmails)('accepts supported ASCII email %s', (email) => {
    expect(normalizeEmail(email)).toBe(email.toLowerCase());
  });

  it('accepts the exact local-part, total-address, and domain-label limits', () => {
    expect(emailBoundaryCases.maxLocalPart.slice(0, emailBoundaryCases.maxLocalPart.indexOf('@'))).toHaveLength(64);
    expect(emailBoundaryCases.maxAddressLength).toHaveLength(254);
    expect(emailBoundaryCases.maxAddressLength.slice(0, emailBoundaryCases.maxAddressLength.indexOf('@'))).toHaveLength(64);
    const domain = emailBoundaryCases.maxDomainLabel.slice(emailBoundaryCases.maxDomainLabel.indexOf('@') + 1);
    expect(domain.split('.')[0] ?? '').toHaveLength(63);

    for (const email of Object.values(emailBoundaryCases)) {
      expect(normalizeEmail(email)).toBe(email.toLowerCase());
    }
  });

  it.each(invalidAsciiEmails)('rejects %s', (_description, email) => {
    expect(() => normalizeEmail(email)).toThrow();
  });
});
