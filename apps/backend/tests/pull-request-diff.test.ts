import { describe, expect, it } from 'vitest';
import { addedLineNumbers, prepareDiff, redactSecrets, validateUnifiedDiff } from '../src/modules/reviews/pull-request-diff';

const file = (filename: string, patch: string, status = 'modified') => ({ filename, status, additions: 1, deletions: 0, changes: 1, patch });

describe('pull request diff preparation', () => {
  it('maps only added lines on the new side across multiple hunks and file statuses', () => {
    const patch = '@@ -2,2 +2,3 @@\n context\n+added one\n-removed\n+added two\n@@ -8 +9,2 @@\n-old\n+new\n+another';
    expect(validateUnifiedDiff(patch)).toBe(true);
    expect(addedLineNumbers(patch)).toEqual([3, 4, 9, 10]);
    expect(addedLineNumbers('@@ -1 +0,0 @@\n-deleted')).toEqual([]);
    expect(addedLineNumbers('@@ -0,0 +1 @@\n+renamed addition')).toEqual([1]);
    expect(addedLineNumbers('@@ -1 +1,2 @@\n old\n+++added prefix')).toEqual([2]);
  });

  it('rejects malformed hunk counts and accepts the missing-newline marker', () => {
    expect(validateUnifiedDiff('@@ -1,2 +1,2 @@\n+only-one')).toBe(false);
    expect(validateUnifiedDiff('@@ -0,0 +1 @@\n+changed\n\\ No newline at end of file')).toBe(true);
  });

  it.each(['\n', '\r\n'])('redacts multiline keys without changing %j newline structure or added-line mapping', (newline) => {
    const patch = [
      '@@ -1,1 +1,6 @@',
      ' -----BEGIN PRIVATE KEY-----',
      '+MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      '+MIIEvgIBADANBgkqhkiG9w0BAQEFAASC',
      '+-----END PRIVATE KEY-----',
      '+const after = true;',
      '+const last = false;',
    ].join(newline);
    const result = prepareDiff([file('src/key.ts', patch)]);
    expect(result.redactionsCount).toBe(1);
    expect(result.files[0]!.patch.match(/\r?\n/g)).toHaveLength(patch.match(/\r?\n/g)!.length);
    expect(addedLineNumbers(result.files[0]!.patch)).toEqual(addedLineNumbers(patch));
    expect(result.files[0]!.addedLineText.get(5)).toBe('const after = true;');
    expect(result.files[0]!.patch).not.toContain('MIIEvQIB');
  });

  it('counts filename redactions, uses a stable model alias, and preserves original identity', () => {
    const prepared = prepareDiff([file('ghp_123456789012345678901234567890.ts', '@@ -0,0 +1 @@\n+const safe = true;')]);
    expect(prepared.redactionsCount).toBe(1);
    expect(prepared.files[0]).toMatchObject({ path: 'ghp_123456789012345678901234567890.ts', modelPath: 'file_001', displayPath: '[REDACTED_SECRET].ts' });
  });

  it('allocates deterministic aliases around all original alias-like filenames', () => {
    const prepared = prepareDiff([
      file('ghp_123456789012345678901234567890.ts', '@@ -0,0 +1 @@\n+const first = true;'),
      file('file_001', '@@ -0,0 +1 @@\n+const ordinaryOne = true;'),
      file('file_002', '@@ -0,0 +1 @@\n+const ordinaryTwo = true;'),
      file('AKIA1234567890123456.ts', '@@ -0,0 +1 @@\n+const second = true;'),
    ]);
    expect(prepared.files.map(({ modelPath }) => modelPath)).toEqual(['file_003', 'file_001', 'file_002', 'file_004']);
    expect(new Set(prepared.files.map(({ modelPath }) => modelPath)).size).toBe(4);
    expect(prepared.files.map(({ path }) => path)).toEqual([
      'ghp_123456789012345678901234567890.ts', 'file_001', 'file_002', 'AKIA1234567890123456.ts',
    ]);
  });

  it('counts one overlapping credential once after its token pattern is redacted', () => {
    const prepared = prepareDiff([file('src/config.ts', '@@ -0,0 +1 @@\n+api_key=ghp_123456789012345678901234567890')]);
    expect(prepared.redactionsCount).toBe(1);
  });

  it('detects common GitHub, AWS, Google, Slack, JWT and assignment secrets', () => {
    const result = redactSecrets('ghp_123456789012345678901234567890 AKIA1234567890123456 AIza123456789012345678901234567890123 xoxb-123456789012-abcdefgh eyJabcdefghijk.eyJabcdefghijk.signature123 api_key=abcdefghijk');
    expect(result).not.toMatch(/ghp_|AKIA|AIza|xoxb-|eyJabcdefghijk|abcdefghijk/);
    expect(result.match(/\[REDACTED_SECRET\]/g)).toHaveLength(6);
  });

  it('skips patchless files and caps submitted files while recording partial coverage', () => {
    const files = Array.from({ length: 52 }, (_, index) => file(`file-${index}.ts`, index === 0 ? '' : '@@ -0,0 +1 @@\n+const safe = true;'));
    const prepared = prepareDiff(files);
    expect(prepared.files).toHaveLength(50);
    expect(prepared.filesSkipped).toBe(2);
  });
});
