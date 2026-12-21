import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { UserAuthTokenPurpose } from '../../generated/prisma/client';
import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';

export interface SmtpErrorDiagnostic {
  errorName: string;
  code?: string;
  command?: string;
  responseCode?: number;
  syscall?: string;
  addressFamily?: 'IPv4' | 'IPv6';
  port?: number;
  errors?: SmtpErrorDiagnostic[];
  cause?: SmtpErrorDiagnostic;
}

interface TokenInvalidationStore {
  updateMany(args: {
    where: { tokenDigest: string; purpose: UserAuthTokenPurpose; consumedAt: null };
    data: { consumedAt: Date };
  }): Promise<unknown>;
}

interface SafeLogger {
  warn(fields: { operation: string; failureStage: string; errorName: string; errorClass: string; smtpError?: SmtpErrorDiagnostic }, message: string): void;
  error(fields: { operation: string; failureStage: string; errorName: string; errorClass: string; smtpError?: SmtpErrorDiagnostic }, message: string): void;
}

export interface AuthEmailDeliveryContext {
  operation: string;
}

function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name : undefined;
  return name && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'UnknownError';
}

function safeString(value: unknown, pattern: RegExp, maxLength = 40): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toUpperCase();
  return normalized.length <= maxLength && pattern.test(normalized) ? normalized : undefined;
}

function safeCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase();
  const commands = ['MAIL FROM', 'RCPT TO', 'STARTTLS', 'AUTH', 'CONNECT', 'CONN', 'EHLO', 'HELO', 'DATA', 'RSET', 'QUIT', 'NOOP', 'VRFY'];
  return commands.find((command) => normalized === command || normalized.startsWith(`${command} `));
}

function errorField(error: unknown, key: string): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as Record<string, unknown>)[key];
}

const knownSmtpErrorCodes = new Set([
  'EAUTH', 'ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'EDNS', 'EAI_AGAIN', 'EAI_FAIL',
  'EENVELOPE', 'EHOSTUNREACH', 'EMESSAGE', 'ENETUNREACH', 'ENOTFOUND', 'ESOCKET', 'ETIMEDOUT', 'ETLS',
]);

export function smtpErrorDiagnostic(error: unknown): SmtpErrorDiagnostic {
  let visited = 0;
  const summarize = (current: unknown, depth: number): SmtpErrorDiagnostic => {
    visited += 1;
    const rawName = errorField(current, 'name');
    const name = typeof rawName === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(rawName)
      ? rawName
      : 'UnknownError';
    const result: SmtpErrorDiagnostic = { errorName: name };
    const rawCode = safeString(errorField(current, 'code'), /^[A-Z][A-Z0-9_-]*$/);
    if (rawCode && knownSmtpErrorCodes.has(rawCode)) result.code = rawCode;

    const command = safeCommand(errorField(current, 'command'));
    if (command) result.command = command;

    const responseCode = errorField(current, 'responseCode');
    if (typeof responseCode === 'number' && Number.isInteger(responseCode) && responseCode >= 100 && responseCode <= 599) {
      result.responseCode = responseCode;
    }

    const syscall = safeString(errorField(current, 'syscall'), /^[A-Z][A-Z0-9_-]*$/);
    if (syscall && ['CONNECT', 'GETADDRINFO', 'WRITE', 'READ', 'WRITEV', 'TLS', 'LOOKUP'].includes(syscall)) {
      result.syscall = syscall.toLowerCase();
    }

    const address = errorField(current, 'address');
    if (typeof address === 'string') {
      const family = isIP(address);
      if (family === 4) result.addressFamily = 'IPv4';
      if (family === 6) result.addressFamily = 'IPv6';
    }

    const port = errorField(current, 'port');
    if (typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535) result.port = port;

    if (depth < 4 && visited < 8) {
      const errors = errorField(current, 'errors');
      if (Array.isArray(errors) && errors.length > 0) {
        result.errors = errors.slice(0, 8 - visited).map((nested) => summarize(nested, depth + 1));
      }
      const cause = errorField(current, 'cause');
      if (cause && visited < 8) result.cause = summarize(cause, depth + 1);
    }
    return result;
  };
  return summarize(error, 0);
}

function safeLog(log: SafeLogger, level: 'warn' | 'error', fields: {
  operation: string;
  failureStage: string;
  errorName: string;
  errorClass: string;
  smtpError?: SmtpErrorDiagnostic;
}, message: string): void {
  try { log[level](fields, message); } catch { /* Logging must not create an unhandled background rejection. */ }
}

export function scheduleAuthEmailDelivery(
  deliver: () => Promise<void>,
  token: string,
  purpose: UserAuthTokenPurpose,
  tokenStore: TokenInvalidationStore = prisma.userAuthToken,
  log: SafeLogger = logger,
  context: AuthEmailDeliveryContext = { operation: 'authentication' },
): Promise<void> {
  const digest = createHash('sha256').update(token).digest('hex');
  return Promise.resolve()
    .then(deliver)
    .catch(async (deliveryError: unknown) => {
      safeLog(log, 'warn', {
        operation: context.operation,
        failureStage: 'email_delivery',
        errorName: errorName(deliveryError),
        errorClass: errorName(deliveryError),
        smtpError: smtpErrorDiagnostic(deliveryError),
      }, 'Authentication email delivery failed');
      try {
        await tokenStore.updateMany({
          where: { tokenDigest: digest, purpose, consumedAt: null },
          data: { consumedAt: new Date() },
        });
      } catch (invalidationError: unknown) {
        safeLog(log, 'error', {
          operation: context.operation,
          failureStage: 'email_token_invalidation',
          errorName: errorName(invalidationError),
          errorClass: errorName(invalidationError),
        }, 'Authentication email token invalidation failed');
      }
    })
    .catch((unexpectedError: unknown) => {
      safeLog(log, 'error', {
        operation: context.operation,
        failureStage: 'email_delivery_task',
        errorName: errorName(unexpectedError),
        errorClass: errorName(unexpectedError),
      }, 'Authentication email task failed');
    });
}
