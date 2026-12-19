import type { ErrorRequestHandler } from 'express';
import { logger } from '../config/logger';
import { redirectToGitHubIntegration, wantsBrowserNavigation } from '../modules/github-auth/frontend-redirect';

export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 499) {
      throw new RangeError('HttpError status code must be a client error between 400 and 499');
    }
    super(message);
    this.name = 'HttpError';
  }
}

export class ServiceUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

function isClientHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError
    && Number.isInteger(error.statusCode)
    && error.statusCode >= 400
    && error.statusCode <= 499;
}

function isServiceUnavailableError(error: unknown): error is ServiceUnavailableError {
  return error instanceof ServiceUnavailableError && error.statusCode === 503;
}

function isMalformedJson(error: unknown): boolean {
  return error instanceof SyntaxError
    && 'type' in error
    && error.type === 'entity.parse.failed';
}

function isPayloadTooLarge(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'type' in error
    && error.type === 'entity.too.large';
}

export const errorHandler: ErrorRequestHandler = (error: unknown, request, response, _next) => {
  const malformedJson = isMalformedJson(error);
  const payloadTooLarge = isPayloadTooLarge(error);
  const clientHttpError = isClientHttpError(error);
  const serviceUnavailableError = isServiceUnavailableError(error);
  const statusCode = clientHttpError ? error.statusCode : serviceUnavailableError ? 503 : malformedJson ? 400 : payloadTooLarge ? 413 : 500;
  const message = clientHttpError
    ? error.message
    : serviceUnavailableError
      ? error.message
      : malformedJson
      ? 'Malformed JSON request body'
      : payloadTooLarge
        ? 'Request body too large'
        : 'Internal server error';
  const callbackPath = new URL(request.originalUrl, 'http://localhost').pathname;
  const isGitHubCallback = callbackPath === '/api/v1/github/callback'
    || callbackPath === '/api/v1/github/installations/setup'
    || callbackPath === '/api/v1/github/installations/authorization/callback';
  if (isGitHubCallback && wantsBrowserNavigation(request.get('accept'))) {
    redirectToGitHubIntegration(response, statusCode === 401 ? 'expired' : statusCode === 403 ? 'denied' : 'error');
    return;
  }
  if (statusCode >= 500) {
    logger.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Request failed');
  }
  response.status(statusCode).json({
    error: { message, statusCode },
  });
};
