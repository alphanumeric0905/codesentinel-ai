export type User = { id: string; email: string; name: string | null; emailVerifiedAt?: string };
export type Repository = {
  id: string; ownerLogin: string; name: string; fullName: string; isPrivate: boolean; htmlUrl: string;
  defaultBranch: string | null; archived: boolean; accessible?: boolean; lastSeenAt?: string;
  installationId?: string; githubInstallationId?: string;
};
export type Installation = {
  id: string; githubInstallationId: string; githubAccountId: string; accountLogin: string; accountType: string;
  repositorySelection: string; suspendedAt: string | null; verifiedAt: string;
};
export type PullRequest = {
  number: number; title: string; url: string; state: 'open' | 'closed'; draft: boolean; author: string;
  headSha: string; headBranch: string; baseSha: string; baseBranch: string; changedFiles?: number;
};
export type Finding = {
  id: string; severity: string; category: string; title: string; description: string; filePath: string;
  startLine: number; endLine: number; suggestedChange: string | null; evidence: string | null; confidence: 'high' | 'medium' | number | null;
};
export type Review = {
  id: string; requestedByUserId: string; githubRepositoryId: string | null; pullRequestNumber: number;
  pullRequestTitle: string; pullRequestUrl: string; headSha: string; baseBranch: string; headBranch: string;
  status: string; summary: string | null; overallRisk: string | null; geminiModel: string; filesReviewed: number;
  filesSkipped: number; redactionsCount: number; invalidFindingsCount: number; partialCoverage: boolean;
  failureCode: string | null; createdAt: string; completedAt: string | null; findings: Finding[];
};
export type FixPreview = {
  safe: boolean; filePath: string; headSha: string; explanation: string; patch: string | null; disclaimer: string;
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'ApiError'; }
}

const baseUrl = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '');
let csrfToken: string | undefined;
let csrfPromise: Promise<string> | undefined;
let csrfGeneration = 0;
let unauthorizedHandler: (() => void) | undefined;
const unsafeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function loadCsrfToken(): Promise<string> {
  if (csrfToken) return csrfToken;
  if (!csrfPromise) {
    const generation = csrfGeneration;
    const request = fetch(`${baseUrl}/v1/auth/csrf`, { credentials: 'include' })
      .then(async (response) => {
        const data = await response.json() as { csrfToken?: string };
        if (!response.ok || !data.csrfToken) throw new ApiError(response.status, 'Could not start a secure session. Please retry.');
        if (generation === csrfGeneration) csrfToken = data.csrfToken;
        return data.csrfToken;
      }).finally(() => { if (csrfPromise === request) csrfPromise = undefined; });
    csrfPromise = request;
  }
  return csrfPromise;
}

export function clearCsrfToken() { csrfToken = undefined; csrfPromise = undefined; csrfGeneration += 1; }
export function registerUnauthorizedHandler(handler: (() => void) | undefined) { unauthorizedHandler = handler; }

export async function api<T>(path: string, options: { method?: string; body?: unknown; csrf?: boolean } = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (unsafeMethods.has(method) && options.csrf !== false) {
    let token: string;
    let generation: number;
    do {
      generation = csrfGeneration;
      token = await loadCsrfToken();
    } while (generation !== csrfGeneration);
    headers.set('X-CSRF-Token', token);
  }
  const response = await fetch(`${baseUrl}/v1${path.startsWith('/') ? path : `/${path}`}`, {
    method, credentials: 'include', headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get('content-type') ?? '';
  let payload: unknown;
  if (contentType.includes('application/json')) {
    try { payload = await response.json() as unknown; } catch { payload = undefined; }
  } else {
    try { payload = await response.text(); } catch { payload = undefined; }
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) clearCsrfToken();
    if (response.status === 401) unauthorizedHandler?.();
    const message = typeof payload === 'object' && payload !== null && 'error' in payload
      && typeof payload.error === 'object' && payload.error !== null && 'message' in payload.error
      && typeof payload.error.message === 'string' ? payload.error.message : readableStatus(response.status);
    throw new ApiError(response.status, message);
  }
  return payload as T;
}

export function requestFixPreview(reviewId: string, findingId: string): Promise<FixPreview> {
  return api<FixPreview>(`/reviews/${encodeURIComponent(reviewId)}/findings/${encodeURIComponent(findingId)}/fix-preview`, { method: 'POST' });
}

export async function copyFixPatch(patch: string, clipboard: Pick<Clipboard, 'writeText'> | undefined = globalThis.navigator?.clipboard): Promise<void> {
  if (!clipboard?.writeText) throw new Error('Clipboard access is unavailable. Select and copy the patch manually.');
  await clipboard.writeText(patch);
}

function readableStatus(status: number) {
  return ({ 401: 'Your session has expired. Please sign in again.', 403: 'This action is not allowed. Refresh the page and retry.',
    404: 'This item could not be found.', 409: 'This action conflicts with the current state.',
    422: 'There is nothing reviewable in this pull request.', 429: 'Too many requests. Please wait and retry.',
    503: 'A required service is temporarily unavailable. Please retry.' } as Record<number, string>)[status] ?? 'The request could not be completed.';
}

export const authApi = {
  session: () => api<{ user: User }>('/auth/session', { csrf: false }),
  login: (email: string, password: string) => api<{ user: User; csrfToken: string }>('/auth/login', { method: 'POST', body: { email, password } }),
  register: (email: string, password: string) => api<{ message: string }>('/auth/register', { method: 'POST', body: { email, password } }),
  logout: () => api<void>('/auth/logout', { method: 'POST' }),
  verify: (token: string) => api<{ message: string }>('/auth/verify-email', { method: 'POST', body: { token } }),
  resend: (email: string) => api<{ message: string }>('/auth/resend-verification', { method: 'POST', body: { email } }),
  forgot: (email: string) => api<{ message: string }>('/auth/forgot-password', { method: 'POST', body: { email } }),
  reset: (token: string, password: string) => api<{ message: string }>('/auth/reset-password', { method: 'POST', body: { token, password } }),
};
