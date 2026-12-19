import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/prisma/client';
import { errorHandler } from '../src/middleware/error-handler';
import { createGitHubReviewRouter, repositoryFullNameFromPullRequestUrl } from '../src/modules/reviews/github-review.routes';

const principal = { userId: '9f3775c2-4f72-405f-9c61-41e45696b3f6', sessionId: 'review-history-session', sessionVersion: 1, authenticatedAt: Date.now(), email: 'owner@example.test', emailVerifiedAt: new Date() };
const authenticated: RequestHandler = (_request, _response, next) => { Object.assign(_request, { principal }); next(); };

describe('owner-scoped review history', () => {
  it('derives a repository name only from a canonical public GitHub pull-request URL', () => {
    expect(repositoryFullNameFromPullRequestUrl('https://github.com/acme/engine/pull/17')).toBe('acme/engine');
    for (const url of [
      'http://github.com/acme/engine/pull/17',
      'https://github.com.evil/acme/engine/pull/17',
      'https://github.com/acme/%2e%2e/pull/17',
      'https://github.com/acme/engine/pull/0',
      'https://attacker@github.com/acme/engine/pull/17',
      'https://github.com/acme/engine/pull/17?redirect=evil',
    ]) expect(repositoryFullNameFromPullRequestUrl(url)).toBeNull();
  });

  it('lists historical reviews by requesting user without requiring GitHub selection', async () => {
    const review = { id: '41fdf109-33ea-40c8-a01d-f5ab018aa90c', githubRepositoryId: 987654321n, pullRequestNumber: 42,
      pullRequestTitle: 'Validate requests', status: 'COMPLETED', createdAt: new Date('2026-12-19T10:00:00Z'), findings: [],
      installationRepository: { fullName: 'acme/service' } };
    const findMany = vi.fn().mockResolvedValue([review]);
    const count = vi.fn().mockResolvedValue(1);
    const database = { review: { findMany, count } } as unknown as PrismaClient;
    const app = express();
    app.use('/api/v1/reviews', createGitHubReviewRouter({
      requireUser: authenticated,
      database,
      installations: {} as never,
      appClient: {} as never,
      generator: { generate: vi.fn() },
    }));
    app.use(errorHandler);

    const response = await request(app).get('/api/v1/reviews?page=2&perPage=10').expect(200);
    expect(response.body).toMatchObject({ total: 1, page: 2, perPage: 10, reviews: [{ id: review.id, githubRepositoryId: '987654321', repositoryFullName: 'acme/service' }] });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { requestedByUserId: principal.userId }, skip: 10, take: 10, include: expect.objectContaining({ findings: true }),
    }));
    expect(count).toHaveBeenCalledWith({ where: { requestedByUserId: principal.userId } });
  });
});
