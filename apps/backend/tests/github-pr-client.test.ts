import { describe, expect, it, vi } from 'vitest';
import { GitHubAppClient, GitHubAppClientError } from '../src/modules/github-auth/github-app.client';

const pr = { number: 4, title: 'Fix input', html_url: 'https://github.com/acme/engine/pull/4', state: 'open', draft: false,
  user: { login: 'octocat' }, head: { sha: 'a'.repeat(40), ref: 'fix' }, base: { sha: 'b'.repeat(40), ref: 'main' }, changed_files: 1 };

describe('GitHub pull request client', () => {
  it('uses the installation token and validates pull request data', async () => {
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer ghs-in-memory');
      return new Response(JSON.stringify([pr]), { status: 200 });
    });
    const client = new GitHubAppClient({ appId: '', privateKey: '' }, fetcher);
    await expect(client.listPullRequests('ghs-in-memory', 'acme', 'engine', 'open', 2, 25)).resolves.toMatchObject([{ number: 4, headSha: 'a'.repeat(40) }]);
    expect(fetcher).toHaveBeenCalledWith('https://api.github.com/repos/acme/engine/pulls?state=open&per_page=25&page=2', expect.anything());
  });

  it('rejects a short file response when GitHub reports more changed files', async () => {
    const fetcher: typeof fetch = vi.fn(async () => new Response(JSON.stringify([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+x' }]), { status: 200 }));
    const client = new GitHubAppClient({ appId: '', privateKey: '' }, fetcher);
    await expect(client.listPullRequestFiles('ghs-in-memory', 'acme', 'engine', 4, 2)).rejects.toMatchObject({ kind: 'provider' });
  });

  it('rejects individual patches over the review budget before accumulating them', async () => {
    const fetcher: typeof fetch = vi.fn(async () => new Response(JSON.stringify([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: 'x'.repeat(64 * 1024 + 1) }]), { status: 200 }));
    const client = new GitHubAppClient({ appId: '', privateKey: '' }, fetcher);
    await expect(client.listPullRequestFiles('ghs-in-memory', 'acme', 'engine', 4, 1)).rejects.toBeInstanceOf(GitHubAppClientError);
    await expect(client.listPullRequestFiles('ghs-in-memory', 'acme', 'engine', 4, 1)).rejects.toMatchObject({ kind: 'diff_too_large' });
  });
});
