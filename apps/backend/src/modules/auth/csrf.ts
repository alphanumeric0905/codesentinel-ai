import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { env } from '../../config/env';
import { HttpError } from '../../middleware/error-handler';
import { isSessionExpired } from './session';

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const csrfHeader = 'x-csrf-token';

export function csrfProtection(): RequestHandler {
  return (request, _response, next) => {
    const origin = request.get('origin');
    if (origin && origin !== env.CORS_ORIGIN) return next(new HttpError(403, 'Request origin is not allowed'));
    if (safeMethods.has(request.method)) return next();
    const sessionData = request.session;
    if (!sessionData || isSessionExpired(sessionData)) return next(new HttpError(403, 'CSRF validation failed'));
    const expected = sessionData.csrfToken;
    const supplied = request.get(csrfHeader);
    if (!expected || !supplied) return next(new HttpError(403, 'CSRF validation failed'));
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(supplied);
    if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
      return next(new HttpError(403, 'CSRF validation failed'));
    }
    return next();
  };
}

export function newCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}
