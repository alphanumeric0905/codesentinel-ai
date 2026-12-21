import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';
import { UserAuthTokenPurpose } from '../../generated/prisma/client';
import { HttpError } from '../../middleware/error-handler';
import { asyncHandler } from '../../utils/async-handler';
import { normalizedEmailSchema } from '../users/email';
import { AuthService, genericAuthResponse, passwordPolicy } from './auth.service';
import { createAuthEmailDelivery, type AuthEmailDelivery } from './email.service';
import { authRateLimit, type AuthRateLimitPolicy } from './rate-limit';
import { scheduleAuthEmailDelivery, type AuthEmailDeliveryContext } from './email-delivery';
import { runAuthBackgroundStage, scheduleAuthBackgroundTask, type AuthBackgroundScheduler, type AuthBackgroundTask } from './background-task';
import { newCsrfToken } from './csrf';
import { isSessionExpired, requireAuthenticatedUser, SESSION_COOKIE_NAME } from './session';

type AuthMethods = Pick<AuthService, 'hashPassword' | 'registerHashed' | 'verifyEmail' | 'resendVerification' | 'login' | 'forgotPassword' | 'resetPassword'>;
type AuthenticationEmailTask = (deliver: () => Promise<void>, token: string, purpose: UserAuthTokenPurpose, context?: AuthEmailDeliveryContext) => Promise<void>;

export interface AuthRouterDependencies {
  auth: AuthMethods;
  mail: AuthEmailDelivery;
  rateLimit: (bucket: string, policy: AuthRateLimitPolicy) => ReturnType<typeof authRateLimit>;
  scheduleEmail: AuthenticationEmailTask;
  scheduleTask: AuthBackgroundScheduler;
}

const defaultDependencies: AuthRouterDependencies = {
  auth: new AuthService(prisma),
  mail: createAuthEmailDelivery(),
  rateLimit: authRateLimit,
  scheduleEmail: (deliver, token, purpose, context) => scheduleAuthEmailDelivery(deliver, token, purpose, prisma.userAuthToken, logger, context),
  scheduleTask: scheduleAuthBackgroundTask,
};
const credentialsSchema = z.object({ email: z.string().max(320), password: z.string().refine(passwordPolicy, 'Password must be at least 12 characters and at most 128 UTF-8 bytes') });
const tokenSchema = z.object({ token: z.string().min(32).max(256) });
const resetSchema = z.object({ token: z.string().min(32).max(256), password: z.string().refine(passwordPolicy, 'Password must be at least 12 characters and at most 128 UTF-8 bytes') });
function body<T>(schema: z.ZodType<T>, request: Request): T {
  const result = schema.safeParse(request.body);
  if (!result.success) throw new HttpError(400, 'Invalid request body');
  return result.data;
}
function publicMessage(response: Response) { response.status(202).json(genericAuthResponse); }
function temporarilyUnavailable(response: Response) {
  response.status(503).json({ error: { message: 'Authentication is temporarily unavailable. Please retry.', statusCode: 503 } });
}

function registrationTask(auth: AuthMethods, mail: AuthEmailDelivery, scheduleEmail: AuthenticationEmailTask, email: string, passwordHash: string): AuthBackgroundTask {
  return async () => {
    const result = await runAuthBackgroundStage('registration', 'registration_persistence', () => auth.registerHashed(email, passwordHash));
    if (!result.email && !result.verificationToken) {
      logger.info({ operation: 'registration', failureStage: 'duplicate_account', errorClass: 'PrismaClientKnownRequestError', errorCode: 'P2002' }, 'Duplicate registration ignored');
      return;
    }
    if (result.email && result.verificationToken) {
      await scheduleEmail(() => mail.sendVerification(result.email!, result.verificationToken!), result.verificationToken, UserAuthTokenPurpose.EMAIL_VERIFICATION, { operation: 'registration' });
    }
  };
}

function resendVerificationTask(auth: AuthMethods, mail: AuthEmailDelivery, scheduleEmail: AuthenticationEmailTask, email: string): AuthBackgroundTask {
  return async () => {
    const result = await runAuthBackgroundStage('verification_resend', 'verification_resend_persistence', () => auth.resendVerification(email));
    if (result.email && result.token) {
      await scheduleEmail(() => mail.sendVerification(result.email!, result.token!), result.token, UserAuthTokenPurpose.EMAIL_VERIFICATION, { operation: 'verification_resend' });
    }
  };
}

function forgotPasswordTask(auth: AuthMethods, mail: AuthEmailDelivery, scheduleEmail: AuthenticationEmailTask, email: string): AuthBackgroundTask {
  return async () => {
    const result = await runAuthBackgroundStage('password_recovery', 'password_reset_persistence', () => auth.forgotPassword(email));
    if (result.email && result.token) {
      await scheduleEmail(() => mail.sendPasswordReset(result.email!, result.token!), result.token, UserAuthTokenPurpose.PASSWORD_RESET, { operation: 'password_recovery' });
    }
  };
}

export function createAuthRouter(overrides: Partial<AuthRouterDependencies> = {}): Router {
  const dependencies = { ...defaultDependencies, ...overrides };
  const { auth, mail, rateLimit, scheduleEmail, scheduleTask } = dependencies;
  const router = Router();

  router.get('/csrf', (request, response, next) => {
    if (isSessionExpired(request.session)) {
      request.session.regenerate((error) => {
        if (error) return next(error);
        request.session.createdAt = Date.now();
        request.session.csrfToken = newCsrfToken();
        request.session.save((saveError) => saveError ? next(saveError) : response.json({ csrfToken: request.session.csrfToken }));
      });
      return;
    }
    request.session.csrfToken ??= newCsrfToken();
    request.session.save((error) => error ? next(error) : response.json({ csrfToken: request.session.csrfToken }));
  });

  router.post('/register', rateLimit('register', { ipLimit: env.AUTH_REGISTER_IP_LIMIT, accountLimit: env.AUTH_REGISTER_ACCOUNT_LIMIT, identityField: 'email' }), asyncHandler(async (request, response) => {
    const input = body(credentialsSchema, request);
    const email = normalizedEmailSchema.parse(input.email);
    const passwordHash = await auth.hashPassword(input.password);
    if (!scheduleTask(registrationTask(auth, mail, scheduleEmail, email, passwordHash))) return temporarilyUnavailable(response);
    publicMessage(response);
  }));

  router.post('/verify-email', rateLimit('verify-email', { ipLimit: env.AUTH_VERIFY_EMAIL_IP_LIMIT, accountLimit: env.AUTH_VERIFY_EMAIL_ACCOUNT_LIMIT, identityField: 'token' }), asyncHandler(async (request, response) => {
    const { token } = body(tokenSchema, request);
    if (!await auth.verifyEmail(token)) throw new HttpError(400, 'Verification token is invalid or expired');
    response.json({ message: 'Email verified. You can now sign in.' });
  }));

  router.post('/resend-verification', rateLimit('resend-verification', { ipLimit: env.AUTH_RESEND_VERIFICATION_IP_LIMIT, accountLimit: env.AUTH_RESEND_VERIFICATION_ACCOUNT_LIMIT, identityField: 'email' }), asyncHandler(async (request, response) => {
    const input = z.object({ email: z.string().max(320) }).safeParse(request.body);
    if (!input.success) return publicMessage(response);
    const email = normalizedEmailSchema.safeParse(input.data.email);
    if (!email.success) return publicMessage(response);
    if (!scheduleTask(resendVerificationTask(auth, mail, scheduleEmail, email.data))) return temporarilyUnavailable(response);
    publicMessage(response);
  }));

  router.post('/login', rateLimit('login', { ipLimit: env.AUTH_LOGIN_IP_LIMIT, accountLimit: env.AUTH_LOGIN_ACCOUNT_LIMIT, identityField: 'email' }), asyncHandler(async (request, response, next) => {
    const input = body(credentialsSchema, request);
    const user = await auth.login(input.email, input.password);
    if (!user) throw new HttpError(401, 'Invalid email or password');
    request.session.regenerate((error) => {
      if (error) return next(error);
      request.session.userId = user.id;
      request.session.sessionVersion = user.sessionVersion;
      request.session.createdAt = Date.now();
      request.session.csrfToken = newCsrfToken();
      request.session.save((saveError) => {
        if (saveError) return next(saveError);
        response.json({ user: { id: user.id, email: user.email, name: user.name }, csrfToken: request.session.csrfToken });
      });
    });
  }));

  router.post('/logout', asyncHandler(async (request, response, next) => {
    request.session.destroy((error) => {
      if (error) return next(error);
      response.clearCookie(SESSION_COOKIE_NAME, { path: '/', httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' });
      response.status(204).end();
    });
  }));

  router.get('/session', asyncHandler(async (request, response) => {
    if (!request.session.userId || isSessionExpired(request.session)) throw new HttpError(401, 'Authentication required');
    const user = await prisma.user.findUnique({ where: { id: request.session.userId }, select: { id: true, email: true, name: true, emailVerifiedAt: true, sessionVersion: true } });
    if (!user || user.sessionVersion !== request.session.sessionVersion || !user.emailVerifiedAt) throw new HttpError(401, 'Authentication required');
    response.json({ user: { id: user.id, email: user.email, name: user.name, emailVerifiedAt: user.emailVerifiedAt } });
  }));

  router.get('/me', requireAuthenticatedUser, (request, response) => {
    const principal = request.principal!;
    response.json({ user: { id: principal.userId, email: principal.email, emailVerifiedAt: principal.emailVerifiedAt } });
  });

  router.post('/forgot-password', rateLimit('forgot-password', { ipLimit: env.AUTH_FORGOT_PASSWORD_IP_LIMIT, accountLimit: env.AUTH_FORGOT_PASSWORD_ACCOUNT_LIMIT, identityField: 'email' }), asyncHandler(async (request, response) => {
    const input = z.object({ email: z.string().max(320) }).safeParse(request.body);
    if (!input.success) return publicMessage(response);
    const email = normalizedEmailSchema.safeParse(input.data.email);
    if (!email.success) return publicMessage(response);
    if (!scheduleTask(forgotPasswordTask(auth, mail, scheduleEmail, email.data))) return temporarilyUnavailable(response);
    publicMessage(response);
  }));

  router.post('/reset-password', rateLimit('reset-password', { ipLimit: env.AUTH_RESET_PASSWORD_IP_LIMIT, accountLimit: env.AUTH_RESET_PASSWORD_ACCOUNT_LIMIT, identityField: 'token' }), asyncHandler(async (request, response) => {
    const input = body(resetSchema, request);
    if (!await auth.resetPassword(input.token, input.password)) throw new HttpError(400, 'Reset token is invalid or expired');
    response.json({ message: 'Password reset. Sign in again.' });
  }));

  return router;
}
