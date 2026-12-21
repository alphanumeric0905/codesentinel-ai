import { createHmac } from 'node:crypto';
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
import { prepareDiff, OversizedDiffError, newFileHunkRanges } from './pull-request-diff';
import { GeminiProviderError, GeminiUnavailableError } from './gemini.service';
import { AIReviewService } from './ai-review.service';
import { ReviewProviderError, type ReviewGenerator } from './review-contract';
import { validateReviewFindings } from './review-finding-validation';
import { isRetryableGeminiStatus, measureReviewStage, reviewRequestTiming } from './review-diagnostics';
export { validateReviewFindings } from './review-finding-validation';

const querySchema = z.object({ state: z.enum(['open', 'closed', 'all']).default('open'), page: z.coerce.number().int().min(1).max(30).default(1), perPage: z.coerce.number().int().min(1).max(100).default(30) });
const routeIdSchema = z.string().regex(/^[1-9]\d{0,18}$/).refine((value) => {
  try { return BigInt(value) <= 9_223_372_036_854_775_807n; } catch { return false; }
});
const routeNumberSchema = z.coerce.number().int().positive().max(2_147_483_647);
const historyQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), perPage: z.coerce.number().int().min(1).max(100).default(20) });
// Conservative full-route budget: 30s selected-installation verification,
// 60s initial PR/diff retrieval, six possible DB statements at the configured
// 120s maximum (recovery/create, completion transaction, failure persistence),
// 120s Gemini, and a 60s final GitHub head check.
export const REVIEW_OPERATION_BUDGET_MS = 990_000;
export const REVIEW_LEASE_MARGIN_MS = 210_000;
export const REVIEW_LEASE_MS = 20 * 60_000;

interface ReviewRouteDependencies {
  installations: Pick<GitHubInstallationService, 'findSelectedRepositoryForUser' | 'findOwned' | 'markRepositoriesInaccessible' | 'updateSelectedRepositoryAccess'>;
  appClient: Pick<GitHubAppClient, 'getInstallation' | 'createInstallationAccessToken' | 'getInstallationRepositoryById' | 'listPullRequests' | 'getPullRequest' | 'listPullRequestFiles'>;
  generator: ReviewGenerator;
  requireUser: RequestHandler;
  database: PrismaClient;
  redisClient: typeof redis;
  rateLimit: number;
  githubConfigured: boolean;
  aiConfigured: boolean;
  model: string;
}

function safeProviderError(error: unknown): never {
  if (error instanceof GitHubInstallationNotFoundError) throw new HttpError(404, 'Selected repository is not available');
  if (error instanceof GitHubAppClientError) {
    if (error.kind === 'diff_too_large') throw new HttpError(413, 'Pull request diff exceeds review limits');
    if (error.kind === 'unavailable' || error.kind === 'suspended') throw new HttpError(404, 'Selected repository is not available');
    if (error.kind === 'invalid_id') throw new HttpError(400, 'Repository identifier is invalid');
    throw new ServiceUnavailableError('GitHub repository access could not be verified');
  }
  throw error;
}

class ReviewHeadChangedError extends Error { constructor() { super('Pull request head changed during review'); } }
class ReviewLeaseLostError extends Error { constructor() { super('Review operation lease expired before completion'); } }
class ReviewOwnershipLostError extends Error { constructor() { super('GitHub installation access was disconnected during review'); } }

function samePublicUrl(value: string, owner: string, repository: string, number: number): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://github.com' && url.pathname === `/${owner}/${repository}/pull/${number}` && !url.search && !url.hash;
  } catch { return false; }
}

function validateProviderPr(pr: Awaited<ReturnType<GitHubAppClient['getPullRequest']>>, selected: { ownerLogin: string; name: string }, number: number) {
  if (pr.number !== number || !samePublicUrl(pr.url, selected.ownerLogin, selected.name, number)) throw new ServiceUnavailableError('GitHub returned an invalid pull request response');
}

function serializeReview<T extends { githubRepositoryId: bigint | null }>(review: T) {
  return { ...review, githubRepositoryId: review.githubRepositoryId?.toString() ?? null };
}

export function repositoryFullNameFromPullRequestUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) return null;
    const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9]\d*)$/.exec(url.pathname);
    if (!match || match[2] === '.' || match[2] === '..' || !Number.isSafeInteger(Number(match[3]))) return null;
    return `${match[1]}/${match[2]}`;
  } catch {
    return null;
  }
}

export function createGitHubReviewRouter(overrides: Partial<ReviewRouteDependencies> = {}): Router {
  const installationDependencies = {
    installations: githubInstallationService,
    appClient: new GitHubAppClient({ appId: env.GITHUB_APP_ID ?? '', privateKey: env.GITHUB_APP_PRIVATE_KEY ?? '' }),
  };
  const dependencies: ReviewRouteDependencies = {
    ...installationDependencies,
    generator: new AIReviewService(), requireUser: requireAuthenticatedUser, database: prisma, redisClient: redis, rateLimit: 5,
    githubConfigured: Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY), aiConfigured: true,
    model: env.AI_PROVIDER === 'ollama' ? env.OLLAMA_MODEL : env.GROQ_MODEL,
    ...overrides,
  };
  const router = Router();

  router.get('/', dependencies.requireUser, asyncHandler(async (request, response) => {
    const query = historyQuerySchema.safeParse(request.query);
    if (!query.success) throw new HttpError(400, 'Review history query is invalid');
    const where = { requestedByUserId: request.principal!.userId };
    const [reviews, total] = await Promise.all([
      dependencies.database.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.data.page - 1) * query.data.perPage, take: query.data.perPage, include: { findings: true, installationRepository: { select: { fullName: true } } } }),
      dependencies.database.review.count({ where }),
    ]);
    response.json({ reviews: reviews.map((review) => ({ ...serializeReview(review), repositoryFullName: review.installationRepository?.fullName ?? repositoryFullNameFromPullRequestUrl(review.pullRequestUrl) })), total, page: query.data.page, perPage: query.data.perPage,
      analysisDisclaimer: 'AI-generated analysis; findings are not independently verified facts.' });
  }));

  async function selectedAndToken(userId: string, repositoryId: string) {
    if (!dependencies.githubConfigured) throw new ServiceUnavailableError('GitHub App installation is not configured');
    let selected;
    try { selected = await dependencies.installations.findSelectedRepositoryForUser(userId, repositoryId); }
    catch (error: unknown) { safeProviderError(error); }
    const verificationBudget = AbortSignal.timeout(30_000);
    try {
      await dependencies.appClient.getInstallation(selected.githubInstallationId, verificationBudget);
      const token = await dependencies.appClient.createInstallationAccessToken(selected.githubInstallationId, verificationBudget);
      const repository = await dependencies.appClient.getInstallationRepositoryById(token.token, repositoryId, verificationBudget);
      const refreshed = await dependencies.installations.updateSelectedRepositoryAccess(userId, selected.githubInstallationId, repositoryId, repository);
      if (!refreshed) throw new GitHubInstallationNotFoundError();
      return { selected: { ...selected, ...refreshed }, token: token.token };
    } catch (error: unknown) {
      if (error instanceof GitHubAppClientError && error.kind === 'unavailable') {
        const result = await dependencies.installations.updateSelectedRepositoryAccess(userId, selected.githubInstallationId, repositoryId, null);
        if (!result) throw new HttpError(404, 'Selected repository is not available');
      }
      if (error instanceof GitHubAppClientError && error.kind === 'suspended') {
        await dependencies.installations.markRepositoriesInaccessible(userId, selected.githubInstallationId, true);
      }
      safeProviderError(error);
    }
  }

  async function chargeUser(userId: string) {
    const key = createHmac('sha256', env.SESSION_SECRET).update(userId).digest('hex');
    try {
      const count = await dependencies.redisClient.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
        1, `codesentinel:ratelimit:review:${key}`, 600,
      ) as number;
      if (count > dependencies.rateLimit) throw new HttpError(429, 'Review rate limit exceeded');
    } catch (error: unknown) {
      if (error instanceof HttpError) throw error;
      throw new ServiceUnavailableError('Review service is temporarily unavailable');
    }
  }

  router.get('/:repositoryId/pull-requests', dependencies.requireUser, asyncHandler(async (request, response) => {
    const repositoryId = routeIdSchema.safeParse(request.params.repositoryId);
    const query = querySchema.safeParse(request.query);
    if (!repositoryId.success || !query.success) throw new HttpError(400, 'Pull request query is invalid');
    const { selected, token } = await selectedAndToken(request.principal!.userId, repositoryId.data);
    try {
      const pullRequests = await dependencies.appClient.listPullRequests(token, selected.ownerLogin, selected.name, query.data.state, query.data.page, query.data.perPage, AbortSignal.timeout(30_000));
      if (pullRequests.some((pullRequest) => !samePublicUrl(pullRequest.url, selected.ownerLogin, selected.name, pullRequest.number))) {
        throw new ServiceUnavailableError('GitHub returned an invalid pull request response');
      }
      response.json({ pullRequests, page: query.data.page, perPage: query.data.perPage });
    } catch (error: unknown) { safeProviderError(error); }
  }));

  router.get('/:repositoryId/pull-requests/:number', dependencies.requireUser, asyncHandler(async (request, response) => {
    const repositoryId = routeIdSchema.safeParse(request.params.repositoryId);
    const number = routeNumberSchema.safeParse(request.params.number);
    if (!repositoryId.success || !number.success) throw new HttpError(400, 'Pull request identifier is invalid');
    const { selected, token } = await selectedAndToken(request.principal!.userId, repositoryId.data);
    try {
      const pullRequest = await dependencies.appClient.getPullRequest(token, selected.ownerLogin, selected.name, number.data, AbortSignal.timeout(30_000));
      validateProviderPr(pullRequest, selected, number.data);
      response.json({ pullRequest });
    } catch (error: unknown) { safeProviderError(error); }
  }));

  router.post('/:repositoryId/pull-requests/:number/reviews', reviewRequestTiming(), dependencies.requireUser, asyncHandler(async (request, response) => {
    const repositoryId = routeIdSchema.safeParse(request.params.repositoryId);
    const number = routeNumberSchema.safeParse(request.params.number);
    if (!repositoryId.success || !number.success) throw new HttpError(400, 'Pull request identifier is invalid');
    if (!dependencies.aiConfigured) throw new ServiceUnavailableError('AI review is not configured');
    const userId = request.principal!.userId;
    await chargeUser(userId);
    const { selected, token } = await selectedAndToken(userId, repositoryId.data);
    let pullRequest;
    let prepared;
    try {
      const result = await measureReviewStage('initial_github_pr_diff', request.id, async () => {
        const githubBudget = AbortSignal.timeout(60_000);
        const fetchedPullRequest = await dependencies.appClient.getPullRequest(token, selected.ownerLogin, selected.name, number.data, githubBudget);
        validateProviderPr(fetchedPullRequest, selected, number.data);
        if (fetchedPullRequest.state !== 'open') throw new HttpError(409, 'Only open pull requests can be reviewed');
        const providerFiles = await dependencies.appClient.listPullRequestFiles(token, selected.ownerLogin, selected.name, number.data, fetchedPullRequest.changedFiles, githubBudget);
        const preparedDiff = prepareDiff(providerFiles);
        if (!preparedDiff.files.length) throw new HttpError(422, 'Pull request has no reviewable text patches');
        return { pullRequest: fetchedPullRequest, prepared: preparedDiff };
      });
      pullRequest = result.pullRequest;
      prepared = result.prepared;
    } catch (error: unknown) {
      if (error instanceof HttpError || error instanceof OversizedDiffError) {
        if (error instanceof OversizedDiffError) throw new HttpError(413, 'Pull request diff exceeds review limits');
        throw error;
      }
      safeProviderError(error);
    }
    let review;
    const startedAt = new Date();
    const leaseExpiresAt = new Date(startedAt.getTime() + REVIEW_LEASE_MS);
    try { review = await measureReviewStage('review_persistence_start', request.id, () => dependencies.database.$transaction(async (tx) => {
      const associationLocked = await lockVerifiedUserInstallation(tx, userId, selected.installationId);
      if (!associationLocked) throw new GitHubInstallationNotFoundError();
      const selectedRepository = await tx.userRepository.findFirst({
        where: { userId, installationId: selected.installationId, githubRepositoryId: BigInt(repositoryId.data),
          installationRepository: { accessible: true } },
        select: { githubRepositoryId: true },
      });
      if (!selectedRepository) throw new GitHubInstallationNotFoundError();
      await tx.review.updateMany({
        where: { installationId: selected.installationId, githubRepositoryId: BigInt(repositoryId.data),
          pullRequestNumber: pullRequest.number, headSha: pullRequest.headSha, status: 'IN_PROGRESS', leaseExpiresAt: { lte: startedAt } },
        data: { status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', completedAt: startedAt, leaseExpiresAt: null },
      });
      return tx.review.create({ data: {
        requestedByUserId: userId, repositoryId: null, installationId: selected.installationId,
        githubRepositoryId: BigInt(repositoryId.data), pullRequestNumber: pullRequest.number, headSha: pullRequest.headSha,
        baseSha: pullRequest.baseSha, pullRequestTitle: pullRequest.title, pullRequestUrl: pullRequest.url,
        baseBranch: pullRequest.baseBranch, headBranch: pullRequest.headBranch, status: 'IN_PROGRESS',
        geminiModel: dependencies.model, filesSkipped: prepared.filesSkipped, startedAt, leaseExpiresAt,
      } });
    })); } catch (error: unknown) {
      if (error instanceof GitHubInstallationNotFoundError) throw new HttpError(404, 'Selected repository is not available');
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') throw new HttpError(409, 'A review for this pull request head is already in progress');
      throw error;
    }
    let generatedModel = dependencies.model;
    try {
      let remainingLineCoordinates = 512;
      const inputLineCoordinateSummary = prepared.files.map((file, fileIndex) => {
        const addedLineNumbers = file.addedLines.slice(0, remainingLineCoordinates);
        remainingLineCoordinates -= addedLineNumbers.length;
        return {
          fileIndex,
          newFileHunks: newFileHunkRanges(file.patch),
          addedLineCount: file.addedLines.length,
          addedLineNumbers,
          addedLineNumbersTruncated: addedLineNumbers.length < file.addedLines.length,
        };
      });
      logger.info({ stage: 'review_input_line_coordinates', requestId: request.id, headSha: pullRequest.headSha,
        files: inputLineCoordinateSummary }, 'Review input line-coordinate metadata');
      const generated = await dependencies.generator.generate(
        { title: pullRequest.title, baseBranch: pullRequest.baseBranch, headBranch: pullRequest.headBranch, files: prepared.files },
        request.id,
        Math.max(0, leaseExpiresAt.getTime() - Date.now()),
        (_provider, model) => { generatedModel = model; },
      );
      const currentPullRequest = await measureReviewStage('final_github_pr_head_verification', request.id, async () => {
        const latest = await dependencies.appClient.getPullRequest(token, selected.ownerLogin, selected.name, number.data, AbortSignal.timeout(60_000));
        validateProviderPr(latest, selected, number.data);
        return latest;
      });
      if (currentPullRequest.headSha !== pullRequest.headSha) throw new ReviewHeadChangedError();
      const validated = validateReviewFindings(generated.findings, prepared.files);
      const findingLineCoordinateSummary = generated.findings.map((finding, findingIndex) => {
        const fileIndex = prepared.files.findIndex((file) => file.modelPath === finding.filePath);
        const file = fileIndex >= 0 ? prepared.files[fileIndex] : undefined;
        const validation = validated.items[findingIndex];
        return {
          findingIndex,
          ...(fileIndex >= 0 ? { fileIndex } : {}),
          modelLineNumber: finding.lineNumber,
          mapsToAddedLine: file?.addedLineText.has(finding.lineNumber) ?? false,
          accepted: validation?.accepted ?? false,
          ...(validation?.rejectionReason ? { rejectionReason: validation.rejectionReason } : {}),
          evidenceMatchesReferencedLine: validation?.evidenceMatchesReferencedLine ?? false,
          evidenceMatchesAnyAddedLine: validation?.evidenceMatchesAnyAddedLine ?? false,
        };
      });
      logger.info({ stage: 'review_finding_line_coordinates', requestId: request.id, headSha: pullRequest.headSha,
        findings: findingLineCoordinateSummary }, 'Review finding line-coordinate metadata');
      const findings = validated.findings;
      const invalidFindingsCount = validated.invalidFindingsCount;
      const partialCoverage = prepared.filesSkipped > 0 || prepared.redactionsCount > 0 || invalidFindingsCount > 0;
      const result = await measureReviewStage('review_persistence_complete', request.id, () => dependencies.database.$transaction(async (tx) => {
        const associationLocked = await lockVerifiedUserInstallation(tx, userId, selected.installationId);
        if (!associationLocked) {
          const failedAt = new Date();
          await tx.review.updateMany({ where: { id: review.id, requestedByUserId: userId,
            status: 'IN_PROGRESS', leaseExpiresAt: { gt: failedAt } },
          data: { status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', completedAt: failedAt, leaseExpiresAt: null } });
          return { kind: 'ownership-lost' as const };
        }
        const stillOwner = await tx.review.updateMany({ where: { id: review.id, requestedByUserId: userId,
          installationId: selected.installationId, status: 'IN_PROGRESS', leaseExpiresAt: { gt: new Date() } }, data: { updatedAt: new Date() } });
        if (stillOwner.count !== 1) return { kind: 'lease-lost' as const };
        await tx.reviewFinding.createMany({ data: findings.map((finding) => ({
          reviewId: review.id, severity: finding.severity.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
          category: finding.category, title: finding.title, description: finding.description, filePath: finding.filePath,
          startLine: finding.lineNumber, endLine: finding.lineNumber, suggestedChange: finding.recommendation,
          evidence: finding.evidence, confidence: finding.confidence,
        })) });
        const completed = await tx.review.update({ where: { id: review.id }, data: { status: 'COMPLETED', summary: generated.summary, geminiModel: generatedModel,
          overallRisk: generated.overallRisk.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL', filesReviewed: prepared.files.length,
          filesSkipped: prepared.filesSkipped, redactionsCount: prepared.redactionsCount, invalidFindingsCount, partialCoverage,
          completedAt: new Date(), leaseExpiresAt: null, failureCode: null }, include: { findings: true } });
        return { kind: 'completed' as const, review: completed };
      }));
      if (result.kind === 'ownership-lost') throw new ReviewOwnershipLostError();
      if (result.kind === 'lease-lost') throw new ReviewLeaseLostError();
      logger.info({ stage: 'review_persisted_line_coordinates', requestId: request.id, headSha: pullRequest.headSha,
        findings: result.review.findings.map((finding, findingIndex) => ({ findingIndex, startLine: finding.startLine, endLine: finding.endLine })) },
      'Persisted review line-coordinate metadata');
      response.status(201).json({ review: serializeReview(result.review), analysisDisclaimer: 'AI-generated analysis; findings are not independently verified facts.' });
    } catch (error: unknown) {
      const geminiFailureCode = error instanceof GeminiProviderError ? ({
        timeout: 'AI_TIMEOUT', rate_limited: 'AI_RATE_LIMITED', unauthorized: 'AI_UNAUTHORIZED', invalid_response: 'AI_INVALID_RESPONSE', provider: 'AI_PROVIDER_FAILED',
      } as const)[error.kind] : error instanceof ReviewProviderError ? ({
        timeout: 'AI_TIMEOUT', rate_limited: 'AI_RATE_LIMITED', unauthorized: 'AI_UNAUTHORIZED', invalid_output: 'AI_INVALID_RESPONSE', unavailable: 'AI_PROVIDER_FAILED', request_failed: 'AI_PROVIDER_FAILED',
      } as const)[error.kind] : undefined;
      const failureCode = error instanceof ReviewHeadChangedError ? 'PR_HEAD_CHANGED' : error instanceof ReviewOwnershipLostError ? 'GITHUB_DISCONNECTED'
        : error instanceof ReviewLeaseLostError ? 'PROCESS_INTERRUPTED'
        : error instanceof GeminiUnavailableError ? 'AI_NOT_CONFIGURED' : geminiFailureCode ?? 'REVIEW_PERSISTENCE_FAILED';
      try { await measureReviewStage('review_failure_persistence', request.id, () => dependencies.database.review.updateMany({ where: { id: review.id, status: 'IN_PROGRESS' }, data: { status: 'FAILED', failureCode, completedAt: new Date(), leaseExpiresAt: null } })); }
      catch { logger.error({ reviewId: review.id }, 'Failed to persist review failure state'); }
      if (error instanceof GeminiUnavailableError) throw new ServiceUnavailableError('AI review is not configured');
      if (error instanceof ReviewProviderError) {
        if (error.kind === 'unavailable' || error.kind === 'timeout') {
          throw new ServiceUnavailableError('AI review providers are temporarily unavailable. Please try again.');
        }
        if (error.kind === 'rate_limited') throw new ServiceUnavailableError('AI review provider is rate limited. Please try again.');
        throw new ServiceUnavailableError('AI review could not be completed');
      }
      if (error instanceof GeminiProviderError) {
        if (isRetryableGeminiStatus(error.diagnostic?.httpStatus)) {
          throw new ServiceUnavailableError('AI review is temporarily unavailable. Please try again.');
        }
        throw new ServiceUnavailableError('AI review could not be completed');
      }
      if (error instanceof ReviewHeadChangedError) throw new HttpError(409, 'Pull request changed during review; retry against the latest head');
      if (error instanceof ReviewOwnershipLostError) throw new HttpError(409, 'GitHub access was disconnected during review');
      if (error instanceof ReviewLeaseLostError) throw new HttpError(409, 'Review lease expired before completion; retry the review');
      const databaseErrorCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
      const failureErrorName = error instanceof Error ? error.name : 'UnknownError';
      logger.error({ reviewId: review.id, failureCode, databaseErrorCode, failureErrorName }, 'Review could not be completed');
      throw new ServiceUnavailableError('Review could not be completed');
    }
  }));

  router.get('/:repositoryId/reviews', dependencies.requireUser, asyncHandler(async (request, response) => {
    const repositoryId = routeIdSchema.safeParse(request.params.repositoryId);
    const query = historyQuerySchema.safeParse(request.query);
    if (!repositoryId.success || !query.success) throw new HttpError(400, 'Review history query is invalid');
    const { selected } = await selectedAndToken(request.principal!.userId, repositoryId.data);
    const where = { installationId: selected.installationId, githubRepositoryId: BigInt(repositoryId.data), requestedByUserId: request.principal!.userId };
    const now = new Date();
    await dependencies.database.review.updateMany({ where: { ...where, status: 'IN_PROGRESS', leaseExpiresAt: { lte: now } },
      data: { status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', completedAt: now, leaseExpiresAt: null } });
    const [reviews, total] = await Promise.all([
      dependencies.database.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.data.page - 1) * query.data.perPage, take: query.data.perPage, include: { findings: true } }),
      dependencies.database.review.count({ where }),
    ]);
    response.json({ reviews: reviews.map(serializeReview), total, page: query.data.page, perPage: query.data.perPage,
      analysisDisclaimer: 'AI-generated analysis; findings are not independently verified facts.' });
  }));

  router.get('/:reviewId', dependencies.requireUser, asyncHandler(async (request, response) => {
    const reviewId = z.string().uuid().safeParse(request.params.reviewId);
    if (!reviewId.success) throw new HttpError(400, 'Review identifier is invalid');
    const now = new Date();
    await dependencies.database.review.updateMany({ where: { id: reviewId.data, requestedByUserId: request.principal!.userId,
      status: 'IN_PROGRESS', leaseExpiresAt: { lte: now } }, data: { status: 'FAILED', failureCode: 'PROCESS_INTERRUPTED', completedAt: now, leaseExpiresAt: null } });
    const review = await dependencies.database.review.findFirst({ where: { id: reviewId.data, requestedByUserId: request.principal!.userId }, include: { findings: true, installationRepository: { select: { fullName: true } } } });
    if (!review) throw new HttpError(404, 'Review not found');
    response.json({ review: { ...serializeReview(review), repositoryFullName: review.installationRepository?.fullName ?? repositoryFullNameFromPullRequestUrl(review.pullRequestUrl) }, analysisDisclaimer: 'AI-generated analysis; findings are not independently verified facts.' });
  }));

  return router;
}
