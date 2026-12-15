import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '../src/schema.ts';
import { claimNext, notifyRunsReady, RUNS_CHANNEL } from '../src/claim.ts';
import { abandonRun, claimRun, createRun, getRun, resumeRun, suspendRun } from '../src/runs.ts';
import { expireLease, reset, sql, testDb, type TestDb } from '../src/testing.ts';

let db: TestDb;
const input = { repoUrl: 'https://github.com/x/y', task: 'fix it' };

beforeAll(async () => {
  db = await testDb();
});

beforeEach(async () => {
  await reset(db);
});

async function parkRun() {
  const run = await createRun(db, input, DEFAULT_TENANT_ID);
  await claimRun(db, run.id, 'first');
  await suspendRun(db, run.id, 1, { step: 1, callId: 'c1', tool: 'edit', args: {} });
  return run.id;
}

describe('claimNext', () => {
  it('returns undefined for an empty queue', async () => {
    expect(await claimNext(db, 'worker')).toBeUndefined();
  });

  it('claims continuations first, then orders new turns by queued time and id', async () => {
    const first = await createRun(db, input, DEFAULT_TENANT_ID);
    const second = await createRun(db, input, DEFAULT_TENANT_ID);
    const oldest = await createRun(db, input, DEFAULT_TENANT_ID);
    await db.execute(sql`update runs set queued_at = now() - interval '1 hour'`);
    await db.execute(
      sql`update runs set queued_at = now() - interval '2 hours' where id = ${oldest.id}`,
    );
    const resumed = await resumeRun(db, await parkRun(), DEFAULT_TENANT_ID);
    expect(await claimNext(db, 'worker', { policy: 'fifo' })).toEqual({
      run: resumed,
      attempt: 2,
      lostAttempts: 0,
    });
    const expected = [oldest.id, ...[first.id, second.id].sort()];
    for (const id of expected) {
      expect(await claimNext(db, 'worker')).toMatchObject({
        run: { id, status: 'queued', attempt: 0 },
        attempt: 1,
        lostAttempts: 0,
      });
    }
  });

  it('skips waiting runs and running attempts with live leases', async () => {
    await parkRun();
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    expect(await claimNext(db, 'first')).toEqual({ run, attempt: 1, lostAttempts: 0 });
    expect(await claimNext(db, 'second')).toBeUndefined();
  });

  it.each(['expired', 'released'])(
    'takes over a %s lease and preserves startedAt',
    async (lease) => {
      const run = await createRun(db, input, DEFAULT_TENANT_ID);
      await claimRun(db, run.id, 'first');
      if (lease === 'expired') await expireLease(db, run.id);
      else await abandonRun(db, run.id, 1);
      const before = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
      // An expired lease is fenced (released) by the claim before it's taken over.
      expect(await claimNext(db, 'second', { leaseMs: 5000 })).toEqual({
        run: { ...before, leaseExpiresAt: null },
        attempt: 2,
        lostAttempts: 1,
      });
      const after = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
      expect(after).toMatchObject({ workerId: 'second', attempt: 2, startedAt: before.startedAt });
      expect(after.leaseExpiresAt!.getTime() - after.heartbeatAt!.getTime()).toBeCloseTo(5000, -1);
    },
  );
});

it('sends a wake only when the transaction commits', async () => {
  const payloads: string[] = [];
  const unlisten = await db.$client.listen(RUNS_CHANNEL, (payload) => payloads.push(payload));
  try {
    await expect(
      db.transaction(async (tx) => {
        await notifyRunsReady(tx);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(payloads).toEqual([]);
    await db.transaction(async (tx) => {
      await notifyRunsReady(tx);
      expect(payloads).toEqual([]);
    });
    expect(payloads).toEqual(['']);
  } finally {
    await unlisten();
  }
});

it('claims only through the scheduler outside test fixtures', async () => {
  const api = await import('../src/index.ts');
  expect(api).not.toHaveProperty('claimRun');
  expect(await import('../src/testing.ts')).toHaveProperty('claimRun');
});
