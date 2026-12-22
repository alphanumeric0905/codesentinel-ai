import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/auth';
import { App } from '../src/ui';

const repo = { id: '987654321', ownerLogin: 'acme', name: 'service', fullName: 'acme/service', isPrivate: true, htmlUrl: 'https://github.com/acme/service', defaultBranch: 'main', archived: false, accessible: true, lastSeenAt: '2026-12-19T10:00:00.000Z', installationId: 'install-row', githubInstallationId: '123456' };
const review = { id: '123e4567-e89b-12d3-a456-426614174000', requestedByUserId: 'user-1', githubRepositoryId: '987654321', pullRequestNumber: 42, pullRequestTitle: 'Improve validation', pullRequestUrl: 'https://github.com/acme/service/pull/42', headSha: 'a'.repeat(40), baseBranch: 'main', headBranch: 'feature/validation', status: 'COMPLETED', summary: 'A possible validation issue needs a closer look.', overallRisk: 'MEDIUM', geminiModel: 'gemini-test', filesReviewed: 3, filesSkipped: 1, redactionsCount: 0, invalidFindingsCount: 0, partialCoverage: true, failureCode: null, createdAt: '2026-12-19T10:00:00.000Z', completedAt: '2026-12-19T10:01:00.000Z', findings: [{ id: 'finding-1', severity: 'HIGH', category: 'security', title: 'Check untrusted input', description: 'Validate this value before using it.', filePath: 'src/handler.ts', startLine: 23, endLine: 23, suggestedChange: 'Validate the input.', evidence: 'const value = request.query.value;', confidence: 0.89 }] };
const installation = { id: 'installation-row', githubInstallationId: '123456', githubAccountId: '55555', accountLogin: 'acme', accountType: 'Organization', repositorySelection: 'selected', suspendedAt: null, verifiedAt: '2026-12-19T10:00:00.000Z' };

function response(data: unknown, status = 200) { return new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }); }
function mount(path: string, strict = false) {
  const app = <MemoryRouter initialEntries={[path]}><AuthProvider><App /></AuthProvider></MemoryRouter>;
  return render(strict ? <StrictMode>{app}</StrictMode> : app);
}
type RouterOptions = {
  authenticated?: boolean;
  installations?: unknown[];
  connection?: Response;
  history?: Response;
  pullRequests?: unknown[];
  onRequest?: (url: string, method: string) => Response | undefined | Promise<Response | undefined>;
};
function fetchRouter(options: RouterOptions = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input); const method = init?.method || 'GET';
    const override = await options.onRequest?.(url, method);
    if (override) return override;
    if (url.endsWith('/auth/session')) return options.authenticated === false ? response({ error: { message: 'Sign in' } }, 401) : response({ user: { id: 'user-1', email: 'dev@example.test', name: 'Dev', emailVerifiedAt: '2026-01-01' } });
    if (url.endsWith('/auth/csrf')) return response({ csrfToken: 'csrf-token' });
    if (url.endsWith('/auth/login') && method === 'POST') return response({ user: { id: 'user-1', email: 'dev@example.test', name: 'Dev' }, csrfToken: 'new-csrf' });
    if (url.endsWith('/github/connection')) return options.connection ?? response({ connected: true, githubAccountId: '12345' });
    if (url.endsWith('/github/installations')) return response({ installations: options.installations ?? [] });
    if (url.endsWith('/github/repositories/selected')) return response({ repositories: [repo] });
    if (url.includes('/installations/123456/repositories/selection') && method === 'PUT') return response({ selectedRepositories: [repo] });
    if (url.endsWith('/installations/123456/repositories')) return response({ repositories: [repo] });
    if (url.includes('/pull-requests/42/reviews') && method === 'POST') return response({ review, analysisDisclaimer: 'AI generated.' }, 201);
    if (url.endsWith('/pull-requests/42')) return response({ pullRequest: { number: 42, title: 'Improve validation', url: 'https://github.com/acme/service/pull/42', state: 'open', draft: false, author: 'dev', headSha: 'a'.repeat(40), headBranch: 'feature/validation', baseSha: 'b'.repeat(40), baseBranch: 'main', changedFiles: 2 } });
    if (url.includes('/pull-requests?')) return response({ pullRequests: options.pullRequests ?? [{ number: 42, title: 'Improve validation', url: 'https://github.com/acme/service/pull/42', state: 'open', draft: false, author: 'dev', headSha: 'a'.repeat(40), headBranch: 'feature/validation', baseSha: 'b'.repeat(40), baseBranch: 'main', changedFiles: 2 }], page: Number(new URL(url, 'http://localhost').searchParams.get('page')), perPage: 30 });
    if (url.endsWith('/reviews?page=1&perPage=5')) return options.history ?? response({ reviews: [{ ...review, repositoryFullName: 'acme/service' }], total: 1, page: 1, perPage: 5 });
    if (url.endsWith('/reviews?page=1&perPage=30')) return response({ reviews: [{ ...review, repositoryFullName: 'acme/service' }], total: 1, page: 1, perPage: 30 });
    if (url.endsWith(`/reviews/${review.id}`)) return response({ review, analysisDisclaimer: 'AI-generated analysis; findings are not independently verified facts.' });
    return response({ error: { message: 'Not found', statusCode: 404 } }, 404);
  });
}

describe('frontend user journey', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('submits a verification token once and shows success under StrictMode effect replay', async () => {
    let verifyRequests = 0;
    fetchRouter({ onRequest: (url, method) => {
      if (url.endsWith('/auth/verify-email') && method === 'POST') {
        verifyRequests += 1;
        return response({ message: 'Email verified. You can now sign in.' });
      }
      return undefined;
    } });
    mount('/verify-email?token=strict-valid-token', true);
    expect(await screen.findByText('Email verified. You can now sign in.')).toBeInTheDocument();
    expect(screen.queryByText('Checking secure link…')).not.toBeInTheDocument();
    expect(verifyRequests).toBe(1);
  });

  it.each(['invalid', 'expired'])('shows a safe failure for a genuinely %s verification token under StrictMode', async (kind) => {
    let verifyRequests = 0;
    fetchRouter({ onRequest: (url, method) => {
      if (url.endsWith('/auth/verify-email') && method === 'POST') {
        verifyRequests += 1;
        return response({ error: { message: 'Verification token is invalid or expired', statusCode: 400 } }, 400);
      }
      return undefined;
    } });
    mount(`/verify-email?token=${kind}-verification-token`, true);
    expect(await screen.findByText('Verification token is invalid or expired')).toBeInTheDocument();
    expect(screen.queryByText('Email verified. You can now sign in.')).not.toBeInTheDocument();
    expect(screen.queryByText('Checking secure link…')).not.toBeInTheDocument();
    expect(verifyRequests).toBe(1);
  });

  it('keeps verification loading until the single StrictMode request resolves', async () => {
    let resolveVerification!: (value: Response) => void;
    const verificationResponse = new Promise<Response>(resolve => { resolveVerification = resolve; });
    let verifyRequests = 0;
    fetchRouter({ onRequest: (url, method) => {
      if (url.endsWith('/auth/verify-email') && method === 'POST') { verifyRequests += 1; return verificationResponse; }
      return undefined;
    } });
    mount('/verify-email?token=pending-verification-token', true);
    await waitFor(() => expect(verifyRequests).toBe(1));
    expect(screen.getByText('Checking secure link…')).toBeInTheDocument();
    resolveVerification(response({ message: 'Email verified. You can now sign in.' }));
    expect(await screen.findByText('Email verified. You can now sign in.')).toBeInTheDocument();
    expect(screen.queryByText('Checking secure link…')).not.toBeInTheDocument();
  });

  it('protects dashboard routes when no server session exists', async () => {
    fetchRouter({ authenticated: false }); mount('/app');
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeInTheDocument();
  });

  it('restores an authenticated session and renders selected repositories', async () => {
    fetchRouter(); mount('/app/repositories');
    expect(await screen.findByRole('heading', { name: 'Repositories' })).toBeInTheDocument();
    expect(await screen.findByText('acme/service')).toBeInTheDocument();
    expect(screen.getByText('Private')).toBeInTheDocument();
  });

  it('shows the linked GitHub account and an install action', async () => {
    fetchRouter(); mount('/app/integrations');
    expect(await screen.findByText('GitHub identity linked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Install CodeSentinel App/ })).toBeEnabled();
  });

  it('logs in through the cookie session API', async () => {
    const mocked = fetchRouter({ authenticated: false }); mount('/login');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'dev@example.test' } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: 'a-long-enough-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Selected repositories' })).toBeInTheDocument();
    expect(mocked.mock.calls.some(([url, init]) => String(url).endsWith('/auth/login') && init?.method === 'POST')).toBe(true);
  });

  it.each(['new', 'possibly existing'])('shows safe verification guidance after a %s registration response and preserves resend', async () => {
    const mocked = fetchRouter({ authenticated: false, onRequest: (url, method) => {
      if (url.endsWith('/auth/register') && method === 'POST') return response({ message: 'If the account is eligible, instructions will be sent.' }, 202);
      if (url.endsWith('/auth/resend-verification') && method === 'POST') return response({ message: 'If the account is eligible, instructions will be sent.' }, 202);
      return undefined;
    } });
    mount('/register');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'person@example.test' } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: 'a-long-enough-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
    expect(screen.getByText('If you just registered, check your inbox and spam folder for a verification link. If you may already have an account, try signing in or request a fresh verification link.')).toBeInTheDocument();
    expect(screen.queryByText(/account already exists/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/forgot-password');
    expect(screen.getByLabelText('Email address')).toHaveValue('person@example.test');
    fireEvent.click(screen.getByRole('button', { name: 'Resend verification email' }));
    await waitFor(() => expect(mocked.mock.calls.some(([url, init]) => String(url).endsWith('/auth/resend-verification') && init?.method === 'POST')).toBe(true));
    expect(await screen.findByText('If the account is eligible, instructions will be sent.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again in/ })).toBeDisabled();
  });

  it('shows registration failures without navigating to verification success guidance', async () => {
    fetchRouter({ authenticated: false, onRequest: (url, method) => url.endsWith('/auth/register') && method === 'POST'
      ? response({ error: { message: 'Authentication is temporarily unavailable. Please retry.', statusCode: 503 } }, 503)
      : undefined });
    mount('/register');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'person@example.test' } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: 'a-long-enough-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByText('Authentication is temporarily unavailable. Please retry.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Create your account' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Check your email' })).not.toBeInTheDocument();
    expect(screen.queryByText(/check your inbox and spam folder/i)).not.toBeInTheDocument();
  });

  it('offers a neutral resend path after login failure and pre-fills the submitted address', async () => {
    fetchRouter({ authenticated: false, onRequest: (url, method) => url.endsWith('/auth/login') && method === 'POST'
      ? response({ error: { message: 'Invalid email or password', statusCode: 401 } }, 401)
      : undefined });
    mount('/login');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'person@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'a-long-enough-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    fireEvent.click(await screen.findByRole('link', { name: 'request another link' }));
    expect(await screen.findByRole('heading', { name: 'Resend verification' })).toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toHaveValue('person@example.test');
  });

  it('shows a resend form for missing verification tokens', async () => {
    fetchRouter({ authenticated: false });
    mount('/verify-email');
    expect(await screen.findByText(/If it expired, request another below/)).toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resend verification email' })).toBeEnabled();
  });

  it('shows a safe resend cooldown when the API rate limit is reached', async () => {
    fetchRouter({ authenticated: false, onRequest: url => url.endsWith('/auth/resend-verification')
      ? response({ error: { message: 'Too many requests', statusCode: 429 } }, 429)
      : undefined });
    mount('/verify-email');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'person@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resend verification email' }));
    expect(await screen.findByText('Please wait before requesting another verification email.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again in/ })).toBeDisabled();
  });

  it('supports reviewing repository selection with the existing installation APIs', async () => {
    const mocked = fetchRouter({ installations: [installation] }); vi.stubGlobal('confirm', vi.fn(() => true)); mount('/app/repositories/select?installationId=123456');
    expect(await screen.findByText('Select repositories')).toBeInTheDocument();
    const checkbox = await screen.findByRole('checkbox'); fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /Save selection/ }));
    await waitFor(() => expect(mocked).toHaveBeenCalledWith(expect.stringContaining('/repositories/selection'), expect.objectContaining({ method: 'PUT' })));
  });

  it('loads a real pull request list from the selected repository', async () => {
    fetchRouter(); mount('/app/pull-requests?repositoryId=987654321');
    expect(await screen.findByRole('link', { name: /Improve validation/ })).toBeInTheDocument();
    expect(screen.getByText('#42 by dev · feature/validation → main')).toBeInTheDocument();
  });

  it('starts a manual synchronous review from the pull request detail', async () => {
    const mocked = fetchRouter(); mount('/app/repositories/987654321/pull-requests/42');
    expect(await screen.findByRole('heading', { name: 'Improve validation' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Review with AI/ }));
    await screen.findByText('Review results');
    expect(mocked.mock.calls.some(([url, init]) => String(url).endsWith('/pull-requests/42/reviews') && init?.method === 'POST')).toBe(true);
  });

  it('renders review findings and filters by severity', async () => {
    fetchRouter(); mount(`/app/reviews/${review.id}`);
    expect(await screen.findByText('Check untrusted input')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by severity'), { target: { value: 'low' } });
    expect(await screen.findByText('No findings match these filters')).toBeInTheDocument();
  });

  it('displays the persisted PR #2 source line without adding an offset', async () => {
    const line20Review = { ...review, findings: [{ ...review.findings[0]!, startLine: 20, endLine: 20, evidence: 'h.innerText = `Welcome, ${player.profile.name.trim()}! Press any key to start`;' }] };
    fetchRouter({ onRequest: (url) => url.endsWith(`/reviews/${review.id}`)
      ? response({ review: line20Review, analysisDisclaimer: 'AI generated.' })
      : undefined });
    mount(`/app/reviews/${review.id}`);
    expect(await screen.findByText(/line 20/)).toBeInTheDocument();
    expect(screen.queryByText(/line 21/)).not.toBeInTheDocument();
  });

  it('generates and renders a safe FixPilot patch with explanation and copy action', async () => {
    const patch = '--- a/src/handler.ts\n+++ b/src/handler.ts\n@@ -23,3 +23,3 @@\n context\n-oldValue.trim()\n+typeof oldValue === "string" ? oldValue.trim() : ""\n context';
    const fetchMock = fetchRouter({ onRequest: (url, method) => url.endsWith(`/reviews/${review.id}/findings/finding-1/fix-preview`) && method === 'POST'
      ? response({ safe: true, filePath: 'src/handler.ts', headSha: review.headSha, explanation: 'Check the value type before trimming it.', patch, disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' })
      : undefined });
    const user = userEvent.setup(); mount(`/app/reviews/${review.id}`);
    await user.click(await screen.findByRole('button', { name: 'Generate Fix' }));
    const dialog = await screen.findByRole('dialog', { name: 'Proposed fix' });
    expect(within(dialog).getByText('Check the value type before trimming it.')).toBeInTheDocument();
    expect(within(dialog).getByText('src/handler.ts')).toBeInTheDocument();
    expect(within(dialog).getByText(/Reviewed commit/)).toHaveTextContent(review.headSha.slice(0, 12));
    expect(within(dialog).getByText('-oldValue.trim()', { exact: false })).toBeInTheDocument();
    expect(within(dialog).getByText('+typeof oldValue === "string" ? oldValue.trim() : ""', { exact: false })).toBeInTheDocument();
    expect(within(dialog).getByText('AI-generated fix preview. Not applied, not pushed, and not tested.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy Patch' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/fix-preview') && init?.method === 'POST')).toBe(true);
  });

  it('shows the loading state and a stale-review error without showing a patch', async () => {
    let finish!: (value: Response) => void;
    fetchRouter({ onRequest: (url, method) => url.endsWith('/fix-preview') && method === 'POST' ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined });
    const user = userEvent.setup(); mount(`/app/reviews/${review.id}`);
    const generate = await screen.findByRole('button', { name: 'Generate Fix' });
    await user.click(generate);
    expect(await screen.findByRole('button', { name: 'Generating fix…' })).toBeDisabled();
    finish(response({ error: { message: 'This review is stale because the pull request changed. Refresh or rerun the review.', statusCode: 409 } }, 409));
    expect(await screen.findByRole('alert')).toHaveTextContent('This review is stale');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders a no-patch explanation when context is insufficient', async () => {
    fetchRouter({ onRequest: (url, method) => url.endsWith('/fix-preview') && method === 'POST'
      ? response({ safe: false, filePath: 'src/handler.ts', headSha: review.headSha, explanation: 'The evidence does not identify a safe edit.', patch: null, disclaimer: 'AI-generated fix preview. Not applied, not pushed, and not tested.' })
      : undefined });
    const user = userEvent.setup(); mount(`/app/reviews/${review.id}`);
    await user.click(await screen.findByRole('button', { name: 'Generate Fix' }));
    const dialog = await screen.findByRole('dialog', { name: 'Proposed fix' });
    expect(within(dialog).getByText('The evidence does not identify a safe edit.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Copy Patch' })).not.toBeInTheDocument();
  });

  it('loads owner-scoped historical reviews without a GitHub connection', async () => {
    fetchRouter({ authenticated: true }); mount('/app/history');
    expect(await screen.findByRole('heading', { name: 'Review history' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Improve validation/ })).toBeInTheDocument();
    expect(screen.getByText('acme/service · aaaaaaaa')).toBeInTheDocument();
  });

  it('shows successful connected and disconnected status separately from empty review history', async () => {
    fetchRouter({ connection: response({ connected: false, githubAccountId: null }), history: response({ reviews: [], total: 0, page: 1, perPage: 5 }) });
    mount('/app');
    expect(await screen.findByText('Not connected')).toBeInTheDocument();
    expect(await screen.findByText('No reviews yet')).toBeInTheDocument();
    expect(screen.getAllByText('0').length).toBeGreaterThan(0);
  });

  it('shows and independently retries a failed connection status without changing review history', async () => {
    let connectionCalls = 0;
    const fetchMock = fetchRouter({ history: response({ reviews: [], total: 0, page: 1, perPage: 5 }), onRequest: (url) => {
      if (url.endsWith('/github/connection')) {
        connectionCalls += 1;
        return connectionCalls === 1 ? response({ error: { message: 'Connection status unavailable', statusCode: 500 } }, 500) : response({ connected: true, githubAccountId: '12345' });
      }
      return undefined;
    } });
    mount('/app');
    expect(await screen.findByText('Connection status unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Not connected')).not.toBeInTheDocument();
    expect(screen.getByText('No reviews yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry GitHub account status' }));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(connectionCalls).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/reviews?page=1&perPage=5'))).toHaveLength(1);
  });

  it('shows review history service errors and retries history independently', async () => {
    let historyCalls = 0;
    const fetchMock = fetchRouter({ connection: response({ connected: true, githubAccountId: '12345' }), onRequest: (url) => {
      if (url.endsWith('/reviews?page=1&perPage=5')) {
        historyCalls += 1;
        return historyCalls === 1 ? response({ error: { message: 'Review history unavailable', statusCode: 503 } }, 503) : response({ reviews: [], total: 0, page: 1, perPage: 5 });
      }
      return undefined;
    } });
    mount('/app');
    expect(await screen.findAllByText('Review history unavailable')).not.toHaveLength(0);
    expect(screen.queryByText('No reviews yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry total reviews' }));
    await waitFor(() => expect(historyCalls).toBe(2));
    expect(await screen.findByText('No reviews yet')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/github/connection'))).toHaveLength(1);
  });

  it('shows overview loading state before connection and history responses arrive', async () => {
    let resolveConnection!: (value: Response) => void;
    let resolveHistory!: (value: Response) => void;
    const connectionResponse = new Promise<Response>(resolve => { resolveConnection = resolve; });
    const historyResponse = new Promise<Response>(resolve => { resolveHistory = resolve; });
    fetchRouter({ onRequest: url => {
      if (url.endsWith('/github/connection')) return connectionResponse;
      if (url.endsWith('/reviews?page=1&perPage=5')) return historyResponse;
      return undefined;
    } });
    mount('/app');
    await screen.findByRole('heading', { name: 'Good to see you' });
    expect(screen.getAllByText('Loading…').length).toBeGreaterThanOrEqual(2);
    resolveConnection(response({ connected: true, githubAccountId: '12345' }));
    resolveHistory(response({ reviews: [], total: 0, page: 1, perPage: 5 }));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(await screen.findByText('No reviews yet')).toBeInTheDocument();
  });

  it('keeps PR filters while paging and supports Previous', async () => {
    const pullRequests = Array.from({ length: 30 }, (_, index) => ({ number: index + 1, title: `PR ${index + 1}`, url: `https://github.com/acme/service/pull/${index + 1}`, state: 'closed', draft: false, author: 'dev', headSha: 'a'.repeat(40), headBranch: 'feature', baseSha: 'b'.repeat(40), baseBranch: 'main', changedFiles: 1 }));
    const fetchMock = fetchRouter({ pullRequests });
    mount('/app/pull-requests?repositoryId=987654321');
    await screen.findByText('Page 1');
    fireEvent.click(screen.getByRole('button', { name: 'Closed' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('state=closed&page=1'))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /^Next/ }));
    expect(await screen.findByText('Page 2')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('state=closed&page=2'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Previous/ }));
    expect(await screen.findByText('Page 1')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('state=closed&page=1'))).toBe(true);
  });

  it('disables Next on a full PR page 30 and never requests page 31', async () => {
    const pullRequests = Array.from({ length: 30 }, (_, index) => ({ number: index + 1, title: `PR ${index + 1}`, url: `https://github.com/acme/service/pull/${index + 1}`, state: 'open', draft: false, author: 'dev', headSha: 'a'.repeat(40), headBranch: 'feature', baseSha: 'b'.repeat(40), baseBranch: 'main', changedFiles: 1 }));
    const fetchMock = fetchRouter({ pullRequests });
    mount('/app/pull-requests?repositoryId=987654321');
    await screen.findByText('Page 1');
    for (let page = 2; page <= 30; page += 1) {
      fireEvent.click(screen.getByRole('button', { name: /^Next/ }));
      await screen.findByText(`Page ${page}`);
    }
    const next = screen.getByRole('button', { name: /^Next/ });
    expect(next).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Previous/ }));
    expect(await screen.findByText('Page 29')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('page=31'))).toBe(false);
  });
});

