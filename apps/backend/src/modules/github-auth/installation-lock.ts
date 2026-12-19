import type { Prisma } from '../../generated/prisma/client';

/**
 * A no-op UPDATE takes and retains PostgreSQL's row-level write lock until the
 * surrounding transaction ends. This shared helper keeps review creation and
 * completion serialized with the ordered locks taken by GitHub disconnect.
 */
export async function lockVerifiedUserInstallation(
  tx: Prisma.TransactionClient,
  userId: string,
  installationId: string,
): Promise<boolean> {
  const association = await tx.userGitHubInstallation.findUnique({
    where: { userId_installationId: { userId, installationId } },
    select: { createdAt: true },
  });
  if (!association) return false;

  const locked = await tx.userGitHubInstallation.updateMany({
    where: { userId, installationId },
    // Preserve the value while obtaining the row lock.
    data: { createdAt: association.createdAt },
  });
  if (locked.count !== 1) return false;

  const linkedAccount = await tx.account.findFirst({
    where: { userId, provider: 'github' },
    select: { id: true },
  });
  return linkedAccount !== null;
}

export async function lockUserInstallationsForDisconnect(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<Array<{ installationId: string }>> {
  const associations = await tx.userGitHubInstallation.findMany({
    where: { userId },
    orderBy: { installationId: 'asc' },
    select: { installationId: true, createdAt: true },
  });
  const locked: Array<{ installationId: string }> = [];
  for (const association of associations) {
    const result = await tx.userGitHubInstallation.updateMany({
      where: { userId, installationId: association.installationId },
      // Lock rows in the same installationId order used by every disconnect.
      data: { createdAt: association.createdAt },
    });
    if (result.count === 1) locked.push({ installationId: association.installationId });
  }
  return locked;
}
