import session from 'express-session';
import RedisStore from 'connect-redis';
import { redis } from '../../lib/redis';
import { env } from '../../config/env';
import type { RequestHandler } from 'express';
import { prisma } from '../../lib/prisma';
import { HttpError } from '../../middleware/error-handler';
import { asyncHandler } from '../../utils/async-handler';

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    sessionVersion?: number;
    createdAt?: number;
    csrfToken?: string;
  }
}

export const SESSION_IDLE_MS = 30 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
export const SESSION_COOKIE_NAME = env.NODE_ENV === 'production' ? '__Host-cs_session' : 'cs_session';

export function sessionCookieOptions(environment: 'development' | 'test' | 'production' = env.NODE_ENV) {
  const production = environment === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' as const : 'lax' as const,
    path: '/',
    maxAge: SESSION_IDLE_MS,
  };
}

export const sessionMiddleware = session({
  name: SESSION_COOKIE_NAME,
  store: new RedisStore({ client: redis, prefix: 'codesentinel:sess:', ttl: SESSION_IDLE_MS / 1000 }),
  secret: env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: sessionCookieOptions(),
});

export function isSessionExpired(sessionData: Partial<session.SessionData>, now = Date.now()): boolean {
  return sessionData.createdAt === undefined || now - sessionData.createdAt >= SESSION_ABSOLUTE_MS;
}

export interface AuthenticatedPrincipal {
  userId: string;
  sessionId: string;
  sessionVersion: number;
  authenticatedAt: number;
  email: string;
  emailVerifiedAt: Date;
}
// Express exposes its request type through namespace merging for middleware extensions.
// eslint-disable-next-line @typescript-eslint/no-namespace
declare global { namespace Express { interface Request { principal?: AuthenticatedPrincipal } } }

export const requireAuthenticatedUser: RequestHandler = asyncHandler(async (request, _response, next) => {
  const { userId, sessionVersion, createdAt } = request.session;
  if (!userId || sessionVersion === undefined || isSessionExpired(request.session)) throw new HttpError(401, 'Authentication required');
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, sessionVersion: true, emailVerifiedAt: true } });
  if (!user || !user.emailVerifiedAt || user.sessionVersion !== sessionVersion) throw new HttpError(401, 'Authentication required');
  request.principal = {
    userId: user.id,
    sessionId: request.sessionID,
    sessionVersion,
    authenticatedAt: createdAt!,
    email: user.email,
    emailVerifiedAt: user.emailVerifiedAt,
  };
  next();
});
