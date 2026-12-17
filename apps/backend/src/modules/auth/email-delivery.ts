import { createHash } from 'node:crypto';
import type { UserAuthTokenPurpose } from '../../generated/prisma/client';
import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';

interface TokenInvalidationStore {
  updateMany(args: {
    where: { tokenDigest: string; purpose: UserAuthTokenPurpose; consumedAt: null };
    data: { consumedAt: Date };
  }): Promise<unknown>;
}

interface SafeLogger {
  warn(fields: { errorName: string }, message: string): void;
  error(fields: { errorName: string }, message: string): void;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function safeLog(log: SafeLogger, level: 'warn' | 'error', fields: { errorName: string }, message: string): void {
  try { log[level](fields, message); } catch { /* Logging must not create an unhandled background rejection. */ }
}

export function scheduleAuthEmailDelivery(
  deliver: () => Promise<void>,
  token: string,
  purpose: UserAuthTokenPurpose,
  tokenStore: TokenInvalidationStore = prisma.userAuthToken,
  log: SafeLogger = logger,
): Promise<void> {
  const digest = createHash('sha256').update(token).digest('hex');
  return Promise.resolve()
    .then(deliver)
    .catch(async (deliveryError: unknown) => {
      safeLog(log, 'warn', { errorName: errorName(deliveryError) }, 'Authentication email delivery failed');
      try {
        await tokenStore.updateMany({
          where: { tokenDigest: digest, purpose, consumedAt: null },
          data: { consumedAt: new Date() },
        });
      } catch (invalidationError: unknown) {
        safeLog(log, 'error', { errorName: errorName(invalidationError) }, 'Authentication email token invalidation failed');
      }
    })
    .catch((unexpectedError: unknown) => {
      safeLog(log, 'error', { errorName: errorName(unexpectedError) }, 'Authentication email task failed');
    });
}
