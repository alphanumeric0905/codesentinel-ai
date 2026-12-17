import { isIP } from 'node:net';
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
