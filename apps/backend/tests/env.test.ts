import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { parseEnvironment } from '../src/config/env.schema';

const validEnvironment = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5433/codesentinel?schema=public',
  REDIS_URL: 'redis://:pass@localhost:6379',
};

describe('environment validation', () => {
  it('accepts valid required values and applies defaults', () => {
    expect(parseEnvironment(validEnvironment)).toMatchObject({
      NODE_ENV: 'development', PORT: 3001, LOG_LEVEL: 'info', CORS_ORIGIN: 'http://localhost:3000',
      HOST: '127.0.0.1', READINESS_TIMEOUT_MS: 1500,
      SHUTDOWN_TIMEOUT_MS: 10000, HTTP_CLOSE_TIMEOUT_MS: 3000,
      DATABASE_CONNECT_TIMEOUT_MS: 10000, DATABASE_STATEMENT_TIMEOUT_MS: 10000,
      DATABASE_QUERY_TIMEOUT_MS: 12000, REDIS_CONNECT_TIMEOUT_MS: 10000,
      REDIS_COMMAND_TIMEOUT_MS: 10000, REDIS_SOCKET_TIMEOUT_MS: 15000,
    });
  });

  it('rejects an invalid port and URL protocols', () => {
    expect(() => parseEnvironment({ ...validEnvironment, PORT: '70000', REDIS_URL: 'http://localhost' })).toThrow(/PORT|REDIS_URL/);
  });

  it('rejects missing database and Redis URLs', () => {
    expect(() => parseEnvironment({})).toThrow(/DATABASE_URL.*REDIS_URL/);
  });

  it('rejects malformed database and Redis URLs', () => {
    expect(() => parseEnvironment({ ...validEnvironment, DATABASE_URL: 'postgresql:///missing-host' })).toThrow(/DATABASE_URL/);
    expect(() => parseEnvironment({ ...validEnvironment, DATABASE_URL: 'postgresql://db.example.com' })).toThrow(/DATABASE_URL/);
    expect(() => parseEnvironment({ ...validEnvironment, REDIS_URL: 'redis:///0' })).toThrow(/REDIS_URL/);
    expect(() => parseEnvironment({ ...validEnvironment, REDIS_URL: 'redis://cache.example.com/not-a-db' })).toThrow(/REDIS_URL/);
  });

  it('validates host binding and readiness timeout settings', () => {
    expect(parseEnvironment({ ...validEnvironment, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
    expect(() => parseEnvironment({ ...validEnvironment, HOST: 'not a host' })).toThrow(/HOST/);
    expect(() => parseEnvironment({ ...validEnvironment, READINESS_TIMEOUT_MS: '10' })).toThrow(/READINESS_TIMEOUT_MS/);
  });

  it('allows GitHub authorization configuration to be wholly absent', () => {
    const parsed = parseEnvironment(validEnvironment);
    expect(parsed.GITHUB_APP_CLIENT_ID).toBeUndefined();
    expect(parsed.GITHUB_APP_CLIENT_SECRET).toBeUndefined();
    expect(parsed.GITHUB_APP_CALLBACK_URL).toBeUndefined();
  });

  it('requires all GitHub App OAuth settings together and validates the callback route', () => {
    const configured = {
      ...validEnvironment,
      GITHUB_APP_CLIENT_ID: 'Iv1.test-client-id',
      GITHUB_APP_CLIENT_SECRET: 'test-client-secret',
      GITHUB_APP_CALLBACK_URL: 'http://localhost:3001/api/v1/github/callback',
    };
    expect(parseEnvironment(configured).GITHUB_APP_CALLBACK_URL).toBe(configured.GITHUB_APP_CALLBACK_URL);
    expect(() => parseEnvironment({ ...validEnvironment, GITHUB_APP_CLIENT_ID: 'Iv1.test-client-id' })).toThrow(/must set GITHUB_APP_CLIENT_ID/);
    expect(() => parseEnvironment({ ...configured, GITHUB_APP_CALLBACK_URL: 'http://example.com/api/v1/github/callback' })).toThrow(/GITHUB_APP_CALLBACK_URL/);
    expect(() => parseEnvironment({ ...configured, GITHUB_APP_CALLBACK_URL: 'https://example.com/elsewhere' })).toThrow(/GITHUB_APP_CALLBACK_URL/);
  });

  it('allows M3.2 settings to be absent and validates the complete installation group', () => {
    const absent = parseEnvironment(validEnvironment);
    expect(absent.GITHUB_APP_SLUG).toBeUndefined();
    expect(absent.GITHUB_APP_PRIVATE_KEY).toBeUndefined();

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const configured = {
      ...validEnvironment,
      GITHUB_APP_CLIENT_ID: 'Iv1.test-client-id',
      GITHUB_APP_CLIENT_SECRET: 'test-client-secret',
      GITHUB_APP_CALLBACK_URL: 'http://localhost:3001/api/v1/github/callback',
      GITHUB_APP_SLUG: 'codesentinel-ai',
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      GITHUB_APP_INSTALL_SETUP_URL: 'http://localhost:3001/api/v1/github/installations/setup',
      GITHUB_APP_INSTALL_AUTH_CALLBACK_URL: 'http://localhost:3001/api/v1/github/installations/authorization/callback',
    };
    expect(parseEnvironment(configured).GITHUB_APP_ID).toBe('123456');
    expect(() => parseEnvironment({ ...validEnvironment, GITHUB_APP_SLUG: 'codesentinel-ai' })).toThrow(/must set GITHUB_APP_SLUG/);
    expect(() => parseEnvironment({ ...configured, GITHUB_APP_PRIVATE_KEY: 'not-a-private-key' })).toThrow(/valid RSA PEM private key/);
    expect(() => parseEnvironment({ ...configured, GITHUB_APP_INSTALL_SETUP_URL: 'http://example.com/api/v1/github/installations/setup' })).toThrow(/GITHUB_APP_INSTALL_SETUP_URL/);
    expect(() => parseEnvironment({ ...configured, GITHUB_APP_INSTALL_AUTH_CALLBACK_URL: configured.GITHUB_APP_CALLBACK_URL })).toThrow(/GITHUB_APP_INSTALL_AUTH_CALLBACK_URL/);
  });

});
