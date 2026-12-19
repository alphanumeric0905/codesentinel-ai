import type { Response } from 'express';
import { env } from '../../config/env';

export function wantsBrowserNavigation(accept: string | undefined): boolean {
  return accept?.split(',').some((item) => item.trim().startsWith('text/html')) ?? false;
}

export function wantsJsonResponse(accept: string | undefined): boolean {
  return accept?.split(',').some((item) => item.trim().startsWith('application/json')) ?? false;
}

export function redirectToGitHubIntegration(response: Response, status: 'connected' | 'installed' | 'pending' | 'denied' | 'expired' | 'error'): void {
  const base = new URL(env.APP_BASE_URL);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('APP_BASE_URL is not valid for frontend redirects');
  }
  const target = new URL('/app/integrations', base.origin);
  target.searchParams.set('github', status);
  response.redirect(303, target.toString());
}
