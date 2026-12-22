# CodeSentinel AI Backend

The backend is a single TypeScript and Express API. It provides email/password authentication, email verification and recovery, Redis-backed sessions, GitHub account linking, GitHub App installation verification and repository selection, manual pull-request reviews through Ollama with optional explicit Groq selection, validated configuration, structured request logging, security middleware, PostgreSQL access through Prisma's PostgreSQL driver adapter, authenticated Redis connectivity, and dependency health endpoints.

## Setup

1. Start the project PostgreSQL and Redis services from the repository root.
2. Copy `.env.example` to `.env` in `apps/backend` and set private values. Local development defaults connect to PostgreSQL at `localhost:5433` and Redis at `localhost:6379`.
3. Use Node.js 26 LTS or later (the project baseline is Node.js 26), then install dependencies with `npm install` from `apps/backend`.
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
| `EMAIL_TRANSPORT` | No | `mailpit` (default) uses the local mail catcher; `smtp` uses the configured SMTP server; `brevo-api` sends through Brevo's HTTPS API. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_REQUIRE_TLS` | No | SMTP connection and TLS settings. Mailpit defaults to `localhost:1025` without TLS. Brevo uses `smtp-relay.brevo.com:587`, `SMTP_SECURE=false`, and `SMTP_REQUIRE_TLS=true` for STARTTLS. |
| `SMTP_USER`, `SMTP_PASSWORD` | Required for `EMAIL_TRANSPORT=smtp` | SMTP login and password. For Brevo, use the SMTP login and SMTP key from its SMTP settings, not an API key. |
| `SMTP_FROM_EMAIL`, `SMTP_FROM_NAME` | Required for `smtp` and `brevo-api` | Verified sender address and display name. Mailpit keeps using `MAIL_FROM` unless `SMTP_FROM_EMAIL` is set. |
| `BREVO_API_KEY` | Required for `EMAIL_TRANSPORT=brevo-api` | Brevo API key sent only in the server-side `api-key` request header. Never expose it to frontend variables or logs. |
| `BREVO_TIMEOUT_MS` | No | Brevo HTTPS request timeout; defaults to `10000` ms (valid range 1000–60000). |
| `MAIL_FROM` | No | Legacy combined sender value used when `SMTP_FROM_EMAIL` is unset. |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_CALLBACK_URL` | No | Configure all three together to enable GitHub App account linking. The callback must use `/api/v1/github/callback`; localhost HTTP or HTTPS is accepted. |
| `GITHUB_APP_SLUG`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALL_SETUP_URL`, `GITHUB_APP_INSTALL_AUTH_CALLBACK_URL` | No | Configure all five together for installation verification and repository selection. Private key accepts PEM content or PEM with escaped `\\n`; callback and Setup URLs must use the documented M3.2 paths. |
| `AI_PROVIDER` | No | Primary review provider, `groq` or `ollama`; defaults to `groq`. Groq requires `GROQ_API_KEY`. |
| `AI_FALLBACK_PROVIDER` | No | Backup provider, `groq` or `ollama`; defaults to `ollama`. Must differ from the primary when fallback is enabled. |
| `AI_ALLOW_PROVIDER_FALLBACK` | No | Explicit fallback switch; defaults to disabled. The legacy `AI_ALLOW_CLOUD_FALLBACK` is honored only when this setting is absent. |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_TIMEOUT_MS` | No | Groq bearer credential, model (default `openai/gpt-oss-120b`), and request timeout (default `120000` ms). Keep the key server-only. |
| `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS` | No | Ollama API base (default `http://127.0.0.1:11434`), model (default `qwen2.5-coder:7b-instruct`), and request timeout (default `120000` ms). |
| `AUTH_*_IP_LIMIT`, `AUTH_*_ACCOUNT_LIMIT` | No | Separate per-minute IP and account/token limits for registration, login, email verification/resend, and password recovery. Defaults are listed in `.env.example`. |

`src/config/env.schema.ts` contains pure Zod parsing; `src/config/env.ts` loads the local environment and validates it at application startup. Unit tests can exercise parsing without importing startup configuration or requiring a local `.env`. Configuration errors list variable names and validation messages, not submitted values.

To use Brevo SMTP locally, set `EMAIL_TRANSPORT=smtp`, `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, and `SMTP_REQUIRE_TLS=true`. Set `SMTP_USER` to the Brevo SMTP login, `SMTP_PASSWORD` to the generated SMTP key, and `SMTP_FROM_EMAIL` to a verified sender address. `SMTP_FROM_NAME` defaults to `CodeSentinel AI`.

For Render Free, set `EMAIL_TRANSPORT=brevo-api`, `BREVO_API_KEY` to a Brevo API key, and `SMTP_FROM_EMAIL` to a verified sender address. `SMTP_FROM_NAME` supplies the sender display name; `BREVO_TIMEOUT_MS` defaults to `10000`. This mode sends a server-side HTTPS `POST` to Brevo and does not use SMTP credentials. Keep API keys and SMTP credentials in the backend's private environment settings, never in frontend variables or `.env.example`. Delivery is not verified until a real message is received.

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
| `POST /api/v1/github/connect` | Requires a verified CodeSentinel session and CSRF token; browser navigation returns a `302` to GitHub with one-time state and PKCE S256 parameters. JSON callers receive `{ "authorizationUrl": "…" }` and navigate there themselves. |
| `GET /api/v1/github/callback` | Requires the same CodeSentinel session; validates state, exchanges the code, verifies `/user`, and links the numeric GitHub ID. Returns only a safe connection result. |
| `GET /api/v1/github/connection` | Returns `{ "connected": false, "githubAccountId": null }` or the connected numeric ID. |
| `DELETE /api/v1/github/connection` | Requires session and CSRF; deletes only the current user's GitHub Account link and returns `204`. |

Sign in to CodeSentinel, obtain a CSRF token from `/api/v1/auth/csrf`, and POST `/api/v1/github/connect` with the session cookie and `X-CSRF-Token` header. Follow the GitHub redirect and return to the configured callback. The flow requests no traditional OAuth scopes. State and the PKCE verifier are held in Redis for 10 minutes; the verifier is sent only to GitHub's token endpoint. The temporary GitHub user access token is used only to verify the authenticated GitHub identity and is discarded. Tokens, authorization codes, and callback query values are not logged or returned.

Account links use GitHub's stable numeric user ID. Reconnection to the same CodeSentinel user is idempotent; a GitHub account linked elsewhere or a second GitHub identity for the same CodeSentinel user returns a safe conflict. A SQL-only partial unique index enforces one GitHub account per user; its additive migration is `prisma/migrations/20261218100000_m31_github_account_per_user` and is not applied automatically.

M3.1 implements account linking and disconnect only. M3.2 adds installation management and repository selection. The linked GitHub identity is verified as having explicit access to the GitHub App installation. This does not establish who originally created or installed it; any user token used for verification is discarded.

## GitHub App installation and repository selection (M3.2)

M3.2 requires the three M3.1 OAuth variables plus all five M3.2 variables. Leaving the whole M3.2 group blank keeps the backend startable and returns `503` from M3.2 endpoints; partial M3.2 configuration fails startup. The private key is parsed as an RSA PEM key but is never included in validation messages or logs. The local example values are blank; set secrets only in the ignored backend `.env` or deployment secret storage.

### GitHub App registration

Configure these distinct URLs in the GitHub App registration:

| Setting | Local URL | Purpose |
| --- | --- | --- |
| Callback URL for M3.1 account linking | `http://localhost:3001/api/v1/github/callback` | Existing account-link authorization callback. |
| Setup URL | `http://localhost:3001/api/v1/github/installations/setup` | GitHub returns here after a user or organization installs or requests the App. |
| Additional user authorization callback URL | `http://localhost:3001/api/v1/github/installations/authorization/callback` | Separate OAuth callback used to verify that the linked GitHub identity has explicit access to the installation. |

The Setup URL is distinct from both OAuth callback URLs. GitHub supports multiple user authorization callback URLs and the flow supplies the selected `redirect_uri`; users return to the Setup URL after installing the App. See [GitHub App registration](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) and [user authorization callback URLs](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url).

Set **Request user authorization (OAuth) during installation** to disabled; enabling it prevents use of the separate Setup URL flow. Set **Redirect on update** to disabled. Request only these repository permissions:

- **Metadata: Read-only** (required for repository metadata).
- **Pull requests: Read-only** (for pull request metadata and changed-file diffs).
- **Contents: Read-only** (FixPilot retrieves the finding's source file at the reviewed commit to validate a one-file patch preview).
- All other permissions: **No access**. Do not grant write permissions.

Set the App slug and numeric App ID from the GitHub App page. Put its RSA private key in `GITHUB_APP_PRIVATE_KEY`. The App uses RS256 JWTs and mints short-lived installation tokens when needed; both stay in memory only. No offline access or refresh token is requested or stored. M3.2 has no token cache.

Example local values (keep real secrets out of source control):

```dotenv
GITHUB_APP_SLUG=codesentinel-ai
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\\n...\\n-----END RSA PRIVATE KEY-----"
GITHUB_APP_INSTALL_SETUP_URL=http://localhost:3001/api/v1/github/installations/setup
GITHUB_APP_INSTALL_AUTH_CALLBACK_URL=http://localhost:3001/api/v1/github/installations/authorization/callback
```

### Installation flow and APIs

First link the GitHub identity through M3.1, then use the authenticated browser session and CSRF token:

| Method and path | Behavior |
| --- | --- |
| `POST /api/v1/github/installations/start` | Requires a linked GitHub account and CSRF token. Browser navigation redirects to the GitHub App installation page with ten-minute, session-bound, single-use state. JSON callers receive `{ "authorizationUrl": "…" }`. |
| `GET /api/v1/github/installations/setup` | Validates Setup URL state. `setup_action=request` returns `202 pending_approval` without storing an installation. For `install`, starts the separate GitHub user authorization flow with PKCE. |
| `GET /api/v1/github/installations/authorization/callback` | Verifies state, linked GitHub identity, installation ID, and configured App ID server-side, then associates the verified installation and syncs repositories. |
| `GET /api/v1/github/installations` | Lists installations explicitly associated with the signed-in CodeSentinel user. |
| `GET /api/v1/github/installations/{installationId}/repositories` | Revalidates the installation and refreshes its accessible repository metadata. |
| `PUT /api/v1/github/installations/{installationId}/repositories/selection` | Replaces that user's local selection. Body: `{ "repositoryIds": ["123456789"] }`; IDs must be decimal strings currently accessible through the installation. An empty list clears the selection. |
| `GET /api/v1/github/repositories/selected` | Revalidates each selected installation and synchronizes its repository list before returning currently accessible selections. Returns `503` if access cannot be verified due to a transient provider failure. |

For organization approval requests, GitHub may return `setup_action=request`; approval is not treated as a completed install. The user must restart installation after an organization owner approves it. The temporary user token is used only for `/user` identity and `/user/installations` verification during that callback. Later repository access uses an App JWT to mint an installation token. The query `installation_id` alone is never trusted. Browser callback navigation returns to the fixed `/app/integrations` page on the server-configured `APP_BASE_URL`, with a non-sensitive status query value; API callers retain JSON callback responses. OAuth state, codes, and tokens are never placed in the frontend redirect.

GitHub installation, account, and repository IDs are stored as PostgreSQL `BIGINT` values and returned as decimal strings. Repository membership is synchronized per installation. Repositories omitted from later successful responses are marked inaccessible rather than deleted, preserving their identity and selections. A rename or ownership transfer updates installation-scoped metadata by immutable numeric repository ID. Confirmed suspended or unavailable installations are excluded from selected-repository responses; a transient verification failure returns `503` without marking repositories inaccessible. Selections remain stored and can become visible again after a later successful synchronization restores access.

The additive migration is `prisma/migrations/20261218180000_m32_github_app_installations`; it creates installation ownership, installation-scoped repository metadata, and per-user selections. It is not applied automatically. M3.2 enforces one CodeSentinel owner per installation; organization sharing between CodeSentinel users is not implemented. Other limitations: GitHub.com only; no frontend, webhooks, background jobs, automatic scans, GitHub writes, repository cloning, or PR retrieval. Installation access is revalidated when selected repositories are requested; there is no webhook-driven revocation sync between requests.

## Manual pull-request reviews (M4)

M4 adds authenticated list/detail endpoints and an explicit manual review request. For Groq-primary routing with local backup, set `AI_PROVIDER=groq`, `AI_FALLBACK_PROVIDER=ollama`, and `GROQ_API_KEY`; the configured models are `openai/gpt-oss-120b` and `qwen2.5-coder:7b-instruct`. Automatic fallback remains disabled unless `AI_ALLOW_PROVIDER_FALLBACK=true`. The older `AI_ALLOW_CLOUD_FALLBACK` variable remains a compatibility alias when the provider-neutral setting is absent. Both adapters use the shared review prompt, strict output schema, and evidence validation.

| Method and path | Behavior |
| --- | --- |
| `GET /api/v1/github/repositories/{repositoryId}/pull-requests?state=open&page=1&perPage=30` | Lists GitHub pull requests for a currently selected repository. `state` accepts `open`, `closed`, or `all`; page is 1–30 and page size 1–100. |
| `GET /api/v1/github/repositories/{repositoryId}/pull-requests/{number}` | Returns validated current pull request metadata for the caller's selected and freshly verified repository. |
| `POST /api/v1/github/repositories/{repositoryId}/pull-requests/{number}/reviews` | Runs one bounded manual review against the current PR head. Requires CSRF protection, current repository selection/access, and an available configured AI provider. A user is limited to five attempts per ten minutes. |
| `GET /api/v1/github/repositories/{repositoryId}/reviews?page=1&perPage=20` | Lists the caller's reviews for a currently selected repository. |
| `GET /api/v1/reviews/{reviewId}` | Returns an individual review only to its requesting CodeSentinel user. |
| `GET /api/v1/reviews?page=1&perPage=30` | Lists the signed-in user's reviews, including repository display names when available, independently of current GitHub connection or repository selection. Supports page 1–10,000 and page size 1–100. |

The service verifies each caller-selected repository by GitHub repository ID using a short-lived installation token; PR operations do not enumerate all repositories in the installation. A bounded provider request budget is used, and transient provider errors return `503` without changing cached access. It does not persist GitHub user tokens or installation tokens. PR file pagination is bounded to GitHub's 3,000-file endpoint limit. At most 50 files and 512 KiB of diff are sent for review, with a 64 KiB per-file patch limit. Binary or patchless files are skipped. If files are skipped, secrets are redacted, or findings are rejected for invalid evidence, the stored response exposes `filesSkipped`, `redactionsCount`, `invalidFindingsCount`, and `partialCoverage`; an oversized patch is rejected with `413`. Likely credentials and keys are redacted from filenames and patch text before sending; filename aliases are mapped back to the provider path internally. Regex detection is best-effort and cannot identify every possible secret. Redaction preserves diff newlines and line markers. Raw diffs are held only in memory and never persisted or logged.

Provider output is parsed against a strict schema. Findings are retained only when their file path and new-file line point to an added line and evidence contains that exact added source line after normalization; diff prefixes and adjacent context are removed from accepted evidence. Unchanged, deleted, unrelated, and mismatched evidence is rejected and counted in `invalidFindingsCount`. Finding severity uses this rubric: critical is catastrophic impact such as broad compromise or unrecoverable data loss; high is severe security, correctness, or availability impact on a common path; medium is a meaningful concrete defect with bounded impact or a less common valid input; low is a localized issue with limited impact. The reviewer uses the lowest severity that accurately reflects demonstrated impact, and overall risk is the highest severity supported by valid findings. The API labels its content as AI-generated analysis that is not independently verified fact. Results store PR metadata, summary, risk, safe failure code, coverage counts, model, and validated findings, but never diffs, tokens, request headers, or provider payloads. Reviews run synchronously and are not durable jobs. Each in-progress review has a bounded twenty-minute database lease; the conservative full-route bound is 16 minutes 30 seconds, including provider calls, six database statements at the configured maximum, and final head verification. This leaves a conservative 3 minutes 30 seconds between the full-route bound and lease expiry. Expired leases are conditionally marked `FAILED` with `PROCESS_INTERRUPTED` before retry and when expired reviews are retrieved. The partial unique index still prevents duplicate active reviews. A later request can retry after the active attempt has completed, failed, or had its lease expire.

The local synthetic provider benchmark requires explicit selection and can repeat the same fixtures: `npm run review:quality:benchmark -- --provider=ollama --repetitions=3` or `npm run review:quality:benchmark -- --provider=groq --repetitions=3`. It instantiates only the selected provider and never invokes automatic fallback. Groq runs require `GROQ_API_KEY` in the backend `.env`; no key is printed. Each fixture run reports provider/model, provider response duration, provider-reported token counts, HTTP status and sanitized error classification, schema validity, raw/accepted/rejected findings, category/severity correctness, and source attribution. Per-fixture average and median provider latency are reported; full application review time is not measured because the benchmark bypasses GitHub and persistence. Output may include bounded title/evidence fields only from synthetic findings, never live repository data.

`rejectedFindingCount` is a unique per-finding count (`rawFindingCount - acceptedFindingCount`); category/severity correctness and source-attribution component counts are independently reported. The same named fixtures, prompt, schema, and validator are used for either provider.

The additive migration is `prisma/migrations/20261219120000_m4_pr_reviews`. It keeps historical M2 reviews and makes their legacy repository reference nullable so M4 reviews can reference the M3.2 installation repository without fabricating M2 repository records. Apply only after review and backup using the normal deployment migration process; this implementation does not apply it to the normal database automatically. The M4 backend does not add webhooks, automatic reviews, GitHub write permissions, repository cloning, or durable queues. The M5 React frontend is in `apps/frontend`; it uses the existing APIs and does not trigger reviews automatically.

## Architecture

- `src/config/` — environment parsing and logger configuration.
- `src/lib/` — shared Prisma and Redis clients.
- `src/middleware/` — not-found and centralized error handling.
- `src/modules/health/` — liveness and dependency readiness endpoints.
- `src/modules/reviews/` — bounded PR diff preparation, secret redaction, structured Ollama/Groq reviews, and persisted review routes.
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
