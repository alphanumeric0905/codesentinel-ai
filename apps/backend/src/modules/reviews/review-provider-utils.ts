import { logger } from '../../config/logger';
import { inspectGeminiError } from './review-diagnostics';
import { ReviewProviderError, type ProviderDiagnostic, type ReviewProviderName } from './review-contract';

export function safeTransportDiagnostic(error: unknown): ProviderDiagnostic {
  const inspected = inspectGeminiError(error);
  return {
    category: inspected.category,
    ...(inspected.httpStatus === undefined ? {} : { httpStatus: inspected.httpStatus }),
    ...(inspected.networkCode === undefined ? {} : { networkCode: inspected.networkCode }),
    ...(inspected.sdkErrorClass === undefined ? {} : { errorClass: inspected.sdkErrorClass }),
  };
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && /(?:abort|timeout)/i.test(error.name);
}

export function providerError(
  provider: ReviewProviderName,
  model: string,
  kind: ConstructorParameters<typeof ReviewProviderError>[2],
  category: string,
  httpStatus?: number,
  cause?: unknown,
): ReviewProviderError {
  const transport = cause === undefined ? undefined : safeTransportDiagnostic(cause);
  return new ReviewProviderError(provider, model, kind, {
    category,
    ...(httpStatus === undefined ? transport?.httpStatus === undefined ? {} : { httpStatus: transport.httpStatus } : { httpStatus }),
    ...(transport?.networkCode === undefined ? {} : { networkCode: transport.networkCode }),
    ...(transport?.errorClass === undefined ? {} : { errorClass: transport.errorClass }),
  });
}

export function logProviderAttempt(fields: {
  provider: ReviewProviderName;
  model: string;
  attempt: number;
  elapsedMs: number;
  requestId?: unknown;
  event: 'completed' | 'failed';
  httpStatus?: number;
  diagnostic?: ProviderDiagnostic;
}): void {
  const requestId = typeof fields.requestId === 'string' || typeof fields.requestId === 'number' ? fields.requestId : undefined;
  const data = {
    stage: 'ai_provider_attempt',
    provider: fields.provider,
    model: fields.model,
    attempt: fields.attempt,
    elapsedMs: Math.max(0, Math.round(fields.elapsedMs)),
    ...(fields.httpStatus === undefined ? {} : { httpStatus: fields.httpStatus }),
    ...(fields.diagnostic ? { errorCategory: fields.diagnostic.category } : {}),
    ...(requestId === undefined ? {} : { requestId }),
  };
  if (fields.event === 'failed') logger.warn(data, 'AI provider attempt failed');
  else logger.info(data, 'AI provider attempt completed');
}
