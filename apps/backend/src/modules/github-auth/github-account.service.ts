import type { PrismaClient } from '../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { lockUserInstallationsForDisconnect } from './installation-lock';

const GITHUB_PROVIDER = 'github';

export class GitHubAccountConflictError extends Error {
  constructor() {
    super('GitHub account cannot be linked to this CodeSentinel user');
    this.name = 'GitHubAccountConflictError';
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

export interface GitHubConnectionStatus {
  connected: boolean;
  githubAccountId: string | null;
}

export class GitHubAccountService {
  constructor(private readonly db: PrismaClient) {}

  async link(userId: string, githubAccountId: string): Promise<void> {
    try {
      await this.db.$transaction(async (tx) => {
        const identityLink = await tx.account.findUnique({
          where: { provider_providerAccountId: { provider: GITHUB_PROVIDER, providerAccountId: githubAccountId } },
          select: { userId: true },
        });
        if (identityLink) {
          if (identityLink.userId !== userId) throw new GitHubAccountConflictError();
          return;
        }

        const userGitHubLink = await tx.account.findFirst({
          where: { provider: GITHUB_PROVIDER, userId },
          select: { providerAccountId: true },
        });
        if (userGitHubLink) throw new GitHubAccountConflictError();

        await tx.account.create({
          data: { provider: GITHUB_PROVIDER, providerAccountId: githubAccountId, userId },
        });
      });
    } catch (error: unknown) {
      if (error instanceof GitHubAccountConflictError) throw error;
      if (!isUniqueConstraintError(error)) throw error;

      // Resolve concurrent insert races without transferring or replacing ownership.
      const identityLink = await this.db.account.findUnique({
        where: { provider_providerAccountId: { provider: GITHUB_PROVIDER, providerAccountId: githubAccountId } },
        select: { userId: true },
      });
      if (identityLink?.userId === userId) return;
      throw new GitHubAccountConflictError();
    }
  }

  async getConnection(userId: string): Promise<GitHubConnectionStatus> {
    const account = await this.db.account.findFirst({
      where: { userId, provider: GITHUB_PROVIDER },
      select: { providerAccountId: true },
    });
    return account
      ? { connected: true, githubAccountId: account.providerAccountId }
      : { connected: false, githubAccountId: null };
  }

  async disconnect(userId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const installations = await lockUserInstallationsForDisconnect(tx, userId);
      if (installations.length) {
        await tx.review.updateMany({
          where: { requestedByUserId: userId, installationId: { in: installations.map(({ installationId }) => installationId) }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
          data: { status: 'FAILED', failureCode: 'GITHUB_DISCONNECTED', completedAt: new Date(), leaseExpiresAt: null },
        });
      }
      await tx.userRepository.deleteMany({ where: { userId } });
      await tx.userGitHubInstallation.deleteMany({ where: { userId } });
      await tx.account.deleteMany({ where: { userId, provider: GITHUB_PROVIDER } });
    });
  }
}

export const githubAccountService = new GitHubAccountService(prisma);
