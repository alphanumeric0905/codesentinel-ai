import { describe, expect, it } from 'vitest';
import { prepareDiff } from '../src/modules/reviews/pull-request-diff';
import { REVIEW_LEASE_MARGIN_MS, REVIEW_LEASE_MS, REVIEW_OPERATION_BUDGET_MS, validateReviewFindings } from '../src/modules/reviews/github-review.routes';

const finding = (overrides: Record<string, unknown> = {}) => ({ severity: 'medium' as const, category: 'bug' as const,
  title: 'Possible defect', description: 'AI analysis', recommendation: 'Review this', filePath: 'src/a.ts',
  lineNumber: 2, evidence: 'const value = input;', confidence: 'medium' as const, ...overrides });

describe('review finding evidence validation', () => {
  it('uses a finite review lease longer than the bounded synchronous operation', () => {
    expect(REVIEW_OPERATION_BUDGET_MS).toBe(990_000);
    expect(REVIEW_LEASE_MARGIN_MS).toBe(210_000);
    expect(REVIEW_LEASE_MS).toBeGreaterThan(REVIEW_OPERATION_BUDGET_MS);
    expect(REVIEW_LEASE_MS - REVIEW_OPERATION_BUDGET_MS).toBe(REVIEW_LEASE_MARGIN_MS);
    expect(REVIEW_LEASE_MS).toBeLessThan(30 * 60_000);
  });
  const files = () => prepareDiff([
    { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n unchanged\n+const value = input;' },
    { filename: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+const other = true;' },
    { filename: 'safe/ghp_123456789012345678901234567890.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+const key = ghp_123456789012345678901234567890;' },
  ]).files;

  it('accepts literal evidence with normalized whitespace and maps aliases to original paths', () => {
    const list = files();
    const accepted = validateReviewFindings([finding({ evidence: 'const   value =\n input;' }), finding({
      filePath: 'file_001', lineNumber: 1, evidence: 'const key = [REDACTED_SECRET];', title: 'Secret safely redacted',
    })], list);
    expect(accepted.findings).toHaveLength(2);
    expect(accepted.findings[1]!.filePath).toBe('safe/[REDACTED_SECRET].ts');
    expect(accepted.invalidFindingsCount).toBe(0);
  });

  it('drops wrong files, unchanged lines, wrong numbers, empty and mismatched evidence', () => {
    const result = validateReviewFindings([
      finding({ evidence: 'not on the line' }),
      finding({ lineNumber: 1, evidence: 'unchanged' }),
      finding({ filePath: 'src/b.ts', evidence: 'const value = input;' }),
      finding({ lineNumber: 99 }),
      finding({ evidence: '  ' }),
    ], files());
    expect(result.findings).toEqual([]);
    expect(result.invalidFindingsCount).toBe(5);
  });

  it('rejects traversal and malformed paths without filesystem resolution', () => {
    const invalidFiles = prepareDiff([{ filename: '../secrets.ts', status: 'modified', additions: 1, deletions: 0, changes: 1,
      patch: '@@ -0,0 +1 @@\n+const value = input;' }]).files;
    const result = validateReviewFindings([finding()], invalidFiles);
    expect(result.findings).toEqual([]);
    expect(result.invalidFindingsCount).toBe(1);
  });

  it('retains only valid findings among mixed results', () => {
    const result = validateReviewFindings([finding(), finding({ evidence: 'invented evidence', title: 'Invalid' })], files());
    expect(result.findings).toHaveLength(1);
    expect(result.invalidFindingsCount).toBe(1);
  });

  it('keeps colliding-looking source names distinct from deterministic sensitive-file aliases', () => {
    const prepared = prepareDiff([
      { filename: 'ghp_123456789012345678901234567890.ts', status: 'modified', additions: 1, deletions: 0, changes: 1,
        patch: '@@ -0,0 +1 @@\n+const sensitive = ghp_123456789012345678901234567890;' },
      { filename: 'file_001', status: 'modified', additions: 1, deletions: 0, changes: 1,
        patch: '@@ -0,0 +1 @@\n+const ordinary = true;' },
      { filename: 'AKIA1234567890123456.ts', status: 'modified', additions: 1, deletions: 0, changes: 1,
        patch: '@@ -0,0 +1 @@\n+const secondSensitive = AKIA1234567890123456;' },
    ]).files;
    expect(prepared.map(({ modelPath }) => modelPath)).toEqual(['file_002', 'file_001', 'file_003']);
    const result = validateReviewFindings([
      finding({ filePath: 'file_002', lineNumber: 1, evidence: 'const sensitive = [REDACTED_SECRET];', title: 'First secret' }),
      finding({ filePath: 'file_001', lineNumber: 1, evidence: 'const ordinary = true;', title: 'Ordinary file' }),
      finding({ filePath: 'file_003', lineNumber: 1, evidence: 'const secondSensitive = [REDACTED_SECRET];', title: 'Second secret' }),
    ], prepared);
    expect(result.findings.map(({ filePath }) => filePath)).toEqual([
      '[REDACTED_SECRET].ts', 'file_001', '[REDACTED_SECRET].ts',
    ]);
    expect(result.invalidFindingsCount).toBe(0);
  });

  it('rejects unknown and ambiguous model paths instead of overwriting their mapping', () => {
    const prepared = prepareDiff([{ filename: 'src/only.ts', status: 'modified', additions: 1, deletions: 0, changes: 1,
      patch: '@@ -0,0 +1 @@\n+const value = input;' }]).files;
    const unknown = validateReviewFindings([finding({ filePath: 'file_999' })], prepared);
    expect(unknown.findings).toEqual([]);
    const ambiguous = validateReviewFindings([finding({ filePath: 'duplicate' })], [
      { ...prepared[0]!, modelPath: 'duplicate' }, { ...prepared[0]!, modelPath: 'duplicate', path: 'src/other.ts', displayPath: 'src/other.ts' },
    ]);
    expect(ambiguous.findings).toEqual([]);
    expect(ambiguous.invalidFindingsCount).toBe(1);
  });
});
