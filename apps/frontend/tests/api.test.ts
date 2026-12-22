import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, clearCsrfToken, copyFixPatch, registerUnauthorizedHandler } from '../src/api';

describe('central API client', () => {
  beforeEach(() => { vi.restoreAllMocks(); clearCsrfToken(); registerUnauthorizedHandler(undefined); });

  it('copies only the supplied validated patch text through the browser clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    await expect(copyFixPatch('--- a/a.ts\n+++ b/a.ts', { writeText })).resolves.toBeUndefined();
    expect(writeText).toHaveBeenCalledWith('--- a/a.ts\n+++ b/a.ts');
    await expect(copyFixPatch('patch', undefined)).rejects.toThrow('Clipboard access is unavailable');
  });

  it('sends cookies and fetches a CSRF token before unsafe requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'test-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'ok' }), { status: 202, headers: { 'content-type': 'application/json' } }));
    await expect(api('/auth/register', { method: 'POST', body: { email: 'dev@example.test', password: 'long-test-password' } })).resolves.toEqual({ message: 'ok' });
    expect(fetchMock).toHaveBeenNthCalledWith(1, expect.stringContaining('/v1/auth/csrf'), expect.objectContaining({ credentials: 'include' }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.stringContaining('/v1/auth/register'), expect.objectContaining({ credentials: 'include', headers: expect.any(Headers) }));
    expect((fetchMock.mock.calls[1]?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('test-csrf');
  });

  it('maps safe server errors and accepts 204 responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Conflict message', statusCode: 409 } }), { status: 409, headers: { 'content-type': 'application/json' } }));
    await expect(api('/github/connection')).rejects.toMatchObject({ status: 409, message: 'Conflict message' } satisfies Partial<ApiError>);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api('/github/connection', { method: 'DELETE', csrf: false })).resolves.toBeUndefined();
  });

  it('clears cached CSRF after 401 and fetches a fresh token for the next login', async () => {
    const unauthorized = vi.fn();
    registerUnauthorizedHandler(unauthorized);
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'old-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Expired', statusCode: 401 } }), { status: 401, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'fresh-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await api('/auth/login', { method: 'POST', body: { email: 'dev@example.test', password: 'safe-test-password' } });
    await expect(api('/github/connection')).rejects.toMatchObject({ status: 401 });
    expect(unauthorized).toHaveBeenCalledOnce();
    await api('/auth/login', { method: 'POST', body: { email: 'dev@example.test', password: 'safe-test-password' } });

    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/auth/csrf'))).toHaveLength(2);
    expect((fetchMock.mock.calls[1]?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('old-csrf');
    expect((fetchMock.mock.calls[4]?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('fresh-csrf');
  });

  it('clears cached CSRF after 403 before the next unsafe request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'old-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'CSRF failed', statusCode: 403 } }), { status: 403, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'fresh-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await expect(api('/auth/logout', { method: 'POST' })).rejects.toMatchObject({ status: 403 });
    await api('/auth/logout', { method: 'POST' });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/auth/csrf'))).toHaveLength(2);
    expect((fetchMock.mock.calls[3]?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('fresh-csrf');
  });

  it('does not let a pending stale CSRF fetch feed a concurrent unsafe request after 401', async () => {
    let resolveOldToken!: (value: Response) => void;
    const oldTokenResponse = new Promise<Response>(resolve => { resolveOldToken = resolve; });
    let csrfCalls = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/csrf')) {
        csrfCalls += 1;
        return csrfCalls === 1 ? oldTokenResponse : new Response(JSON.stringify({ csrfToken: 'fresh-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/github/connection')) return new Response(JSON.stringify({ error: { message: 'Expired', statusCode: 401 } }), { status: 401, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const pendingLogin = api('/auth/login', { method: 'POST', body: { email: 'dev@example.test', password: 'safe-test-password' } });
    await expect(api('/github/connection')).rejects.toMatchObject({ status: 401 });
    resolveOldToken(new Response(JSON.stringify({ csrfToken: 'old-csrf' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await pendingLogin;

    expect(csrfCalls).toBe(2);
    const loginCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/auth/login'));
    expect((loginCall?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('fresh-csrf');
  });
});
