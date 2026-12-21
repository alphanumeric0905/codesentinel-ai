import { describe, expect, it } from 'vitest';
import { validateReviewFindings } from '../src/modules/reviews/review-finding-validation';
import { newFileHunkRanges, prepareDiff } from '../src/modules/reviews/pull-request-diff';
import { buildReviewInput } from '../src/modules/reviews/review-contract';
import type { GitHubPullRequestFile } from '../src/modules/github-auth/github-app.client';

const pr2AddedLines = [
  '/**',
  ' * Restores an optional cached player profile.',
  ' * Older or partially saved entries may not contain profile or name data.',
  ' */',
  'function restorePlayerGreeting() {',
  '    const storedPlayer = localStorage.getItem("simonPlayer");',
  '    if (!storedPlayer) return;',
  '',
  '    let player;',
  '    try {',
  '        player = JSON.parse(storedPlayer);',
  '    } catch {',
  '        return;',
  '    }',
  '    h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;',
  '}',
  '',
  'restorePlayerGreeting();',
];

const pr2Patch = [
  '@@ -3,4 +3,22 @@',
  ' let gameSeq=[];',
  ' let userSeq=[];',
  ' let h=document.querySelector("h4");',
  ...pr2AddedLines.map((line) => `+${line}`),
  ' let colors=["yellow","green","blue","red"];',
].join('\n');

function file(patch: string): GitHubPullRequestFile {
  return { filename: 'ssays.js', status: 'modified', additions: 1, deletions: 0, changes: 1, patch };
}

const finding = (lineNumber: number, evidence: string) => ({
  severity: 'medium' as const, category: 'bug' as const, title: 'Profile data may be incomplete',
  description: 'Nested profile access can throw for incomplete data.', recommendation: 'Guard each optional property before trimming.',
  filePath: 'ssays.js', lineNumber, evidence, confidence: 'medium' as const,
});

describe('source line attribution end to end', () => {
  it('maps PR #2 source line 20 from the unified diff into numbered model input', () => {
    const prepared = prepareDiff([file(pr2Patch)]);
    const source = '    h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;';
    expect(prepared.files[0]?.addedLineText.get(20)).toBe(source);
    expect(prepared.files[0]?.addedLines).toContain(20);
    expect(prepared.files[0]?.addedLineText.get(21)).toBe('}');

    const input = JSON.parse(buildReviewInput({ title: 'Synthetic PR #2', baseBranch: 'main', headBranch: 'test', files: prepared.files })) as {
      untrustedReviewData: { changedFiles: Array<{ addedSourceLines: Array<{ newFileLineNumber: number; sourceText: string }> }> };
    };
    expect(input.untrustedReviewData.changedFiles[0]?.addedSourceLines).toContainEqual({ newFileLineNumber: 20, sourceText: source });
  });

  it('accepts PR #2 evidence at line 20 and rejects the adjacent line 21 attribution', () => {
    const prepared = prepareDiff([file(pr2Patch)]);
    const source = pr2AddedLines[14]!;
    const accepted = validateReviewFindings([finding(20, source)], prepared.files);
    const offByOne = validateReviewFindings([finding(21, source)], prepared.files);
    expect(accepted.findings[0]?.lineNumber).toBe(20);
    expect(accepted.findings[0]?.evidence).toBe(source);
    expect(offByOne.findings).toEqual([]);
    expect(offByOne.rejectionCounts.evidenceMismatch).toBe(1);
  });

  it('does not count an unmarked empty diff row as a source line before PR #2 line 20', () => {
    const patchWithEmptyDiffRow = pr2Patch.replace('@@ -3,4 +3,22 @@\n ', '@@ -3,4 +3,22 @@\n\n ');
    const prepared = prepareDiff([file(patchWithEmptyDiffRow)]);
    const source = '    h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;';
    expect(prepared.files[0]?.addedLineText.get(20)).toBe(source);
    expect(prepared.files[0]?.addedLineText.get(21)).toBe('}');
  });

  it('keeps PR #1 empty-array evidence at line 2', () => {
    const patch = '@@ -0,0 +1,3 @@\n+export function average(values) {\n+  return values.reduce((sum, value) => sum + value, 0) / values.length;\n+}';
    const prepared = prepareDiff([file(patch)]);
    const result = validateReviewFindings([finding(2, '  return values.reduce((sum, value) => sum + value, 0) / values.length;')], prepared.files);
    expect(prepared.files[0]?.addedLineText.get(2)).toContain('/ values.length');
    expect(result.findings[0]?.lineNumber).toBe(2);
  });

  it('maps multiple added lines across multiple diff hunks using each new-side hunk start', () => {
    const patch = [
      '@@ -1,2 +1,4 @@',
      ' const first = true;',
      '+const second = true;',
      '+const third = true;',
      ' const fourth = true;',
      '@@ -10,2 +12,4 @@',
      ' const tenth = true;',
      '+const twelfth = true;',
      '+const thirteenth = true;',
      ' const fourteenth = true;',
    ].join('\n');
    const prepared = prepareDiff([file(patch)]);
    expect(prepared.files[0]?.addedLineText.get(2)).toBe('const second = true;');
    expect(prepared.files[0]?.addedLineText.get(3)).toBe('const third = true;');
    expect(prepared.files[0]?.addedLineText.get(13)).toBe('const twelfth = true;');
    expect(prepared.files[0]?.addedLineText.get(14)).toBe('const thirteenth = true;');
  });

  it('reports only new-file hunk coordinates for sanitized diagnostics', () => {
    const patch = [
      '@@ -3,6 +3,24 @@ section one',
      ' context', '+added',
      '@@ -17,7 +35,7 @@ section two',
      ' context', '-old', '+new',
      '@@ -38,7 +56,7 @@ section three',
      ' context', '-old', '+new',
    ].join('\n');
    expect(newFileHunkRanges(patch)).toEqual([
      { newStart: 3, newCount: 24 },
      { newStart: 35, newCount: 7 },
      { newStart: 56, newCount: 7 },
    ]);
    expect(JSON.stringify(newFileHunkRanges(patch))).not.toContain('added');
    expect(JSON.stringify(newFileHunkRanges(patch))).not.toContain('context');
  });
});
