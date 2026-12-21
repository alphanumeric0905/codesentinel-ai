import type { Request, RequestHandler, Response } from 'express';
import { performance } from 'node:perf_hooks';
import { logger } from '../../config/logger';

export interface ReviewDiagnosticLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface SafeProviderDiagnostic {
  category: string;
  sdkErrorClass?: string;
  httpStatus?: number;
  networkCode?: string;
}

export const RETRYABLE_GEMINI_HTTP_STATUSES = new Set([500, 502, 503, 504, 529]);
export const GEMINI_RETRY_MAX_ATTEMPTS = 3;
export const GEMINI_RETRY_INITIAL_DELAY_MS = 500;
export const GEMINI_RETRY_MAX_DELAY_MS = 1_000;
export const GEMINI_RETRY_JITTER_MS = 250;

export function isRetryableGeminiStatus(status: number | undefined): boolean {
  return status !== undefined && RETRYABLE_GEMINI_HTTP_STATUSES.has(status);
}

const allowedNetworkCodes = new Set([
  'ABORT_ERR',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function objectField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try { return (value as Record<string, unknown>)[key]; } catch { return undefined; }
}

function safeClassName(value: unknown): string | undefined {
  if (!(value instanceof Error)) return undefined;
  const name = value.name || value.constructor.name;
  return /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(name) ? name : undefined;
}

function safeNetworkCode(value: unknown): string | undefined {
  const rawCode = objectField(value, 'code');
  return typeof rawCode === 'string' && allowedNetworkCodes.has(rawCode.toUpperCase())
    ? rawCode.toUpperCase()
    : undefined;
}

function numericStatus(value: unknown): number | undefined {
  const candidates = [
    objectField(value, 'statusCode'),
    objectField(value, 'status'),
    objectField(objectField(value, 'rawResponse'), 'status'),
    objectField(objectField(objectField(value, 'httpMeta'), 'response'), 'status'),
  ];
  return candidates.find((status): status is number => typeof status === 'number'
    && Number.isInteger(status) && status >= 100 && status <= 599);
}

function nestedErrors(value: unknown): unknown[] {
  const output: unknown[] = [];
  const cause = objectField(value, 'cause');
  if (cause) output.push(cause);
  const errors = objectField(value, 'errors');
  if (Array.isArray(errors)) output.push(...errors);
  return output;
}

export function inspectGeminiError(error: unknown): SafeProviderDiagnostic {
  const rootStatus = numericStatus(error);
  const rootClass = safeClassName(error);
  const visited = new Set<unknown>();
  const queue = [error];
  let networkCode: string | undefined;
  let timeoutFound = false;
  let firstStatus = rootStatus;
  let firstSdkClass = rootClass;

  while (queue.length > 0 && visited.size < 8) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const currentClass = safeClassName(current);
    const status = numericStatus(current);
    if (firstStatus === undefined && status !== undefined) firstStatus = status;
    if (!firstSdkClass && currentClass) firstSdkClass = currentClass;
    const code = safeNetworkCode(current);
    if (!networkCode && code) networkCode = code;
    if (currentClass && /(?:timeout|abort)/i.test(currentClass)) timeoutFound = true;
    for (const nested of nestedErrors(current)) {
      if (!visited.has(nested)) queue.push(nested);
    }
  }

  const category = firstStatus === 429 ? 'rate_limited'
    : firstStatus === 401 || firstStatus === 403 ? 'unauthorized'
      : firstStatus !== undefined && firstStatus >= 500 ? 'provider_5xx'
        : timeoutFound || networkCode === 'ETIMEDOUT' || networkCode?.includes('TIMEOUT') || networkCode === 'ABORT_ERR'
          ? 'timeout'
          : networkCode ? 'network' : 'provider';

  return {
    category,
    ...(firstSdkClass ? { sdkErrorClass: firstSdkClass } : {}),
    ...(firstStatus !== undefined ? { httpStatus: firstStatus } : {}),
    ...(networkCode ? { networkCode } : {}),
  };
}

export async function measureReviewStage<T>(
  stage: string,
  requestId: unknown,
  work: () => Promise<T>,
  log: ReviewDiagnosticLogger = logger,
  now: () => number = () => performance.now(),
  inspectFailure?: (error: unknown) => SafeProviderDiagnostic | undefined,
): Promise<T> {
  const startedAt = now();
  const safeRequestId = typeof requestId === 'string' || typeof requestId === 'number' ? requestId : undefined;
  const baseFields = { stage, ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}) };
  log.info({ ...baseFields, event: 'started' }, 'Review stage started');
  try {
    const result = await work();
    log.info({ ...baseFields, event: 'completed', elapsedMs: Math.max(0, Math.round(now() - startedAt)) }, 'Review stage completed');
    return result;
  } catch (error: unknown) {
    const diagnostic = inspectFailure?.(error);
    log.warn({
      ...baseFields,
      event: 'failed',
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      ...(diagnostic ? { provider: diagnostic } : {}),
    }, 'Review stage failed');
    throw error;
  }
}

export function reviewRequestTiming(log: ReviewDiagnosticLogger = logger, now: () => number = () => performance.now()): RequestHandler {
  return (request: Request, response: Response, next) => {
    const startedAt = now();
    const rawRequestId: unknown = request.id;
    const requestId = typeof rawRequestId === 'string' || typeof rawRequestId === 'number' ? rawRequestId : undefined;
    log.info({ stage: 'review_http_request', event: 'started', ...(requestId !== undefined ? { requestId } : {}) }, 'Review request started');
    let logged = false;
    const finish = (event: 'completed' | 'closed') => {
      if (logged) return;
      logged = true;
      log.info({
        stage: 'review_http_request',
        event,
        statusCode: response.statusCode,
        elapsedMs: Math.max(0, Math.round(now() - startedAt)),
        ...(requestId !== undefined ? { requestId } : {}),
      }, 'Review request finished');
    };
    response.once('finish', () => finish('completed'));
    response.once('close', () => finish(response.writableEnded ? 'completed' : 'closed'));
    next();
  };
}

export async function withGeminiTransientRetries<T>(options: {
  requestId?: unknown;
  timeoutMs: number;
  call: (attemptTimeoutMs: number) => Promise<T>;
  log?: ReviewDiagnosticLogger;
  now?: () => number;
  sleep?: (durationMs: number) => Promise<void>;
  random?: () => number;
}): Promise<T> {
  const log = options.log ?? logger;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((durationMs: number) => new Promise<void>((resolve) => setTimeout(resolve, durationMs)));
  const random = options.random ?? Math.random;
  const safeRequestId = typeof options.requestId === 'string' || typeof options.requestId === 'number' ? options.requestId : undefined;
  const startedAt = now();
  const deadlineAt = startedAt + Math.max(0, options.timeoutMs);
  let lastError: unknown;

  for (let attempt = 1; attempt <= GEMINI_RETRY_MAX_ATTEMPTS; attempt += 1) {
    const attemptTimeoutMs = Math.floor(deadlineAt - now());
    if (attemptTimeoutMs <= 0) {
      if (lastError !== undefined) throw lastError;
      throw new Error('Gemini request deadline expired before an attempt could start');
    }
    const attemptStartedAt = now();
    log.info({
      stage: 'gemini_provider_attempt',
      event: 'started',
      attempt,
      ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
    }, 'Gemini provider attempt started');

    try {
      const result = await options.call(attemptTimeoutMs);
      const response = objectField(result, 'sdkHttpResponse');
      const responseStatus = objectField(objectField(response, 'responseInternal'), 'status');
      log.info({
        stage: 'gemini_provider_attempt',
        event: 'completed',
        attempt,
        elapsedMs: Math.max(0, Math.round(now() - attemptStartedAt)),
        ...(typeof responseStatus === 'number' ? { httpStatus: responseStatus } : {}),
        ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
      }, 'Gemini provider attempt completed');
      return result;
    } catch (error: unknown) {
      lastError = error;
      const diagnostic = inspectGeminiError(error);
      log.warn({
        stage: 'gemini_provider_attempt',
        event: 'failed',
        attempt,
        elapsedMs: Math.max(0, Math.round(now() - attemptStartedAt)),
        provider: diagnostic,
        ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
      }, 'Gemini provider attempt failed');

      if (attempt >= GEMINI_RETRY_MAX_ATTEMPTS || !isRetryableGeminiStatus(diagnostic.httpStatus)) throw error;
      const exponentialDelay = Math.min(GEMINI_RETRY_MAX_DELAY_MS, GEMINI_RETRY_INITIAL_DELAY_MS * (2 ** (attempt - 1)));
      const backoffMs = exponentialDelay + Math.floor(Math.max(0, Math.min(0.999_999, random())) * (GEMINI_RETRY_JITTER_MS + 1));
      const remainingMs = deadlineAt - now();
      if (remainingMs <= backoffMs) {
        log.warn({
          stage: 'gemini_provider_attempt',
          event: 'retry_skipped_deadline',
          attempt,
          elapsedMs: Math.max(0, Math.round(now() - attemptStartedAt)),
          backoffMs,
          remainingMs: Math.max(0, Math.floor(remainingMs)),
          provider: diagnostic,
          ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
        }, 'Gemini retry skipped because the request deadline is near');
        throw error;
      }
      log.info({
        stage: 'gemini_provider_attempt',
        event: 'retry_scheduled',
        attempt,
        nextAttempt: attempt + 1,
        backoffMs,
        remainingMs: Math.floor(remainingMs),
        provider: diagnostic,
        ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
      }, 'Gemini transient retry scheduled');
      await sleep(backoffMs);
    }
  }
  throw lastError;
}
