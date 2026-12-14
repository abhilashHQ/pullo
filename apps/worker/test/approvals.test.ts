import {
  DEFAULT_TENANT_ID,
  cancelRun,
  claimRun,
  createRun,
  decideAndResumeGlobal,
  getApproval,
  getRunGlobal,
  resumeRun,
} from '@pullo/db';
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

const setup = async () => {
  const run = await createRun(
    db,
    { repoUrl: 'https://github.com/a/b', task: 't' },
    DEFAULT_TENANT_ID,
  );
  const { attempt } = (await claimRun(db, run.id, 'w'))!;
  const shown: LiveApproval[] = [];
  let flushed = 0;
  const approve = approver({
    db,
    runId: run.id,
    attempt,
    live: (a) => shown.push(a),
    beforeSuspend: () => {
      flushed++;
      return Promise.resolve();
    },
    timeoutMs: 10 * 60_000,
  });
  return { run, approve, shown, flushed: () => flushed };
};

const call = { step: 2, id: 'c1', name: 'run_command', args: { command: 'ls' } };

describe('approver', () => {
  it('parks the run on an undecided call instead of waiting', async () => {
    const { run, approve, shown, flushed } = await setup();
    expect(await approve(call)).toBe('suspend');
    expect(flushed()).toBe(1);
    expect((await getRunGlobal(db, run.id))?.status).toBe('waiting');
    expect(shown).toEqual([
      expect.objectContaining({ tool: 'run_command', status: 'pending' }) as unknown,
    ]);
    expect((await getApproval(db, shown[0]!.id, DEFAULT_TENANT_ID))?.step).toBe(2);
  });

  it('answers from the recorded decision when the run resumes', async () => {
    const first = await setup();
    await first.approve(call);
    await decideAndResumeGlobal(db, first.shown[0]!.id, 'allowed', true);
    const { attempt } = (await claimRun(db, first.run.id, 'w2'))!;
    const again = approver({
      db,
      runId: first.run.id,
      attempt,
      live: () => {},
      beforeSuspend: () => Promise.resolve(),
    });
    expect(await again(call)).toEqual({ allow: true, forTurn: true });
  });

  it('turns an expired approval into a denial with a reason', async () => {
    const { run, approve, shown } = await setup();
    await approve(call);
    await decideAndResumeGlobal(db, shown[0]!.id, 'expired');
    const { attempt } = (await claimRun(db, run.id, 'w2'))!;
    const again = approver({
      db,
      runId: run.id,
      attempt,
      live: () => {},
      beforeSuspend: () => Promise.resolve(),
    });
    expect(await again(call)).toMatchObject({ allow: false, reason: expect.any(String) as string });
  });

  it('denies instead of parking when the run was cancelled', async () => {
    const { run, approve } = await setup();
    await cancelRun(db, run.id, DEFAULT_TENANT_ID);
    expect(await approve(call)).toMatchObject({ allow: false, reason: 'the turn was stopped' });
  });

  it('keeps one approval per call even if two attempts ask', async () => {
    const { run, approve } = await setup();
    await approve(call);
    await resumeRun(db, run.id, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w2'))!;
    const again = approver({
      db,
      runId: run.id,
      attempt,
      live: () => {},
      beforeSuspend: () => Promise.resolve(),
    });
    expect(await again(call)).toBe('suspend');
    const rows = await db.query.approvals.findMany();
    expect(rows).toHaveLength(1);
  });
});
