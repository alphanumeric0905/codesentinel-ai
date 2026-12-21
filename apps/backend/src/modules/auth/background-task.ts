import { logger } from '../../config/logger';

interface BackgroundTaskLogger {
  error(fields: {
    operation: string;
    failureStage: string;
    errorClass: string;
    errorCode?: string;
    causes?: SafeErrorCause[];
  }, message: string): void;
}

interface SafeErrorCause {
  errorClass: string;
  errorCode?: string;
  causes?: SafeErrorCause[];
}

export class AuthBackgroundTaskFailure extends Error {
  constructor(
    readonly operation: string,
    readonly failureStage: string,
    readonly originalError: unknown,
  ) {
    super('Authentication background task operation failed');
    this.name = 'AuthBackgroundTaskFailure';
  }
}

export async function runAuthBackgroundStage<T>(
  operation: string,
  failureStage: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    throw new AuthBackgroundTaskFailure(operation, failureStage, error);
  }
}

function safeErrorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : undefined;
  return name && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(name) ? name : 'UnknownError';
}

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && (/^P\d{4}$/.test(code) || /^(?:E[A-Z0-9_]{2,30}|ERR_[A-Z0-9_]{2,30})$/.test(code))
    ? code
    : undefined;
}

function safeErrorCause(error: unknown, depth = 0, budget = { count: 0 }): SafeErrorCause {
  budget.count += 1;
  const diagnostic: SafeErrorCause = { errorClass: safeErrorClass(error) };
  const code = safeErrorCode(error);
  if (code) diagnostic.errorCode = code;

  if (typeof error !== 'object' || error === null || depth >= 4 || budget.count >= 8) return diagnostic;
  const nested: unknown[] = [];
  const cause = (error as { cause?: unknown }).cause;
  if (cause) nested.push(cause);
  const errors = (error as { errors?: unknown }).errors;
  if (Array.isArray(errors)) nested.push(...errors.slice(0, 8 - budget.count));
  if (nested.length > 0) {
    diagnostic.causes = nested.slice(0, 8 - budget.count).map((item) => safeErrorCause(item, depth + 1, budget));
  }
  return diagnostic;
}

export type AuthBackgroundTask = () => Promise<void>;
export type AuthBackgroundScheduler = (task: AuthBackgroundTask) => boolean;

function logFailure(log: BackgroundTaskLogger, error: unknown): void {
  const contextualFailure = error instanceof AuthBackgroundTaskFailure ? error : undefined;
  const operationError = contextualFailure?.originalError ?? error;
  try {
    log.error({
      operation: contextualFailure?.operation ?? 'authentication_background_task',
      failureStage: contextualFailure?.failureStage ?? 'background_task',
      ...safeErrorCause(operationError),
    }, 'Authentication background task failed');
  } catch { /* Background logging must not create an unhandled rejection. */ }
}

export async function runAuthBackgroundTask(task: AuthBackgroundTask, log: BackgroundTaskLogger = logger): Promise<void> {
  try {
    await task();
  } catch (error: unknown) {
    logFailure(log, error);
  }
}

export function createAuthBackgroundScheduler(maxConcurrent: number, log: BackgroundTaskLogger = logger): AuthBackgroundScheduler {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError('maxConcurrent must be a positive integer');
  let active = 0;

  return (task) => {
    if (active >= maxConcurrent) return false;
    active += 1;
    void runAuthBackgroundTask(task, log).then(
      () => { active -= 1; },
      (error: unknown) => { logFailure(log, error); active -= 1; },
    );
    return true;
  };
}

export const scheduleAuthBackgroundTask = createAuthBackgroundScheduler(16);
