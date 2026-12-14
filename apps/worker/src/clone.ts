import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { installationIds, type Db } from '@pullo/db';
import { NotInstalledError, parseRepo, type RepoRef } from '@pullo/github';
import { authEnv } from './publish.ts';

const run = promisify(execFile);
const CLONE_TIMEOUT_MS = 120_000;

export class CloneError extends Error {
  override name = 'CloneError';
}

export type Checkout = { dir: string; commit: string; cleanup: () => Promise<void> };

export type RemoteOptions = { allowFileRepos: boolean; token?: string | null };

const gitEnv = (token?: string | null) => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  ...authEnv(token ?? null),
});

function checkScheme(url: string, allowFileRepos: boolean) {
  const protocol = new URL(url).protocol;
  if (protocol !== 'https:' && !(protocol === 'file:' && allowFileRepos)) {
    throw new CloneError(`repository url scheme ${protocol} is not allowed`);
  }
}

export async function remoteHead(
  url: string,
  ref: string | null,
  opts: RemoteOptions,
): Promise<string | null> {
  checkScheme(url, opts.allowFileRepos);
  const { stdout } = await run('git', ['ls-remote', '--', url, ref ?? 'HEAD'], {
    timeout: 30_000,
    env: gitEnv(opts.token),
  });
  return stdout.split(/\s/, 1)[0] || null;
}

export async function cloneRepo(
  url: string,
  ref: string | null,
  opts: RemoteOptions,
): Promise<Checkout> {
  checkScheme(url, opts.allowFileRepos);

  const dir = await mkdtemp(join(tmpdir(), 'pullo-clone-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const args = [
    'clone',
    '--quiet',
    '--config',
    'core.autocrlf=false',
    '--depth',
    '1',
    ...(ref ? ['--branch', ref] : []),
    '--',
    url,
    dir,
  ];

  try {
    await run('git', args, { timeout: CLONE_TIMEOUT_MS, env: gitEnv(opts.token) });
    const { stdout } = await run('git', ['rev-parse', 'HEAD'], { cwd: dir });
    return { dir, commit: stdout.trim(), cleanup };
  } catch (err) {
    await cleanup();
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new CloneError(stderr || (err as Error).message);
  }
}

/**
 * A token from the GitHub App for this repo, so private repos it is installed on can be cloned.
 * Repos it isn't installed on (or a GitHub hiccup) fall back to an anonymous clone.
 */
export async function repoToken(
  db: Db,
  tenantId: string,
  github: { token(ref: RepoRef, allowed: readonly number[]): Promise<string> } | undefined,
  url: string,
  log?: (line: string) => void,
): Promise<string | null> {
  const ref = github ? parseRepo(url) : null;
  if (!github || !ref) return null;
  const allowed = await installationIds(db, tenantId);
  if (!allowed.length) return null;
  try {
    return await github.token(ref, allowed);
  } catch (err) {
    if (!(err instanceof NotInstalledError)) {
      log?.(
        `clone: no app token, cloning anonymously: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
}
