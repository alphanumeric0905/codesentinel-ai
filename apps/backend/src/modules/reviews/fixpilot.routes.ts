import { createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { redis } from '../../lib/redis';
import { HttpError, ServiceUnavailableError } from '../../middleware/error-handler';
import { requireAuthenticatedUser } from '../auth/session';
import { githubInstallationService, GitHubInstallationNotFoundError, type GitHubInstallationService } from '../github-auth/github-installation.service';
import { lockVerifiedUserInstallation } from '../github-auth/installation-lock';
import { GitHubAppClient, GitHubAppClientError } from '../github-auth/github-app.client';
import { asyncHandler } from '../../utils/async-handler';
import { AIReviewService } from './ai-review.service';
import type { FixGenerationInput, FixOutput } from './fixpilot.contract';
import { createValidatedFixPatch, UnsafeFixPatchError } from './fixpilot.patch';
import { redactSecretsDetailed } from './pull-request-diff';

const uuidSchema = z.string().uuid();
const rateLimit = 5;
const rateWindowSeconds = 600;
const MAX_SOURCE_BYTES = 128 * 1024;
const PREVIEW_DEADLINE_MS = 60_000;

export interface FixPilotGenerator { generateFix(input: FixGenerationInput, requestId?: unknown, deadlineMs?: number): Promise<FixOutput> }
interface FixPilotDependencies {
  database: PrismaClient;
  installations: Pick<GitHubInstallationService, 'findSelectedRepositoryForUser'>;
  appClient: Pick<GitHubAppClient, 'getInstallation' | 'createInstallationAccessToken' | 'getPullRequest' | 'getFileAtCommit'>;
  generator: FixPilotGenerator;
  redisClient: typeof redis;
  requireUser: RequestHandler;
  githubConfigured: boolean;
}

function samePrUrl(value: string | null, owner: string, repository: string, number: number): boolean {
  try {
    if (!value) return false;
    const url = new URL(value);
    return url.origin === 'https://github.com' && url.pathname === `/${owner}/${repository}/pull/${number}` && !url.search && !url.hash;
  } catch { return false; }
}

function validateFilePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !path.startsWith('/') && !path.includes('\\') && !path.includes('\0')
    && path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

export function createFixPilotRouter(overrides: Partial<FixPilotDependencies> = {}): Router {
  const dependencies: FixPilotDependencies = {
    database: prisma,
    installations: githubInstallationService,
    appClient: new GitHubAppClient({ appId: env.GITHUB_APP_ID ?? '', privateKey: env.GITHUB_APP_PRIVATE_KEY ?? '' }),
    generator: new AIReviewService(),
    redisClient: redis,
    requireUser: requireAuthenticatedUser,
    githubConfigured: Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY),
    ...overrides,
  };
  const router = Router();

  router.post('/:reviewId/findings/:findingId/fix-preview', dependencies.requireUser, asyncHandler(async (request, response) => {
    const operationStartedAt = performance.now();
    const operationSignal = AbortSignal.timeout(PREVIEW_DEADLINE_MS);
    const remainingMs = () => Math.max(0, Math.floor(PREVIEW_DEADLINE_MS - (performance.now() - operationStartedAt)));
    const reviewId = uuidSchema.safeParse(request.params.reviewId);
    const findingId = uuidSchema.safeParse(request.params.findingId);
    if (!reviewId.success || !findingId.success) throw new HttpError(400, 'Fix preview identifiers are invalid');
    const userId = request.principal!.userId;
    const bucket = createHmac('sha256', env.SESSION_SECRET).update(userId).digest('hex');
    try {
      const result = await dependencies.redisClient.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return {n,redis.call('TTL',KEYS[1])}",
        1, `codesentinel:ratelimit:fixpilot:${bucket}`, rateWindowSeconds,
      ) as number | number[];
      const count = Array.isArray(result) ? Number(result[0]) : Number(result);
      const retryAfterSeconds = Array.isArray(result) ? Math.max(1, Number(result[1]) || rateWindowSeconds) : rateWindowSeconds;
      if (count > rateLimit) {
        response.setHeader('Retry-After', String(retryAfterSeconds));
        throw new HttpError(429, `Fix preview rate limit exceeded. Please wait ${retryAfterSeconds} seconds before trying again.`);
      }
    } catch (error: unknown) {
      if (error instanceof HttpError) throw error;
      throw new ServiceUnavailableError('Fix preview is temporarily unavailable');
    }

    const review = await dependencies.database.review.findFirst({
      where: { id: reviewId.data, requestedByUserId: userId, status: 'COMPLETED' },
      select: { id: true, installationId: true, githubRepositoryId: true, pullRequestNumber: true, pullRequestUrl: true, headSha: true },
    });
    if (!review || !review.installationId || !review.githubRepositoryId || !/^[0-9a-f]{40}$/i.test(review.headSha)) throw new HttpError(404, 'Review not found');
    const finding = await dependencies.database.reviewFinding.findFirst({
      where: { id: findingId.data, reviewId: review.id },
      select: { title: true, description: true, severity: true, category: true, filePath: true, startLine: true, evidence: true, suggestedChange: true },
    });
    if (!finding) throw new HttpError(404, 'Finding not found');
    if (!finding.evidence || !validateFilePath(finding.filePath)) {
      response.json({ safe: false, filePath: finding.filePath, headSha: review.headSha, explanation: 'This finding does not contain enough reliable source evidence to create a safe fix preview.', patch: null,
        disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
      return;
    }
    if (!dependencies.githubConfigured) throw new ServiceUnavailableError('GitHub App installation is not configured');
    let selected;
    try { selected = await dependencies.installations.findSelectedRepositoryForUser(userId, review.githubRepositoryId.toString()); }
    catch (error: unknown) {
      if (error instanceof GitHubInstallationNotFoundError) throw new HttpError(404, 'Selected repository is not available');
      throw error;
    }
    if (selected.installationId !== review.installationId) throw new HttpError(404, 'Selected repository is not available');
    const signal = operationSignal;
    let token: string;
    try {
      await dependencies.appClient.getInstallation(selected.githubInstallationId, signal);
      token = (await dependencies.appClient.createInstallationAccessToken(selected.githubInstallationId, signal)).token;
    } catch (error: unknown) {
      if (error instanceof GitHubAppClientError && (error.kind === 'unavailable' || error.kind === 'suspended')) throw new HttpError(404, 'Selected repository is not available');
      throw new ServiceUnavailableError('GitHub access could not be verified');
    }

    const readCurrentHead = async () => {
      try {
        const current = await dependencies.appClient.getPullRequest(token, selected.ownerLogin, selected.name, review.pullRequestNumber, signal);
        if (!samePrUrl(current.url, selected.ownerLogin, selected.name, review.pullRequestNumber)) throw new ServiceUnavailableError('GitHub returned an invalid pull request response');
        return current.headSha;
      } catch (error: unknown) {
        if (error instanceof ServiceUnavailableError) throw error;
        if (error instanceof GitHubAppClientError && error.kind === 'unavailable') throw new HttpError(404, 'Pull request is not available');
        throw new ServiceUnavailableError('GitHub could not verify the pull request');
      }
    };
    if (await readCurrentHead() !== review.headSha) throw new HttpError(409, 'This review is stale because the pull request changed. Refresh or rerun the review.');

    let source: string;
    try {
      const file = await dependencies.appClient.getFileAtCommit(token, selected.ownerLogin, selected.name, finding.filePath, review.headSha, signal);
      if (file.size > MAX_SOURCE_BYTES || Buffer.byteLength(file.content, 'utf8') > MAX_SOURCE_BYTES) throw new GitHubAppClientError('file_too_large');
      source = file.content;
    } catch (error: unknown) {
      if (error instanceof GitHubAppClientError && error.kind === 'binary_file') throw new HttpError(422, 'Fix preview is unavailable for binary files');
      if (error instanceof GitHubAppClientError && error.kind === 'file_too_large') throw new HttpError(413, 'Source file exceeds fix preview limits');
      if (error instanceof GitHubAppClientError && error.kind === 'unavailable') throw new HttpError(404, 'Finding source file is not available');
      throw new ServiceUnavailableError('GitHub source could not be retrieved safely');
    }

    const redactedSource = redactSecretsDetailed(source);
    if (redactedSource.count > 0) {
      if (await readCurrentHead() !== review.headSha) throw new HttpError(409, 'This review became stale because the pull request changed. Refresh or rerun the review.');
      response.json({ safe: false, filePath: finding.filePath, headSha: review.headSha,
        explanation: 'Sensitive values were found in this source file. They were withheld, so a reliable fix preview cannot be generated.', patch: null,
        disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
      return;
    }
    if (source.includes('\r') || !source.endsWith('\n')) {
      if (await readCurrentHead() !== review.headSha) throw new HttpError(409, 'This review became stale because the pull request changed. Refresh or rerun the review.');
      response.json({ safe: false, filePath: finding.filePath, headSha: review.headSha,
        explanation: 'The source file line endings cannot be preserved safely by this preview format, so no patch was generated.', patch: null,
        disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
      return;
    }

    let output: FixOutput;
    try {
      output = await dependencies.generator.generateFix({
        title: finding.title, description: finding.description, severity: finding.severity, category: finding.category,
        evidence: finding.evidence, recommendation: finding.suggestedChange, filePath: finding.filePath,
        lineNumber: finding.startLine, headSha: review.headSha, source,
      }, request.id, remainingMs());
    } catch (error: unknown) {
      logger.warn({ stage: 'fixpilot_generation_failed', reviewId: review.id, failureClass: error instanceof Error ? error.name : 'UnknownError' }, 'Fix preview generation failed');
      throw new ServiceUnavailableError('AI fix preview is temporarily unavailable. Please try again.');
    }
    let validated;
    try { validated = createValidatedFixPatch(source, finding.filePath, finding.startLine, finding.evidence, output); }
    catch (error: unknown) {
      if (!(error instanceof UnsafeFixPatchError)) throw error;
      logger.warn({ stage: 'fixpilot_patch_rejected', reviewId: review.id, reason: error.reason }, 'Fix preview rejected by exact-source validation');
      throw new HttpError(422, 'The AI suggestion did not match one unique source location on the cited line in the reviewed file. No patch was returned. You can retry or review the finding manually.');
    }
    if (await readCurrentHead() !== review.headSha) throw new HttpError(409, 'This review became stale because the pull request changed. Refresh or rerun the review.');
    const accessStillOwned = await dependencies.database.$transaction(async (tx) => {
      if (!await lockVerifiedUserInstallation(tx, userId, selected.installationId)) return false;
      const selectedNow = await tx.userRepository.findUnique({
        where: { userId_installationId_githubRepositoryId: { userId, installationId: selected.installationId, githubRepositoryId: review.githubRepositoryId! } },
        select: { userId: true },
      });
      return selectedNow !== null;
    });
    if (!accessStillOwned) throw new HttpError(404, 'Selected repository is not available');
    if (!validated) {
      response.json({ safe: false, filePath: finding.filePath, headSha: review.headSha, explanation: output.explanation, patch: null,
        disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
      return;
    }
    response.json({ safe: true, filePath: finding.filePath, headSha: review.headSha, explanation: output.explanation, patch: validated.patch,
      disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' });
  }));
  return router;
}
