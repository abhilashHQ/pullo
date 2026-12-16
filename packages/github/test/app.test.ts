import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { githubApp, NotInstalledError } from '../src/app.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const repo = { owner: 'acme', repo: 'demo' };

type Call = { method: string; url: string; auth: string; body: unknown };

function fakeGitHub(routes: Record<string, (call: Call) => [number, unknown]>) {
  const calls: Call[] = [];
  const fetch = (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const call: Call = {
      method: init.method ?? 'GET',
      url: url.replace('https://api.github.com', ''),
      auth: headers.authorization ?? '',
      body: init.body ? (JSON.parse(init.body as string) as unknown) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.url}`];
    const [status, body] = route ? route(call) : [404, { message: 'Not Found' }];
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

describe('githubApp', () => {
  it('mints a token scoped to the one repository, with only contents and pull requests', async () => {
    const gh = fakeGitHub({
      'GET /repos/acme/demo/installation': () => [200, { id: 77 }],
      'POST /app/installations/77/access_tokens': () => [
        201,
        { token: 'ghs_one', expires_at: '2026-10-27T13:00:00Z' },
      ],
    });
    const app = githubApp({
      appId: '1',
      privateKey: pem,
      fetch: gh.fetch,
      now: () => Date.UTC(2026, 9, 27, 12),
    });

    expect(await app.token(repo, [77])).toBe('ghs_one');
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /repos/acme/demo/installation',
      'POST /app/installations/77/access_tokens',
    ]);
    expect(gh.calls.every((c) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(c.auth))).toBe(true);
    expect(gh.calls[1]!.body).toEqual({
      repositories: ['demo'],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
  });

  it('reuses a token until five minutes before it expires', async () => {
    let clock = Date.UTC(2026, 9, 27, 12);
    let minted = 0;
    const gh = fakeGitHub({
      'GET /repos/acme/demo/installation': () => [200, { id: 77 }],
      'GET /repos/Acme/Demo/installation': () => [200, { id: 77 }],
      'POST /app/installations/77/access_tokens': () => [
        201,
        { token: `ghs_${++minted}`, expires_at: new Date(clock + 60 * 60_000).toISOString() },
      ],
    });
    const app = githubApp({ appId: '1', privateKey: pem, fetch: gh.fetch, now: () => clock });

    expect(await app.token(repo, [77])).toBe('ghs_1');
    await expect(app.token(repo, [88])).rejects.toBeInstanceOf(NotInstalledError);
    await expect(app.listBranches(repo, [])).rejects.toBeInstanceOf(NotInstalledError);
    expect(minted).toBe(1);
    clock += 50 * 60_000;
    expect(await app.token({ owner: 'Acme', repo: 'Demo' }, [77])).toBe('ghs_1');
    clock += 6 * 60_000;
    expect(await app.token(repo, [77])).toBe('ghs_2');
  });

  it('says plainly when the app is not installed on the repository', async () => {
    const app = githubApp({ appId: '1', privateKey: pem, fetch: fakeGitHub({}).fetch });
    const err = await app.token(repo, [77]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotInstalledError);
    expect((err as Error).message).toBe(
      'the vouch GitHub App is not installed on acme/demo; install it on that repository first',
    );
  });

  it('passes GitHub errors through with their status and message', async () => {
    const gh = fakeGitHub({
      'GET /repos/acme/demo/installation': () => [200, { id: 77 }],
      'POST /app/installations/77/access_tokens': () => [
        403,
        { message: 'Resource not accessible by integration' },
      ],
    });
    const app = githubApp({ appId: '1', privateKey: pem, fetch: gh.fetch });
    await expect(app.token(repo, [77])).rejects.toMatchObject({
      status: 403,
      message:
        'POST /app/installations/77/access_tokens failed (403): Resource not accessible by integration',
    });
  });

  it("knows its bot's commit identity, and asks GitHub only once", async () => {
    const gh = fakeGitHub({
      'GET /app': () => [200, { slug: 'vouch-acme' }],
      'GET /users/vouch-acme%5Bbot%5D': () => [200, { id: 4242 }],
    });
    const app = githubApp({ appId: '1', privateKey: pem, fetch: gh.fetch });
    const expected = {
      name: 'vouch-acme[bot]',
      email: '4242+vouch-acme[bot]@users.noreply.github.com',
    };
    expect(await app.identity()).toEqual(expected);
    expect(await app.identity()).toEqual(expected);
    expect(gh.calls).toHaveLength(2);
    expect(gh.calls[1]!.auth).toBe('');
  });

  it('reads the default branch, finds an open pull request, and opens one, with the repo token', async () => {
    const created: unknown[] = [];
    const gh = fakeGitHub({
      'GET /repos/acme/demo/installation': () => [200, { id: 77 }],
      'POST /app/installations/77/access_tokens': () => [
        201,
        { token: 'ghs_repo', expires_at: '2099-01-01T00:00:00Z' },
      ],
      'GET /repos/acme/demo': () => [200, { default_branch: 'main' }],
      'GET /repos/acme/demo/pulls?state=open&head=acme%3Avouch%2Fa-1': () => [200, []],
      'GET /repos/acme/demo/pulls?state=open&head=acme%3Avouch%2Fb-2': () => [
        200,
        [{ number: 7, html_url: 'https://github.com/acme/demo/pull/7' }],
      ],
      'POST /repos/acme/demo/pulls': (call) => {
        created.push(call.body);
        return [201, { number: 8, html_url: 'https://github.com/acme/demo/pull/8' }];
      },
    });
    const app = githubApp({ appId: '1', privateKey: pem, fetch: gh.fetch });

    expect(await app.defaultBranch(repo, [77])).toBe('main');
    expect(await app.findPullRequest(repo, 'vouch/a-1', [77])).toBeNull();
    expect(await app.findPullRequest(repo, 'vouch/b-2', [77])).toEqual({
      number: 7,
      url: 'https://github.com/acme/demo/pull/7',
    });
    const pr = { head: 'vouch/a-1', base: 'main', title: 'Fix a', body: 'Body' };
    expect(await app.openPullRequest(repo, pr, [77])).toEqual({
      number: 8,
      url: 'https://github.com/acme/demo/pull/8',
    });
    expect(created).toEqual([pr]);
    const repoCalls = gh.calls.filter(
      (c) => !c.url.includes('/installation') && !c.url.startsWith('/app/'),
    );
    expect(repoCalls.every((c) => c.auth === 'token ghs_repo')).toBe(true);
  });

  it('lists repositories across installations, most recently pushed first', async () => {
    const repoOf = (owner: string, name: string, pushed: string) => ({
      name,
      full_name: `${owner}/${name}`,
      html_url: `https://github.com/${owner}/${name}`,
      private: true,
      default_branch: 'main',
      pushed_at: pushed,
      owner: { login: owner },
    });
    const gh = fakeGitHub({
      'GET /app/installations?per_page=100&page=1': () => [200, [{ id: 1 }, { id: 2 }]],
      'POST /app/installations/1/access_tokens': () => [
        201,
        { token: 'ghs_1', expires_at: '2026-10-27T13:00:00Z' },
      ],
      'POST /app/installations/2/access_tokens': () => [
        201,
        { token: 'ghs_2', expires_at: '2026-10-27T13:00:00Z' },
      ],
      'GET /installation/repositories?per_page=100&page=1': (call) => [
        200,
        {
          repositories:
            call.auth === 'token ghs_1'
              ? [repoOf('acme', 'old', '2026-01-01T00:00:00Z')]
              : [repoOf('me', 'new', '2026-06-01T00:00:00Z')],
        },
      ],
    });
    const app = githubApp({
      appId: '1',
      privateKey: pem,
      fetch: gh.fetch,
      now: () => Date.UTC(2026, 9, 27, 12),
    });

    expect(await app.listRepos([])).toEqual([]);
    expect((await app.listRepos([1])).map((r) => r.fullName)).toEqual(['acme/old']);
    expect(gh.calls.some((c) => c.url.includes('/installations/2/'))).toBe(false);
    const repos = await app.listRepos([1, 2]);
    expect(repos.map((r) => r.fullName)).toEqual(['me/new', 'acme/old']);
    expect(repos[0]).toMatchObject({ owner: 'me', name: 'new', url: 'https://github.com/me/new' });
    expect(gh.calls.find((c) => c.url === '/app/installations/1/access_tokens')!.body).toEqual({
      permissions: { metadata: 'read' },
    });
  });
});
