import { describe, expect, it } from 'vitest';
import { averageReviewQualityCases, prepareAverageReviewDiff } from './fixtures/review-quality-benchmark';
import { evaluateReviewQualityContent } from './fixtures/review-quality-evaluation';

const defective = averageReviewQualityCases.find((testCase) => testCase.expected === 'defect')!;
const clean = averageReviewQualityCases.find((testCase) => testCase.expected === 'clean')!;
const baseOutput = {
  summary: 'Synthetic result', overallRisk: 'medium', findings: [{
    severity: 'medium', category: 'bug', title: 'Empty input returns NaN', description: 'Zero denominator on empty input.',
    recommendation: 'Handle empty input.', filePath: 'average.ts', lineNumber: 2,
    evidence: 'return values.reduce((sum, value) => sum + value, 0) / values.length;', confidence: 'high',
  }],
};

describe('synthetic review benchmark accounting', () => {
  it('separates schema validity, contract acceptance, expected labels, and source attribution', () => {
    const evaluation = evaluateReviewQualityContent(JSON.stringify(baseOutput), defective, prepareAverageReviewDiff(defective));
    expect(evaluation).toMatchObject({
      schemaValid: true,
      schemaValidationFailureCount: 0,
      schemaInvalidCategoryCount: 0,
      rawModelFindingCount: 1,
      acceptedFindingCount: 1,
      rejectedFindingCount: 0,
      expectedCategoryMatchCount: 1,
      expectedCategoryMismatchCount: 0,
      expectedSeverityMatchCount: 1,
      expectedSeverityMismatchCount: 0,
      passed: true,
    });
    expect(evaluation.sourceAttributionAccuracy).toEqual({
      evaluatedCount: 1, lineNumberPointsToAddedLineCount: 1, lineNumberPointsToEvidenceLineCount: 1,
      evidenceExactlyMatchesReferencedSourceLineCount: 1, evidenceMatchesAnyAddedSourceLineCount: 1,
    });
  });

  it('retains sanitized raw finding fields and counts diff-prefixed evidence as contract-accepted', () => {
    const output = structuredClone(baseOutput);
    output.findings[0]!.severity = 'high';
    output.findings[0]!.evidence = '+  return values.reduce((sum, value) => sum + value, 0) / values.length;\r\n+}';
    const evaluation = evaluateReviewQualityContent(JSON.stringify(output), defective, prepareAverageReviewDiff(defective));
    expect(evaluation.rawModelFindings).toEqual([{
      severity: 'high', category: 'bug', title: 'Empty input returns NaN', lineNumber: 2,
      evidence: '+  return values.reduce((sum, value) => sum + value, 0) / values.length;\r\n+}',
    }]);
    expect(evaluation).toMatchObject({ rawModelFindingCount: 1, acceptedFindingCount: 1, rejectedFindingCount: 0, passed: false, expectedSeverityMismatchCount: 1 });
    expect(evaluation.contractRejectionCounts).toEqual({ wrongLineNumber: 0, evidenceMismatch: 0, otherValidationFailure: 0 });
  });

  it('reports evidence rejection while keeping category and severity expectation diagnostics separate', () => {
    const output = structuredClone(baseOutput);
    output.findings[0]!.severity = 'critical';
    output.findings[0]!.evidence = '+  return 0;\n+  return 1;';
    const evaluation = evaluateReviewQualityContent(JSON.stringify(output), defective, prepareAverageReviewDiff(defective));
    expect(evaluation).toMatchObject({ rawModelFindingCount: 1, acceptedFindingCount: 0, rejectedFindingCount: 1, expectedCategoryMatchCount: 1, expectedSeverityMatchCount: 0, expectedSeverityMismatchCount: 1 });
    expect(evaluation.contractRejectionCounts.evidenceMismatch).toBe(1);
  });

  it('reports a line number that points to another added line separately from evidence attribution', () => {
    const output = structuredClone(baseOutput);
    output.findings[0]!.lineNumber = 3;
    const evaluation = evaluateReviewQualityContent(JSON.stringify(output), defective, prepareAverageReviewDiff(defective));
    expect(evaluation).toMatchObject({ rawModelFindingCount: 1, acceptedFindingCount: 0, rejectedFindingCount: 1 });
    expect(evaluation.contractRejectionCounts.evidenceMismatch).toBe(1);
    expect(evaluation.sourceAttributionAccuracy).toMatchObject({
      lineNumberPointsToAddedLineCount: 1,
      lineNumberPointsToEvidenceLineCount: 0,
      evidenceExactlyMatchesReferencedSourceLineCount: 0,
      evidenceMatchesAnyAddedSourceLineCount: 1,
    });
  });

  it('reports a security category as schema-valid but benchmark-unexpected for this bug case', () => {
    const output = structuredClone(baseOutput);
    output.findings[0]!.category = 'security';
    const evaluation = evaluateReviewQualityContent(JSON.stringify(output), defective, prepareAverageReviewDiff(defective));
    expect(evaluation.schemaValid).toBe(true);
    expect(evaluation.schemaInvalidCategoryCount).toBe(0);
    expect(evaluation.expectedCategoryMatchCount).toBe(0);
    expect(evaluation.expectedCategoryMismatchCount).toBe(1);
    expect(evaluation.acceptedFindingCount).toBe(1);
  });

  it('reports critical severity as a benchmark mismatch without changing the medium expectation', () => {
    const output = structuredClone(baseOutput);
    output.findings[0]!.severity = 'critical';
    const evaluation = evaluateReviewQualityContent(JSON.stringify(output), defective, prepareAverageReviewDiff(defective));
    expect(defective.expectedSeverity).toBe('medium');
    expect(evaluation.expectedSeverityMatchCount).toBe(0);
    expect(evaluation.expectedSeverityMismatchCount).toBe(1);
    expect(evaluation.acceptedFindingCount).toBe(1);
    expect(evaluation.passed).toBe(false);
  });

  it('distinguishes schema-invalid categories from valid but unexpected categories', () => {
    const invalidCategory = structuredClone(baseOutput);
    invalidCategory.findings[0]!.category = 'mathematical';
    const invalidEvaluation = evaluateReviewQualityContent(JSON.stringify(invalidCategory), defective, prepareAverageReviewDiff(defective));
    expect(invalidEvaluation.schemaValid).toBe(false);
    expect(invalidEvaluation.schemaInvalidCategoryCount).toBe(1);
    expect(invalidEvaluation.expectedCategoryMismatchCount).toBe(1);
    expect(invalidEvaluation.acceptedFindingCount).toBe(0);
    expect(invalidEvaluation.rejectedFindingCount).toBe(1);

    const securityCategory = structuredClone(baseOutput);
    securityCategory.findings[0]!.category = 'security';
    const expectedMismatch = evaluateReviewQualityContent(JSON.stringify(securityCategory), defective, prepareAverageReviewDiff(defective));
    expect(expectedMismatch.schemaValid).toBe(true);
    expect(expectedMismatch.schemaInvalidCategoryCount).toBe(0);
    expect(expectedMismatch.expectedCategoryMismatchCount).toBe(1);
  });

  it('reports response schema failure and clean-case zero findings distinctly', () => {
    const missingField = structuredClone(baseOutput) as { summary: string; overallRisk: string; findings: Array<Record<string, unknown>> };
    delete missingField.findings[0]!.recommendation;
    const schemaEvaluation = evaluateReviewQualityContent(JSON.stringify(missingField), defective, prepareAverageReviewDiff(defective));
    expect(schemaEvaluation).toMatchObject({ schemaValid: false, schemaValidationFailureCount: 1, rawModelFindingCount: 1, acceptedFindingCount: 0, rejectedFindingCount: 1 });

    const cleanEvaluation = evaluateReviewQualityContent(JSON.stringify({ ...baseOutput, findings: [] }), clean, prepareAverageReviewDiff(clean));
    expect(cleanEvaluation).toMatchObject({ schemaValid: true, rawModelFindingCount: 0, acceptedFindingCount: 0, rejectedFindingCount: 0, passed: true });
  });
});
