import { logger } from '../../config/logger';

interface BackgroundTaskLogger {
  error(fields: { errorName: string }, message: string): void;
}

export type AuthBackgroundTask = () => Promise<void>;
export type AuthBackgroundScheduler = (task: AuthBackgroundTask) => boolean;

function logFailure(log: BackgroundTaskLogger, error: unknown): void {
  try {
    log.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Authentication background task failed');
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
