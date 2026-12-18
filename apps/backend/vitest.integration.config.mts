import dotenv from 'dotenv';
import { defineConfig } from 'vitest/config';

dotenv.config();
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('TEST_DATABASE_URL must explicitly point to the dedicated codesentinel_test database; DATABASE_URL fallback is disabled');
}

function databaseIdentity(connectionString: string): { host: string; port: string; database: string } {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('TEST_DATABASE_URL must use the PostgreSQL protocol');
  }
  return {
    host: parsed.hostname.toLowerCase(),
    port: parsed.port || '5432',
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  };
}

const testIdentity = databaseIdentity(testDatabaseUrl);
if (testIdentity.database !== 'codesentinel_test') {
  throw new Error('TEST_DATABASE_URL must target the dedicated codesentinel_test database');
}
if (process.env.DATABASE_URL) {
  const applicationIdentity = databaseIdentity(process.env.DATABASE_URL);
  if (testIdentity.host === applicationIdentity.host
    && testIdentity.port === applicationIdentity.port
    && testIdentity.database === applicationIdentity.database) {
    throw new Error('TEST_DATABASE_URL must not target the application database');
  }
}

// Prisma-backed integration code must use the same dedicated target as raw SQL tests.
// Preserve TEST_DATABASE_URL as the required explicit setting, not a fallback.
process.env.DATABASE_URL = testDatabaseUrl;

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    clearMocks: true,
    restoreMocks: true,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
