import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorHandler, HttpError } from '../src/middleware/error-handler';
import { notFoundHandler } from '../src/middleware/not-found';

describe('error responses', () => {
  it('returns a consistent 404 response', async () => {
    const app = express();
    app.use(notFoundHandler);
    const response = await request(app).get('/missing');
    expect(response.status).toBe(404);
    expect(response.body.error).toEqual({ message: 'Route not found', statusCode: 404 });
  });

  it('returns 400 for malformed JSON without exposing parser details', async () => {
    const app = express();
    app.use(express.json());
    app.post('/payload', (_request, response) => response.sendStatus(204));
    app.use(errorHandler);
    const response = await request(app).post('/payload').set('Content-Type', 'application/json').send('{');
    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('Malformed JSON request body');
    expect(JSON.stringify(response.body)).not.toContain('Unexpected end');
  });

  it('returns 413 for JSON bodies larger than 1 MB without exposing parser details', async () => {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.post('/payload', (_request, response) => response.sendStatus(204));
    app.use(errorHandler);
    const body = JSON.stringify({ payload: 'a'.repeat(1024 * 1024) });
    const response = await request(app).post('/payload').set('Content-Type', 'application/json').send(body);

    expect(response.status).toBe(413);
    expect(response.body.error.message).toBe('Request body too large');
    expect(JSON.stringify(response.body)).not.toContain('entity.too.large');
    expect(JSON.stringify(response.body)).not.toContain('PayloadTooLargeError');
  });

  it('returns safe messages for unexpected errors', async () => {
    const app = express();
    app.get('/failure', (_request, _response, next) => next(new Error('sensitive internal detail')));
    app.use(errorHandler);
    const response = await request(app).get('/failure');
    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe('Internal server error');
    expect(JSON.stringify(response.body)).not.toContain('sensitive internal detail');
  });

  it('preserves expected HTTP errors', async () => {
    const app = express();
    app.get('/failure', (_request, _response, next) => next(new HttpError(422, 'Invalid input')));
    app.use(errorHandler);
    const response = await request(app).get('/failure');
    expect(response.status).toBe(422);
    expect(response.body.error.message).toBe('Invalid input');
  });

  it.each([399, 500, 600, Number.NaN])('rejects invalid HttpError status %s at runtime', (statusCode) => {
    expect(() => new HttpError(statusCode, 'internal detail')).toThrow(RangeError);
  });

  it('returns a generic 500 if an HttpError carries an invalid server status', async () => {
    const app = express();
    app.get('/failure', (_request, _response, next) => {
      const error = new HttpError(422, 'sensitive internal detail');
      Object.defineProperty(error, 'statusCode', { value: 500 });
      next(error);
    });
    app.use(errorHandler);
    const response = await request(app).get('/failure');

    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe('Internal server error');
    expect(JSON.stringify(response.body)).not.toContain('sensitive internal detail');
  });
});
