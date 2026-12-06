import { createRun, decideApproval, getApproval } from '@pullo/db';
import { reset, testDb, type TestDb } from '@pullo/db/testing';
import type { LiveApproval } from '@pullo/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { approver } from '../src/approvals.ts';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
});
afterAll(async () => {
  await db.$client.close();
});

const setup = async (timeoutMs = 60_000) => {
  const run = await createRun(db, { repoUrl: 'https://github.com/a/b', task: 't' });
  const shown: LiveApproval[] = [];
  const abort = new AbortController();
  const approve = approver({
    db,
    runId: run.id,
    attempt: 1,
    signal: abort.signal,
    live: (a) => shown.push(a),
    timeoutMs,
    pollMs: 5,
  });
  return { approve, shown, abort };
};

const call = { id: 'c1', name: 'run_command', args: { command: 'ls' } };

describe('approver', () => {
  it('waits for the decision and reports it live', async () => {
    const { approve, shown } = await setup();
    const decision = approve(call);
    await expect.poll(() => shown.length).toBe(1);
    expect(shown[0]).toMatchObject({ tool: 'run_command', status: 'pending' });
    await decideApproval(db, shown[0]!.id, 'allowed', true);
    expect(await decision).toEqual({ allow: true, forTurn: true });
    expect(shown.at(-1)).toMatchObject({ status: 'allowed' });
  });

  it('denies once the timeout passes', async () => {
    const { approve, shown } = await setup(20);
    expect(await approve(call)).toMatchObject({ allow: false });
    expect((await getApproval(db, shown[0]!.id))?.status).toBe('expired');
  });

  it('denies when the turn is stopped', async () => {
    const { approve, shown, abort } = await setup();
    const decision = approve(call);
    await expect.poll(() => shown.length).toBe(1);
    abort.abort();
    expect(await decision).toMatchObject({ allow: false, reason: 'the turn was stopped' });
    expect((await getApproval(db, shown[0]!.id))?.status).toBe('denied');
  });
});
