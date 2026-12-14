import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '../src/schema.ts';
import { decideAndResume, getApproval } from '../src/approvals.ts';
import {
  abandonRun,
  cancelRun,
  claimRun,
  completeRun,
  createRun,
  getRun,
  heartbeat,
  listRuns,
  recordProgress,
  resumeRun,
  staleRuns,
  suspendRun,
} from '../src/runs.ts';
import { reset, sql, testDb, type TestDb } from '../src/testing.ts';

let db: TestDb;
const input = { repoUrl: 'https://github.com/x/y', task: 'fix it', testCommand: 'npm test' };
const usage = { steps: 3, inputTokens: 900, outputTokens: 40, cacheReadTokens: 0 };

beforeAll(async () => {
  db = await testDb();
});

beforeEach(async () => {
  await reset(db);
});

describe('createRun / getRun / listRuns', () => {
  it('creates a queued run and reads it back', async () => {
    const run = await createRun(db, { ...input, config: { model: 'm' } }, DEFAULT_TENANT_ID);
    expect(run).toMatchObject({ status: 'queued', attempt: 0, config: { model: 'm' } });
    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toEqual(run);
  });

  it('returns undefined for unknown ids', async () => {
    expect(
      await getRun(db, '00000000-0000-0000-0000-000000000000', DEFAULT_TENANT_ID),
    ).toBeUndefined();
  });

  it('lists newest first, filters by status and caps the limit', async () => {
    const a = await createRun(db, input, DEFAULT_TENANT_ID);
    const b = await createRun(db, input, DEFAULT_TENANT_ID);
    const c = await createRun(db, input, DEFAULT_TENANT_ID);
    await claimRun(db, b.id, 'w1');

    expect((await listRuns(db, {}, DEFAULT_TENANT_ID)).map((r) => r.id)).toEqual([
      c.id,
      b.id,
      a.id,
    ]);
    expect((await listRuns(db, { status: 'running' }, DEFAULT_TENANT_ID)).map((r) => r.id)).toEqual(
      [b.id],
    );
    expect(await listRuns(db, { limit: 1 }, DEFAULT_TENANT_ID)).toHaveLength(1);
  });
});

describe('claimRun', () => {
  it('starts the run and hands out attempt 1', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    expect(await claimRun(db, run.id, 'worker-a')).toEqual({ attempt: 1, lostAttempts: 0 });
    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toMatchObject({
      status: 'running',
      attempt: 1,
      workerId: 'worker-a',
    });
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.startedAt).toBeInstanceOf(Date);
  });

  it('refuses to take a running run over while its lease is live', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    await claimRun(db, run.id, 'worker-a');
    expect(await claimRun(db, run.id, 'worker-b')).toBeUndefined();
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.workerId).toBe('worker-a');
  });

  it('lets another worker take a running run over once its lease ran out', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    await claimRun(db, run.id, 'worker-a', 0);
    expect(await claimRun(db, run.id, 'worker-b')).toEqual({ attempt: 2, lostAttempts: 1 });
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.workerId).toBe('worker-b');
  });

  it('refuses to renew an expired lease even before a takeover', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'worker-a', 0))!;
    const expired = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
    expect(expired.leaseExpiresAt).toBeInstanceOf(Date);
    expect(await heartbeat(db, run.id, attempt)).toBe(false);
    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toEqual(expired);
    expect(await staleRuns(db)).toEqual([expired]);
    expect(await claimRun(db, run.id, 'worker-b')).toEqual({ attempt: 2, lostAttempts: 1 });
    expect(await heartbeat(db, run.id, attempt)).toBe(false);
  });

  it('renews the lease for the attempt holding the run only', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt: first } = (await claimRun(db, run.id, 'worker-a'))!;
    expect(await heartbeat(db, run.id, first, 5000)).toBe(true);
    const renewed = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
    const duration = renewed.leaseExpiresAt!.getTime() - renewed.heartbeatAt!.getTime();
    expect(duration).toBeCloseTo(5000, -1);
    await db.execute(
      sql`update runs set lease_expires_at = clock_timestamp() where id = ${run.id}`,
    );
    const { attempt: second } = (await claimRun(db, run.id, 'worker-b'))!;
    expect(await heartbeat(db, run.id, first)).toBe(false);
    expect(await heartbeat(db, run.id, second)).toBe(true);
  });

  it('hands a live run to one claimer at a time', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const attempts = await Promise.all([1, 2, 3, 4].map((i) => claimRun(db, run.id, `w${i}`)));
    expect(attempts.filter((a) => a !== undefined)).toEqual([{ attempt: 1, lostAttempts: 0 }]);
  });

  it('never hands out the same attempt twice, even when takeovers race', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    await claimRun(db, run.id, 'first', 0);
    const attempts = await Promise.all([1, 2, 3, 4].map((i) => claimRun(db, run.id, `w${i}`)));
    const won = attempts.filter((a) => a !== undefined);
    expect(won).toEqual([{ attempt: 2, lostAttempts: 1 }]);
  });

  it('releases only the current lease and preserves the loss count across approval', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const first = (await claimRun(db, run.id, 'a'))!;
    const before = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
    await abandonRun(db, run.id, first.attempt);
    expect(await heartbeat(db, run.id, first.attempt)).toBe(false);
    expect(await staleRuns(db)).toEqual([{ ...before, leaseExpiresAt: null }]);
    const second = (await claimRun(db, run.id, 'b'))!;
    expect(second).toEqual({ attempt: 2, lostAttempts: 1 });
    await abandonRun(db, run.id, first.attempt);
    expect(await staleRuns(db)).toEqual([]);
    await suspendRun(db, run.id, second.attempt, { step: 1, callId: 'c', tool: 't', args: {} });
    await resumeRun(db, run.id, DEFAULT_TENANT_ID);
    expect(await claimRun(db, run.id, 'c')).toEqual({ attempt: 3, lostAttempts: 1 });
  });

  it('restamps queued_at when a parked run goes back in line', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    await suspendRun(db, run.id, attempt, { step: 1, callId: 'c', tool: 't', args: {} });
    await new Promise((r) => setTimeout(r, 20));
    const back = (await resumeRun(db, run.id, DEFAULT_TENANT_ID))!;
    expect(back.queuedAt.getTime()).toBeGreaterThan(run.queuedAt.getTime());
    expect(back.createdAt).toEqual(run.createdAt);
  });

  it('parks a waiting run out of reach of claims, and cancelling expires its approval', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    const approval = (await suspendRun(db, run.id, attempt, {
      step: 1,
      callId: 'c',
      tool: 'run_command',
      args: {},
    }))!;
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.leaseExpiresAt).toBeNull();
    expect(await claimRun(db, run.id, 'other')).toBeUndefined();
    expect(await heartbeat(db, run.id, attempt)).toBe(false);
    expect(await cancelRun(db, run.id, DEFAULT_TENANT_ID)).toBe(true);
    expect((await getApproval(db, approval.id, DEFAULT_TENANT_ID))?.status).toBe('expired');
    expect(
      await decideAndResume(db, approval.id, 'allowed', false, DEFAULT_TENANT_ID),
    ).toBeUndefined();
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.status).toBe('cancelled');
  });

  it('refuses finished runs', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    await cancelRun(db, run.id, DEFAULT_TENANT_ID);
    expect(await claimRun(db, run.id, 'w')).toBeUndefined();
  });
});

describe('decideAndResume', () => {
  it('settles the approval and requeues once, preserving the first decision', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    const pending = (await suspendRun(db, run.id, attempt, {
      step: 1,
      callId: 'c',
      tool: 'run_command',
      args: {},
    }))!;
    const result = (await decideAndResume(db, pending.id, 'allowed', true, DEFAULT_TENANT_ID))!;
    expect(result.approval).toMatchObject({ id: pending.id, status: 'allowed', forTurn: true });
    expect(result.approval.decidedAt).toBeInstanceOf(Date);
    expect(result.run).toMatchObject({ id: run.id, attempt, status: 'queued' });
    expect(
      await decideAndResume(db, pending.id, 'denied', false, DEFAULT_TENANT_ID),
    ).toBeUndefined();
    expect(await getApproval(db, pending.id, DEFAULT_TENANT_ID)).toEqual(result.approval);
    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toEqual(result.run);
  });
});

describe('fencing', () => {
  it('ignores writes from a stale attempt', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt: stale } = (await claimRun(db, run.id, 'worker-a', 0))!;
    const { attempt: current } = (await claimRun(db, run.id, 'worker-b'))!;

    expect(await recordProgress(db, run.id, stale, usage)).toBe(false);
    expect(await completeRun(db, run.id, stale, { status: 'succeeded', diff: 'stale' })).toBe(
      false,
    );
    expect(await completeRun(db, run.id, current, { status: 'succeeded', diff: 'real' })).toBe(
      true,
    );

    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toMatchObject({
      status: 'succeeded',
      diff: 'real',
    });
  });

  it('records progress and the outcome for the current attempt', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;

    expect(await recordProgress(db, run.id, attempt, usage)).toBe(true);
    await completeRun(db, run.id, attempt, {
      status: 'failed',
      ...usage,
      steps: 5,
      failureKind: 'max_steps',
    });

    const done = await getRun(db, run.id, DEFAULT_TENANT_ID);
    expect(done).toMatchObject({
      status: 'failed',
      steps: 5,
      inputTokens: 900,
      failureKind: 'max_steps',
    });
    expect(done?.finishedAt).toBeInstanceOf(Date);
  });

  it('cannot complete a run twice', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    expect(await completeRun(db, run.id, attempt, { status: 'succeeded' })).toBe(true);
    expect(await completeRun(db, run.id, attempt, { status: 'error' })).toBe(false);
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.status).toBe('succeeded');
  });
});

describe('cancelRun', () => {
  it('stops a worker from overwriting a cancelled run', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;

    expect(await cancelRun(db, run.id, DEFAULT_TENANT_ID)).toBe(true);
    expect(await completeRun(db, run.id, attempt, { status: 'succeeded' })).toBe(false);
    expect((await getRun(db, run.id, DEFAULT_TENANT_ID))?.status).toBe('cancelled');
  });

  it('does nothing to finished runs', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    await completeRun(db, run.id, attempt, { status: 'succeeded' });
    expect(await cancelRun(db, run.id, DEFAULT_TENANT_ID)).toBe(false);
  });
});
