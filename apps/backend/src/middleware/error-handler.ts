import type { ErrorRequestHandler } from 'express';
import { logger } from '../config/logger';

export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 499) {
      throw new RangeError('HttpError status code must be a client error between 400 and 499');
    }
    super(message);
    this.name = 'HttpError';
  }
}

function isClientHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError
    && Number.isInteger(error.statusCode)
    && error.statusCode >= 400
    && error.statusCode <= 499;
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

export const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  const malformedJson = isMalformedJson(error);
  const payloadTooLarge = isPayloadTooLarge(error);
  const clientHttpError = isClientHttpError(error);
  const statusCode = clientHttpError ? error.statusCode : malformedJson ? 400 : payloadTooLarge ? 413 : 500;
  const message = clientHttpError
    ? error.message
    : malformedJson
      ? 'Malformed JSON request body'
      : payloadTooLarge
        ? 'Request body too large'
        : 'Internal server error';
  if (statusCode >= 500) {
    logger.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Request failed');
  }
  response.status(statusCode).json({
    error: { message, statusCode },
  });
};
