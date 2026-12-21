import { isSafeRepositoryPath, type ReviewableFile } from './pull-request-diff';
import type { ReviewOutput } from './review-contract';

export interface FindingRejectionCounts {
  wrongLineNumber: number;
  evidenceMismatch: number;
  otherValidationFailure: number;
}

export type FindingContractRejectionReason = keyof FindingRejectionCounts;

export interface FindingValidationItem {
  inputIndex: number;
  accepted: boolean;
  rejectionReason?: FindingContractRejectionReason;
  lineNumberMatchesAddedLine: boolean;
  evidenceMatchesReferencedLine: boolean;
  evidenceExactlyMatchesReferencedLine: boolean;
  evidenceMatchesAnyAddedLine: boolean;
  acceptedEvidence?: string;
}

export interface FindingValidationResult {
  findings: ReviewOutput['findings'];
  invalidFindingsCount: number;
  rejectionCounts: FindingRejectionCounts;
  items: FindingValidationItem[];
}

const emptyRejectionCounts = (): FindingRejectionCounts => ({
  wrongLineNumber: 0,
  evidenceMismatch: 0,
  otherValidationFailure: 0,
});

function normalizedSourceLine(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

function evidenceLines(evidence: string): string[] {
  const lines = evidence.replace(/\r\n?/g, '\n').split('\n').flatMap((line) => {
    const raw = normalizedSourceLine(line);
    const withoutDiffMarker = normalizedSourceLine(line.startsWith('+') ? line.slice(1) : line);
    return [raw, withoutDiffMarker].filter(Boolean);
  });
  return [...new Set(lines)];
}

function isExactSingleEvidenceLine(evidence: string, sourceLine: string): boolean {
  const lines = evidence.replace(/\r\n?/g, '\n').split('\n').map((line) => normalizedSourceLine(line)).filter(Boolean);
  if (lines.length !== 1) return false;
  const [line] = lines;
  return line === normalizedSourceLine(sourceLine)
    || (line?.startsWith('+') === true && normalizedSourceLine(line.slice(1)) === normalizedSourceLine(sourceLine));
}

function matchingAddedLine(evidence: string, sourceLine: string): string | undefined {
  const normalizedSource = normalizedSourceLine(sourceLine);
  if (!normalizedSource) return undefined;
  return evidenceLines(evidence).some((line) => line === normalizedSource) ? sourceLine.replace(/[ \t]+$/, '') : undefined;
}

export function validateReviewFindings(
  generated: ReviewOutput['findings'],
  files: ReviewableFile[],
  options: { includeAnyAddedLineAttribution?: boolean } = {},
): FindingValidationResult {
  const byModelPath = new Map<string, ReviewableFile>();
  const ambiguousModelPaths = new Set<string>();
  for (const file of files) {
    if (ambiguousModelPaths.has(file.modelPath)) continue;
    if (byModelPath.has(file.modelPath)) {
      byModelPath.delete(file.modelPath);
      ambiguousModelPaths.add(file.modelPath);
      continue;
    }
    byModelPath.set(file.modelPath, file);
  }

  const rejectionCounts = emptyRejectionCounts();
  const seen = new Set<string>();
  const findings: ReviewOutput['findings'] = [];
  const items: FindingValidationItem[] = [];
  const reject = (inputIndex: number, reason: FindingContractRejectionReason, extras: Partial<FindingValidationItem> = {}) => {
    rejectionCounts[reason] += 1;
    items.push({ inputIndex, accepted: false, rejectionReason: reason, lineNumberMatchesAddedLine: false, evidenceMatchesReferencedLine: false, evidenceExactlyMatchesReferencedLine: false, evidenceMatchesAnyAddedLine: false, ...extras });
  };
  generated.forEach((finding, inputIndex) => {
    if (ambiguousModelPaths.has(finding.filePath)) {
      reject(inputIndex, 'otherValidationFailure');
      return;
    }
    const file = byModelPath.get(finding.filePath);
    if (!file || !isSafeRepositoryPath(file.path)) {
      reject(inputIndex, 'otherValidationFailure');
      return;
    }
    const sourceLine = file.addedLines.includes(finding.lineNumber) ? file.addedLineText.get(finding.lineNumber) : undefined;
    const evidenceMatchesAnyAddedLine = options.includeAnyAddedLineAttribution === true && file.addedLines.some((lineNumber) => {
      const line = file.addedLineText.get(lineNumber);
      return Boolean(line && matchingAddedLine(finding.evidence, line));
    });
    const exactEvidence = sourceLine ? matchingAddedLine(finding.evidence, sourceLine) : undefined;
    if (!sourceLine) {
      reject(inputIndex, 'wrongLineNumber', { evidenceMatchesAnyAddedLine });
      return;
    }
    if (!exactEvidence) {
      reject(inputIndex, 'evidenceMismatch', { lineNumberMatchesAddedLine: true, evidenceMatchesAnyAddedLine });
      return;
    }
    const key = `${file.path}\u0000${finding.lineNumber}\u0000${finding.severity}\u0000${finding.title.toLowerCase()}`;
    if (seen.has(key)) {
      reject(inputIndex, 'otherValidationFailure', { lineNumberMatchesAddedLine: true, evidenceMatchesReferencedLine: true, evidenceExactlyMatchesReferencedLine: isExactSingleEvidenceLine(finding.evidence, sourceLine), evidenceMatchesAnyAddedLine: true });
      return;
    }
    seen.add(key);
    findings.push({ ...finding, filePath: file.displayPath, evidence: exactEvidence });
    items.push({ inputIndex, accepted: true, lineNumberMatchesAddedLine: true, evidenceMatchesReferencedLine: true, evidenceExactlyMatchesReferencedLine: isExactSingleEvidenceLine(finding.evidence, sourceLine), evidenceMatchesAnyAddedLine: true, acceptedEvidence: exactEvidence });
  });

  const invalidFindingsCount = generated.length - findings.length;
  return { findings, invalidFindingsCount, rejectionCounts, items };
}

export function createFindingRejectionCounts(): FindingRejectionCounts { return emptyRejectionCounts(); }
