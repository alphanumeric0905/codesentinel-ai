import { describe, expect, it } from 'vitest';
import { reviewFindingInputSchema, reviewInputSchema } from '../src/modules/reviews/review.validation';
import { normalizeEmail } from '../src/modules/users/email';

describe('domain validation', () => {
  it('normalizes email addresses for storage and lookup', () => {
    expect(normalizeEmail('  Example.User@Example.com ')).toBe('example.user@example.com');
  });

  it('requires positive integer pull request numbers', () => {
    expect(reviewInputSchema.safeParse({ pullRequestNumber: 1 }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ pullRequestNumber: 0 }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ pullRequestNumber: 1.5 }).success).toBe(false);
  });

  it('requires positive finding lines with endLine not before startLine', () => {
    expect(reviewFindingInputSchema.safeParse({ startLine: 1, endLine: 1 }).success).toBe(true);
    expect(reviewFindingInputSchema.safeParse({ startLine: 0 }).success).toBe(false);
    expect(reviewFindingInputSchema.safeParse({ startLine: 10, endLine: 9 }).success).toBe(false);
  });
});
