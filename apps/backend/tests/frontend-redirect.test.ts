import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorHandler, HttpError } from '../src/middleware/error-handler';

describe('GitHub callback browser recovery', () => {
  it('sends an expired callback session to the fixed integrations screen', async () => {
    const app = express();
    app.get('/api/v1/github/callback', (_request, _response, next) => next(new HttpError(401, 'Authentication required')));
    app.use(errorHandler);
    const response = await request(app).get('/api/v1/github/callback').set('Accept', 'text/html').expect(303);
    const target = new URL(response.headers.location as string);
    expect(target.pathname).toBe('/app/integrations');
    expect(target.searchParams.get('github')).toBe('expired');
  });

  it('keeps callback errors as JSON for API clients', async () => {
    const app = express();
    app.get('/api/v1/github/callback', (_request, _response, next) => next(new HttpError(401, 'Authentication required')));
    app.use(errorHandler);
    await request(app).get('/api/v1/github/callback').set('Accept', 'application/json').expect(401, { error: { message: 'Authentication required', statusCode: 401 } });
  });
});
