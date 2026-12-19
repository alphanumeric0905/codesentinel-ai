# CodeSentinel AI

CodeSentinel AI is an AI-powered GitHub code review platform. The backend provides email/password authentication, GitHub account and App installation linking, repository selection, and manual Gemini-powered pull request reviews. Local PostgreSQL and Redis services support the backend.

## Repository layout

- `apps/frontend/` — frontend application workspace (planned).
- `apps/backend/` — backend application workspace (planned).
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

## Project status

The backend baseline is Node.js 26 LTS. Manual reviews use the official Gemini SDK and require an optional server-side API key; M4 does not add a frontend or automatic review triggers.
