import {
  DEFAULT_TENANT_ID,
  claimRun,
  completeRun,
  createSession,
  getSession,
  recordPush,
} from '@pullo/db';
import { reset, testDb, type TestDb } from '@pullo/db/testing';
import type { NewPullRequest } from '@pullo/github';
import { createMockProvider } from '@pullo/llm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handlePublish, type GitHub } from '../src/publish-job.ts';

let db: TestDb;
const repoUrl = 'https://github.com/abhilashHQ/pullo-playground';

beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
});

async function chat(diff = 'diff --git a/a b/a\n', status: 'succeeded' | 'failed' = 'succeeded') {
  const { session, run } = await createSession(
    db,
    {
      mode: 'auto',
      repoUrl,
      message: 'Fix the cache',
      testCommand: 'npm test',
    },
    DEFAULT_TENANT_ID,
  );
  const { attempt } = (await claimRun(db, run.id, 'w'))!;
  await completeRun(db, run.id, attempt, { status, diff, summary: 'Fixed the cache.' });
  return { session, run };
}

function fakeGitHub(existing: number | null = null) {
  const opened: NewPullRequest[] = [];
  const github: GitHub = {
    token: () => Promise.resolve('ghs_x'),
    identity: () => Promise.resolve({ name: 'bot', email: 'bot@x' }),
    defaultBranch: () => Promise.resolve('main'),
    findPullRequest: () =>
      Promise.resolve(
        existing ? { number: existing, url: `https://github.com/pull/${existing}` } : null,
      ),
    openPullRequest: (_ref, pr) => {
      opened.push(pr);
      return Promise.resolve({
        number: 12,
        url: 'https://github.com/abhilashHQ/pullo-playground/pull/12',
      });
    },
  };
  return { github, opened };
}

const asked: (string | undefined)[] = [];
const statesAfterPush: (string | null | undefined)[] = [];
const pushes =
  (fallback: string) =>
  async (_deps: unknown, sessionId: string, opts: { branch?: string } = {}) => {
    asked.push(opts.branch);
    const branch = opts.branch ?? fallback;
    await recordPush(db, sessionId, { branch, pushedTurn: 1, pushedSha: 'abc' });
    statesAfterPush.push((await getSession(db, sessionId, DEFAULT_TENANT_ID))?.publishState);
    return { sha: 'abc', commits: [] };
  };

describe('handlePublish', () => {
  it('pushes, then opens a pull request against the default branch and remembers it', async () => {
    const { session } = await chat();
    const { github, opened } = fakeGitHub();
    const llm = createMockProvider([
      { content: [{ type: 'text', text: 'Refresh LRU recency on get\n\n- Refresh on get' }] },
    ]);

    await handlePublish(
      { db, github, createLLM: () => llm, publish: pushes('pullo/fix-the-cache-1') },
      { sessionId: session.id, turn: 1, openPullRequest: true },
    );

    const branch = `pullo/refresh-lru-recency-on-get-${session.id.slice(0, 8)}`;
    expect(asked.at(-1)).toBe(branch);
    expect(opened).toEqual([
      expect.objectContaining({ head: branch, base: 'main', title: 'Refresh LRU recency on get' }),
    ]);
    expect(llm.calls).toHaveLength(1);
    expect(statesAfterPush.at(-1)).toBe('pushing');
    expect(await getSession(db, session.id, DEFAULT_TENANT_ID)).toMatchObject({
      publishState: 'pushed',
      prNumber: 12,
      prUrl: 'https://github.com/abhilashHQ/pullo-playground/pull/12',
    });
  });

  it('reuses an open pull request for the branch instead of opening a second one', async () => {
    const { session } = await chat();
    const { github, opened } = fakeGitHub(5);
    await handlePublish(
      { db, github, publish: pushes('pullo/x-1') },
      { sessionId: session.id, turn: 1, openPullRequest: true },
    );
    expect(opened).toEqual([]);
    expect((await getSession(db, session.id, DEFAULT_TENANT_ID))?.prNumber).toBe(5);
  });

  it('records why it failed instead of throwing', async () => {
    const { session } = await chat();
    await handlePublish(
      {
        db,
        github: fakeGitHub().github,
        publish: () => Promise.reject(new Error('git push failed: rejected')),
      },
      { sessionId: session.id, turn: 1, openPullRequest: true },
    );
    expect(await getSession(db, session.id, DEFAULT_TENANT_ID)).toMatchObject({
      publishState: 'failed',
      publishError: 'git push failed: rejected',
      prNumber: null,
    });
  });
});
