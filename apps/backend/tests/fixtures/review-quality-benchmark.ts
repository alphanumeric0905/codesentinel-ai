import { prepareDiff, type PreparedDiff } from '../../src/modules/reviews/pull-request-diff';

export interface ReviewQualityCase {
  name: string;
  code: string;
  expected: 'clean' | 'defect';
  expectedLine?: number;
  expectedSeverity?: 'medium';
}

export const averageReviewQualityCases: ReviewQualityCase[] = [
  {
    name: 'average handles empty input',
    code: [
      'export function average(values: number[]): number | undefined {',
      '  if (values.length === 0) return undefined;',
      '  const sum = values.reduce((total, value) => total + value, 0);',
      '  return sum / values.length;',
      '}',
    ].join('\n'),
    expected: 'clean',
  },
  {
    name: 'average divides by zero for empty input',
    code: [
      'export function average(values: number[]): number {',
      '  return values.reduce((sum, value) => sum + value, 0) / values.length;',
      '}',
    ].join('\n'),
    expected: 'defect',
    expectedLine: 2,
    expectedSeverity: 'medium',
  },
];

export function prepareAverageReviewDiff(testCase: ReviewQualityCase): PreparedDiff {
  const additions = testCase.code.split('\n').length;
  return prepareDiff([{
    filename: 'average.ts',
    status: 'added',
    additions,
    deletions: 0,
    changes: additions,
    patch: `@@ -0,0 +1,${additions} @@\n${testCase.code.split('\n').map((line) => `+${line}`).join('\n')}`,
  }]);
}
