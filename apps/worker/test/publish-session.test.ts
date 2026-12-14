import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_TENANT_ID,
  addTurn,
  claimRun,
  createCommit,
  completeRun,
  createSession,
  getSession,
  recordPush,
  type CompleteRunInput,
} from '@pullo/db';
import { reset, testDb, type TestDb } from '@pullo/db/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { publishCommits } from '../src/publish.ts';
import { publishSession } from '../src/publish-session.ts';

let db: TestDb;
const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd })
    .toString()
    .trim();
const bareGit = (bare: string, ...args: string[]) => git(bare, '--git-dir=.', ...args);

beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
});
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function temp() {
  const dir = await mkdtemp(join(tmpdir(), 'pullo-publish-session-'));
  dirs.push(dir);
  return dir;
}

async function repo() {
  const work = await temp();
  await writeFile(join(work, 'a.js'), 'export const a = 1;\n');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'base');
  const bare = await temp();
  git(bare, 'clone', '-q', '--bare', work, '.');
  const diff = async (text: string) => {
    await writeFile(join(work, 'a.js'), text);
    const out = execFileSync('git', ['diff', '--binary'], { cwd: work }).toString();
    git(work, 'checkout', '-q', '--', '.');
    return out;
  };
  return { bare, url: pathToFileURL(bare).href, diff };
}

async function finish(runId: string, outcome: CompleteRunInput) {
  const { attempt } = (await claimRun(db, runId, 'w'))!;
  await completeRun(db, runId, attempt, outcome);
}

async function turn(sessionId: string, message: string) {
  const added = await addTurn(db, sessionId, message, 'auto', undefined, DEFAULT_TENANT_ID);
  if (!added.ok) throw new Error('turn refused');
  return added.run;
}

const deps = () => ({ db, allowFileRepos: true });

describe('publishSession', () => {
  it('pushes the saved commits with their messages, and remembers each sha', async () => {
    const { bare, url, diff } = await repo();
    const { session, run } = await createSession(
      db,
      {
        mode: 'auto',
        repoUrl: url,
        message: 'Make a two',
      },
      DEFAULT_TENANT_ID,
    );
    await finish(run.id, { status: 'succeeded', diff: await diff('export const a = 2;\n') });
    await createCommit(
      db,
      { sessionId: session.id, turn: 1, message: 'Set a to 2' },
      DEFAULT_TENANT_ID,
    );

    const first = await publishSession(deps(), session.id);
    const saved = await getSession(db, session.id, DEFAULT_TENANT_ID);
    expect(saved).toMatchObject({
      branch: `pullo/make-a-two-${session.id.slice(0, 8)}`,
      pushedTurn: 1,
      publishError: null,
    });
    expect(saved?.commits.map((c) => c.sha)).toEqual([first?.sha]);
    expect(bareGit(bare, 'log', '--format=%s|%an', saved!.branch!)).toBe(
      'Set a to 2|pullo\nbase|t',
    );

    const second = await turn(session.id, 'Now three');
    await finish(second.id, { status: 'succeeded', diff: await diff('export const a = 3;\n') });
    const third = await turn(session.id, 'And a question');
    await finish(third.id, { status: 'succeeded', diff: await diff('export const a = 3;\n') });
    await createCommit(
      db,
      { sessionId: session.id, turn: 3, message: 'Set a to 3' },
      DEFAULT_TENANT_ID,
    );
    await publishSession(deps(), session.id);

    expect(bareGit(bare, 'log', '--format=%s', saved!.branch!).split('\n')).toEqual([
      'Set a to 3',
      'Set a to 2',
      'base',
    ]);
    expect((await getSession(db, session.id, DEFAULT_TENANT_ID))?.commits.every((c) => c.sha)).toBe(
      true,
    );
  });

  it('pushes nothing while no commit is waiting, even if turns changed files', async () => {
    const { bare, url, diff } = await repo();
    const { session, run } = await createSession(
      db,
      {
        mode: 'auto',
        repoUrl: url,
        message: 'Not yet',
      },
      DEFAULT_TENANT_ID,
    );
    await finish(run.id, { status: 'succeeded', diff: await diff('export const a = 2;\n') });

    expect(await publishSession(deps(), session.id)).toBeNull();
    expect(bareGit(bare, 'branch', '--list')).toBe('* main');
  });

  it('continues a branch pushed before commits existed, from the turn it last pushed', async () => {
    const { bare, url, diff } = await repo();
    const { session, run } = await createSession(
      db,
      {
        mode: 'auto',
        repoUrl: url,
        message: 'Old chat',
      },
      DEFAULT_TENANT_ID,
    );
    const two = await diff('export const a = 2;\n');
    await finish(run.id, { status: 'succeeded', diff: two });
    const branch = 'pullo/old-chat-1';
    const pushed = await publishCommits({
      repoUrl: url,
      baseRef: null,
      branch,
      pushedDiff: null,
      commits: [{ id: 'old', diff: two, message: 'Set a to 2' }],
      token: null,
      author: { name: 'pullo', email: 'pullo@localhost' },
    });
    await recordPush(db, session.id, { branch, pushedTurn: 1, pushedSha: pushed!.sha });

    const next = await turn(session.id, 'Now three');
    await finish(next.id, { status: 'succeeded', diff: await diff('export const a = 3;\n') });
    await createCommit(
      db,
      { sessionId: session.id, turn: 2, message: 'Set a to 3' },
      DEFAULT_TENANT_ID,
    );
    await publishSession(deps(), session.id);

    expect(bareGit(bare, 'log', '--format=%s', branch).split('\n')).toEqual([
      'Set a to 3',
      'Set a to 2',
      'base',
    ]);
  });

  it('refuses a GitHub push without an installation bound to the session tenant', async () => {
    const { session } = await createSession(
      db,
      {
        mode: 'auto',
        repoUrl: 'https://github.com/acme/private',
        message: 'x',
      },
      DEFAULT_TENANT_ID,
    );
    const github = {
      token: () => Promise.resolve('token'),
      identity: () => Promise.resolve({ name: 'bot', email: 'bot@x' }),
    };
    await expect(publishSession({ db, github }, session.id)).rejects.toThrow(
      /installation is bound/,
    );
  });

  it('refuses repositories that are not on GitHub', async () => {
    const { url, diff } = await repo();
    const { session, run } = await createSession(
      db,
      { mode: 'auto', repoUrl: url, message: 'x' },
      DEFAULT_TENANT_ID,
    );
    await finish(run.id, { status: 'succeeded', diff: await diff('export const a = 2;\n') });
    await createCommit(db, { sessionId: session.id, turn: 1, message: 'x' }, DEFAULT_TENANT_ID);

    await expect(publishSession({ db }, session.id)).rejects.toThrow(
      'only GitHub repositories can be published',
    );
  });
});
