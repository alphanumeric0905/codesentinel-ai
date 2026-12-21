import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { UserAuthTokenPurpose } from '../src/generated/prisma/client';
import { logger } from '../src/config/logger';
import { errorHandler } from '../src/middleware/error-handler';
import { createAuthRouter, type AuthRouterDependencies } from '../src/modules/auth/auth.routes';
import { createAuthBackgroundScheduler, runAuthBackgroundTask, type AuthBackgroundTask } from '../src/modules/auth/background-task';
import { scheduleAuthEmailDelivery } from '../src/modules/auth/email-delivery';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createApp(overrides: Partial<AuthRouterDependencies>) {
  const app = express();
  app.use(express.json());
  app.use(createAuthRouter({
    rateLimit: () => (_request, _response, next) => next(),
    ...overrides,
  }));
  app.use(errorHandler);
  return app;
}

function captureTasks() {
  const tasks: AuthBackgroundTask[] = [];
  return { tasks, scheduleTask: vi.fn((task: AuthBackgroundTask) => { tasks.push(task); return true; }) };
}

const genericResponse = { message: 'If the account is eligible, instructions will be sent.' };

describe('asynchronous authentication account and email work', () => {
  it('hashes registration passwords before scheduling and responds before account creation and SMTP finish', async () => {
    const accountCreation = deferred<{ email: string; verificationToken: string }>();
    const accountStarted = deferred<void>();
    const smtp = deferred<void>();
    const smtpStarted = deferred<void>();
    const tokenStore = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const log = { warn: vi.fn(), error: vi.fn() };
    const auth = {
      hashPassword: vi.fn().mockResolvedValue('argon2id-hash-only'),
      registerHashed: vi.fn(() => { accountStarted.resolve(); return accountCreation.promise; }),
    };
    const mail = {
      sendVerification: vi.fn(() => { smtpStarted.resolve(); return smtp.promise; }),
      sendPasswordReset: vi.fn(async () => undefined),
    };
    const { tasks, scheduleTask } = captureTasks();
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      mail,
      scheduleTask,
      scheduleEmail: (deliver, token, purpose) => scheduleAuthEmailDelivery(deliver, token, purpose, tokenStore, log),
    });

    const response = await request(app).post('/register').send({ email: ' Person@example.test ', password: 'correct horse battery' }).expect(202);
    expect(response.body).toEqual(genericResponse);
    expect(auth.hashPassword).toHaveBeenCalledOnce();
    expect(auth.hashPassword).toHaveBeenCalledWith('correct horse battery');
    expect(scheduleTask).toHaveBeenCalledOnce();
    expect(tasks).toHaveLength(1);
    expect(auth.registerHashed).not.toHaveBeenCalled();

    const task = runAuthBackgroundTask(tasks[0]!, log);
    await accountStarted.promise;
    expect(auth.registerHashed).toHaveBeenCalledExactlyOnceWith('person@example.test', 'argon2id-hash-only');
    expect(auth.registerHashed).not.toHaveBeenCalledWith(expect.anything(), 'correct horse battery');
    accountCreation.resolve({ email: 'person@example.test', verificationToken: 'verification-token-12345678901234567890' });
    await smtpStarted.promise;
    expect(mail.sendVerification).toHaveBeenCalledOnce();
    expect(tokenStore.updateMany).not.toHaveBeenCalled();
    smtp.resolve(undefined);
    await task;
  });

  it('returns the same generic registration response for duplicate accounts and catches background database errors', async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const duplicateTasks = captureTasks();
    const duplicateAuth = {
      hashPassword: vi.fn().mockResolvedValue('hashed-password'),
      registerHashed: vi.fn().mockResolvedValue({}),
    };
    const duplicateResponse = await request(createApp({
      auth: duplicateAuth as unknown as AuthRouterDependencies['auth'],
      scheduleTask: duplicateTasks.scheduleTask,
    })).post('/register').send({ email: 'taken@example.test', password: 'correct horse battery' }).expect(202);
    expect(duplicateResponse.body).toEqual(genericResponse);
    await runAuthBackgroundTask(duplicateTasks.tasks[0]!, log);
    expect(duplicateAuth.registerHashed).toHaveBeenCalledOnce();

    const failingTasks = captureTasks();
    const failingAuth = {
      hashPassword: vi.fn().mockResolvedValue('hashed-password'),
      registerHashed: vi.fn().mockRejectedValue(new Error('database error with sensitive detail')),
    };
    const failureResponse = await request(createApp({
      auth: failingAuth as unknown as AuthRouterDependencies['auth'],
      scheduleTask: failingTasks.scheduleTask,
    })).post('/register').send({ email: 'new@example.test', password: 'correct horse battery' }).expect(202);
    expect(failureResponse.body).toEqual(duplicateResponse.body);
    await expect(runAuthBackgroundTask(failingTasks.tasks[0]!, log)).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledWith({
      operation: 'registration',
      failureStage: 'registration_persistence',
      errorClass: 'Error',
    }, 'Authentication background task failed');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('sensitive detail');
  });

  it('returns before forgot-password lookup and token creation, with the same response for an unknown account', async () => {
    const lookup = deferred<{ email: string; token: string } | Record<string, never>>();
    const lookupStarted = deferred<void>();
    const smtp = deferred<void>();
    const smtpStarted = deferred<void>();
    let lookups = 0;
    const auth = {
      forgotPassword: vi.fn(() => {
        lookups += 1;
        if (lookups === 1) { lookupStarted.resolve(); return lookup.promise; }
        return Promise.resolve({});
      }),
    };
    const mail = {
      sendVerification: vi.fn(async () => undefined),
      sendPasswordReset: vi.fn(() => { smtpStarted.resolve(); return smtp.promise; }),
    };
    const tokenStore = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const log = { warn: vi.fn(), error: vi.fn() };
    const tasks = captureTasks();
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      mail,
      scheduleTask: tasks.scheduleTask,
      scheduleEmail: (deliver, token, purpose) => scheduleAuthEmailDelivery(deliver, token, purpose, tokenStore, log),
    });

    const existingResponse = await request(app).post('/forgot-password').send({ email: 'known@example.test' }).expect(202);
    expect(existingResponse.body).toEqual(genericResponse);
    expect(auth.forgotPassword).not.toHaveBeenCalled();
    const existingTask = runAuthBackgroundTask(tasks.tasks[0]!, log);
    await lookupStarted.promise;
    expect(auth.forgotPassword).toHaveBeenCalledWith('known@example.test');

    const unknownResponse = await request(app).post('/forgot-password').send({ email: 'unknown@example.test' }).expect(202);
    expect(unknownResponse.status).toBe(existingResponse.status);
    expect(unknownResponse.body).toEqual(existingResponse.body);
    const unknownTask = runAuthBackgroundTask(tasks.tasks[1]!, log);
    await unknownTask;
    lookup.resolve({ email: 'known@example.test', token: 'reset-token-12345678901234567890' });
    await smtpStarted.promise;
    expect(mail.sendPasswordReset).toHaveBeenCalledOnce();
    expect(tokenStore.updateMany).not.toHaveBeenCalled();
    smtp.resolve(undefined);
    await existingTask;
  });

  it('returns before resend lookup and token rotation, while unknown accounts receive the same response', async () => {
    const lookup = deferred<{ email: string; token: string } | Record<string, never>>();
    const lookupStarted = deferred<void>();
    const smtp = deferred<void>();
    const smtpStarted = deferred<void>();
    let lookups = 0;
    const auth = {
      resendVerification: vi.fn(() => {
        lookups += 1;
        if (lookups === 1) { lookupStarted.resolve(); return lookup.promise; }
        return Promise.resolve({});
      }),
    };
    const mail = {
      sendVerification: vi.fn(() => { smtpStarted.resolve(); return smtp.promise; }),
      sendPasswordReset: vi.fn(async () => undefined),
    };
    const tokenStore = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const log = { warn: vi.fn(), error: vi.fn() };
    const tasks = captureTasks();
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      mail,
      scheduleTask: tasks.scheduleTask,
      scheduleEmail: (deliver, token, purpose) => scheduleAuthEmailDelivery(deliver, token, purpose, tokenStore, log),
    });

    const eligibleResponse = await request(app).post('/resend-verification').send({ email: 'pending@example.test' }).expect(202);
    expect(eligibleResponse.body).toEqual(genericResponse);
    expect(auth.resendVerification).not.toHaveBeenCalled();
    const eligibleTask = runAuthBackgroundTask(tasks.tasks[0]!, log);
    await lookupStarted.promise;
    expect(auth.resendVerification).toHaveBeenCalledWith('pending@example.test');

    const unknownResponse = await request(app).post('/resend-verification').send({ email: 'unknown@example.test' }).expect(202);
    expect(unknownResponse.status).toBe(eligibleResponse.status);
    expect(unknownResponse.body).toEqual(eligibleResponse.body);
    await runAuthBackgroundTask(tasks.tasks[1]!, log);
    const verifiedResponse = await request(app).post('/resend-verification').send({ email: 'verified@example.test' }).expect(202);
    expect(verifiedResponse.body).toEqual(eligibleResponse.body);
    await runAuthBackgroundTask(tasks.tasks[2]!, log);
    lookup.resolve({ email: 'pending@example.test', token: 'verification-token-12345678901234567890' });
    await smtpStarted.promise;
    expect(mail.sendVerification).toHaveBeenCalledOnce();
    expect(tokenStore.updateMany).not.toHaveBeenCalled();
    smtp.resolve(undefined);
    await eligibleTask;
  });

  it('runs rate limiting before password hashing or scheduling', async () => {
    const auth = { hashPassword: vi.fn().mockResolvedValue('hash') };
    const scheduleTask = vi.fn(() => true);
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      scheduleTask,
      rateLimit: () => (_request, response) => { response.status(429).json({ error: 'limited' }); },
    });
    await request(app).post('/register').send({ email: 'person@example.test', password: 'correct horse battery' }).expect(429);
    await request(app).post('/resend-verification').send({ email: 'person@example.test' }).expect(429);
    expect(auth.hashPassword).not.toHaveBeenCalled();
    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it('bounds concurrent background tasks and rejects capacity independently of account state', async () => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const scheduler = createAuthBackgroundScheduler(1, { error: vi.fn() });
    expect(scheduler(async () => { started.resolve(); await gate.promise; })).toBe(true);
    await started.promise;
    expect(scheduler(async () => undefined)).toBe(false);
    gate.resolve(undefined);
  });

  it('invalidates only the failed token digest and purpose, and catches invalidation failure without logging secrets', async () => {
    const oldToken = 'verification-token-12345678901234567890';
    const newerToken = 'replacement-token-12345678901234567890';
    const email = 'private.person@example.test';
    const newerDigest = await import('node:crypto').then(({ createHash }) => createHash('sha256').update(newerToken).digest('hex'));
    const tokenStore = { updateMany: vi.fn().mockImplementation(async ({ where }: { where: { tokenDigest: string; purpose: UserAuthTokenPurpose; consumedAt: null } }) => ({ count: where.tokenDigest === newerDigest ? 1 : 0 })) };
    const log = { warn: vi.fn(), error: vi.fn() };
    await scheduleAuthEmailDelivery(async () => { throw new Error(`SMTP failed for ${email} ${oldToken}`); }, oldToken, UserAuthTokenPurpose.EMAIL_VERIFICATION, tokenStore, log);
    const [invalidation] = tokenStore.updateMany.mock.calls[0]!;
    expect(invalidation.where.tokenDigest).not.toBe(newerDigest);
    expect(invalidation.where.purpose).toBe(UserAuthTokenPurpose.EMAIL_VERIFICATION);
    expect(invalidation.where.consumedAt).toBeNull();
    expect(JSON.stringify([log.warn.mock.calls, log.error.mock.calls])).not.toContain(email);
    expect(JSON.stringify([log.warn.mock.calls, log.error.mock.calls])).not.toContain(oldToken);

    tokenStore.updateMany.mockRejectedValueOnce(new Error(`invalidation failure containing ${oldToken}`));
    await expect(scheduleAuthEmailDelivery(async () => { throw new Error('SMTP credentials rejected'); }, oldToken, UserAuthTokenPurpose.EMAIL_VERIFICATION, tokenStore, log)).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledWith({
      operation: 'authentication',
      failureStage: 'email_token_invalidation',
      errorName: 'Error',
      errorClass: 'Error',
    }, 'Authentication email token invalidation failed');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(oldToken);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('SMTP credentials rejected');
  });

  it('logs sanitized nested SMTP connection and authentication diagnostics', async () => {
    const smtpPassword = 'smtp-password-must-not-be-logged';
    const recipient = 'private.recipient@example.test';
    const verificationToken = 'verification-token-must-not-be-logged';
    const connectionError = Object.assign(new Error(`connect failed for ${recipient}`), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '::1',
      port: 1025,
    });
    const authenticationError = Object.assign(new Error(`authentication rejected for ${recipient} using ${smtpPassword}`), {
      code: 'EAUTH',
      command: `AUTH PLAIN ${smtpPassword}`,
      responseCode: 535,
      response: `535 credentials rejected: ${smtpPassword}`,
    });
    const aggregateError = Object.assign(
      new AggregateError([connectionError, authenticationError], `delivery failed for ${recipient} ${verificationToken}`),
      { code: 'ESOCKET', cause: Object.assign(new Error(smtpPassword), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' }) },
    );
    const tokenStore = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const log = { warn: vi.fn(), error: vi.fn() };

    await scheduleAuthEmailDelivery(
      async () => { throw aggregateError; },
      verificationToken,
      UserAuthTokenPurpose.EMAIL_VERIFICATION,
      tokenStore,
      log,
      { operation: 'registration' },
    );

    expect(log.warn).toHaveBeenCalledWith({
      operation: 'registration',
      failureStage: 'email_delivery',
      errorName: 'AggregateError',
      errorClass: 'AggregateError',
      smtpError: {
        errorName: 'AggregateError',
        code: 'ESOCKET',
        errors: [
          { errorName: 'Error', code: 'ECONNREFUSED', syscall: 'connect', addressFamily: 'IPv6', port: 1025 },
          { errorName: 'Error', code: 'EAUTH', command: 'AUTH', responseCode: 535 },
        ],
        cause: { errorName: 'Error', code: 'EAI_AGAIN', syscall: 'getaddrinfo' },
      },
    }, 'Authentication email delivery failed');
    const loggedDiagnostics = JSON.stringify(log.warn.mock.calls);
    expect(loggedDiagnostics).not.toContain(smtpPassword);
    expect(loggedDiagnostics).not.toContain(recipient);
    expect(loggedDiagnostics).not.toContain(verificationToken);
    expect(loggedDiagnostics).not.toContain('credentials rejected');
  });

  it('classifies duplicate Prisma P2002 registration without creating another token or email', async () => {
    const registrationTasks = captureTasks();
    const auth = {
      hashPassword: vi.fn().mockResolvedValue('hash-only-test-value'),
      registerHashed: vi.fn().mockResolvedValue({}),
    };
    const mail = { sendVerification: vi.fn(), sendPasswordReset: vi.fn() };
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      mail: mail as unknown as AuthRouterDependencies['mail'],
      scheduleTask: registrationTasks.scheduleTask,
    });
    const email = 'duplicate-account@example.test';
    const password = 'correct horse battery';

    await request(app).post('/register').send({ email, password }).expect(202);
    await runAuthBackgroundTask(registrationTasks.tasks[0]!, { error: vi.fn() });

    expect(infoSpy).toHaveBeenCalledWith({
      operation: 'registration',
      failureStage: 'duplicate_account',
      errorClass: 'PrismaClientKnownRequestError',
      errorCode: 'P2002',
    }, 'Duplicate registration ignored');
    expect(auth.registerHashed).toHaveBeenCalledOnce();
    expect(mail.sendVerification).not.toHaveBeenCalled();
    const diagnostic = JSON.stringify(infoSpy.mock.calls);
    expect(diagnostic).not.toContain(email);
    expect(diagnostic).not.toContain(password);
    expect(diagnostic).not.toContain('hash-only-test-value');
  });

  it('classifies a genuine registration transaction failure and nested safe codes without logging sensitive details', async () => {
    const registrationTasks = captureTasks();
    const email = 'transaction-private@example.test';
    const password = 'transaction-password-that-must-not-log';
    const token = 'transaction-token-that-must-not-log';
    const failure = Object.assign(new Error(`Prisma failure with ${email} ${password} ${token}`), {
      code: 'P2022',
      meta: { column: email, query: password },
      cause: Object.assign(new Error(`network cause contains ${token}`), { code: 'ECONNRESET' }),
    });
    const auth = {
      hashPassword: vi.fn().mockResolvedValue('safe-test-hash'),
      registerHashed: vi.fn().mockRejectedValue(failure),
    };
    const mail = { sendVerification: vi.fn(), sendPasswordReset: vi.fn() };
    const log = { error: vi.fn() };
    const app = createApp({
      auth: auth as unknown as AuthRouterDependencies['auth'],
      mail: mail as unknown as AuthRouterDependencies['mail'],
      scheduleTask: registrationTasks.scheduleTask,
    });

    await request(app).post('/register').send({ email, password }).expect(202);
    await runAuthBackgroundTask(registrationTasks.tasks[0]!, log);

    expect(log.error).toHaveBeenCalledWith({
      operation: 'registration',
      failureStage: 'registration_persistence',
      errorClass: 'Error',
      errorCode: 'P2022',
      causes: [{ errorClass: 'Error', errorCode: 'ECONNRESET' }],
    }, 'Authentication background task failed');
    expect(mail.sendVerification).not.toHaveBeenCalled();
    const diagnostic = JSON.stringify(log.error.mock.calls);
    expect(diagnostic).not.toContain(email);
    expect(diagnostic).not.toContain(password);
    expect(diagnostic).not.toContain(token);
    expect(diagnostic).not.toContain('column');
    expect(diagnostic).not.toContain('query');
  });
});
