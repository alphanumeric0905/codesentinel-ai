# CodeSentinel AI Backend

The backend is a single TypeScript and Express API. It provides email/password authentication, email verification and recovery, Redis-backed sessions, GitHub account linking, validated configuration, structured request logging, security middleware, PostgreSQL access through Prisma's PostgreSQL driver adapter, authenticated Redis connectivity, and dependency health endpoints. AI review workflows remain out of scope.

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
| `SESSION_SECRET` | No in development; required in production | At least 32 characters; signs opaque session cookies. The development fallback is unsafe for production. |
| `TRUST_PROXY` | No | Set `true` only when deployed behind a trusted reverse proxy that sets forwarded headers. |
| `APP_BASE_URL` | No | Frontend base URL used to construct verification/reset links. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | No | SMTP server connection settings. Local default is `localhost:1025`, suitable for a local mail catcher. |
| `SMTP_USER`, `SMTP_PASSWORD` | No | SMTP credentials; keep empty only for a local unauthenticated mail catcher. |
| `MAIL_FROM` | No | Sender name/address for authentication email. |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_CALLBACK_URL` | No | Configure all three together to enable GitHub App account linking. The callback must use `/api/v1/github/callback`; localhost HTTP or HTTPS is accepted. |
| `AUTH_*_IP_LIMIT`, `AUTH_*_ACCOUNT_LIMIT` | No | Separate per-minute IP and account/token limits for registration, login, email verification/resend, and password recovery. Defaults are listed in `.env.example`. |

`src/config/env.schema.ts` contains pure Zod parsing; `src/config/env.ts` loads the local environment and validates it at application startup. Unit tests can exercise parsing without importing startup configuration or requiring a local `.env`. Configuration errors list variable names and validation messages, not submitted values.

## Authentication API (M3.0)

All endpoints are under `/api/v1/auth`. Browser clients send credentials with `credentials: "include"`, request a CSRF token first, and send it as `X-CSRF-Token` on every unsafe method. The frontend origin must equal `CORS_ORIGIN`.

Example browser flow (use a local test email and keep the CSRF response in memory):

```sh
curl -i -c cookies.txt http://localhost:3001/api/v1/auth/csrf
curl -i -b cookies.txt -c cookies.txt -H 'Content-Type: application/json' -H 'X-CSRF-Token: <csrf-token>' -d '{"email":"person@example.com","password":"a-long-example-password"}' http://localhost:3001/api/v1/auth/register
curl -i -b cookies.txt -c cookies.txt -H 'Content-Type: application/json' -H 'X-CSRF-Token: <csrf-token>' -d '{"email":"person@example.com","password":"a-long-example-password"}' http://localhost:3001/api/v1/auth/login
curl -i -b cookies.txt http://localhost:3001/api/v1/auth/session
```

The verification/reset link is delivered to the configured SMTP inbox. The token is then submitted in the corresponding JSON body. Do not paste real tokens into shell history or logs. The new additive schema migration is `prisma/migrations/20261217150000_m3_auth_foundation`; generate/inspect it through the normal review process and apply only to an explicitly selected target. This implementation does not apply it to the normal database.

| Method and path | Request | Success response |
| --- | --- | --- |
| `GET /csrf` | No body | `200 { "csrfToken": "..." }`; creates/reuses an anonymous Redis session. |
| `POST /register` | `{ "email": "person@example.com", "password": "at least 12 chars" }` | `202 { "message": "If the account is eligible, instructions will be sent." }`; always generic for duplicates. |
| `POST /verify-email` | `{ "token": "..." }` | `200 { "message": "Email verified. You can now sign in." }`; invalid/expired/replayed token returns generic `400`. |
| `POST /resend-verification` | `{ "email": "person@example.com" }` | Generic `202` whether unknown, verified, or eligible. |
| `POST /login` | `{ "email": "person@example.com", "password": "..." }` | `200 { "user": { "id", "email", "name" }, "csrfToken": "..." }`, sets rotated HttpOnly session cookie. Invalid and unverified credentials return the same `401`. |
| `GET /session` | Cookie | `200 { "user": { "id", "email", "name", "emailVerifiedAt" } }`; no session ID. Requires valid verified session. |
| `GET /me` | Cookie | `200 { "user": { "id", "email", "emailVerifiedAt" } }`; protected by the authenticated-user middleware. |
| `POST /logout` | CSRF header and cookie | `204`; deletes Redis session and clears cookie. |
| `POST /forgot-password` | `{ "email": "person@example.com" }` | Generic `202` regardless of account existence. |
| `POST /reset-password` | `{ "token": "...", "password": "at least 12 chars" }` | `200 { "message": "Password reset. Sign in again." }`; invalid/expired/replayed token returns `400`. |

Passwords are not trimmed; maximum size is 128 UTF-8 bytes. Account tokens are cryptographically random; only SHA-256 digests are stored and consumption is atomic. Verification links expire after 24 hours; reset links after 30 minutes. Rate limits use independent Redis IP and account/token buckets with HMAC-derived identifiers, endpoint-specific namespaces and TTLs. Sessions use Redis, 30-minute idle expiry and 12-hour absolute expiry; production uses a `__Host-` cookie with Secure, HttpOnly, SameSite=Lax and Path=/.

SMTP local setup: configure a local mail catcher on the example host/port, then open its inbox to retrieve links. Production requires an authenticated TLS SMTP relay or equivalent trusted SMTP endpoint; set SMTP credentials through deployment secret storage. The service never writes email tokens or complete links to application logs. Email delivery is injectable and tests use a mock.

Registration, resend-verification, and forgot-password return the generic response before account-dependent database work or SMTP. Registration hashes the password first and schedules only the hash with the normalized email. Work uses a bounded in-process scheduler (16 concurrent tasks); when full, these endpoints return a generic `503` that callers can retry. Background database or delivery work may be interrupted by process exit or shutdown; this implementation has no durable queue and makes no durable-processing or delivery guarantee. SMTP failure attempts to invalidate the exact unconsumed token; if PostgreSQL is unavailable, the token can remain valid until its expiry.

The `AuthenticatedPrincipal` is attached by `requireAuthenticatedUser` middleware after checking the user is still verified and the session version is current. GitHub identity linking is not part of M3.0.

## GitHub App account linking (M3.1)

M3.1 links one GitHub identity to the currently authenticated CodeSentinel user. It uses GitHub.com only and reuses the existing `Account` table. It does not install the App, list repositories, or access pull requests.

Set all three variables together to enable the flow:

```dotenv
GITHUB_APP_CLIENT_ID=Iv1-your-client-id
GITHUB_APP_CLIENT_SECRET=your-client-secret
GITHUB_APP_CALLBACK_URL=http://localhost:3001/api/v1/github/callback
```

The backend listens on port `3001` by default (`PORT` in `.env`). The callback value must exactly match the Callback URL registered on the GitHub App. For local development use `http://localhost:3001/api/v1/github/callback`; for deployment use the exact HTTPS callback URL. Leaving all three variables blank keeps the application startable, while a connect attempt returns `503`. Partial configuration fails startup validation.

### Manual GitHub App registration

1. In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Give the App a name and set its homepage URL to the CodeSentinel frontend. Set **Callback URL** to the exact value in `GITHUB_APP_CALLBACK_URL`.
3. Do not enable **Request user authorization (OAuth) during installation**. Account linking uses the separate callback flow; installation completion belongs to M3.2.
4. Create the App, copy its Client ID, and generate a Client Secret. Put both in the backend's local `.env` or deployment secret store; never commit or log them. Do not configure App ID/private key for M3.1.
5. Restart the backend after configuring all three GitHub variables.

### API and local flow

| Method and path | Behavior |
| --- | --- |
| `POST /api/v1/github/connect` | Requires a verified CodeSentinel session and CSRF token; returns a `302` to GitHub with one-time state and PKCE S256 parameters. |
| `GET /api/v1/github/callback` | Requires the same CodeSentinel session; validates state, exchanges the code, verifies `/user`, and links the numeric GitHub ID. Returns only a safe connection result. |
| `GET /api/v1/github/connection` | Returns `{ "connected": false, "githubAccountId": null }` or the connected numeric ID. |
| `DELETE /api/v1/github/connection` | Requires session and CSRF; deletes only the current user's GitHub Account link and returns `204`. |

Sign in to CodeSentinel, obtain a CSRF token from `/api/v1/auth/csrf`, and POST `/api/v1/github/connect` with the session cookie and `X-CSRF-Token` header. Follow the GitHub redirect and return to the configured callback. The flow requests no traditional OAuth scopes. State and the PKCE verifier are held in Redis for 10 minutes; the verifier is sent only to GitHub's token endpoint. The temporary GitHub user access token is used only to verify the authenticated GitHub identity and is discarded. Tokens, authorization codes, and callback query values are not logged or returned.

Account links use GitHub's stable numeric user ID. Reconnection to the same CodeSentinel user is idempotent; a GitHub account linked elsewhere or a second GitHub identity for the same CodeSentinel user returns a safe conflict. A SQL-only partial unique index enforces one GitHub account per user; its additive migration is `prisma/migrations/20261218100000_m31_github_account_per_user` and is not applied automatically.

M3.1 is limited to account linking and disconnect. It has no frontend, installation management, repository access, webhooks, or durable GitHub token storage. In M3.2, installation completion must independently verify the installing GitHub user before associating an installation; an installation ID or App JWT alone is not proof of which GitHub user initiated the install. Any user token used for that verification must be discarded.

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
