import type { GitHubPullRequestFile } from '../github-auth/github-app.client';

export const MAX_REVIEW_FILES = 50;
export const MAX_TOTAL_PATCH_BYTES = 512 * 1024;
export const MAX_PATCH_BYTES = 64 * 1024;

export interface ReviewableFile {
  /** Original provider path, retained in memory for validation and mapping. */
  path: string;
  /** Safe stable model identifier; never used as an authorization key. */
  modelPath: string;
  /** Provider filename after best-effort redaction, for persisted/displayed output. */
  displayPath: string;
  patch: string;
  addedLines: number[];
  addedLineText: Map<number, string>;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
}
export interface PreparedDiff { files: ReviewableFile[]; filesSkipped: number; redactionsCount: number; totalBytes: number }

export class OversizedDiffError extends Error { constructor() { super('Pull request diff exceeds review limits'); } }

function aliasCollisionKey(path: string): string { return path.normalize('NFC').toLowerCase(); }

function makeAliasAllocator(providerFiles: GitHubPullRequestFile[]) {
  // Reserve every original name up front, including patchless/omitted files.
  const reservedNames = new Set(providerFiles.map((file) => aliasCollisionKey(file.filename)));
  const generatedNames = new Set<string>();
  let sequence = 1;
  return () => {
    while (true) {
      const candidate = `file_${String(sequence).padStart(3, '0')}`;
      sequence += 1;
      const key = aliasCollisionKey(candidate);
      if (reservedNames.has(key) || generatedNames.has(key)) continue;
      generatedNames.add(key);
      return candidate;
    }
  };
}

export function addedLineText(patch: string): Map<number, string> {
  const lines = new Map<number, string>();
  let newLine = 0;
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { newLine = Number(hunk[1]); inHunk = true; continue; }
    if (!inHunk) continue;
    // validateUnifiedDiff treats empty split rows as separators (often the
    // trailing row from a newline), not as source context. Only an explicit
    // unified-diff context marker advances the new-file line number.
    if (line === '') continue;
    if (line.startsWith('+')) { if (newLine > 0) lines.set(newLine, line.slice(1)); newLine += 1; continue; }
    if (line.startsWith('-') || line.startsWith('\\')) continue;
    if (line.startsWith(' ') && newLine > 0) newLine += 1;
  }
  return lines;
}

export function addedLineNumbers(patch: string): number[] { return [...addedLineText(patch).keys()]; }

export interface NewFileHunkRange { newStart: number; newCount: number }

/** Return only new-side hunk coordinates; never include patch/source text. */
export function newFileHunkRanges(patch: string): NewFileHunkRange[] {
  const ranges: NewFileHunkRange[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) ranges.push({ newStart: Number(hunk[1]), newCount: Number(hunk[2] ?? 1) });
  }
  return ranges;
}

export function validateUnifiedDiff(patch: string): boolean {
  let hunk: { oldExpected: number; newExpected: number; oldSeen: number; newSeen: number } | undefined;
  const finish = () => !hunk || (hunk.oldExpected === hunk.oldSeen && hunk.newExpected === hunk.newSeen);
  for (const line of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      if (!finish()) return false;
      hunk = { oldExpected: Number(header[2] ?? 1), newExpected: Number(header[4] ?? 1), oldSeen: 0, newSeen: 0 };
      continue;
    }
    if (/^\\ No newline at end of file/.test(line) || !hunk || line === '') continue;
    if (line.startsWith('+')) hunk.newSeen += 1;
    else if (line.startsWith('-')) hunk.oldSeen += 1;
    else if (line.startsWith(' ')) { hunk.oldSeen += 1; hunk.newSeen += 1; }
    else return false;
    if (hunk.oldSeen > hunk.oldExpected || hunk.newSeen > hunk.newExpected) return false;
  }
  return finish() && Boolean(hunk);
}

const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?(?!\[REDACTED_SECRET\])[^\s"',;]{8,}["']?/gi,
];

function linePreservingReplacement(match: string): string {
  const parts = match.split(/(\r\n|\n)/);
  let markerWritten = false;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] === '\n' || parts[index] === '\r\n') continue;
    const line = parts[index];
    if (!line) continue;
    // Keep unified-diff line markers on every original line so added/context
    // classification and both LF and CRLF line numbering remain unchanged.
    const marker = index > 0 && /^[+\\ -]/.test(line) ? line[0] : '';
    parts[index] = markerWritten ? `${marker}[REDACTED_SECRET]` : `${marker}[REDACTED_SECRET]`;
    markerWritten = true;
  }
  return parts.join('');
}

export function redactSecretsDetailed(value: string): { value: string; count: number } {
  let output = value;
  let count = 0;
  for (const sourcePattern of secretPatterns) {
    const pattern = new RegExp(sourcePattern.source, sourcePattern.flags);
    output = output.replace(pattern, (match) => {
      count += 1;
      return /\r?\n/.test(match) ? linePreservingReplacement(match) : '[REDACTED_SECRET]';
    });
  }
  return { value: output, count };
}

export function redactSecrets(value: string): string { return redactSecretsDetailed(value).value; }

export function isSafeRepositoryPath(path: string): boolean {
  const hasControl = [...path].some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127);
  return path.length > 0 && path.length <= 1024 && !hasControl && !path.includes('\\')
    && !path.startsWith('/') && !path.startsWith('~') && !/^[A-Za-z]:/.test(path)
    && path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

export function prepareDiff(providerFiles: GitHubPullRequestFile[]): PreparedDiff {
  const files: ReviewableFile[] = [];
  const allocateAlias = makeAliasAllocator(providerFiles);
  let filesSkipped = 0;
  let redactionsCount = 0;
  let totalBytes = 0;
  for (const file of providerFiles) {
    if (!file.patch) { filesSkipped += 1; continue; }
    if (!validateUnifiedDiff(file.patch)) throw new Error('GitHub returned a malformed unified diff');
    const bytes = Buffer.byteLength(file.patch, 'utf8');
    if (bytes > MAX_PATCH_BYTES || totalBytes + bytes > MAX_TOTAL_PATCH_BYTES) throw new OversizedDiffError();
    if (files.length >= MAX_REVIEW_FILES) { filesSkipped += 1; continue; }
    totalBytes += bytes;
    const safePatch = redactSecretsDetailed(file.patch);
    const safePath = redactSecretsDetailed(file.filename);
    redactionsCount += safePatch.count + safePath.count;
    const modelPath = safePath.count ? allocateAlias() : file.filename;
    const originalLines = addedLineNumbers(file.patch);
    const redactedLines = addedLineNumbers(safePatch.value);
    if (originalLines.length !== redactedLines.length || originalLines.some((line, index) => line !== redactedLines[index])) {
      throw new Error('Secret redaction changed unified diff line mapping');
    }
    files.push({ path: file.filename, modelPath, displayPath: safePath.value, patch: safePatch.value, addedLines: originalLines,
      addedLineText: addedLineText(safePatch.value), status: file.status, additions: file.additions, deletions: file.deletions, changes: file.changes });
  }
  return { files, filesSkipped, redactionsCount, totalBytes };
}
