import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { HttpError, ServiceUnavailableError } from '../../middleware/error-handler';
import { asyncHandler } from '../../utils/async-handler';
import { requireAuthenticatedUser } from '../auth/session';
import { githubAuthorizationClient, GitHubOAuthClientError, type GitHubAuthorizationClient } from './github-oauth.client';
import { GitHubAppClient, GitHubAppClientError } from './github-app.client';
import {
  GitHubInstallationConflictError,
  GitHubInstallationNotFoundError,
  type GitHubInstallationService,
  GitHubRepositorySelectionError,
  GitHubInstallationSuspendedError,
  githubInstallationService,
} from './github-installation.service';
import { githubAccountService, type GitHubAccountService } from './github-account.service';
import { githubOAuthStateStore, OAuthStateError, type GitHubOAuthStateStore } from './oauth-state';
import { githubIdBigInt, parseGitHubId } from './github-id';
import { redirectToGitHubIntegration, wantsBrowserNavigation, wantsJsonResponse } from './frontend-redirect';

interface InstallationConfiguration {
  slug?: string | undefined;
  appId?: string | undefined;
  privateKey?: string | undefined;
  setupUrl?: string | undefined;
  authorizationCallbackUrl?: string | undefined;
  clientId?: string | undefined;
  clientSecret?: string | undefined;
}
interface ConfiguredInstallationConfiguration {
  slug: string;
  appId: string;
  privateKey: string;
  setupUrl: string;
  authorizationCallbackUrl: string;
  clientId: string;
  clientSecret: string;
}

export interface GitHubInstallationRouterDependencies {
  configuration: InstallationConfiguration;
  states: Pick<GitHubOAuthStateStore,
    'createInstallationSetup' | 'consumeInstallationSetup' | 'createInstallationAuthorization' | 'consumeInstallationAuthorization'>;
  github: Pick<GitHubAuthorizationClient, 'exchangeCode' | 'getAuthenticatedUser' | 'listUserInstallations'>;
  appClient: Pick<GitHubAppClient, 'getInstallation' | 'createInstallationAccessToken' | 'listInstallationRepositories'>;
  accounts: Pick<GitHubAccountService, 'getConnection'>;
  installations: Pick<GitHubInstallationService,
    'associateVerifiedInstallation' | 'listForUser' | 'findOwned' | 'syncRepositories' | 'replaceSelection' | 'selectedForUser'
    | 'selectedInstallationIdsForUser' | 'markRepositoriesInaccessible'>;
  requireUser: RequestHandler;
}

const defaultConfiguration: InstallationConfiguration = {
  slug: env.GITHUB_APP_SLUG,
  appId: env.GITHUB_APP_ID,
  privateKey: env.GITHUB_APP_PRIVATE_KEY,
  setupUrl: env.GITHUB_APP_INSTALL_SETUP_URL,
  authorizationCallbackUrl: env.GITHUB_APP_INSTALL_AUTH_CALLBACK_URL,
  clientId: env.GITHUB_APP_CLIENT_ID,
  clientSecret: env.GITHUB_APP_CLIENT_SECRET,
};

const defaultDependencies: GitHubInstallationRouterDependencies = {
  configuration: defaultConfiguration,
  states: githubOAuthStateStore,
  github: githubAuthorizationClient,
  appClient: new GitHubAppClient({ appId: env.GITHUB_APP_ID ?? '', privateKey: env.GITHUB_APP_PRIVATE_KEY ?? '' }),
  accounts: githubAccountService,
  installations: githubInstallationService,
  requireUser: requireAuthenticatedUser,
};

function isConfigured(configuration: InstallationConfiguration): configuration is ConfiguredInstallationConfiguration {
  return Boolean(configuration.slug && configuration.appId && configuration.privateKey
    && configuration.setupUrl && configuration.authorizationCallbackUrl
    && configuration.clientId && configuration.clientSecret);
}

function unavailable(): ServiceUnavailableError {
  return new ServiceUnavailableError('GitHub App installation is not configured');
}

function installationCallbackError(error: unknown): never {
  if (error instanceof OAuthStateError) {
    if (error.reason === 'storage') throw new ServiceUnavailableError('GitHub authorization is temporarily unavailable');
    throw new HttpError(400, 'GitHub installation state is invalid or expired');
  }
  if (error instanceof GitHubInstallationConflictError) throw new HttpError(409, 'GitHub installation cannot be linked to this CodeSentinel account');
  if (error instanceof GitHubInstallationNotFoundError) throw new HttpError(404, 'GitHub installation is not available to this account');
  if (error instanceof GitHubInstallationSuspendedError) throw new HttpError(409, 'GitHub installation is suspended');
  if (error instanceof GitHubRepositorySelectionError) throw new HttpError(400, 'One or more repositories are not accessible through this installation');
  if (error instanceof GitHubOAuthClientError) {
    if (error.kind === 'invalid_code' || error.kind === 'expired_token') throw new HttpError(400, 'GitHub authorization is invalid or expired. Please reconnect.');
    if (error.kind === 'rate_limited') throw new ServiceUnavailableError('GitHub is temporarily rate limiting authorization');
    throw new HttpError(502, 'GitHub authorization could not be completed');
  }
  if (error instanceof GitHubAppClientError) {
    if (error.kind === 'rate_limited') throw new ServiceUnavailableError('GitHub is temporarily rate limiting installation access');
    if (error.kind === 'timeout' || error.kind === 'provider') throw new HttpError(502, 'GitHub installation access could not be completed');
    if (error.kind === 'suspended') throw new HttpError(409, 'GitHub installation is suspended');
    throw new HttpError(403, 'GitHub installation is not available to this account');
  }
  throw error;
}

const setupQuerySchema = z.object({
  state: z.string().min(32).max(256),
  setup_action: z.string().min(1).max(32),
  installation_id: z.string().max(32).optional(),
}).passthrough();
const authorizationQuerySchema = z.object({
  state: z.string().min(32).max(256),
  code: z.string().min(1).max(512).optional(),
  error: z.string().max(100).optional(),
}).passthrough();
const selectionBodySchema = z.object({
  repositoryIds: z.array(z.string().regex(/^[1-9]\d{0,18}$/).refine((value) => parseGitHubId(value) !== undefined)).max(500),
}).superRefine((value, context) => {
  if (new Set(value.repositoryIds).size !== value.repositoryIds.length) {
    context.addIssue({ code: 'custom', path: ['repositoryIds'], message: 'Repository IDs must be unique' });
  }
});

function routeInstallationId(value: string): string {
  const id = parseGitHubId(value);
  if (!id) throw new HttpError(400, 'Invalid GitHub installation ID');
  return id;
}

function routeParameter(value: string | string[] | undefined): string {
  if (typeof value !== 'string') throw new HttpError(400, 'Invalid GitHub installation ID');
  return routeInstallationId(value);
}

export async function refreshInstallationRepositories(
  userId: string,
  externalId: string,
  dependencies: {
    installations: Pick<GitHubInstallationService, 'findOwned' | 'syncRepositories'>;
    appClient: Pick<GitHubAppClient, 'getInstallation' | 'createInstallationAccessToken' | 'listInstallationRepositories'>;
  },
) {
  const installation = await dependencies.installations.findOwned(userId, externalId);
  const providerInstallation = await dependencies.appClient.getInstallation(externalId);
  if (providerInstallation.account.id !== installation.githubAccountId.toString()
    || providerInstallation.account.login !== installation.accountLogin) {
    throw new GitHubAppClientError('unavailable');
  }
  const token = await dependencies.appClient.createInstallationAccessToken(externalId);
  const repositories = await dependencies.appClient.listInstallationRepositories(token.token);
  return dependencies.installations.syncRepositories(userId, externalId, repositories);
}

export function createSelectedRepositoriesHandler(
  overrides: Partial<GitHubInstallationRouterDependencies> = {},
): RequestHandler {
  const dependencies = { ...defaultDependencies, ...overrides };
  return asyncHandler(async (request, response) => {
    if (!isConfigured(dependencies.configuration)) throw unavailable();
    const userId = request.principal!.userId;
    const installationIds = await dependencies.installations.selectedInstallationIdsForUser(userId);
    for (const installationId of installationIds) {
      try {
        await refreshInstallationRepositories(userId, installationId, dependencies);
      } catch (error: unknown) {
        if (error instanceof GitHubAppClientError
          && (error.kind === 'unavailable' || error.kind === 'suspended')) {
          await dependencies.installations.markRepositoriesInaccessible(
            userId,
            installationId,
            error.kind === 'suspended',
          ).catch((markError: unknown) => {
            if (!(markError instanceof GitHubInstallationNotFoundError)) throw markError;
          });
          continue;
        }
        if (error instanceof GitHubAppClientError
          && (error.kind === 'unauthorized' || error.kind === 'timeout' || error.kind === 'rate_limited' || error.kind === 'provider')) {
          throw new ServiceUnavailableError('GitHub repository access could not be verified');
        }
        if (error instanceof GitHubInstallationNotFoundError) continue;
        installationCallbackError(error);
      }
    }
    response.json({ repositories: await dependencies.installations.selectedForUser(userId) });
  });
}

export function createGitHubInstallationRouter(overrides: Partial<GitHubInstallationRouterDependencies> = {}): Router {
  const dependencies = { ...defaultDependencies, ...overrides };
  const { configuration, states, github, appClient, accounts, installations, requireUser } = dependencies;
  const router = Router();

  router.post('/start', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    const principal = request.principal!;
    const linkedAccount = await accounts.getConnection(principal.userId);
    if (!linkedAccount.connected) throw new HttpError(409, 'Link a GitHub account before installing the CodeSentinel App');
    let state;
    try {
      state = await states.createInstallationSetup(principal.userId, principal.sessionId);
    } catch (error: unknown) { installationCallbackError(error); }
    const url = new URL(`https://github.com/apps/${encodeURIComponent(configuration.slug)}/installations/new`);
    url.searchParams.set('state', state.state);
    if (wantsJsonResponse(request.get('accept'))) response.json({ authorizationUrl: url.toString() });
    else response.redirect(302, url.toString());
  }));

  router.get('/setup', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    const parsed = setupQuerySchema.safeParse(request.query);
    if (!parsed.success) throw new HttpError(400, 'GitHub installation callback is invalid');
    const principal = request.principal!;
    let stateRecord;
    try {
      stateRecord = await states.consumeInstallationSetup(parsed.data.state, principal.userId, principal.sessionId);
    } catch (error: unknown) {
      if (wantsBrowserNavigation(request.get('accept'))) {
        redirectToGitHubIntegration(response, error instanceof OAuthStateError ? 'expired' : 'error');
        return;
      }
      installationCallbackError(error);
    }

    const requestedInstallationId = parsed.data.installation_id;
    if (requestedInstallationId !== undefined && !parseGitHubId(requestedInstallationId)) {
      throw new HttpError(400, 'GitHub installation ID is invalid');
    }
    if (parsed.data.setup_action === 'request') {
      if (wantsBrowserNavigation(request.get('accept'))) return redirectToGitHubIntegration(response, 'pending');
      response.status(202).json({ status: 'pending_approval', message: 'Organization approval is pending; the installation is not yet available.' });
      return;
    }
    if (parsed.data.setup_action !== 'install' || !requestedInstallationId) {
      throw new HttpError(400, 'GitHub installation action is not supported');
    }
    if (!stateRecord.codeVerifier) throw new HttpError(400, 'GitHub installation state is invalid or expired');
    let authorizationState;
    try {
      authorizationState = await states.createInstallationAuthorization(
        principal.userId,
        principal.sessionId,
        routeInstallationId(requestedInstallationId),
      );
    } catch (error: unknown) {
      if (wantsBrowserNavigation(request.get('accept'))) {
        redirectToGitHubIntegration(response, error instanceof OAuthStateError ? 'expired' : 'error');
        return;
      }
      installationCallbackError(error);
    }
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', configuration.clientId);
    url.searchParams.set('redirect_uri', configuration.authorizationCallbackUrl);
    url.searchParams.set('state', authorizationState.state);
    url.searchParams.set('code_challenge', authorizationState.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('allow_signup', 'false');
    response.redirect(302, url.toString());
  }));

  router.get('/authorization/callback', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    const parsed = authorizationQuerySchema.safeParse(request.query);
    if (!parsed.success) throw new HttpError(400, 'GitHub installation authorization callback is invalid');
    const principal = request.principal!;
    try {
      const state = await states.consumeInstallationAuthorization(parsed.data.state, principal.userId, principal.sessionId);
      if (parsed.data.error === 'access_denied') throw new HttpError(403, 'GitHub installation verification was denied');
      if (parsed.data.error || !parsed.data.code) throw new HttpError(400, 'GitHub installation authorization could not be completed');
      if (!state.installationId) throw new HttpError(400, 'GitHub installation state is invalid or expired');

      const linkedAccount = await accounts.getConnection(principal.userId);
      if (!linkedAccount.connected || !linkedAccount.githubAccountId) throw new HttpError(409, 'Link a GitHub account before verifying an installation');

      const userToken = await github.exchangeCode({
        clientId: configuration.clientId,
        clientSecret: configuration.clientSecret,
        code: parsed.data.code,
        redirectUri: configuration.authorizationCallbackUrl,
        codeVerifier: state.codeVerifier,
      });
      const identity = await github.getAuthenticatedUser(userToken);
      if (identity.id !== linkedAccount.githubAccountId) throw new GitHubInstallationConflictError();

      const installationsForUser = await github.listUserInstallations(userToken);
      const verifiedUserInstallation = installationsForUser.find((item) => item.id === state.installationId && item.appId === configuration.appId);
      if (!verifiedUserInstallation) throw new GitHubInstallationNotFoundError();
      if (verifiedUserInstallation.suspendedAt) throw new GitHubInstallationSuspendedError();

      const appInstallation = await appClient.getInstallation(state.installationId);
      if (appInstallation.account.id !== verifiedUserInstallation.accountId
        || appInstallation.account.login !== verifiedUserInstallation.accountLogin) {
        throw new GitHubInstallationNotFoundError();
      }
      const installationToken = await appClient.createInstallationAccessToken(state.installationId);
      const repositories = await appClient.listInstallationRepositories(installationToken.token);
      const verified = {
        id: verifiedUserInstallation.id,
        appId: verifiedUserInstallation.appId,
        accountId: verifiedUserInstallation.accountId,
        accountLogin: verifiedUserInstallation.accountLogin,
        accountType: verifiedUserInstallation.accountType,
        repositorySelection: verifiedUserInstallation.repositorySelection,
        suspendedAt: verifiedUserInstallation.suspendedAt,
        githubInstallationId: githubIdBigInt(verifiedUserInstallation.id),
        githubAccountId: githubIdBigInt(verifiedUserInstallation.accountId),
      };
      await installations.associateVerifiedInstallation(principal.userId, verified, repositories);
      if (wantsBrowserNavigation(request.get('accept'))) return redirectToGitHubIntegration(response, 'installed');
      response.json({ verified: true, installationId: state.installationId, repositoryCount: repositories.length });
    } catch (error: unknown) {
      if (wantsBrowserNavigation(request.get('accept'))) {
        redirectToGitHubIntegration(response, parsed.data.error === 'access_denied' ? 'denied' : error instanceof OAuthStateError ? 'expired' : 'error');
        return;
      }
      installationCallbackError(error);
    }
  }));

  router.get('/', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    response.json({ installations: await installations.listForUser(request.principal!.userId) });
  }));

  router.get('/:installationId/repositories', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    try {
      const externalId = routeParameter(request.params.installationId);
      const repositories = await refreshInstallationRepositories(request.principal!.userId, externalId, dependencies);
      response.json({ repositories });
    } catch (error: unknown) { installationCallbackError(error); }
  }));

  router.put('/:installationId/repositories/selection', requireUser, asyncHandler(async (request, response) => {
    if (!isConfigured(configuration)) throw unavailable();
    const parsed = selectionBodySchema.safeParse(request.body);
    if (!parsed.success) throw new HttpError(400, 'Repository selection is invalid');
    try {
      const externalId = routeParameter(request.params.installationId);
      await refreshInstallationRepositories(request.principal!.userId, externalId, dependencies);
      const selected = await installations.replaceSelection(request.principal!.userId, externalId, parsed.data.repositoryIds);
      response.json({ selectedRepositories: selected });
    } catch (error: unknown) { installationCallbackError(error); }
  }));

  return router;
}
