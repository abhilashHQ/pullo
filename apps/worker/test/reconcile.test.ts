import { claimRun, completeRun, createRun, getApproval, getRun, suspendRun } from '@pullo/db';
import { reset, sql, testDb, type TestDb } from '@pullo/db/testing';
import { runJobId } from '@pullo/queue';
import { memoryTelemetry } from '@pullo/telemetry/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reconcileRuns, type JobLookup } from '../src/reconcile.ts';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
});

const run = () => createRun(db, { repoUrl: 'https://x/y', task: 't' });
const age = (id: string, column: 'heartbeat_at', secs: number) =>
  db.execute(
    sql`update runs set ${sql.raw(column)} = now() - make_interval(secs => ${secs}) where id = ${id}`,
  );

function queue(states: Record<string, string>) {
  const removed: string[] = [];
  const lookup: JobLookup = {
    getJob: (id) =>
      Promise.resolve(
        states[id]
          ? {
              getState: () => Promise.resolve(states[id]!),
              remove: () => {
                removed.push(id);
                return Promise.resolve();
              },
            }
          : undefined,
      ),
  };
  return { lookup, removed };
}

const collect = () => {
  const enqueued: [string, number][] = [];
  return {
    enqueued,
    enqueue: (id: string, attempt: number) => {
      enqueued.push([id, attempt]);
      return Promise.resolve();
    },
  };
};

describe('reconcileRuns', () => {
  it('requeues queued runs whose job is gone or finished, and leaves live ones', async () => {
    const lost = await run();
    const inLine = await run();
    const finished = await run();
    const { lookup, removed } = queue({
      [runJobId(inLine.id, 0)]: 'waiting',
      [runJobId(finished.id, 0)]: 'completed',
    });
    const { enqueued, enqueue } = collect();
    const out = await reconcileRuns(db, lookup, enqueue);
    expect(new Set(out.requeued)).toEqual(new Set([lost.id, finished.id]));
    expect(enqueued).toContainEqual([lost.id, 0]);
    expect(removed).toEqual([runJobId(finished.id, 0)]);
  });

  it('takes over a running run only once its lease ran out', async () => {
    const healthy = await run();
    await claimRun(db, healthy.id, 'alive');
    const dead = await run();
    await claimRun(db, dead.id, 'dead');
    await age(dead.id, 'heartbeat_at', 60);
    const done = await run();
    const { attempt } = (await claimRun(db, done.id, 'w'))!;
    await completeRun(db, done.id, attempt, { status: 'succeeded' });

    const { enqueued, enqueue } = collect();
    const out = await reconcileRuns(db, queue({}).lookup, enqueue, { leaseMs: 30_000 });
    expect(out.takenOver).toEqual([dead.id]);
    expect(enqueued).toEqual([[dead.id, 1]]);
    expect(await claimRun(db, dead.id, 'rescuer', 30_000)).toEqual({ attempt: 2, lostAttempts: 1 });
  });

  it('records approval wait and resumes the run on expiry', async ({ onTestFinished }) => {
    const otel = memoryTelemetry();
    onTestFinished(() => otel.shutdown());
    const parked = await run();
    const { attempt } = (await claimRun(db, parked.id, 'w'))!;
    const approval = (await suspendRun(db, parked.id, attempt, {
      step: 1,
      callId: 'c',
      tool: 'run_command',
      args: {},
    }))!;
    await db.execute(
      sql`update approvals set created_at = now() - interval '11 minutes' where id = ${approval.id}`,
    );

    const { enqueued, enqueue } = collect();
    const out = await reconcileRuns(db, queue({}).lookup, enqueue);
    expect(out.expired).toEqual([parked.id]);
    const expired = (await getApproval(db, approval.id))!;
    expect(expired.status).toBe('expired');
    const seconds = (expired.decidedAt!.getTime() - expired.createdAt.getTime()) / 1000;
    expect(await otel.points('pullo.approval.wait')).toMatchObject([
      { attributes: { decision: 'expired' }, value: { count: 1, sum: seconds } },
    ]);
    expect((await getRun(db, parked.id))?.status).toBe('queued');
    expect(enqueued).toContainEqual([parked.id, attempt]);
  });

  it('leaves a waiting run alone while its approval is fresh', async () => {
    const parked = await run();
    const { attempt } = (await claimRun(db, parked.id, 'w'))!;
    await suspendRun(db, parked.id, attempt, { step: 1, callId: 'c', tool: 't', args: {} });
    const out = await reconcileRuns(db, queue({}).lookup, collect().enqueue);
    expect(out).toEqual({ requeued: [], takenOver: [], expired: [] });
  });
});
