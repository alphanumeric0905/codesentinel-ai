import { isIP } from 'node:net';
import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

const hostnamePattern = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/;

const hostSchema = z.string().trim().min(1).refine(
  (host) => host === 'localhost' || isIP(host) !== 0 || hostnamePattern.test(host),
  'HOST must be an IP address or valid hostname',
);

const databaseUrlSchema = z.string().trim().url().refine((value) => {
  try {
    const url = new URL(value);
    return ['postgresql:', 'postgres:'].includes(url.protocol)
      && url.hostname.length > 0
      && url.pathname.length > 1
      && !url.pathname.slice(1).includes('/');
  } catch {
    return false;
  }
}, 'DATABASE_URL must include a PostgreSQL hostname and database name');

const redisUrlSchema = z.string().trim().url().refine((value) => {
  try {
    const url = new URL(value);
    const validDatabase = url.pathname === '' || url.pathname === '/' || /^\/(0|[1-9]\d*)$/.test(url.pathname);
    return ['redis:', 'rediss:'].includes(url.protocol)
      && url.hostname.length > 0
      && validDatabase;
  } catch {
    return false;
  }
}, 'REDIS_URL must include a Redis hostname and optional numeric database index');

const optionalGithubSetting = z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).optional(),
);
const appBaseUrlSchema = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && url.hostname.length > 0
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}, 'APP_BASE_URL must be an HTTP(S) frontend base URL without credentials, query, or fragment');
const ollamaBaseUrlSchema = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && url.hostname.length > 0
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}, 'OLLAMA_BASE_URL must be an HTTP(S) base URL without credentials, query, or fragment');
const githubCallbackUrlSchema = z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().url().refine((value) => {
    try {
      const url = new URL(value);
      const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      return (url.protocol === 'https:' || localHttp)
        && url.pathname === '/api/v1/github/callback'
        && !url.search
        && !url.hash
        && !url.username
        && !url.password;
    } catch {
      return false;
    }
  }, 'GITHUB_APP_CALLBACK_URL must be HTTPS (or localhost HTTP) and use /api/v1/github/callback').optional(),
);
function githubEndpointUrl(path: string, name: string) {
  return z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.string().trim().url().refine((value) => {
      try {
        const url = new URL(value);
        const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        return (url.protocol === 'https:' || localHttp)
          && url.pathname === path
          && !url.search
          && !url.hash
          && !url.username
          && !url.password;
      } catch {
        return false;
      }
    }, `${name} must be HTTPS (or localhost HTTP) and use ${path}`).optional(),
  );
}
const githubAppIdSchema = z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().regex(/^[1-9]\d{0,18}$/).refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n).optional(),
);
const githubPrivateKeySchema = z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).refine((value) => {
    try {
      return createPrivateKey(value.replace(/\\n/g, '\n')).asymmetricKeyType === 'rsa';
    } catch {
      return false;
    }
  }, 'GITHUB_APP_PRIVATE_KEY must be a valid RSA PEM private key').optional(),
);

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: hostSchema.default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(50).max(30_000).default(1_500),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  HTTP_CLOSE_TIMEOUT_MS: z.coerce.number().int().min(50).max(30_000).default(3_000),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(12_000),
  REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  REDIS_SOCKET_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: databaseUrlSchema,
  REDIS_URL: redisUrlSchema,
  CORS_ORIGIN: z.url().default('http://localhost:3000'),
  SESSION_SECRET: z.string().min(32).default('development-only-session-secret-change-before-deploy'),
  TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  APP_BASE_URL: appBaseUrlSchema.default('http://localhost:3000'),
  EMAIL_TRANSPORT: z.enum(['mailpit', 'smtp', 'brevo-api']).default('mailpit'),
  SMTP_HOST: z.string().trim().min(1).default('localhost'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(1025),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SMTP_REQUIRE_TLS: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASSWORD: z.string().optional().default(''),
  SMTP_FROM_EMAIL: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.email().optional(),
  ),
  SMTP_FROM_NAME: z.string().trim().min(1).max(120).default('CodeSentinel AI'),
  BREVO_API_KEY: optionalGithubSetting,
  BREVO_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),
  MAIL_FROM: z.string().trim().min(1).default('CodeSentinel <no-reply@example.test>'),
  GITHUB_APP_CLIENT_ID: optionalGithubSetting,
  GITHUB_APP_CLIENT_SECRET: optionalGithubSetting,
  GITHUB_APP_CALLBACK_URL: githubCallbackUrlSchema,
  GITHUB_APP_SLUG: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.string().trim().regex(/^[A-Za-z0-9-]{1,100}$/).optional(),
  ),
  GITHUB_APP_ID: githubAppIdSchema,
  GITHUB_APP_PRIVATE_KEY: githubPrivateKeySchema,
  GITHUB_APP_INSTALL_SETUP_URL: githubEndpointUrl('/api/v1/github/installations/setup', 'GITHUB_APP_INSTALL_SETUP_URL'),
  GITHUB_APP_INSTALL_AUTH_CALLBACK_URL: githubEndpointUrl('/api/v1/github/installations/authorization/callback', 'GITHUB_APP_INSTALL_AUTH_CALLBACK_URL'),
  AI_PROVIDER: z.enum(['ollama', 'groq']).default('groq'),
  AI_FALLBACK_PROVIDER: z.enum(['ollama', 'groq']).default('ollama'),
  AI_ALLOW_PROVIDER_FALLBACK: z.enum(['true', 'false']).optional().transform((value) => value === undefined ? undefined : value === 'true'),
  AI_ALLOW_CLOUD_FALLBACK: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  OLLAMA_BASE_URL: ollamaBaseUrlSchema.default('http://127.0.0.1:11434'),
  OLLAMA_MODEL: z.string().trim().min(1).max(120).default('qwen2.5-coder:7b-instruct'),
  OLLAMA_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(900_000).default(120_000),
  GROQ_API_KEY: z.preprocess((value) => typeof value === 'string' && value.trim() === '' ? undefined : value, z.string().trim().min(1).optional()),
  GROQ_MODEL: z.string().trim().min(1).max(120).default('openai/gpt-oss-120b'),
  GROQ_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(900_000).default(120_000),
  GEMINI_API_KEY: z.preprocess((value) => typeof value === 'string' && value.trim() === '' ? undefined : value, z.string().trim().min(1).optional()),
  GEMINI_MODEL: z.string().trim().min(1).max(120).default('gemini-3.8-flash'),
  GEMINI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(60_000),
  AUTH_REGISTER_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_REGISTER_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(3),
  AUTH_LOGIN_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
  AUTH_LOGIN_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_VERIFY_EMAIL_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
  AUTH_VERIFY_EMAIL_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_RESEND_VERIFICATION_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_RESEND_VERIFICATION_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(3),
  AUTH_FORGOT_PASSWORD_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_FORGOT_PASSWORD_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(3),
  AUTH_RESET_PASSWORD_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  AUTH_RESET_PASSWORD_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(1000).default(5),
}).superRefine((value, context) => {
  if (value.EMAIL_TRANSPORT === 'smtp') {
    if (!value.SMTP_USER.trim()) {
      context.addIssue({ code: 'custom', path: ['SMTP_USER'], message: 'SMTP_USER is required when EMAIL_TRANSPORT=smtp' });
    }
    if (!value.SMTP_PASSWORD) {
      context.addIssue({ code: 'custom', path: ['SMTP_PASSWORD'], message: 'SMTP_PASSWORD is required when EMAIL_TRANSPORT=smtp' });
    }
    if (!value.SMTP_FROM_EMAIL) {
      context.addIssue({ code: 'custom', path: ['SMTP_FROM_EMAIL'], message: 'SMTP_FROM_EMAIL is required when EMAIL_TRANSPORT=smtp' });
    }
    if (!value.SMTP_SECURE && !value.SMTP_REQUIRE_TLS) {
      context.addIssue({ code: 'custom', path: ['SMTP_REQUIRE_TLS'], message: 'SMTP_REQUIRE_TLS must be true when SMTP_SECURE=false' });
    }
  }
  if (value.EMAIL_TRANSPORT === 'brevo-api' && !value.BREVO_API_KEY) {
    context.addIssue({ code: 'custom', path: ['BREVO_API_KEY'], message: 'BREVO_API_KEY is required when EMAIL_TRANSPORT=brevo-api' });
  }
  if (value.EMAIL_TRANSPORT === 'brevo-api' && !value.SMTP_FROM_EMAIL) {
    context.addIssue({ code: 'custom', path: ['SMTP_FROM_EMAIL'], message: 'SMTP_FROM_EMAIL is required when EMAIL_TRANSPORT=brevo-api' });
  }
  if ((value.AI_ALLOW_PROVIDER_FALLBACK ?? value.AI_ALLOW_CLOUD_FALLBACK)
    && value.AI_PROVIDER === value.AI_FALLBACK_PROVIDER) {
    context.addIssue({ code: 'custom', path: ['AI_FALLBACK_PROVIDER'], message: 'AI_FALLBACK_PROVIDER must differ from AI_PROVIDER when fallback is enabled' });
  }
  if (value.NODE_ENV === 'production' && value.SESSION_SECRET === 'development-only-session-secret-change-before-deploy') {
    context.addIssue({ code: 'custom', path: ['SESSION_SECRET'], message: 'SESSION_SECRET must be configured in production' });
  }
  const githubSettingCount = [value.GITHUB_APP_CLIENT_ID, value.GITHUB_APP_CLIENT_SECRET, value.GITHUB_APP_CALLBACK_URL]
    .filter((setting) => setting !== undefined).length;
  if (githubSettingCount !== 0 && githubSettingCount !== 3) {
    context.addIssue({ code: 'custom', path: ['GITHUB_APP_CLIENT_ID'], message: 'GitHub App configuration must set GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, and GITHUB_APP_CALLBACK_URL together' });
  }
  const githubInstallationSettingCount = [
    value.GITHUB_APP_SLUG,
    value.GITHUB_APP_ID,
    value.GITHUB_APP_PRIVATE_KEY,
    value.GITHUB_APP_INSTALL_SETUP_URL,
    value.GITHUB_APP_INSTALL_AUTH_CALLBACK_URL,
  ].filter((setting) => setting !== undefined).length;
  if (githubInstallationSettingCount !== 0 && githubInstallationSettingCount !== 5) {
    context.addIssue({ code: 'custom', path: ['GITHUB_APP_SLUG'], message: 'GitHub App installation configuration must set GITHUB_APP_SLUG, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALL_SETUP_URL, and GITHUB_APP_INSTALL_AUTH_CALLBACK_URL together' });
  }
});

export type AppEnvironment = z.infer<typeof environmentSchema>;

export function parseEnvironment(input: NodeJS.ProcessEnv | Record<string, string | undefined>): AppEnvironment {
  const result = environmentSchema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
