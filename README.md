# CodeSentinel AI

<p align="center">
  <a href="https://codesentinel-ai-zkan.onrender.com">
    <strong>🚀 Live Demo</strong>
  </a>
  &nbsp; | &nbsp;
  <a href="https://github.com/alphanumeric0905/codesentinel-ai">
    <strong>GitHub Repository</strong>
  </a>
</p>

CodeSentinel AI is an AI-powered GitHub code review platform. The backend provides email/password authentication, GitHub account and App installation linking, repository selection, and manual pull-request reviews using a configurable Groq/Ollama provider pair. Local PostgreSQL and Redis services support the backend.

## Repository layout

- `apps/frontend/` — React dashboard and browser client.
- `apps/backend/` — Node.js API and background email tasks.
- `docs/` — architecture and operational notes.
- `infrastructure/` — local service definitions and infrastructure configuration.

## Local infrastructure

Docker Compose runs PostgreSQL 16 Alpine and Redis 7 Alpine. PostgreSQL is available on host port `5433`; Redis is available on host port `6379`. Both services use named volumes and health checks. Redis requires authentication.

1. Copy `.env.example` to `.env`.
2. Replace all placeholder values with private local credentials.
3. Start services with `docker compose --env-file .env -f infrastructure/compose.yaml up -d`.
4. Check service status with `docker compose --env-file .env -f infrastructure/compose.yaml ps`.
5. Stop the services with `docker compose --env-file .env -f infrastructure/compose.yaml down` when finished. Named volumes are retained unless explicitly removed.

Never commit `.env`. The repository ignores it; `.env.example` contains placeholders only.

## Connection settings

- PostgreSQL: `localhost:5433`; database and username are configured in `.env`.
- Redis: `localhost:6379`; provide the `REDIS_PASSWORD` value from `.env` when connecting.

## Authentication email delivery

Registration verification, verification resend, and password recovery return a generic response without waiting for account lookup/creation, token issuance, or SMTP. Registration passwords are hashed before the background task is scheduled; raw passwords are not queued. These tasks run in process with a fixed concurrency limit, and a full task pool returns a generic temporary-unavailable response so the user can retry. If the backend exits while a task is pending, account creation, token issuance, or email delivery may be interrupted. Delivery failures trigger an attempt to invalidate only the associated unconsumed token; if the database is also unavailable, the token may remain usable until normal expiry. This is not a durable job or delivery guarantee.

## Run the applications locally

Use Node.js 26.15.1. The backend reads its own `apps/backend/.env`; copy `apps/backend/.env.example` there and configure local service credentials before starting it. Start PostgreSQL and Redis using the explicit Compose command above, then run the backend from `apps/backend` with `npm install` and `npm run dev`.

The frontend has a separate package and lockfile. Copy `apps/frontend/.env.example` to `apps/frontend/.env` if you need a non-default API base, then run `npm install` and `npm run dev` from `apps/frontend`. Open `http://localhost:3000`; Vite proxies `/api` to the backend at `http://127.0.0.1:3001`. The backend defaults for `CORS_ORIGIN` and `APP_BASE_URL` already match the frontend. GitHub callback and Setup URL configuration is documented in the backend README.

Manual reviews use the configured AI provider and require a configured provider. The documented primary is Groq (`openai/gpt-oss-120b`) with Ollama (`qwen2.5-coder:7b-instruct`) as its optional backup; automatic fallback remains disabled unless explicitly enabled. Reviews are started explicitly from a pull request; loading pages does not trigger a review. Findings are AI-generated analysis and require developer verification.
