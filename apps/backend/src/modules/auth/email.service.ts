import nodemailer from 'nodemailer';
import { env } from '../../config/env';
import { logger } from '../../config/logger';

export interface AuthEmailDelivery {
  sendVerification(email: string, token: string): Promise<void>;
  sendPasswordReset(email: string, token: string): Promise<void>;
}

interface AuthEmailMessage {
  from: string | { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  html: string;
}

const BREVO_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email';

export class BrevoDeliveryError extends Error {
  constructor(readonly category: 'provider_rejected' | 'provider_failed' | 'timeout' | 'network_error', readonly statusCode?: number) {
    super('Brevo transactional email delivery failed');
    this.name = 'BrevoDeliveryError';
  }
}

function emailMessage(email: string, token: string, kind: 'verify' | 'reset'): AuthEmailMessage {
  const path = kind === 'verify' ? '/verify-email' : '/reset-password';
  const action = kind === 'verify' ? 'Verify email' : 'Reset password';
  const url = new URL(path, env.APP_BASE_URL);
  url.searchParams.set('token', token);
  const expiresIn = kind === 'verify' ? '24 hours' : '30 minutes';
  return {
    from: env.SMTP_FROM_EMAIL
      ? { name: env.SMTP_FROM_NAME, address: env.SMTP_FROM_EMAIL }
      : env.MAIL_FROM,
    to: email,
    subject: kind === 'verify' ? 'Verify your CodeSentinel email' : 'Reset your CodeSentinel password',
    text: `${action}: ${url.toString()}\nThis single-use link expires in ${expiresIn}.`,
    html: `<p><a href="${url.toString()}">${action}</a></p><p>This single-use link expires in ${expiresIn}.</p>`,
  };
}

function createSmtpDelivery(): AuthEmailDelivery {
  const isSmtp = env.EMAIL_TRANSPORT === 'smtp';
  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    ...(isSmtp && env.SMTP_REQUIRE_TLS ? { requireTLS: true } : {}),
    ...(isSmtp ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } } : {}),
  });
  const send = async (email: string, token: string, kind: 'verify' | 'reset'): Promise<void> => {
    await transporter.sendMail(emailMessage(email, token, kind));
  };
  return {
    sendVerification: (email, token) => send(email, token, 'verify'),
    sendPasswordReset: (email, token) => send(email, token, 'reset'),
  };
}

function providerErrorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'UnknownError';
}

function logBrevoFailure(fields: Record<string, string | number>, message: string): void {
  try { logger.warn(fields, message); } catch { /* Provider failures remain handled if logging is unavailable. */ }
}

export function createBrevoApiEmailDelivery(request: typeof fetch = fetch): AuthEmailDelivery {
  const apiKey = env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY is required when EMAIL_TRANSPORT=brevo-api');
  if (!env.SMTP_FROM_EMAIL) throw new Error('SMTP_FROM_EMAIL is required when EMAIL_TRANSPORT=brevo-api');

  const send = async (email: string, token: string, kind: 'verify' | 'reset'): Promise<void> => {
    const message = emailMessage(email, token, kind);
    const sender = { name: env.SMTP_FROM_NAME, email: env.SMTP_FROM_EMAIL };
    try {
      const response = await request(BREVO_EMAIL_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'api-key': apiKey,
        },
        body: JSON.stringify({
          sender,
          to: [{ email: message.to }],
          subject: message.subject,
          htmlContent: message.html,
          textContent: message.text,
        }),
        signal: AbortSignal.timeout(env.BREVO_TIMEOUT_MS),
      });
      if (!response.ok) {
        const category = response.status >= 500 ? 'provider_failed' : 'provider_rejected';
        logBrevoFailure({ emailProvider: 'brevo_api', failureStage: 'email_delivery', errorClass: 'BrevoHttpError', category, statusCode: response.status }, 'Brevo transactional email delivery failed');
        throw new BrevoDeliveryError(category, response.status);
      }
    } catch (error: unknown) {
      if (error instanceof BrevoDeliveryError) throw error;
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const category = timedOut ? 'timeout' : 'network_error';
      logBrevoFailure({ emailProvider: 'brevo_api', failureStage: 'email_delivery', errorClass: providerErrorClass(error), category }, 'Brevo transactional email delivery failed');
      throw new BrevoDeliveryError(category);
    }
  };

  return {
    sendVerification: (email, token) => send(email, token, 'verify'),
    sendPasswordReset: (email, token) => send(email, token, 'reset'),
  };
}

export function createAuthEmailDelivery(request: typeof fetch = fetch): AuthEmailDelivery {
  return env.EMAIL_TRANSPORT === 'brevo-api' ? createBrevoApiEmailDelivery(request) : createSmtpDelivery();
}
