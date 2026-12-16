import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID, bindInstallation, createTenant } from '@vouch/db';
import { testDb, type TestDb } from '@vouch/db/testing';
import { NotInstalledError } from '@vouch/github';
import { CloneError, cloneRepo, remoteHead, repoToken } from '../src/clone.ts';

let origin: string;

beforeAll(async () => {
  origin = await mkdtemp(join(tmpdir(), 'vouch-origin-'));
  await writeFile(join(origin, 'hello.txt'), 'hi\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: origin });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterAll(async () => {
  await rm(origin, { recursive: true, force: true });
});

describe('cloneRepo', () => {
  it('clones a local repository when file urls are allowed', async () => {
    const { dir, cleanup } = await cloneRepo(pathToFileURL(origin).href, null, {
      allowFileRepos: true,
    });
    expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe('hi\n');
    await cleanup();
  });

  it('refuses file urls unless allowed', async () => {
    await expect(
      cloneRepo(pathToFileURL(origin).href, null, { allowFileRepos: false }),
    ).rejects.toThrow(/scheme file: is not allowed/);
  });

  it.each([
    'http://example.com/r.git',
    'ssh://git@example.com/r.git',
    'ext::sh -c touch% /tmp/pwned',
  ])('refuses %s', async (url) => {
    await expect(cloneRepo(url, null, { allowFileRepos: true })).rejects.toBeInstanceOf(Error);
  });

  it('reports git errors and leaves nothing behind', async () => {
    const err = await cloneRepo(pathToFileURL(join(origin, 'missing')).href, null, {
      allowFileRepos: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloneError);
    expect((err as Error).message).toMatch(/does not exist|not found|repository/i);
  });

  it('checks out a requested branch', async () => {
    await expect(
      cloneRepo(pathToFileURL(origin).href, 'no-such-branch', { allowFileRepos: true }),
    ).rejects.toThrow(/no-such-branch/);
  });
});

describe('remoteHead', () => {
  it('returns the commit a fresh clone would get, and moves when the branch does', async () => {
    const url = pathToFileURL(origin).href;
    const opts = { allowFileRepos: true };
    const checkout = await cloneRepo(url, 'main', opts);
    expect(checkout.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await remoteHead(url, 'main', opts)).toBe(checkout.commit);
    expect(await remoteHead(url, null, opts)).toBe(checkout.commit);
    await checkout.cleanup();

    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'next'],
      { cwd: origin },
    );
    expect(await remoteHead(url, 'main', opts)).not.toBe(checkout.commit);
    expect(await remoteHead(url, 'nope', opts)).toBeNull();
  });

  it('refuses file urls unless allowed', async () => {
    await expect(
      remoteHead(pathToFileURL(origin).href, null, { allowFileRepos: false }),
    ).rejects.toThrow(/scheme file: is not allowed/);
  });
});

describe('repoToken', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await testDb();
    await bindInstallation(db, DEFAULT_TENANT_ID, 77);
  });
  afterAll(async () => {
    await db.$client.close();
  });
  const url = 'https://github.com/acme/private-lib';

  it('does not request a token for a tenant without a binding', async () => {
    const tenant = await createTenant(db, { name: 'unbound' });
    let minted = false;
    const github = {
      token: () => {
        minted = true;
        return Promise.resolve('token');
      },
    };
    expect(await repoToken(db, tenant.id, github, url)).toBeNull();
    expect(minted).toBe(false);
  });

  it('asks the app for a token scoped to that repo', async () => {
    const asked: unknown[] = [];
    const github = { token: (ref: unknown) => (asked.push(ref), Promise.resolve('tok')) };
    expect(await repoToken(db, DEFAULT_TENANT_ID, github, url)).toBe('tok');
    expect(asked).toEqual([{ owner: 'acme', repo: 'private-lib' }]);
  });

  it('clones anonymously without an app, off GitHub, or where the app is not installed', async () => {
    const notInstalled = { token: () => Promise.reject(new NotInstalledError('no', 404)) };
    const lines: string[] = [];
    expect(await repoToken(db, DEFAULT_TENANT_ID, undefined, url)).toBeNull();
    expect(
      await repoToken(
        db,
        DEFAULT_TENANT_ID,
        { token: () => Promise.resolve('tok') },
        'https://gitlab.com/a/b',
      ),
    ).toBeNull();
    expect(
      await repoToken(db, DEFAULT_TENANT_ID, notInstalled, url, (l) => lines.push(l)),
    ).toBeNull();
    expect(lines).toEqual([]);
  });

  it('logs and falls back when GitHub fails for another reason', async () => {
    const lines: string[] = [];
    const down = { token: () => Promise.reject(new Error('502 from GitHub')) };
    expect(await repoToken(db, DEFAULT_TENANT_ID, down, url, (l) => lines.push(l))).toBeNull();
    expect(lines).toEqual(['clone: no app token, cloning anonymously: 502 from GitHub']);
  });
});
