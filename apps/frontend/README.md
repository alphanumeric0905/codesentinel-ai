# CodeSentinel AI frontend

The frontend is a React, TypeScript and Vite single-page application. It uses the existing backend session cookie and APIs; it does not keep passwords, cookies or GitHub tokens in browser storage.

## Local development

Use Node.js 26.15.1. Install and start the backend first, then install frontend dependencies and run:

```powershell
cd apps/frontend
npm install
npm run dev
```

Open `http://localhost:3000`. Vite proxies `/api` to `http://127.0.0.1:3001`, so browser requests stay same-origin. The backend's `CORS_ORIGIN` and `APP_BASE_URL` defaults are already `http://localhost:3000`. Configure the GitHub App callback and Setup URLs to the backend routes documented in `apps/backend/README.md`; after GitHub returns, browser callbacks go to `/app/integrations` with a safe status indicator.

`VITE_API_BASE_URL` may be set to `/api` in a local `.env` copied from `.env.example`. Vite-exposed variables are public; never put backend secrets, `GEMINI_API_KEY`, GitHub credentials or private keys in this file.

## Checks

```powershell
npm test
npm run typecheck
npm run lint
npm run build
```

The frontend tests mock API requests. PostgreSQL and Redis integration tests remain in `apps/backend` and use its separately configured `TEST_DATABASE_URL`.
