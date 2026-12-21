import { describe, expect, it } from 'vitest';
import { systemInstruction } from '../src/modules/reviews/review-contract';
import { averageReviewQualityCases, prepareAverageReviewDiff } from './fixtures/review-quality-benchmark';

describe('average review-quality benchmark fixture', () => {
  it('contains a clean empty-input implementation and expects no findings', () => {
    const clean = averageReviewQualityCases.find((testCase) => testCase.expected === 'clean');
    expect(clean).toBeDefined();
    expect(clean?.code).toContain('if (values.length === 0) return undefined;');
    expect(prepareAverageReviewDiff(clean!).files[0]?.addedLines).toEqual([1, 2, 3, 4, 5]);
  });

  it('identifies the defective division line and expected medium bug finding', () => {
    const defective = averageReviewQualityCases.find((testCase) => testCase.expected === 'defect');
    expect(defective).toBeDefined();
    const prepared = prepareAverageReviewDiff(defective!);
    expect(defective?.expectedSeverity).toBe('medium');
    expect(defective?.expectedLine).toBe(2);
    expect(prepared.files[0]?.addedLineText.get(2)).toContain('/ values.length');
    expect(defective?.code).not.toContain('values.length === 0');
  });

  it('asks the reviewer to inspect relevant edge cases without requiring a finding', () => {
    expect(systemInstruction).toContain('empty collections');
    expect(systemInstruction).toContain('zero denominators');
    expect(systemInstruction).toContain('only when the supplied diff provides sufficient evidence');
  });

  it('requires one clean added source line and defines each severity level', () => {
    expect(systemInstruction).toContain('exactly one added source line');
    expect(systemInstruction).toContain('without a Git diff prefix or adjacent context lines');
    expect(systemInstruction).toContain('The lineNumber must equal the newFileLineNumber for that same source line');
    expect(systemInstruction).toContain('Do not use an adjacent line number');
    expect(systemInstruction).toContain('copied verbatim from one sourceText in addedSourceLines');
    expect(systemInstruction).toContain('lineNumber must equal the newFileLineNumber');
    expect(systemInstruction).toContain('never hunk-relative or display-relative numbers');
    expect(systemInstruction).toContain('no explanatory comment, annotation, or adjacent context appended');
    expect(systemInstruction).toContain('Use category bug for runtime correctness and logic defects');
    expect(systemInstruction).toContain('Use category security only when the shown diff demonstrates a genuine security vulnerability');
    expect(systemInstruction).toContain('A bounded defect affecting a less common valid input generally warrants medium severity');
    expect(systemInstruction).toContain('Do not describe JavaScript NaN or Infinity results as thrown exceptions');
    expect(systemInstruction).toContain('critical for catastrophic impact');
    expect(systemInstruction).toContain('high for severe security, correctness, or availability impact on a common path');
    expect(systemInstruction).toContain('medium for a concrete, meaningful defect with bounded impact or a less common valid input');
    expect(systemInstruction).toContain('low for localized issues with limited impact');
  });
});
