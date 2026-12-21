import { describe, expect, it } from 'vitest';
import { SESSION_IDLE_MS, sessionCookieOptions } from '../src/modules/auth/session';

describe('session cookie options', () => {
  it('allows the cross-site Render frontend to send the secure production session cookie', () => {
    const options = sessionCookieOptions('production');

    expect(options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/',
      maxAge: SESSION_IDLE_MS,
    });
    expect('domain' in options).toBe(false);
  });

  it('keeps local and test session cookies same-site', () => {
    expect(sessionCookieOptions('development')).toMatchObject({ secure: false, sameSite: 'lax', path: '/' });
    expect(sessionCookieOptions('test')).toMatchObject({ secure: false, sameSite: 'lax', path: '/' });
  });
});
