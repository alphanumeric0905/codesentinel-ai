import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeEmail } from '../../src/modules/users/email';
import { disallowedEmailWhitespace, emailBoundaryCases, invalidAsciiEmails, supportedAsciiEmails } from '../email-policy-fixtures';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error('TEST_DATABASE_URL must explicitly point to the dedicated codesentinel_test database');
}
const databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
if (databaseName !== 'codesentinel_test') {
  throw new Error('Database integration tests refuse to run unless TEST_DATABASE_URL targets codesentinel_test');
}

const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000 });
const testSchema = `codesentinel_test_${process.pid}_${randomUUID().replaceAll('-', '')}`;
let client: PoolClient | undefined;
let schemaCreated = false;

async function migrationSql(relativePath: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), relativePath), 'utf8');
}

async function createUser(email: string): Promise<string> {
  const id = randomUUID();
  await client!.query('INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, now())', [id, email]);
  return id;
}

async function createReviewContext(): Promise<{ userId: string; repositoryId: string }> {
  const userId = await createUser(`${randomUUID()}@example.test`);
  const repositoryId = randomUUID();
  await client!.query(
    'INSERT INTO "Repository" ("id", "githubId", "owner", "name", "fullName", "updatedAt") VALUES ($1, $2, $3, $4, $5, now())',
    [repositoryId, BigInt(Date.now()) + BigInt(Math.floor(Math.random() * 100_000)), 'test-owner', randomUUID(), `test-owner/${randomUUID()}`],
  );
  return { userId, repositoryId };
}

async function insertReview(userId: string, repositoryId: string, pullRequestNumber: number): Promise<string> {
  const id = randomUUID();
  await client!.query(
    'INSERT INTO "Review" ("id", "repositoryId", "requestedByUserId", "pullRequestNumber", "headSha", "baseSha", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, now())',
    [id, repositoryId, userId, pullRequestNumber, randomUUID().replaceAll('-', ''), randomUUID().replaceAll('-', '')],
  );
  return id;
}

async function insertFinding(reviewId: string, startLine: number, endLine: number | null): Promise<void> {
  await client!.query(
    'INSERT INTO "ReviewFinding" ("id", "reviewId", "severity", "category", "title", "description", "filePath", "startLine", "endLine") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [randomUUID(), reviewId, 'LOW', 'test', 'test finding', 'test description', 'src/test.ts', startLine, endLine],
  );
}

describe('PostgreSQL integrity constraints', () => {
  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA "${testSchema}"`);
    schemaCreated = true;
    client = await pool.connect();
    await client.query(`SET search_path TO "${testSchema}"`);
    await client.query(await migrationSql('prisma/migrations/20261216174117_init/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261216190000_m2_integrity_constraints/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261217100000_email_trim_unique_index/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261217110000_email_whitespace_policy/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261217120000_email_ascii_syntax/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261217130000_deterministic_ascii_email_unique_index/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261217150000_m3_auth_foundation/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261218100000_m31_github_account_per_user/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261218180000_m32_github_app_installations/migration.sql'));
    await client.query(await migrationSql('prisma/migrations/20261219120000_m4_pr_reviews/migration.sql'));
  }, 30_000);

  afterAll(async () => {
    if (client) {
      await client.query('RESET search_path').catch(() => undefined);
      client.release();
    }
    if (schemaCreated) await pool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`);
    await pool.end();
  });

  it('normalizes case consistently and rejects direct database duplicates', async () => {
    const email = `${randomUUID()}@example.test`;
    expect(normalizeEmail(`  ${email.toUpperCase()}  `)).toBe(email);

    await createUser(email);
    await expect(createUser(`  ${email.toUpperCase()}  `)).rejects.toMatchObject({ code: '23505' });
  });

  it('trims surrounding ASCII spaces in the application and database uniqueness expression', async () => {
    const email = `${randomUUID()}@example.test`;
    expect(normalizeEmail(`  ${email}  `)).toBe(email);

    await createUser(email);
    await expect(createUser(`  ${email}  `)).rejects.toMatchObject({ code: '23505' });
  });

  it('uses deterministic ASCII case folding even when locale lower() distinguishes I and i', async () => {
    const collationResult = await client!.query(
      "SELECT EXISTS (SELECT 1 FROM pg_collation WHERE collname = 'tr-x-icu') AS available",
    );
    const hasTurkishCollation = collationResult.rows[0]?.available === true;

    if (hasTurkishCollation) {
      const localeKeys = await client!.query(`
        SELECT
          lower('I@example.com' COLLATE "tr-x-icu") AS upper_key,
          lower('i@example.com' COLLATE "tr-x-icu") AS lower_key,
          translate('I@example.com', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS deterministic_upper_key,
          translate('i@example.com', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS deterministic_lower_key
      `);
      expect(localeKeys.rows[0]?.upper_key).not.toBe(localeKeys.rows[0]?.lower_key);
      expect(localeKeys.rows[0]?.deterministic_upper_key).toBe(localeKeys.rows[0]?.deterministic_lower_key);
    } else {
      console.warn('tr-x-icu is unavailable; exercising the deterministic SQL expression with C collation only.');
    }

    const columnCollation = hasTurkishCollation ? '"tr-x-icu"' : '"C"';
    await client!.query(`CREATE TEMP TABLE "EmailCollationProbe" ("email" text COLLATE ${columnCollation} NOT NULL)`);
    await client!.query(`
      CREATE UNIQUE INDEX "EmailCollationProbe_ascii_unique"
      ON "EmailCollationProbe" ((translate(
        btrim("email"),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        'abcdefghijklmnopqrstuvwxyz'
      ) COLLATE "C"))
    `);
    await client!.query('INSERT INTO "EmailCollationProbe" ("email") VALUES ($1)', ['I@example.com']);
    await expect(client!.query('INSERT INTO "EmailCollationProbe" ("email") VALUES ($1)', ['i@example.com']))
      .rejects.toMatchObject({ code: '23505' });
    await client!.query('DROP TABLE "EmailCollationProbe"');
  });

  it('rejects deterministic case collisions before replacing the prior index or changing rows', async () => {
    const guardSchema = `codesentinel_ascii_case_guard_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    let schemaCreated = false;
    const collationResult = await client!.query(
      "SELECT EXISTS (SELECT 1 FROM pg_collation WHERE collname = 'tr-x-icu') AS available",
    );
    const hasTurkishCollation = collationResult.rows[0]?.available === true;
    const columnCollation = hasTurkishCollation ? '"tr-x-icu"' : '"C"';

    try {
      await client!.query(`CREATE SCHEMA "${guardSchema}"`);
      schemaCreated = true;
      await client!.query(`SET search_path TO "${guardSchema}"`);
      await client!.query(`CREATE TABLE "User" ("email" VARCHAR(320) COLLATE ${columnCollation} NOT NULL)`);
      if (hasTurkishCollation) {
        await client!.query(
          'CREATE UNIQUE INDEX "User_email_trimmed_case_insensitive_key" ON "User" (lower(btrim("email")))',
        );
      } else {
        // The fallback retains a case-sensitive prior unique index so duplicate
        // rows can exercise the new migration preflight without Turkish ICU.
        await client!.query('CREATE UNIQUE INDEX "User_email_trimmed_case_insensitive_key" ON "User" ("email")');
      }
      await client!.query('INSERT INTO "User" ("email") VALUES ($1), ($2)', ['I@example.com', 'i@example.com']);

      await expect(client!.query(await migrationSql(
        'prisma/migrations/20261217130000_deterministic_ascii_email_unique_index/migration.sql',
      ))).rejects.toMatchObject({ code: 'P0001' });
      await client!.query('ROLLBACK');

      const rows = await client!.query('SELECT "email" FROM "User" ORDER BY "email" COLLATE "C"');
      expect(rows.rows.map((row: { email: string }) => row.email)).toEqual(['I@example.com', 'i@example.com']);
      const indexes = await client!.query(`
        SELECT
          to_regclass('"User_email_trimmed_case_insensitive_key"') IS NOT NULL AS old_index_exists,
          to_regclass('"User_email_ascii_case_insensitive_key"') IS NOT NULL AS new_index_exists
      `);
      expect(indexes.rows[0]).toEqual({ old_index_exists: true, new_index_exists: false });

      await client!.query('DELETE FROM "User" WHERE "email" = $1', ['i@example.com']);
      await client!.query(await migrationSql(
        'prisma/migrations/20261217130000_deterministic_ascii_email_unique_index/migration.sql',
      ));
      const retriedIndexes = await client!.query(`
        SELECT
          to_regclass('"User_email_trimmed_case_insensitive_key"') IS NOT NULL AS old_index_exists,
          to_regclass('"User_email_ascii_case_insensitive_key"') IS NOT NULL AS new_index_exists
      `);
      expect(retriedIndexes.rows[0]).toEqual({ old_index_exists: false, new_index_exists: true });
      const retainedRows = await client!.query('SELECT "email" FROM "User"');
      expect(retainedRows.rows).toEqual([{ email: 'I@example.com' }]);
    } finally {
      await client!.query('ROLLBACK').catch(() => undefined);
      await client!.query(`SET search_path TO "${testSchema}"`).catch(() => undefined);
      if (schemaCreated) await client!.query(`DROP SCHEMA IF EXISTS "${guardSchema}" CASCADE`);
    }
  });

  it('accepts supported ordinary ASCII email addresses through direct SQL writes', async () => {
    for (const email of supportedAsciiEmails) {
      expect(normalizeEmail(email)).toBe(email.toLowerCase());
      await createUser(email);
    }
  });

  it('accepts exact email size boundaries through application validation and PostgreSQL constraints', async () => {
    expect(emailBoundaryCases.maxLocalPart.slice(0, emailBoundaryCases.maxLocalPart.indexOf('@'))).toHaveLength(64);
    expect(emailBoundaryCases.maxAddressLength).toHaveLength(254);
    expect(emailBoundaryCases.maxAddressLength.slice(0, emailBoundaryCases.maxAddressLength.indexOf('@'))).toHaveLength(64);
    const domain = emailBoundaryCases.maxDomainLabel.slice(emailBoundaryCases.maxDomainLabel.indexOf('@') + 1);
    expect(domain.split('.')[0] ?? '').toHaveLength(63);

    for (const email of Object.values(emailBoundaryCases)) {
      expect(normalizeEmail(email)).toBe(email.toLowerCase());
      await createUser(email);
    }
  });

  it.each(invalidAsciiEmails)('rejects %s in application validation and direct PostgreSQL writes', async (_description, email) => {
    expect(() => normalizeEmail(email)).toThrow();
    await expect(createUser(email)).rejects.toMatchObject({ code: '23514' });
  });

  it.each(disallowedEmailWhitespace.map((whitespace, index) => [index, whitespace] as const))(
    'rejects disallowed whitespace #%s in application normalization and direct database writes',
    async (_index, whitespace) => {
    const email = `${randomUUID()}@example.test`;
    await createUser(email);

      for (const variant of [`${whitespace}${email}`, `${email}${whitespace}`]) {
        expect(() => normalizeEmail(variant)).toThrow();
        await expect(createUser(variant)).rejects.toMatchObject({ code: '23514' });
      }
    },
  );

  it('rejects non-positive pull request numbers', async () => {
    const { userId, repositoryId } = await createReviewContext();
    await expect(insertReview(userId, repositoryId, 0)).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects non-positive finding line numbers', async () => {
    const { userId, repositoryId } = await createReviewContext();
    const reviewId = await insertReview(userId, repositoryId, 1);
    await expect(insertFinding(reviewId, 0, null)).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects endLine values before startLine', async () => {
    const { userId, repositoryId } = await createReviewContext();
    const reviewId = await insertReview(userId, repositoryId, 1);
    await expect(insertFinding(reviewId, 9, 8)).rejects.toMatchObject({ code: '23514' });
  });

  it('adds nullable password and verification fields without changing existing users', async () => {
    const userId = await createUser(`${randomUUID()}@example.test`);
    const result = await client!.query('SELECT "passwordHash", "emailVerifiedAt", "sessionVersion" FROM "User" WHERE "id" = $1', [userId]);
    expect(result.rows[0]).toEqual({ passwordHash: null, emailVerifiedAt: null, sessionVersion: 0 });
  });

  it('stores only unique token digests and cascades token rows with their user', async () => {
    const userId = await createUser(`${randomUUID()}@example.test`);
    const tokenId = randomUUID();
    const digest = 'a'.repeat(64);
    await client!.query(
      'INSERT INTO "UserAuthToken" ("id", "userId", "tokenDigest", "purpose", "expiresAt") VALUES ($1, $2, $3, $4, now() + interval \'1 hour\')',
      [tokenId, userId, digest, 'EMAIL_VERIFICATION'],
    );
    await expect(client!.query(
      'INSERT INTO "UserAuthToken" ("id", "userId", "tokenDigest", "purpose", "expiresAt") VALUES ($1, $2, $3, $4, now() + interval \'1 hour\')',
      [randomUUID(), userId, digest, 'PASSWORD_RESET'],
    )).rejects.toMatchObject({ code: '23505' });
    await client!.query('DELETE FROM "User" WHERE "id" = $1', [userId]);
    const remaining = await client!.query('SELECT count(*)::int AS count FROM "UserAuthToken" WHERE "id" = $1', [tokenId]);
    expect(remaining.rows[0]?.count).toBe(0);
  });

  it('fails the new syntax migration before changing an existing invalid email', async () => {
    const guardSchema = `codesentinel_guard_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    let schemaCreated = false;
    try {
      await client!.query(`CREATE SCHEMA "${guardSchema}"`);
      schemaCreated = true;
      await client!.query(`SET search_path TO "${guardSchema}"`);
      await client!.query(await migrationSql('prisma/migrations/20261216174117_init/migration.sql'));
      await client!.query(await migrationSql('prisma/migrations/20261216190000_m2_integrity_constraints/migration.sql'));
      await client!.query(await migrationSql('prisma/migrations/20261217100000_email_trim_unique_index/migration.sql'));
      await client!.query(await migrationSql('prisma/migrations/20261217110000_email_whitespace_policy/migration.sql'));
      const existingEmail = 'legacy+internationalisé@example.com';
      await client!.query(
        'INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, now())',
        [randomUUID(), existingEmail],
      );

      await expect(client!.query(await migrationSql('prisma/migrations/20261217120000_email_ascii_syntax/migration.sql')))
        .rejects.toMatchObject({ code: 'P0001' });
      const stored = await client!.query('SELECT "email" FROM "User"');
      expect(stored.rows).toEqual([{ email: existingEmail }]);
    } finally {
      await client!.query('RESET search_path').catch(() => undefined);
      if (schemaCreated) await client!.query(`DROP SCHEMA IF EXISTS "${guardSchema}" CASCADE`);
    }
  });

  it('fails the whitespace migration preflight for U+0085 without rewriting existing data', async () => {
    const guardSchema = `codesentinel_whitespace_guard_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    let schemaCreated = false;
    try {
      await client!.query(`CREATE SCHEMA "${guardSchema}"`);
      schemaCreated = true;
      await client!.query(`SET search_path TO "${guardSchema}"`);
      await client!.query(await migrationSql('prisma/migrations/20261216174117_init/migration.sql'));
      await client!.query(await migrationSql('prisma/migrations/20261216190000_m2_integrity_constraints/migration.sql'));
      await client!.query(await migrationSql('prisma/migrations/20261217100000_email_trim_unique_index/migration.sql'));
      const existingEmail = `legacy${String.fromCharCode(133)}@example.com`;
      await client!.query(
        'INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, now())',
        [randomUUID(), existingEmail],
      );

      await expect(client!.query(await migrationSql('prisma/migrations/20261217110000_email_whitespace_policy/migration.sql')))
        .rejects.toMatchObject({ code: 'P0001' });
      const stored = await client!.query('SELECT "email" FROM "User"');
      expect(stored.rows).toEqual([{ email: existingEmail }]);
    } finally {
      await client!.query('RESET search_path').catch(() => undefined);
      if (schemaCreated) await client!.query(`DROP SCHEMA IF EXISTS "${guardSchema}" CASCADE`);
    }
  });
});
