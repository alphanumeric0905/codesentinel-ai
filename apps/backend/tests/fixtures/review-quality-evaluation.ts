import { reviewOutputSchema } from '../../src/modules/reviews/review-contract';
import { validateReviewFindings, type FindingRejectionCounts } from '../../src/modules/reviews/review-finding-validation';
import type { PreparedDiff } from '../../src/modules/reviews/pull-request-diff';
import type { ReviewQualityCase } from './review-quality-benchmark';

type RawFindingDiagnostic = { severity: string | null; category: string | null; title: string | null; lineNumber: number | null; evidence: string | null };

export interface ReviewQualityEvaluation {
  schemaValid: boolean;
  schemaValidationFailureCount: number;
  schemaInvalidCategoryCount: number;
  rawModelFindingCount: number;
  acceptedFindingCount: number;
  rejectedFindingCount: number;
  contractRejectionCounts: FindingRejectionCounts;
  expectedCategoryMatchCount: number;
  expectedCategoryMismatchCount: number;
  expectedSeverityMatchCount: number;
  expectedSeverityMismatchCount: number;
  sourceAttributionAccuracy: {
    evaluatedCount: number;
    lineNumberPointsToAddedLineCount: number;
    lineNumberPointsToEvidenceLineCount: number;
    evidenceExactlyMatchesReferencedSourceLineCount: number;
    evidenceMatchesAnyAddedSourceLineCount: number;
  };
  passed: boolean;
  rawModelFindings: RawFindingDiagnostic[];
}

const validCategories = new Set(['security', 'bug', 'reliability', 'performance', 'maintainability']);
const emptyContractCounts = (): FindingRejectionCounts => ({ wrongLineNumber: 0, evidenceMismatch: 0, otherValidationFailure: 0 });

function parseContent(content: string | undefined): unknown {
  if (!content || Buffer.byteLength(content, 'utf8') > 128 * 1024) return undefined;
  try { return JSON.parse(content) as unknown; } catch { return undefined; }
}

function rawFindingsFrom(value: unknown): unknown[] {
  if (!value || typeof value !== 'object' || !('findings' in value)) return [];
  const findings = (value as { findings?: unknown }).findings;
  return Array.isArray(findings) ? findings : [];
}

function sanitizedRawFinding(value: unknown): RawFindingDiagnostic {
  if (!value || typeof value !== 'object') return { severity: null, category: null, title: null, lineNumber: null, evidence: null };
  const finding = value as Record<string, unknown>;
  const boundedString = (key: string, maxLength: number): string | null => typeof finding[key] === 'string' ? (finding[key] as string).slice(0, maxLength) : null;
  return {
    severity: boundedString('severity', 32),
    category: boundedString('category', 64),
    title: boundedString('title', 255),
    lineNumber: typeof finding.lineNumber === 'number' && Number.isInteger(finding.lineNumber) ? finding.lineNumber : null,
    evidence: boundedString('evidence', 2_000),
  };
}

export function evaluateReviewQualityContent(content: string | undefined, testCase: ReviewQualityCase, prepared: PreparedDiff): ReviewQualityEvaluation {
  const decoded = parseContent(content);
  const raw = rawFindingsFrom(decoded);
  const rawModelFindings = raw.map(sanitizedRawFinding);
  const schema = decoded === undefined ? undefined : reviewOutputSchema.safeParse(decoded);
  const schemaValid = schema?.success ?? false;
  const schemaValidationFailureCount = schemaValid ? 0 : 1;
  const schemaInvalidCategoryCount = raw.filter((value) => {
    if (!value || typeof value !== 'object') return false;
    const finding = value as Record<string, unknown>;
    if (!Object.hasOwn(finding, 'category')) return false;
    const category = finding.category;
    return typeof category !== 'string' || !validCategories.has(category);
  }).length;

  const contractRejectionCounts = emptyContractCounts();
  const attribution = { evaluatedCount: 0, lineNumberPointsToAddedLineCount: 0, lineNumberPointsToEvidenceLineCount: 0, evidenceExactlyMatchesReferencedSourceLineCount: 0, evidenceMatchesAnyAddedSourceLineCount: 0 };
  let acceptedFindingCount = 0;
  let expectedCategoryMatchCount = 0;
  let expectedCategoryMismatchCount = 0;
  let expectedSeverityMatchCount = 0;
  let expectedSeverityMismatchCount = 0;

  if (schema?.success) {
    const validation = validateReviewFindings(schema.data.findings, prepared.files, { includeAnyAddedLineAttribution: true });
    acceptedFindingCount = validation.findings.length;
    Object.assign(contractRejectionCounts, validation.rejectionCounts);
    for (const item of validation.items) {
      attribution.evaluatedCount += 1;
      if (item.lineNumberMatchesAddedLine) attribution.lineNumberPointsToAddedLineCount += 1;
      if (item.evidenceMatchesReferencedLine) attribution.lineNumberPointsToEvidenceLineCount += 1;
      if (item.evidenceExactlyMatchesReferencedLine) attribution.evidenceExactlyMatchesReferencedSourceLineCount += 1;
      if (item.evidenceMatchesAnyAddedLine) attribution.evidenceMatchesAnyAddedSourceLineCount += 1;
    }
    if (testCase.expected === 'defect') {
      for (const finding of schema.data.findings) {
        if (finding.category === 'bug') expectedCategoryMatchCount += 1;
        else expectedCategoryMismatchCount += 1;
        if (finding.severity === testCase.expectedSeverity) expectedSeverityMatchCount += 1;
        else expectedSeverityMismatchCount += 1;
      }
    }
  } else if (raw.length > 0) {
    for (const value of raw) {
      if (!value || typeof value !== 'object') continue;
      const finding = value as Record<string, unknown>;
      if (testCase.expected === 'defect') {
        if (finding.category === 'bug') expectedCategoryMatchCount += 1;
        else expectedCategoryMismatchCount += 1;
        if (finding.severity === testCase.expectedSeverity) expectedSeverityMatchCount += 1;
        else expectedSeverityMismatchCount += 1;
      }
    }
  }

  const rejectedFindingCount = Math.max(0, raw.length - acceptedFindingCount);
  const passed = testCase.expected === 'clean'
    ? raw.length === 0 && schemaValid
    : acceptedFindingCount > 0
      && rejectedFindingCount === 0
      && expectedCategoryMismatchCount === 0
      && expectedSeverityMismatchCount === 0
      && attribution.lineNumberPointsToEvidenceLineCount === raw.length
      && attribution.evidenceExactlyMatchesReferencedSourceLineCount === raw.length;

  return {
    schemaValid,
    schemaValidationFailureCount,
    schemaInvalidCategoryCount,
    rawModelFindingCount: raw.length,
    acceptedFindingCount,
    rejectedFindingCount,
    contractRejectionCounts,
    expectedCategoryMatchCount,
    expectedCategoryMismatchCount,
    expectedSeverityMatchCount,
    expectedSeverityMismatchCount,
    sourceAttributionAccuracy: attribution,
    passed,
    rawModelFindings,
  };
}
