# Database Health-Check Plan

## PostgreSQL

- Compose probe: `pg_isready` using the configured database and user.
- Expected result: the server accepts connections for the configured database.
- Startup behavior: allow a 10-second start period; check every 5 seconds, with a 3-second timeout and 10 retries.
- Operator check: `docker compose -f infrastructure/compose.yaml ps` should show PostgreSQL as healthy.
- Follow-up when application code exists: perform a lightweight authenticated query such as `SELECT 1` from the backend readiness check.

## Redis

- Compose probe: authenticated `redis-cli PING` using `REDIS_PASSWORD`.
- Expected result: `PONG`.
- Startup behavior: allow a 5-second start period; check every 5 seconds, with a 3-second timeout and 10 retries.
- Operator check: `docker compose -f infrastructure/compose.yaml ps` should show Redis as healthy.
- Follow-up when application code exists: verify the backend can authenticate and issue a lightweight command without exposing the password in logs.

## Failure handling

Investigate container logs and `.env` variable values locally if a check fails. Do not print credentials into shared logs or commit `.env`. Health checks indicate service readiness; they do not replace backup, monitoring, or application-level dependency checks.
