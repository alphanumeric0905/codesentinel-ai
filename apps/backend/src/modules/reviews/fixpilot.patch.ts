import type { FixOutput } from './fixpilot.contract';

export type ValidatedFixPatch = { patch: string; updatedSource: string };

export class UnsafeFixPatchError extends Error {
  constructor() { super('AI fix could not be validated against the reviewed source'); this.name = 'UnsafeFixPatchError'; }
}

function applyGeneratedPatch(source: string, filePath: string, patch: string): string {
  const patchLines = patch.split('\n');
  if (patchLines[0] !== `--- a/${filePath}` || patchLines[1] !== `+++ b/${filePath}`) throw new UnsafeFixPatchError();
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(patchLines[2] ?? '');
  if (!match) throw new UnsafeFixPatchError();
  const oldStart = Number(match[1]); const oldCount = Number(match[2]);
  const newStart = Number(match[3]); const newCount = Number(match[4]);
  const hunkLines = patchLines.slice(3).filter((line, index, all) => !(index === all.length - 1 && line === ''));
  const oldLines: string[] = []; const newLines: string[] = [];
  for (const line of hunkLines) {
    if (line.startsWith(' ') || line.startsWith('-')) oldLines.push(line.slice(1));
    if (line.startsWith(' ') || line.startsWith('+')) newLines.push(line.slice(1));
    if (![' ', '+', '-'].includes(line[0] ?? '')) throw new UnsafeFixPatchError();
  }
  if (oldLines.length !== oldCount || newLines.length !== newCount) throw new UnsafeFixPatchError();
  if (newCount === 0 ? newStart !== Math.max(0, oldStart - 1) : newStart !== oldStart) throw new UnsafeFixPatchError();
  const sourceLines = source.slice(0, -1).split('\n');
  if (sourceLines.slice(oldStart - 1, oldStart - 1 + oldCount).join('\n') !== oldLines.join('\n')) throw new UnsafeFixPatchError();
  const applied = [...sourceLines.slice(0, oldStart - 1), ...newLines, ...sourceLines.slice(oldStart - 1 + oldCount)];
  return `${applied.join('\n')}\n`;
}

/** Build a one-file unified patch only from a unique, exact source replacement. */
export function createValidatedFixPatch(source: string, filePath: string, lineNumber: number, evidence: string, output: FixOutput): ValidatedFixPatch | undefined {
  if (!output.safe) return undefined;
  if (!source.endsWith('\n')) throw new UnsafeFixPatchError();
  if (!output.originalSnippet || output.originalSnippet.endsWith('\n') || output.replacementSnippet.endsWith('\n')
    || output.originalSnippet.includes('\0') || output.replacementSnippet.includes('\0')) throw new UnsafeFixPatchError();
  if (output.originalSnippet.includes('\r') || output.replacementSnippet.includes('\r')) throw new UnsafeFixPatchError();
  const first = source.indexOf(output.originalSnippet);
  if (first < 0 || source.indexOf(output.originalSnippet, first + 1) >= 0) throw new UnsafeFixPatchError();
  const end = first + output.originalSnippet.length;
  if ((first > 0 && source[first - 1] !== '\n') || (end < source.length && source[end] !== '\n')) throw new UnsafeFixPatchError();

  const lines = source.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const startLine = source.slice(0, first).split('\n').length;
  const oldLines = output.originalSnippet.split('\n');
  const newLines = output.replacementSnippet.length ? output.replacementSnippet.split('\n') : [];
  const citedLine = lines[lineNumber - 1];
  if (!citedLine || !evidence || citedLine.trim() !== evidence.trim()) throw new UnsafeFixPatchError();
  const evidenceLineOffset = oldLines.findIndex((line) => line.trim() === evidence.trim());
  if (evidenceLineOffset < 0 || startLine + evidenceLineOffset !== lineNumber) throw new UnsafeFixPatchError();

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
  if (lines.slice(contextStart, contextEnd).join('\n') !== expectedOld.join('\n')) throw new UnsafeFixPatchError();
  const updatedSource = `${source.slice(0, first)}${output.replacementSnippet}${source.slice(end)}`;
  if (source.replace(output.originalSnippet, output.replacementSnippet) !== updatedSource || applyGeneratedPatch(source, filePath, patch) !== updatedSource) throw new UnsafeFixPatchError();
  return { patch, updatedSource };
}
