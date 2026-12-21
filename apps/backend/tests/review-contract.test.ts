import { describe, expect, it } from 'vitest';
import { buildReviewInput } from '../src/modules/reviews/review-contract';
import { prepareDiff } from '../src/modules/reviews/pull-request-diff';

describe('review input source-line attribution', () => {
  it('provides added source text with exact new-file line numbers across unified-diff hunks', () => {
    const prepared = prepareDiff([{
      filename: 'average.ts', status: 'modified', additions: 3, deletions: 0, changes: 3,
      patch: [
        '@@ -10,1 +10,2 @@',
        ' previous();',
        '+return sum / values.length;',
        '@@ -20,1 +21,3 @@',
        ' before();',
        '+}',
        '+export {};',
      ].join('\n'),
    }]);
    const file = prepared.files[0]!;
    const input = JSON.parse(buildReviewInput({ title: 'Synthetic line mapping', baseBranch: 'main', headBranch: 'topic', files: prepared.files })) as {
      untrustedReviewData: { changedFiles: Array<{ addedSourceLines: Array<{ newFileLineNumber: number; sourceText: string }> }> };
    };
    expect(file.addedLines).toEqual([11, 22, 23]);
    expect(input.untrustedReviewData.changedFiles[0]?.addedSourceLines).toEqual([
      { newFileLineNumber: 11, sourceText: 'return sum / values.length;' },
      { newFileLineNumber: 22, sourceText: '}' },
      { newFileLineNumber: 23, sourceText: 'export {};' },
    ]);
    expect([...file.addedLineText.entries()]).toEqual([[11, 'return sum / values.length;'], [22, '}'], [23, 'export {};']]);
  });
});
