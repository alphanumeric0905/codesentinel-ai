# Initial Architecture

## Scope

CodeSentinel AI will review GitHub code changes with AI assistance. This initial milestone establishes repository boundaries and local infrastructure only. It does not define or implement review workflows, GitHub integration, APIs, or user interfaces.

## Repository boundaries

- `apps/frontend/` will contain the user-facing web application.
- `apps/backend/` will contain the API, GitHub integration, review orchestration, and persistence logic as those components are designed in later milestones.
- `infrastructure/` contains local development service configuration.
- `docs/` contains architecture and operational documentation.

## Local service topology

The Compose stack contains two independent stateful services:

- PostgreSQL 16 Alpine stores structured application data. The container listens on 5432 and is published to the developer machine on 5433.
- Redis 7 Alpine provides a future cache and job coordination service. It listens on 6379 and requires a password.

Each service has a named Docker volume so its data survives container recreation. Credentials are supplied through the untracked root `.env` file. `.env.example` documents required variable names with placeholders only.

## Health and dependencies

Compose health checks use `pg_isready` for PostgreSQL and an authenticated Redis `PING`. Application services do not exist yet; when introduced, they should wait for healthy dependencies and report their own readiness separately.

## Future decisions

Later design work should specify the GitHub App authentication model, webhook handling, review job lifecycle, AI provider boundary, data retention, authorization, and production deployment topology before implementation.
