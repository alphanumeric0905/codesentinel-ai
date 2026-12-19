import type { PrismaClient } from '../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { githubIdBigInt } from './github-id';
import type { GitHubUserInstallation } from './github-oauth.client';
import type { InstallationRepository } from './github-app.client';

export class GitHubInstallationConflictError extends Error {
  constructor() {
    super('GitHub installation cannot be associated with this CodeSentinel user');
    this.name = 'GitHubInstallationConflictError';
  }
}

export class GitHubInstallationNotFoundError extends Error {
  constructor() {
    super('GitHub installation was not found');
    this.name = 'GitHubInstallationNotFoundError';
  }
}

export class GitHubInstallationSuspendedError extends Error {
  constructor() {
    super('GitHub installation is suspended');
    this.name = 'GitHubInstallationSuspendedError';
  }
}

export class GitHubRepositorySelectionError extends Error {
  constructor() {
    super('One or more repositories are not accessible through this GitHub installation');
    this.name = 'GitHubRepositorySelectionError';
  }
}

export interface VerifiedInstallation extends GitHubUserInstallation {
  githubInstallationId: bigint;
  githubAccountId: bigint;
}

export interface SerializedInstallation {
  id: string;
  githubInstallationId: string;
  githubAccountId: string;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  suspendedAt: Date | null;
  verifiedAt: Date;
}

export interface SerializedInstallationRepository extends InstallationRepository {
  accessible: boolean;
  lastSeenAt: Date;
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

function installationData(installation: VerifiedInstallation) {
  return {
    githubAccountId: installation.githubAccountId,
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    repositorySelection: installation.repositorySelection,
    suspendedAt: installation.suspendedAt,
    verifiedAt: new Date(),
  };
}

function serializeInstallation(installation: {
  id: string;
  githubInstallationId: bigint;
  githubAccountId: bigint;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  suspendedAt: Date | null;
  verifiedAt: Date;
}): SerializedInstallation {
  return {
    id: installation.id,
    githubInstallationId: installation.githubInstallationId.toString(),
    githubAccountId: installation.githubAccountId.toString(),
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    repositorySelection: installation.repositorySelection,
    suspendedAt: installation.suspendedAt,
    verifiedAt: installation.verifiedAt,
  };
}

function serializeRepository(repository: {
  githubRepositoryId: bigint;
  ownerLogin: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  htmlUrl: string;
  defaultBranch: string | null;
  archived: boolean;
  accessible: boolean;
  lastSeenAt: Date;
}): SerializedInstallationRepository {
  return {
    id: repository.githubRepositoryId.toString(),
    ownerLogin: repository.ownerLogin,
    name: repository.name,
    fullName: repository.fullName,
    isPrivate: repository.isPrivate,
    htmlUrl: repository.htmlUrl,
    defaultBranch: repository.defaultBranch,
    archived: repository.archived,
    accessible: repository.accessible,
    lastSeenAt: repository.lastSeenAt,
  };
}

export class GitHubInstallationService {
  constructor(private readonly db: PrismaClient) {}

  async associateVerifiedInstallation(userId: string, installation: VerifiedInstallation, repositories: InstallationRepository[]): Promise<void> {
    const installationId = installation.githubInstallationId;
    try {
      await this.db.$transaction(async (tx) => {
        const storedInstallation = await tx.gitHubInstallation.upsert({
          where: { githubInstallationId: installationId },
          create: { githubInstallationId: installationId, ...installationData(installation) },
          update: installationData(installation),
        });
        const currentOwner = await tx.userGitHubInstallation.findUnique({
          where: { installationId: storedInstallation.id },
          select: { userId: true },
        });
        if (currentOwner && currentOwner.userId !== userId) throw new GitHubInstallationConflictError();
        if (!currentOwner) {
          await tx.userGitHubInstallation.create({ data: { userId, installationId: storedInstallation.id } });
        }

        await tx.gitHubInstallationRepository.updateMany({
          where: { installationId: storedInstallation.id },
          data: { accessible: false },
        });
        const lastSeenAt = new Date();
        for (const repository of repositories) {
          const githubRepositoryId = githubIdBigInt(repository.id);
          await tx.gitHubInstallationRepository.upsert({
            where: { installationId_githubRepositoryId: { installationId: storedInstallation.id, githubRepositoryId } },
            create: {
              installationId: storedInstallation.id,
              githubRepositoryId,
              ownerLogin: repository.ownerLogin,
              name: repository.name,
              fullName: repository.fullName,
              isPrivate: repository.isPrivate,
              htmlUrl: repository.htmlUrl,
              defaultBranch: repository.defaultBranch,
              archived: repository.archived,
              accessible: true,
              lastSeenAt,
            },
            update: {
              ownerLogin: repository.ownerLogin,
              name: repository.name,
              fullName: repository.fullName,
              isPrivate: repository.isPrivate,
              htmlUrl: repository.htmlUrl,
              defaultBranch: repository.defaultBranch,
              archived: repository.archived,
              accessible: true,
              lastSeenAt,
            },
          });
        }
      });
    } catch (error: unknown) {
      if (error instanceof GitHubInstallationConflictError) throw error;
      if (!isUniqueConstraintError(error)) throw error;
      const storedInstallation = await this.db.gitHubInstallation.findUnique({ where: { githubInstallationId: installationId }, select: { id: true } });
      if (!storedInstallation) throw new GitHubInstallationConflictError();
      const owner = await this.db.userGitHubInstallation.findUnique({ where: { installationId: storedInstallation.id }, select: { userId: true } });
      if (owner?.userId === userId) return;
      throw new GitHubInstallationConflictError();
    }
  }

  async listForUser(userId: string): Promise<SerializedInstallation[]> {
    const rows = await this.db.userGitHubInstallation.findMany({
      where: { userId },
      include: { installation: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => serializeInstallation(row.installation));
  }

  async findOwned(userId: string, externalInstallationId: string) {
    const githubInstallationId = githubIdBigInt(externalInstallationId);
    const row = await this.db.gitHubInstallation.findFirst({
      where: { githubInstallationId, userAssociations: { some: { userId } } },
      include: { userAssociations: true },
    });
    if (!row) throw new GitHubInstallationNotFoundError();
    return row;
  }

  async syncRepositories(userId: string, externalInstallationId: string, repositories: InstallationRepository[]): Promise<SerializedInstallationRepository[]> {
    const installation = await this.findOwned(userId, externalInstallationId);
    return this.db.$transaction(async (tx) => {
      const owner = await tx.userGitHubInstallation.findUnique({
        where: { userId_installationId: { userId, installationId: installation.id } },
        select: { createdAt: true },
      });
      if (!owner) throw new GitHubInstallationNotFoundError();
      const lockedOwner = await tx.userGitHubInstallation.updateMany({
        where: { userId, installationId: installation.id },
        data: { createdAt: owner.createdAt },
      });
      if (lockedOwner.count !== 1) throw new GitHubInstallationNotFoundError();
      await tx.gitHubInstallation.update({ where: { id: installation.id }, data: { suspendedAt: null } });
      await tx.gitHubInstallationRepository.updateMany({ where: { installationId: installation.id }, data: { accessible: false } });
      const lastSeenAt = new Date();
      const result: SerializedInstallationRepository[] = [];
      for (const repository of repositories) {
        const githubRepositoryId = githubIdBigInt(repository.id);
        const row = await tx.gitHubInstallationRepository.upsert({
          where: { installationId_githubRepositoryId: { installationId: installation.id, githubRepositoryId } },
          create: {
            installationId: installation.id,
            githubRepositoryId,
            ownerLogin: repository.ownerLogin,
            name: repository.name,
            fullName: repository.fullName,
            isPrivate: repository.isPrivate,
            htmlUrl: repository.htmlUrl,
            defaultBranch: repository.defaultBranch,
            archived: repository.archived,
            accessible: true,
            lastSeenAt,
          },
          update: {
            ownerLogin: repository.ownerLogin,
            name: repository.name,
            fullName: repository.fullName,
            isPrivate: repository.isPrivate,
            htmlUrl: repository.htmlUrl,
            defaultBranch: repository.defaultBranch,
            archived: repository.archived,
            accessible: true,
            lastSeenAt,
          },
        });
        result.push(serializeRepository(row));
      }
      return result;
    });
  }

  async selectedInstallationIdsForUser(userId: string): Promise<string[]> {
    const selections = await this.db.userRepository.findMany({
      where: { userId, userInstallation: { userId } },
      select: { userInstallation: { select: { installation: { select: { githubInstallationId: true } } } } },
      distinct: ['installationId'],
    });
    return selections.map((selection) => selection.userInstallation.installation.githubInstallationId.toString());
  }

  async markRepositoriesInaccessible(userId: string, externalInstallationId: string, suspended = false): Promise<void> {
    const installation = await this.findOwned(userId, externalInstallationId);
    await this.db.$transaction(async (tx) => {
      const owner = await tx.userGitHubInstallation.findUnique({
        where: { userId_installationId: { userId, installationId: installation.id } },
        select: { createdAt: true },
      });
      if (!owner) throw new GitHubInstallationNotFoundError();
      const lockedOwner = await tx.userGitHubInstallation.updateMany({
        where: { userId, installationId: installation.id },
        data: { createdAt: owner.createdAt },
      });
      if (lockedOwner.count !== 1) throw new GitHubInstallationNotFoundError();
      await tx.gitHubInstallationRepository.updateMany({
        where: { installationId: installation.id },
        data: { accessible: false },
      });
      if (suspended) {
        await tx.gitHubInstallation.update({ where: { id: installation.id }, data: { suspendedAt: new Date() } });
      }
    });
  }

  async replaceSelection(userId: string, externalInstallationId: string, repositoryIds: string[]): Promise<SerializedInstallationRepository[]> {
    const installation = await this.findOwned(userId, externalInstallationId);
    if (installation.suspendedAt) throw new GitHubInstallationSuspendedError();
    const ids = repositoryIds.map(githubIdBigInt);
    return this.db.$transaction(async (tx) => {
      const available = await tx.gitHubInstallationRepository.findMany({
        where: { installationId: installation.id, githubRepositoryId: { in: ids }, accessible: true },
      });
      if (available.length !== ids.length) throw new GitHubRepositorySelectionError();
      await tx.userRepository.deleteMany({ where: { userId, installationId: installation.id } });
      if (ids.length) {
        await tx.userRepository.createMany({ data: ids.map((githubRepositoryId) => ({ userId, installationId: installation.id, githubRepositoryId })) });
      }
      return available.map(serializeRepository);
    });
  }

  async selectedForUser(userId: string): Promise<Array<SerializedInstallationRepository & { installationId: string; githubInstallationId: string }>> {
    const selections = await this.db.userRepository.findMany({
      where: { userId, installationRepository: { accessible: true }, userInstallation: { userId } },
      include: { installationRepository: true, userInstallation: { include: { installation: true } } },
      orderBy: { selectedAt: 'asc' },
    });
    return selections.map((selection) => ({
      ...serializeRepository(selection.installationRepository),
      installationId: selection.installationId,
      githubInstallationId: selection.userInstallation.installation.githubInstallationId.toString(),
    }));
  }

  async findSelectedRepositoryForUser(userId: string, externalRepositoryId: string) {
    const githubRepositoryId = githubIdBigInt(externalRepositoryId);
    const selection = await this.db.userRepository.findFirst({
      // Cached accessibility is not authorization. M4 rechecks this selected row
      // against GitHub before exposing metadata or using it for PR operations.
      where: { userId, githubRepositoryId, userInstallation: { userId } },
      include: { installationRepository: true, userInstallation: { include: { installation: true } } },
    });
    if (!selection) throw new GitHubInstallationNotFoundError();
    return {
      ...serializeRepository(selection.installationRepository),
      installationId: selection.installationId,
      githubInstallationId: selection.userInstallation.installation.githubInstallationId.toString(),
    };
  }

  async updateSelectedRepositoryAccess(userId: string, externalInstallationId: string, externalRepositoryId: string, repository: InstallationRepository | null) {
    const installation = await this.findOwned(userId, externalInstallationId);
    const githubRepositoryId = githubIdBigInt(externalRepositoryId);
    return this.db.$transaction(async (tx) => {
      const owner = await tx.userGitHubInstallation.findUnique({
        where: { userId_installationId: { userId, installationId: installation.id } }, select: { createdAt: true },
      });
      if (!owner) throw new GitHubInstallationNotFoundError();
      const lockedOwner = await tx.userGitHubInstallation.updateMany({
        where: { userId, installationId: installation.id }, data: { createdAt: owner.createdAt },
      });
      if (lockedOwner.count !== 1) throw new GitHubInstallationNotFoundError();
      const selected = await tx.userRepository.findUnique({
        where: { userId_installationId_githubRepositoryId: { userId, installationId: installation.id, githubRepositoryId } },
        select: { githubRepositoryId: true },
      });
      if (!selected) throw new GitHubInstallationNotFoundError();
      if (!repository) {
        await tx.gitHubInstallationRepository.updateMany({
          where: { installationId: installation.id, githubRepositoryId }, data: { accessible: false },
        });
        return null;
      }
      const row = await tx.gitHubInstallationRepository.update({
        where: { installationId_githubRepositoryId: { installationId: installation.id, githubRepositoryId } },
        data: { ownerLogin: repository.ownerLogin, name: repository.name, fullName: repository.fullName,
          isPrivate: repository.isPrivate, htmlUrl: repository.htmlUrl, defaultBranch: repository.defaultBranch,
          archived: repository.archived, accessible: true, lastSeenAt: new Date() },
      });
      return { ...serializeRepository(row), installationId: installation.id, githubInstallationId: installation.githubInstallationId.toString() };
    });
  }
}

export const githubInstallationService = new GitHubInstallationService(prisma);
