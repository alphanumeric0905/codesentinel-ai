import type { FixOutput } from './fixpilot.contract';

export type ValidatedFixPatch = { patch: string; updatedSource: string };
export type FixPatchRejectionReason = 'source_not_patchable' | 'invalid_snippet' | 'snippet_not_unique' | 'snippet_not_on_cited_line' | 'evidence_mismatch' | 'generated_patch_mismatch';

export class UnsafeFixPatchError extends Error {
  constructor(readonly reason: FixPatchRejectionReason) { super('AI fix could not be validated against the reviewed source'); this.name = 'UnsafeFixPatchError'; }
}

function reject(reason: FixPatchRejectionReason): never { throw new UnsafeFixPatchError(reason); }

function applyGeneratedPatch(source: string, filePath: string, patch: string): string {
  const patchLines = patch.split('\n');
  if (patchLines[0] !== `--- a/${filePath}` || patchLines[1] !== `+++ b/${filePath}`) reject('generated_patch_mismatch');
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(patchLines[2] ?? '');
  if (!match) reject('generated_patch_mismatch');
  const oldStart = Number(match[1]); const oldCount = Number(match[2]);
  const newStart = Number(match[3]); const newCount = Number(match[4]);
  const hunkLines = patchLines.slice(3).filter((line, index, all) => !(index === all.length - 1 && line === ''));
  const oldLines: string[] = []; const newLines: string[] = [];
  for (const line of hunkLines) {
    if (line.startsWith(' ') || line.startsWith('-')) oldLines.push(line.slice(1));
    if (line.startsWith(' ') || line.startsWith('+')) newLines.push(line.slice(1));
    if (![' ', '+', '-'].includes(line[0] ?? '')) reject('generated_patch_mismatch');
  }
  if (oldLines.length !== oldCount || newLines.length !== newCount) reject('generated_patch_mismatch');
  if (newCount === 0 ? newStart !== Math.max(0, oldStart - 1) : newStart !== oldStart) reject('generated_patch_mismatch');
  const sourceLines = source.slice(0, -1).split('\n');
  if (sourceLines.slice(oldStart - 1, oldStart - 1 + oldCount).join('\n') !== oldLines.join('\n')) reject('generated_patch_mismatch');
  const applied = [...sourceLines.slice(0, oldStart - 1), ...newLines, ...sourceLines.slice(oldStart - 1 + oldCount)];
  return `${applied.join('\n')}\n`;
}

/** Build a one-file unified patch only from a unique, exact source replacement. */
export function createValidatedFixPatch(source: string, filePath: string, lineNumber: number, evidence: string, output: FixOutput): ValidatedFixPatch | undefined {
  if (!output.safe) return undefined;
  if (!source.endsWith('\n')) reject('source_not_patchable');
  if (!output.originalSnippet || output.originalSnippet.endsWith('\n') || output.replacementSnippet.endsWith('\n')
    || output.originalSnippet.includes('\0') || output.replacementSnippet.includes('\0')) reject('invalid_snippet');
  if (output.originalSnippet.includes('\r') || output.replacementSnippet.includes('\r')) reject('source_not_patchable');
  const first = source.indexOf(output.originalSnippet);
  if (first < 0) reject('invalid_snippet');
  if (source.indexOf(output.originalSnippet, first + 1) >= 0) reject('snippet_not_unique');
  const end = first + output.originalSnippet.length;
  const lines = source.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const citedLine = lines[lineNumber - 1];
  if (!citedLine || !evidence || citedLine.trim() !== evidence.trim()) reject('evidence_mismatch');

  let patchStart = first;
  let patchEnd = end;
  let patchOriginal = output.originalSnippet;
  let patchReplacement = output.replacementSnippet;
  if (!output.originalSnippet.includes('\n')) {
    const lineStart = source.lastIndexOf('\n', first - 1) + 1;
    const lineEnd = source.indexOf('\n', first);
    const occurrenceLine = source.slice(0, first).split('\n').length;
    if (occurrenceLine !== lineNumber || lineEnd < end || output.replacementSnippet.includes('\n')) reject('snippet_not_on_cited_line');
    const relativeStart = first - lineStart;
    patchStart = lineStart;
    patchEnd = lineEnd;
    patchOriginal = citedLine;
    patchReplacement = `${citedLine.slice(0, relativeStart)}${output.replacementSnippet}${citedLine.slice(relativeStart + output.originalSnippet.length)}`;
  } else {
    if ((first > 0 && source[first - 1] !== '\n') || (end < source.length && source[end] !== '\n')) reject('snippet_not_on_cited_line');
    const originalLines = output.originalSnippet.split('\n');
    const startLine = source.slice(0, first).split('\n').length;
    const evidenceLineOffset = originalLines.findIndex((line) => line.trim() === evidence.trim());
    if (evidenceLineOffset < 0 || startLine + evidenceLineOffset !== lineNumber) reject('snippet_not_on_cited_line');
  }

  const startLine = source.slice(0, patchStart).split('\n').length;
  const oldLines = patchOriginal.split('\n');
  const newLines = patchReplacement.length ? patchReplacement.split('\n') : [];
  const contextStart = Math.max(0, startLine - 1 - 3);
  const contextEnd = Math.min(lines.length, startLine - 1 + oldLines.length + 3);
  const before = lines.slice(contextStart, startLine - 1);
  const after = lines.slice(startLine - 1 + oldLines.length, contextEnd);
  const hunkOldCount = before.length + oldLines.length + after.length;
  const hunkNewCount = before.length + newLines.length + after.length;
  const hunkStart = contextStart + 1;
  const hunk = [
    ...before.map((line) => ` ${line}`),
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
    ...after.map((line) => ` ${line}`),
  ];
  const patch = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${hunkStart},${hunkOldCount} +${hunkNewCount === 0 ? Math.max(0, hunkStart - 1) : hunkStart},${hunkNewCount} @@`,
    ...hunk,
  ].join('\n');

  // Independently verify the generated hunk's removed/context sequence against the authoritative file.
  const expectedOld = [...before, ...oldLines, ...after];
  if (lines.slice(contextStart, contextEnd).join('\n') !== expectedOld.join('\n')) reject('generated_patch_mismatch');
  const updatedSource = `${source.slice(0, patchStart)}${patchReplacement}${source.slice(patchEnd)}`;
  if (source.replace(patchOriginal, patchReplacement) !== updatedSource || applyGeneratedPatch(source, filePath, patch) !== updatedSource) reject('generated_patch_mismatch');
  return { patch, updatedSource };
}
