# CodeSentinel AI Backend

The backend is a single TypeScript and Express API. This foundation provides validated configuration, structured request logging, security middleware, PostgreSQL access through Prisma's PostgreSQL driver adapter, authenticated Redis connectivity, and dependency health endpoints. Authentication, GitHub integration, and AI review workflows are out of scope for this milestone.

## Setup

1. Start the project PostgreSQL and Redis services from the repository root.
2. Copy `.env.example` to `.env` in `apps/backend` and set private values. Local development defaults connect to PostgreSQL at `localhost:5433` and Redis at `localhost:6379`.
3. Use Node.js 20.19 or later, then install dependencies with `npm install` from `apps/backend`.
4. Generate the Prisma client and apply the initial migration with the commands below.
5. Start the API in development mode.

The local `.env` file is ignored by Git. Never commit database URLs or Redis credentials.

## Scripts

- `npm run dev` — start with TypeScript watch mode.
- `npm run build` — compile to `dist/`.
- `npm start` — run the compiled server.
- `npm run typecheck` — strict TypeScript check.
- `npm run lint` — lint source and tests.
- `npm test` — run the test suite.
- `npm run test:integration` — run PostgreSQL integrity tests in temporary schemas inside the dedicated `codesentinel_test` database set by `TEST_DATABASE_URL`. The suite refuses missing or incorrectly named targets and never falls back to `DATABASE_URL`.
- `npm run prisma:generate` — generate Prisma Client.
- `npm run db:migrate -- --name init` — create and apply a development migration.
- `npm run db:deploy` — apply committed migrations in deployment environments.
- `npm run db:studio` — open Prisma Studio.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Normal application PostgreSQL connection URL. |
| `REDIS_URL` | Yes | Redis URL including its password. |
| `TEST_DATABASE_URL` | Mandatory for integration tests | PostgreSQL URL whose database name must be `codesentinel_test`. There is no fallback to `DATABASE_URL`; missing or incorrect configuration fails before database-writing tests start. |
| `PORT` | No | HTTP port; defaults to `3001`. |
| `NODE_ENV` | No | `development`, `test`, or `production`; defaults to `development`. |
| `HOST` | No | Bind address; defaults to `127.0.0.1`. Use `0.0.0.0` explicitly inside containers. |
| `LOG_LEVEL` | No | Pino level; defaults to `info`. |
| `READINESS_TIMEOUT_MS` | No | Per-dependency readiness deadline; defaults to `1500` milliseconds. |
| `SHUTDOWN_TIMEOUT_MS` | No | Overall graceful-shutdown deadline; defaults to `10000` milliseconds. |
| `HTTP_CLOSE_TIMEOUT_MS` | No | Maximum initial HTTP drain window before force-closing remaining sockets; defaults to `3000` milliseconds and is capped to half the overall shutdown deadline. |
| `DATABASE_CONNECT_TIMEOUT_MS` | No | PostgreSQL connection establishment limit; defaults to `10000` milliseconds. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | No | PostgreSQL server-side statement limit; defaults to `10000` milliseconds. |
| `DATABASE_QUERY_TIMEOUT_MS` | No | PostgreSQL client query limit; defaults to `12000` milliseconds. |
| `REDIS_CONNECT_TIMEOUT_MS` | No | Redis connection establishment limit; defaults to `10000` milliseconds. |
| `REDIS_COMMAND_TIMEOUT_MS` | No | Redis command response limit; defaults to `10000` milliseconds. |
| `REDIS_SOCKET_TIMEOUT_MS` | No | Redis idle-socket limit; defaults to `15000` milliseconds, after which ioredis closes and reconnects the socket. |
| `CORS_ORIGIN` | No | Allowed browser origin; defaults to `http://localhost:3000`. |

`src/config/env.schema.ts` contains pure Zod parsing; `src/config/env.ts` loads the local environment and validates it at application startup. Unit tests can exercise parsing without importing startup configuration or requiring a local `.env`. Configuration errors list variable names and validation messages, not submitted values.

## Architecture

- `src/config/` — environment parsing and logger configuration.
- `src/lib/` — shared Prisma and Redis clients.
- `src/middleware/` — not-found and centralized error handling.
- `src/modules/health/` — liveness and dependency readiness endpoints.
- `src/modules/reviews/` — request validation for positive pull request and finding line values.
- `src/modules/users/` — email normalization and the user storage/lookup boundary.
- `src/utils/` — shared Express helpers.
- `src/app.ts` — Express middleware and route composition.
- `src/server.ts` — dependency connection, HTTP startup, graceful shutdown, and cleanup.
- `prisma/schema.prisma` — initial relational model.
- `prisma.config.ts` — Prisma CLI configuration and migration location.

`GET /api/v1/health` reports process liveness. `GET /api/v1/ready` runs a PostgreSQL query and authenticated Redis `PING`, returning `503` if either dependency is unavailable. Request logs omit query strings and redact common credential fields.

Database constraints in the remediation migrations enforce positive pull request and finding line numbers and prevent end lines from preceding start lines. SQL also maintains the expression-based email unique index because Prisma schema syntax does not represent this index; the CHECK constraints are likewise SQL-managed. Preserve these statements in future migrations and review the migration SQL alongside Prisma schema changes. Prisma schema diffs do not prove these SQL-only objects exist. Verify with `npm run test:integration`, which applies the migration SQL to an isolated schema and checks that invalid inserts fail, and with `npx prisma migrate status` for migration history.

Readiness checks use a bounded response deadline and share any in-flight dependency probe across concurrent `/ready` requests. PostgreSQL server `statement_timeout`, client `query_timeout`, and connection timeout bound database work. ioredis `commandTimeout`, `socketTimeout`, and `connectTimeout` bound Redis work and reconnect stalled sockets. A client-side timeout cannot guarantee cancellation of a query during a network blackhole; server-side statement timeout handles queries received by PostgreSQL, and probe coalescing prevents repeated requests from creating additional simultaneous probes while the driver times out.

Email identity policy is deliberately ASCII-only. The local part is one or more dot-separated atoms using ASCII letters, digits, underscore, apostrophe, plus, and hyphen; each atom is nonempty. The domain has one or more DNS-style labels (1–63 ASCII letters, digits, or internal hyphens, with alphanumeric ends) followed by a 2–63 letter suffix. The complete address is at most 254 characters and the local part at most 64. Examples accepted include `dev.user+review@example.com` and `USER@example.co.uk`; missing local parts, missing domains or suffixes, malformed labels, overlong addresses, and non-ASCII addresses are rejected.

Normalization trims only surrounding ASCII spaces (U+0020) and converts ASCII letters to lowercase. ASCII whitespace controls U+0009–U+000D and Unicode whitespace U+0085, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, and U+FEFF are rejected. PostgreSQL enforces the same syntax with an explicit ASCII `C` collation on the constraint pattern and retains the whitespace CHECK constraint. The unique expression index trims with `btrim`, maps ASCII uppercase letters to lowercase with `translate`, and compares keys under explicit deterministic `C` collation. This ASCII case folding is locale-independent and matches the application's ASCII-only normalization regardless of the database's default locale. Internationalized email addresses are not supported.

The email migration rewrites existing email values to lowercase and removes surrounding ASCII spaces. That loses the original casing and surrounding spaces; rolling back or replacing the unique index does not restore them. Before deploying this migration, take a database backup and verify that it can be restored in an isolated environment. If recovery is needed, do not casually roll back the index migration in production. Restore the verified pre-migration backup to a separate target, validate the restored data and application compatibility, and plan a controlled cutover. If post-migration writes must be retained, reconcile them with the restored backup using a separately retained source of original values; do not overwrite newer data with a backup without an explicit reconciliation plan.

The PostgreSQL integration suite creates uniquely named temporary schemas inside `codesentinel_test`, applies the migration SQL only within those schemas, and drops those schemas after the run. It does not create or drop the database itself. Configure `TEST_DATABASE_URL` explicitly for the dedicated test database; tests refuse to run if it is missing or targets another database. Never point it at the application database.
