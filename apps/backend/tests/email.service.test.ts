import { beforeEach, describe, expect, it, vi } from 'vitest';

const emailMocks = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn(),
  warn: vi.fn(),
  env: {
    EMAIL_TRANSPORT: 'mailpit',
    SMTP_HOST: 'mailpit.test',
    SMTP_PORT: 1025,
    SMTP_SECURE: false,
    SMTP_REQUIRE_TLS: false,
    SMTP_USER: '',
    SMTP_PASSWORD: '',
    SMTP_FROM_EMAIL: undefined as string | undefined,
    SMTP_FROM_NAME: 'CodeSentinel AI',
    MAIL_FROM: 'CodeSentinel <no-reply@example.test>',
    BREVO_API_KEY: undefined as string | undefined,
    BREVO_TIMEOUT_MS: 10_000,
    APP_BASE_URL: 'http://frontend.example.test',
  },
}));

vi.mock('nodemailer', () => ({ default: { createTransport: emailMocks.createTransport } }));
vi.mock('../src/config/env', () => ({ env: emailMocks.env }));
vi.mock('../src/config/logger', () => ({ logger: { warn: emailMocks.warn } }));

import { createAuthEmailDelivery, createBrevoApiEmailDelivery } from '../src/modules/auth/email.service';

const recipient = 'recipient@example.test';
const tokenFixture = 'unit-test-token-value';
const frontendOrigin = 'http://frontend.example.test';

interface CapturedMail {
  from: string | { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  html: string;
}

beforeEach(() => {
  Object.assign(emailMocks.env, {
    EMAIL_TRANSPORT: 'mailpit', SMTP_HOST: 'mailpit.test', SMTP_PORT: 1025, SMTP_SECURE: false,
    SMTP_REQUIRE_TLS: false, SMTP_USER: '', SMTP_PASSWORD: '', SMTP_FROM_EMAIL: undefined,
    SMTP_FROM_NAME: 'CodeSentinel AI', MAIL_FROM: 'CodeSentinel <no-reply@example.test>',
    BREVO_API_KEY: undefined, BREVO_TIMEOUT_MS: 10_000,
  });
  emailMocks.createTransport.mockReset().mockReturnValue({ sendMail: emailMocks.sendMail });
  emailMocks.sendMail.mockReset().mockResolvedValue(undefined);
  emailMocks.warn.mockReset();
});

async function captureMail(kind: 'verification' | 'password-reset'): Promise<CapturedMail> {
  const delivery = createAuthEmailDelivery();
  if (kind === 'verification') await delivery.sendVerification(recipient, tokenFixture);
  else await delivery.sendPasswordReset(recipient, tokenFixture);
  return emailMocks.sendMail.mock.calls[0]![0] as CapturedMail;
}

function extractLink(mail: CapturedMail, action: string): URL {
  const firstLine = mail.text.split('\n')[0]!;
  return new URL(firstLine.slice(`${action}: `.length));
}

describe('authentication email links', () => {
  it('generates a verification link on the registered frontend route', async () => {
    const mail = await captureMail('verification');
    const url = extractLink(mail, 'Verify email');

    expect(url.origin).toBe(frontendOrigin);
    expect(url.pathname).toBe('/verify-email');
    expect(url.searchParams.has('token')).toBe(true);
    expect(url.searchParams.get('token')).toBe(tokenFixture);
    expect(mail).toMatchObject({
      from: 'CodeSentinel <no-reply@example.test>',
      to: recipient,
      subject: 'Verify your CodeSentinel email',
    });
    expect(mail.text).toContain('This single-use link expires in 24 hours.');
    expect(mail.html).toContain('Verify email');
    expect(emailMocks.createTransport).toHaveBeenCalledWith({ host: 'mailpit.test', port: 1025, secure: false });
  });

  it('generates a password-reset link on the registered frontend route', async () => {
    const mail = await captureMail('password-reset');
    const url = extractLink(mail, 'Reset password');

    expect(url.origin).toBe(frontendOrigin);
    expect(url.pathname).toBe('/reset-password');
    expect(url.searchParams.has('token')).toBe(true);
    expect(url.searchParams.get('token')).toBe(tokenFixture);
    expect(mail).toMatchObject({
      from: 'CodeSentinel <no-reply@example.test>',
      to: recipient,
      subject: 'Reset your CodeSentinel password',
    });
    expect(mail.text).toContain('This single-use link expires in 30 minutes.');
    expect(mail.html).toContain('Reset password');
    expect(emailMocks.createTransport).toHaveBeenCalledWith({ host: 'mailpit.test', port: 1025, secure: false });
  });

  it('configures Brevo SMTP with authenticated STARTTLS and the verified sender', async () => {
    Object.assign(emailMocks.env, {
      EMAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp-relay.brevo.com', SMTP_PORT: 587, SMTP_SECURE: false,
      SMTP_REQUIRE_TLS: true, SMTP_USER: 'brevo-smtp-login', SMTP_PASSWORD: 'smtp-key-fixture',
      SMTP_FROM_EMAIL: 'verified@example.test', SMTP_FROM_NAME: 'CodeSentinel',
    });
    const mail = await captureMail('verification');

    expect(emailMocks.createTransport).toHaveBeenCalledWith({
      host: 'smtp-relay.brevo.com', port: 587, secure: false, requireTLS: true,
      auth: { user: 'brevo-smtp-login', pass: 'smtp-key-fixture' },
    });
    expect(mail.from).toEqual({ name: 'CodeSentinel', address: 'verified@example.test' });
  });

  it('propagates SMTP connection failures to the existing background delivery handler', async () => {
    emailMocks.sendMail.mockRejectedValueOnce(new Error('simulated SMTP connection failure'));
    const delivery = createAuthEmailDelivery();
    await expect(delivery.sendVerification(recipient, tokenFixture)).rejects.toThrow('simulated SMTP connection failure');
  });
});

describe('Brevo HTTPS email delivery', () => {
  const apiKeyFixture = 'brevo-api-key-fixture';

  beforeEach(() => Object.assign(emailMocks.env, {
    EMAIL_TRANSPORT: 'brevo-api', BREVO_API_KEY: apiKeyFixture, BREVO_TIMEOUT_MS: 12_000,
    SMTP_FROM_EMAIL: 'verified@example.test', SMTP_FROM_NAME: 'CodeSentinel',
  }));

  it('sends verification and password-reset messages with the expected Brevo request contract', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const delivery = createAuthEmailDelivery(request);
    await delivery.sendVerification(recipient, tokenFixture);
    await delivery.sendPasswordReset(recipient, tokenFixture);
    expect(request).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledWith(12_000);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe('https://api.brevo.com/v3/smtp/email');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({ 'api-key': apiKeyFixture, 'content-type': 'application/json' });
      expect((init?.signal as AbortSignal).aborted).toBe(false);
    }
    const verification = JSON.parse(request.mock.calls[0]![1]?.body as string) as Record<string, unknown>;
    expect(verification).toMatchObject({
      sender: { name: 'CodeSentinel', email: 'verified@example.test' },
      to: [{ email: recipient }], subject: 'Verify your CodeSentinel email',
    });
    expect(verification.textContent).toContain('/verify-email?token=unit-test-token-value');
    expect(verification.htmlContent).toContain('Verify email');
    expect(verification.textContent).toContain('expires in 24 hours');

    const reset = JSON.parse(request.mock.calls[1]![1]?.body as string) as Record<string, unknown>;
    expect(reset).toMatchObject({ subject: 'Reset your CodeSentinel password', to: [{ email: recipient }] });
    expect(reset.textContent).toContain('/reset-password?token=unit-test-token-value');
    expect(reset.htmlContent).toContain('Reset password');
    expect(reset.textContent).toContain('expires in 30 minutes');
    timeout.mockRestore();
  });

  it('handles successful HTTP responses without reading the provider response body', async () => {
    const providerResponse = new Response('sensitive provider response', { status: 201 });
    const request = vi.fn<typeof fetch>().mockResolvedValue(providerResponse);
    await expect(createBrevoApiEmailDelivery(request).sendVerification(recipient, tokenFixture)).resolves.toBeUndefined();
    expect(providerResponse.bodyUsed).toBe(false);
  });

  it.each([400, 401, 429, 500, 503])('rejects HTTP %s with a safe provider error', async (status) => {
    const response = new Response('private response content', { status });
    const request = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(createBrevoApiEmailDelivery(request).sendVerification(recipient, tokenFixture))
      .rejects.toMatchObject({ name: 'BrevoDeliveryError', statusCode: status });
    expect(emailMocks.warn).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status, emailProvider: 'brevo_api' }), 'Brevo transactional email delivery failed');
    const logged = JSON.stringify(emailMocks.warn.mock.calls);
    expect(logged).not.toContain(apiKeyFixture);
    expect(logged).not.toContain(tokenFixture);
    expect(logged).not.toContain(recipient);
    expect(logged).not.toContain('private response content');
  });

  it('classifies request timeouts and connection failures without logging sensitive content', async () => {
    const timeout = vi.fn<typeof fetch>().mockRejectedValue(new DOMException('private timeout message', 'TimeoutError'));
    await expect(createBrevoApiEmailDelivery(timeout).sendVerification(recipient, tokenFixture))
      .rejects.toMatchObject({ category: 'timeout' });
    const connection = vi.fn<typeof fetch>().mockRejectedValue(new Error(`connection failed for ${apiKeyFixture}`));
    await expect(createBrevoApiEmailDelivery(connection).sendPasswordReset(recipient, tokenFixture))
      .rejects.toMatchObject({ category: 'network_error' });
    const logged = JSON.stringify(emailMocks.warn.mock.calls);
    expect(logged).not.toContain(apiKeyFixture);
    expect(logged).not.toContain(tokenFixture);
    expect(logged).not.toContain(recipient);
    expect(logged).not.toContain('private timeout message');
    expect(logged).not.toContain(`connection failed for ${apiKeyFixture}`);
  });

  it('requires a configured API key and verified sender', () => {
    emailMocks.env.BREVO_API_KEY = undefined;
    expect(() => createBrevoApiEmailDelivery(vi.fn<typeof fetch>())).toThrow(/BREVO_API_KEY is required/);
    emailMocks.env.BREVO_API_KEY = apiKeyFixture;
    emailMocks.env.SMTP_FROM_EMAIL = undefined;
    expect(() => createBrevoApiEmailDelivery(vi.fn<typeof fetch>())).toThrow(/SMTP_FROM_EMAIL is required/);
  });

  it('keeps local Mailpit on the existing Nodemailer transport by default', async () => {
    emailMocks.env.EMAIL_TRANSPORT = 'mailpit';
    const delivery = createAuthEmailDelivery();
    await delivery.sendVerification(recipient, tokenFixture);
    expect(emailMocks.createTransport).toHaveBeenCalledWith({ host: 'mailpit.test', port: 1025, secure: false });
    expect(emailMocks.sendMail).toHaveBeenCalledOnce();
  });
});
