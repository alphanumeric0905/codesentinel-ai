import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { HttpError, ServiceUnavailableError } from '../../middleware/error-handler';
import { asyncHandler } from '../../utils/async-handler';
import { requireAuthenticatedUser } from '../auth/session';
import { GitHubAccountConflictError, githubAccountService, type GitHubAccountService } from './github-account.service';
import { githubAuthorizationClient, GitHubOAuthClientError, type GitHubAuthorizationClient } from './github-oauth.client';
import { githubOAuthStateStore, OAuthStateError, type GitHubOAuthStateStore } from './oauth-state';
import { createGitHubInstallationRouter, createSelectedRepositoriesHandler } from './github-installation.routes';
import type { GitHubInstallationRouterDependencies } from './github-installation.routes';
import { redirectToGitHubIntegration, wantsBrowserNavigation, wantsJsonResponse } from './frontend-redirect';

interface GitHubOAuthConfiguration {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  callbackUrl?: string | undefined;
}
interface ConfiguredGitHubOAuthConfiguration {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

export interface GitHubRouterDependencies {
  configuration: GitHubOAuthConfiguration;
  states: Pick<GitHubOAuthStateStore, 'create' | 'consume'>;
  github: GitHubAuthorizationClient;
  accounts: Pick<GitHubAccountService, 'link' | 'getConnection' | 'disconnect'>;
  requireUser: RequestHandler;
  installationDependencies?: Partial<GitHubInstallationRouterDependencies>;
}

const defaultDependencies: GitHubRouterDependencies = {
  configuration: {
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    callbackUrl: env.GITHUB_APP_CALLBACK_URL,
  },
  states: githubOAuthStateStore,
  github: githubAuthorizationClient,
  accounts: githubAccountService,
  requireUser: requireAuthenticatedUser,
  installationDependencies: {},
};

const callbackQuerySchema = z.object({
  state: z.string().min(32).max(256),
  code: z.string().min(1).max(512).optional(),
  error: z.string().max(100).optional(),
}).passthrough();

function isConfigured(configuration: GitHubOAuthConfiguration): configuration is ConfiguredGitHubOAuthConfiguration {
  return Boolean(configuration.clientId && configuration.clientSecret && configuration.callbackUrl);
}

function configurationUnavailable(): ServiceUnavailableError {
  return new ServiceUnavailableError('GitHub connection is not configured');
}

function mapCallbackError(error: unknown): never {
  if (error instanceof GitHubAccountConflictError) throw new HttpError(409, 'This GitHub account cannot be linked to this CodeSentinel account');
  if (error instanceof OAuthStateError) {
    if (error.reason === 'storage') throw new ServiceUnavailableError('GitHub authorization is temporarily unavailable');
    throw new HttpError(400, 'GitHub authorization state is invalid or expired');
  }
  if (error instanceof GitHubOAuthClientError) {
    if (error.kind === 'invalid_code' || error.kind === 'expired_token') {
      throw new HttpError(400, 'GitHub authorization is invalid or expired. Please reconnect.');
    }
    if (error.kind === 'rate_limited') throw new ServiceUnavailableError('GitHub is temporarily rate limiting authorization');
    throw new HttpError(502, 'GitHub authorization could not be completed');
  }
  throw error;
}

export function createGitHubRouter(overrides: Partial<GitHubRouterDependencies> = {}): Router {
  const dependencies = { ...defaultDependencies, ...overrides };
  const { configuration, states, github, accounts, requireUser } = dependencies;
  const router = Router();

  router.post('/connect', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw configurationUnavailable();
    const principal = request.principal!;
    let authorizationState;
    try {
      authorizationState = await states.create(principal.userId, principal.sessionId);
    } catch (error: unknown) {
      if (error instanceof OAuthStateError && error.reason === 'storage') {
        throw new ServiceUnavailableError('GitHub authorization is temporarily unavailable');
      }
      throw error;
    }

    const authorizationUrl = new URL('https://github.com/login/oauth/authorize');
    authorizationUrl.searchParams.set('client_id', configuration.clientId);
    authorizationUrl.searchParams.set('redirect_uri', configuration.callbackUrl);
    authorizationUrl.searchParams.set('state', authorizationState.state);
    authorizationUrl.searchParams.set('code_challenge', authorizationState.codeChallenge);
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    authorizationUrl.searchParams.set('allow_signup', 'false');
    if (wantsJsonResponse(request.get('accept'))) response.json({ authorizationUrl: authorizationUrl.toString() });
    else response.redirect(302, authorizationUrl.toString());
  }));

  router.get('/callback', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw configurationUnavailable();
    const parsed = callbackQuerySchema.safeParse(request.query);
    if (!parsed.success) throw new HttpError(400, 'GitHub callback is invalid');
    const principal = request.principal!;
    try {
      const codeVerifier = await states.consume(parsed.data.state, principal.userId, principal.sessionId);
      if (parsed.data.error) {
        if (parsed.data.error === 'access_denied') throw new HttpError(403, 'GitHub authorization was denied');
        throw new HttpError(400, 'GitHub authorization could not be completed');
      }
      if (!parsed.data.code) throw new HttpError(400, 'GitHub callback is missing its authorization code');

      const accessToken = await github.exchangeCode({
        clientId: configuration.clientId,
        clientSecret: configuration.clientSecret,
        code: parsed.data.code,
        redirectUri: configuration.callbackUrl,
        codeVerifier,
      });
      const identity = await github.getAuthenticatedUser(accessToken);
      await accounts.link(principal.userId, identity.id);
      if (wantsBrowserNavigation(request.get('accept'))) return redirectToGitHubIntegration(response, 'connected');
      response.json({ connected: true, githubAccountId: identity.id });
    } catch (error: unknown) {
      if (wantsBrowserNavigation(request.get('accept'))) {
        redirectToGitHubIntegration(response, parsed.data.error === 'access_denied' ? 'denied' : error instanceof OAuthStateError ? 'expired' : 'error');
        return;
      }
      mapCallbackError(error);
    }
  }));

  router.get('/connection', requireUser, asyncHandler(async (request, response) => {
    response.json(await accounts.getConnection(request.principal!.userId));
  }));

  router.delete('/connection', requireUser, asyncHandler(async (request, response) => {
    await accounts.disconnect(request.principal!.userId);
    response.status(204).end();
  }));

  router.get('/repositories/selected', requireUser, createSelectedRepositoriesHandler(dependencies.installationDependencies ?? {}));

  const installationDependencies = dependencies.installationDependencies ?? {};
  router.use('/installations', createGitHubInstallationRouter({
    ...installationDependencies,
    requireUser: installationDependencies.requireUser ?? requireUser,
  }));

  return router;
}
