import { describe, expect, it } from 'vitest';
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

});
