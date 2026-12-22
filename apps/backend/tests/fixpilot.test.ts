import express, { type Request, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/prisma/client';
import { errorHandler, HttpError } from '../src/middleware/error-handler';
import { logger } from '../src/config/logger';
import { csrfProtection } from '../src/modules/auth/csrf';
import { GitHubInstallationNotFoundError } from '../src/modules/github-auth/github-installation.service';
import { createFixPilotRouter } from '../src/modules/reviews/fixpilot.routes';
import { createValidatedFixPatch } from '../src/modules/reviews/fixpilot.patch';
import { fixSystemInstruction, parseFixOutput, type FixOutput } from '../src/modules/reviews/fixpilot.contract';
import { GitHubAppClientError } from '../src/modules/github-auth/github-app.client';
import { ReviewProviderError } from '../src/modules/reviews/review-contract';

const userId = '9f3775c2-4f72-405f-9c61-41e45696b3f6';
const reviewId = '41fdf109-33ea-40c8-a01d-f5ab018aa90c';
const findingId = '51fdf109-33ea-40c8-a01d-f5ab018aa90c';
const headSha = 'a'.repeat(40);
const source = 'export function unsafe(value) {\n  return value.trim();\n}\n';
const evidence = '  return value.trim();';
const safeFix: FixOutput = { safe: true, explanation: 'Guard the value before calling trim.', originalSnippet: '  return value.trim();', replacementSnippet: "  return typeof value === 'string' ? value.trim() : '';" };
const auth: RequestHandler = (req, _res, next) => { Object.assign(req, { principal: { userId, sessionId: 'session-1' } }); next(); };
const statusResponse = (app: express.Express) => { app.use(errorHandler); return app; };

function setup(options: { currentHeads?: string[]; output?: FixOutput; count?: () => number; findingExists?: boolean; reviewExists?: boolean; sourceText?: string; ownershipStillExists?: boolean } = {}) {
  let headIndex = 0;
  const reviewFindFirst = vi.fn().mockResolvedValue(options.reviewExists === false ? null : { id: reviewId, installationId: 'install-row', githubRepositoryId: 42n, pullRequestNumber: 7, pullRequestUrl: 'https://github.com/acme/service/pull/7', headSha });
  const findingFindFirst = vi.fn().mockResolvedValue(options.findingExists === false ? null : { title: 'Unsafe trim', description: 'value may not be a string', severity: 'MEDIUM', category: 'bug', filePath: 'src/handler.js', startLine: 2, evidence, suggestedChange: 'Check the value type.' });
  const owned = options.ownershipStillExists !== false;
  const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    userGitHubInstallation: { findUnique: vi.fn().mockResolvedValue(owned ? { createdAt: new Date() } : null), updateMany: vi.fn().mockResolvedValue({ count: owned ? 1 : 0 }) },
    account: { findFirst: vi.fn().mockResolvedValue(owned ? { id: 'github-account' } : null) },
    userRepository: { findUnique: vi.fn().mockResolvedValue(owned ? { userId } : null) },
  }));
  const database = { review: { findFirst: reviewFindFirst }, reviewFinding: { findFirst: findingFindFirst }, $transaction: transaction } as unknown as PrismaClient;
  const evalRedis = vi.fn().mockImplementation(() => Promise.resolve(options.count?.() ?? 1));
  const redisClient = { eval: evalRedis } as never;
  const findSelectedRepositoryForUser = vi.fn().mockResolvedValue({ installationId: 'install-row', githubInstallationId: '123456', ownerLogin: 'acme', name: 'service' });
  const installations = { findSelectedRepositoryForUser } as never;
  const appClient = {
    getInstallation: vi.fn().mockResolvedValue({}), createInstallationAccessToken: vi.fn().mockResolvedValue({ token: 'installation-token' }),
    getPullRequest: vi.fn().mockImplementation(async () => ({ number: 7, url: 'https://github.com/acme/service/pull/7', headSha: options.currentHeads?.[headIndex++] ?? headSha })),
    getFileAtCommit: vi.fn().mockResolvedValue({ content: options.sourceText ?? source, size: Buffer.byteLength(options.sourceText ?? source) }),
  } as never;
  const getFileAtCommit = (appClient as { getFileAtCommit: ReturnType<typeof vi.fn> }).getFileAtCommit;
  const generator = { generateFix: vi.fn().mockResolvedValue(options.output ?? safeFix) };
  const app = express();
  app.use('/api/v1/reviews', createFixPilotRouter({ database, installations, appClient, generator, redisClient, requireUser: auth, githubConfigured: true }));
  statusResponse(app);
  return { app, database, reviewFindFirst, findingFindFirst, evalRedis, findSelectedRepositoryForUser, getFileAtCommit, appClient, generator };
}

describe('FixPilot exact-source patch validation', () => {
  it('builds a one-file patch only from an exact unique snippet containing the cited line', () => {
    const result = createValidatedFixPatch(source, 'src/handler.js', 2, evidence, safeFix);
    expect(result?.patch).toContain('--- a/src/handler.js\n+++ b/src/handler.js');
    expect(result?.patch).toContain('-  return value.trim();');
    expect(result?.patch).toContain("+  return typeof value === 'string' ? value.trim() : '';");
    expect(result?.updatedSource).toContain("return typeof value === 'string'");
    expect(result?.patch).not.toContain('another/file');
  });

  it('reconstructs a valid full-line patch from a unique exact expression on the cited random-selection line', () => {
    const randomSource = 'function choose(colors) {\n  return colors[Math.round(Math.random() * (colors.length - 1))];\n}\n';
    const randomEvidence = '  return colors[Math.round(Math.random() * (colors.length - 1))];';
    const result = createValidatedFixPatch(randomSource, 'src/game.js', 2, randomEvidence, {
      safe: true,
      explanation: 'Use floor with the array length so each valid index has equal probability.',
      originalSnippet: 'Math.round(Math.random() * (colors.length - 1))',
      replacementSnippet: 'Math.floor(Math.random() * colors.length)',
    });
    expect(result?.patch).toContain('-  return colors[Math.round(Math.random() * (colors.length - 1))];');
    expect(result?.patch).toContain('+  return colors[Math.floor(Math.random() * colors.length)];');
    expect(result?.updatedSource).toBe('function choose(colors) {\n  return colors[Math.floor(Math.random() * colors.length)];\n}\n');
  });

  it('places an empty-collection guard before mutations, fixes the index boundary, and preserves unrelated logic', () => {
    const functionSource = [
      'function advanceRound(colors, userSeq, player) {',
      '  userSeq.length = 0;',
      '  player.level += 1;',
      '  renderLevel(player.level);',
      '  const index = Math.round(Math.random() * (colors.length - 1));',
      '  const color = colors[index];',
      '  playColor(color);',
      '  saveProgress(player);',
      '}',
      '',
    ].join('\n');
    const originalSnippet = [
      '  userSeq.length = 0;',
      '  player.level += 1;',
      '  renderLevel(player.level);',
      '  const index = Math.round(Math.random() * (colors.length - 1));',
    ].join('\n');
    const replacementSnippet = [
      '  if (colors.length === 0) return;',
      '  userSeq.length = 0;',
      '  player.level += 1;',
      '  renderLevel(player.level);',
      '  const index = Math.floor(Math.random() * colors.length);',
    ].join('\n');
    const result = createValidatedFixPatch(functionSource, 'src/game.js', 5,
      '  const index = Math.round(Math.random() * (colors.length - 1));', {
        safe: true,
        explanation: 'Reject an empty collection before state changes and select a uniform valid index.',
        originalSnippet,
        replacementSnippet,
      });

    const updatedSource = result?.updatedSource ?? '';
    expect(updatedSource.indexOf('if (colors.length === 0) return;'))
      .toBeLessThan(updatedSource.indexOf('userSeq.length = 0;'));
    expect(updatedSource.indexOf('if (colors.length === 0) return;'))
      .toBeLessThan(updatedSource.indexOf('player.level += 1;'));
    expect(result?.updatedSource).toContain('Math.floor(Math.random() * colors.length)');
    expect(result?.updatedSource).not.toContain('Math.round(');
    expect(result?.updatedSource).toContain('  const color = colors[index];\n  playColor(color);\n  saveProgress(player);\n');
    expect(result?.patch.split('\n').filter((line) => line.startsWith('- ')).length).toBe(4);
    const chooseIndex = (randomValue: number, length: number) => Math.floor(randomValue * length);
    expect(chooseIndex(0, 4)).toBe(0);
    expect(chooseIndex(0.999_999, 4)).toBe(3);
  });

  it('instructs generation to inspect full-function ordering and address every aspect, including incomplete fixes', () => {
    expect(fixSystemInstruction).toContain('inspect the complete function containing the cited line');
    expect(fixSystemInstruction).toContain('put its validation guard before state mutations and side effects');
    expect(fixSystemInstruction).toContain('Fix all concrete parts of the selected finding');
    expect(fixSystemInstruction).toContain('does not leave another described part of the same defect in place');
    expect(fixSystemInstruction).toContain('smallest localized change that fully fixes the finding');
    expect(fixSystemInstruction).toContain('Check inclusive and exclusive boundaries where relevant');
    expect(fixSystemInstruction).toContain('Preserve unrelated behavior');
    expect(fixSystemInstruction).toContain('Do not claim semantic correctness merely because a text patch can be applied');
  });

  it('rejects changed, duplicated, wrong-line, and wrong-evidence snippets', () => {
    for (const originalSnippet of ['  return value.toString();', '  return value.trim();\n}\n  return value.trim();']) {
      expect(() => createValidatedFixPatch(source, 'src/handler.js', 2, evidence, { ...safeFix, originalSnippet })).toThrow();
    }
    expect(() => createValidatedFixPatch(source, 'src/handler.js', 3, evidence, { ...safeFix, originalSnippet: 'return value.trim();' })).toThrow();
    expect(() => createValidatedFixPatch(source, 'src/handler.js', 2, 'other();', { ...safeFix, originalSnippet: 'return value.trim();' })).toThrow();
  });

  it('does not produce a patch when the model says a safe fix is unavailable', () => {
    expect(createValidatedFixPatch(source, 'src/handler.js', 2, evidence, { safe: false, explanation: 'Insufficient context.', originalSnippet: '', replacementSnippet: '' })).toBeUndefined();
  });

  it('rejects unsafe responses carrying snippets and strict-schema extras', () => {
    expect(() => parseFixOutput(JSON.stringify({ safe: false, explanation: 'No safe fix.', originalSnippet: 'secret', replacementSnippet: '' }))).toThrow();
    expect(() => parseFixOutput(JSON.stringify({ ...safeFix, unexpected: 'multi-file patch' }))).toThrow();
  });
});

describe('FixPilot authenticated endpoint', () => {
  it('generates a validated preview from the selected owned installation and exact reviewed SHA', async () => {
    const ctx = setup();
    const result = await request(ctx.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(200);
    expect(result.body).toMatchObject({ safe: true, filePath: 'src/handler.js', headSha, patch: expect.stringContaining('+  return typeof value'), disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
    expect(ctx.findSelectedRepositoryForUser).toHaveBeenCalledWith(userId, '42');
    expect(ctx.getFileAtCommit).toHaveBeenCalledWith('installation-token', 'acme', 'service', 'src/handler.js', headSha, expect.any(AbortSignal));
    expect(ctx.generator.generateFix).toHaveBeenCalledWith(expect.objectContaining({ filePath: 'src/handler.js', headSha, source }), undefined, expect.any(Number));
    expect(ctx.generator.generateFix.mock.calls[0]?.[2]).toBeLessThanOrEqual(60_000);
    expect(ctx.reviewFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: reviewId, requestedByUserId: userId, status: 'COMPLETED' } }));
  });

  it('returns 404 for missing review or finding and never asks AI to generate a patch', async () => {
    const noReview = setup({ reviewExists: false });
    await request(noReview.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(404);
    const noFinding = setup({ findingExists: false });
    await request(noFinding.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(404);
    expect(noFinding.generator.generateFix).not.toHaveBeenCalled();
  });

  it('rejects a repository not selected/owned by the current user', async () => {
    const ctx = setup();
    ctx.findSelectedRepositoryForUser.mockRejectedValueOnce(new Error('not owned'));
    await request(ctx.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(500);
    expect(ctx.getFileAtCommit).not.toHaveBeenCalled();
  });

  it('rejects stale review heads before and after generation', async () => {
    const before = setup({ currentHeads: ['b'.repeat(40)] });
    await request(before.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(409);
    expect(before.generator.generateFix).not.toHaveBeenCalled();
    const after = setup({ currentHeads: [headSha, 'b'.repeat(40)] });
    await request(after.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(409);
    expect(after.generator.generateFix).toHaveBeenCalledOnce();
  });

  it('rejects binary and oversized files without sending them to the provider', async () => {
    const binary = setup({ sourceText: 'const value = "\0";' });
    binary.getFileAtCommit.mockRejectedValueOnce(new GitHubAppClientError('binary_file'));
    await request(binary.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(422);
    const large = setup({ sourceText: 'x'.repeat(128 * 1024 + 1) });
    await request(large.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(413);
    expect(large.generator.generateFix).not.toHaveBeenCalled();
  });

  it('withholds a source file containing detectable secrets from AI generation', async () => {
    const sensitive = setup({ sourceText: 'const api_key = "synthetic-secret-value-123";\n' });
    const result = await request(sensitive.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(200);
    expect(result.body).toMatchObject({ safe: false, patch: null });
    expect(result.body.explanation).toContain('Sensitive values were found');
    expect(sensitive.generator.generateFix).not.toHaveBeenCalled();
  });

  it('explains unsupported source line endings without sending code to the provider', async () => {
    const crlf = setup({ sourceText: 'export function unsafe(value) {\r\n  return value.trim();\r\n}\r\n' });
    const result = await request(crlf.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(200);
    expect(result.body).toMatchObject({ safe: false, patch: null });
    expect(result.body.explanation).toContain('line endings cannot be preserved safely');
    expect(crlf.generator.generateFix).not.toHaveBeenCalled();
  });

  it('rejects patch validation failure and shows a safe explanation when model lacks context', async () => {
    const invalid = setup({ output: { ...safeFix, originalSnippet: 'incorrect source' } });
    const warn = vi.spyOn(logger, 'warn');
    await request(invalid.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(422);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'fixpilot_patch_rejected', reason: 'invalid_snippet' }), 'Fix preview rejected by exact-source validation');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('incorrect source');
    const unsafe = setup({ output: { safe: false, explanation: 'The cited evidence is insufficient.', originalSnippet: '', replacementSnippet: '' } });
    const result = await request(unsafe.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(200);
    expect(result.body).toMatchObject({ safe: false, patch: null, explanation: 'The cited evidence is insufficient.' });
  });

  it('rechecks installation ownership and repository selection after AI generation', async () => {
    const lost = setup({ ownershipStillExists: false });
    await request(lost.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(404);
    expect(lost.generator.generateFix).toHaveBeenCalledOnce();
  });

  it.each(['rate_limited', 'timeout'] as const)('maps provider %s to a retryable safe service error', async (kind) => {
    const ctx = setup();
    ctx.generator.generateFix.mockRejectedValueOnce(new ReviewProviderError('groq', 'test-model', kind, { category: kind, ...(kind === 'rate_limited' ? { httpStatus: 429 } : {}) }));
    const result = await request(ctx.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(503);
    expect(result.body.error.message).toContain('AI fix preview is temporarily unavailable');
  });

  it('rate limits generation and rejects CSRF at the real middleware boundary', async () => {
    const limited = setup({ count: () => 6 });
    const limitedResponse = await request(limited.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(429);
    expect(limitedResponse.headers['retry-after']).toBe('600');
    expect(limitedResponse.body.error.message).toContain('Please wait 600 seconds');
    expect(limited.generator.generateFix).not.toHaveBeenCalled();

    const ctx = setup(); const app = express();
    app.use((req: Request, _res, next) => { req.session = { csrfToken: 'expected-csrf', authenticatedAt: Date.now(), sessionVersion: 1 } as never; next(); });
    app.use(csrfProtection());
    app.use('/api/v1/reviews', createFixPilotRouter({
      database: ctx.database, installations: {} as never, appClient: {} as never, generator: { generateFix: vi.fn() }, redisClient: { eval: vi.fn() } as never,
    }));
    app.use(errorHandler);
    await request(app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(403);
  });

  it('rejects missing source, missing installation access, and unauthenticated requests', async () => {
    const missingFile = setup();
    missingFile.getFileAtCommit.mockRejectedValueOnce(new GitHubAppClientError('unavailable'));
    await request(missingFile.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(404);
    expect(missingFile.generator.generateFix).not.toHaveBeenCalled();

    const noInstall = setup();
    noInstall.findSelectedRepositoryForUser.mockRejectedValueOnce(new GitHubInstallationNotFoundError());
    await request(noInstall.app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(404);
    expect(noInstall.getFileAtCommit).not.toHaveBeenCalled();

    const noAuth = setup();
    const app = express();
    app.use('/api/v1/reviews', createFixPilotRouter({ database: noAuth.database, installations: {} as never, appClient: {} as never,
      generator: noAuth.generator, redisClient: { eval: vi.fn() } as never, githubConfigured: true,
      requireUser: (_req, _res, next) => next(new HttpError(401, 'Authentication required')) }));
    app.use(errorHandler);
    await request(app).post(`/api/v1/reviews/${reviewId}/findings/${findingId}/fix-preview`).expect(401);
  });
});
