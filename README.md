# CodeSentinel AI

CodeSentinel AI is an AI-powered GitHub code review platform. This repository begins with the project foundation and local development infrastructure; application features will be added in later milestones.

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

## Project status

Milestone 1 establishes repository structure, local PostgreSQL and Redis services, and initial architecture and health-check documentation. No frontend or backend application code is included yet.
