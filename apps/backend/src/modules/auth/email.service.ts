import nodemailer from 'nodemailer';
import { env } from '../../config/env';

export interface AuthEmailDelivery {
  sendVerification(email: string, token: string): Promise<void>;
  sendPasswordReset(email: string, token: string): Promise<void>;
}

export function createSmtpEmailDelivery(): AuthEmailDelivery {
  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } } : {}),
  });
  const send = async (email: string, token: string, kind: 'verify' | 'reset') => {
    const url = new URL(`/auth/${kind}?token=${encodeURIComponent(token)}`, env.APP_BASE_URL).toString();
    const subject = kind === 'verify' ? 'Verify your CodeSentinel email' : 'Reset your CodeSentinel password';
    const action = kind === 'verify' ? 'Verify email' : 'Reset password';
    await transporter.sendMail({
      from: env.MAIL_FROM,
      to: email,
      subject,
      text: `${action}: ${url}\nThis single-use link expires in ${kind === 'verify' ? '24 hours' : '30 minutes'}.`,
      html: `<p><a href="${url}">${action}</a></p><p>This single-use link expires in ${kind === 'verify' ? '24 hours' : '30 minutes'}.</p>`,
    });
  };
  return {
    sendVerification: (email, token) => send(email, token, 'verify'),
    sendPasswordReset: (email, token) => send(email, token, 'reset'),
  };
}
