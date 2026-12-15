import { DEFAULT_TENANT_ID, createSession, getRunGlobal, readJournal } from '@pullo/db';
import * as runs from '@pullo/db';
import { claimRun, expireLease, reset, sql, testDb, type TestDb } from '@pullo/db/testing';
import { createMockProvider, LLMError, type LLMProvider, type LLMScope } from '@pullo/llm';
import { memoryTelemetry } from '@pullo/telemetry/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeClaimed } from '../src/execute.ts';
import { runNext } from './run-next.ts';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$client.close();
});

async function chat() {
  const { run } = await createSession(db, { message: 'hi', mode: 'auto' }, DEFAULT_TENANT_ID);
  const llm = createMockProvider([{ content: [{ type: 'text', text: 'hello' }] }]);
  const deps = { db, workerId: 'w', sandboxImage: 'unused', createLLM: () => llm, log: vi.fn() };
  return { run, deps, llm };
}

it.each(['fifo', 'sfq'] as const)(
  'executes a %s claim without fetching or claiming again',
  async (policy) => {
    const { run, deps } = await chat();
    const claimed = (await runs.claimNext(db, deps.workerId, { policy }))!;
    const get = vi.spyOn(runs, 'getRunGlobal');
    expect(await executeClaimed(deps, claimed)).toEqual({
      kind: 'completed',
      status: 'succeeded',
      recorded: true,
    });
    expect(get).not.toHaveBeenCalled();
    expect(await getRunGlobal(db, run.id)).toMatchObject({ attempt: 1, status: 'succeeded' });
  },
);

it('keeps a lease shorter than the default heartbeat alive through a slow step', async () => {
  const { deps, llm } = await chat();
  const leaseMs = 1000;
  const claimed = (await runs.claimNext(db, deps.workerId, { leaseMs }))!;
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementationOnce(async (req) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return complete(req);
  });
  expect(await executeClaimed({ ...deps, leaseMs }, claimed)).toEqual({
    kind: 'completed',
    status: 'succeeded',
    recorded: true,
  });
});

it('does not end the live stream when its completion is refused', async () => {
  const { run, deps } = await chat();
  const claimed = (await runs.claimNext(db, deps.workerId))!;
  const complete = runs.completeRun;
  vi.spyOn(runs, 'completeRun').mockImplementationOnce(async (...args) => {
    await expireLease(db, run.id);
    return complete(...args);
  });
  const live = vi.fn(() => Promise.resolve());
  expect(await executeClaimed({ ...deps, live }, claimed)).toEqual({
    kind: 'completed',
    status: 'succeeded',
    recorded: false,
  });
  expect(live).toHaveBeenCalled();
  expect(live).not.toHaveBeenCalledWith(run.id, expect.objectContaining({ kind: 'end' }));
  expect(await getRunGlobal(db, run.id)).toMatchObject({ status: 'running' });
});

describe('executeClaimed', () => {
  it('fails a run the gateway refused for budget, once, without retrying the call', async () => {
    const { run, deps } = await chat();
    const scopes: LLMScope[] = [];
    let calls = 0;
    const gateway: LLMProvider = {
      provider: 'openai',
      model: 'm',
      retriesInside: true,
      complete: () => {
        calls++;
        return Promise.reject(
          new LLMError({ kind: 'budget_exhausted', provider: 'openai', message: 'out of budget' }),
        );
      },
    };
    const outcome = await runNext(
      {
        ...deps,
        createLLM: (_config, scope) => {
          scopes.push(scope);
          return gateway;
        },
      },
      run.id,
    );
    expect(outcome).toEqual({ kind: 'completed', status: 'error', recorded: true });
    expect(calls).toBe(1);
    expect(scopes[0]).toMatchObject({ tenantId: run.tenantId, runId: run.id, attempt: 1 });
    expect(await getRunGlobal(db, run.id)).toMatchObject({
      status: 'error',
      failureKind: 'budget_exhausted',
    });
  });

  it('releases the lease during an interrupted model call without completing the run', async () => {
    const { run, deps, llm } = await chat();
    const complete = vi.spyOn(runs, 'completeRun');
    const evacuate = new AbortController();
    const telemetry = memoryTelemetry();
    let stopped = false;
    let releasedDuringCall = false;
    vi.spyOn(llm, 'complete').mockImplementationOnce(async ({ signal }) => {
      evacuate.abort();
      stopped = signal?.aborted === true;
      releasedDuringCall = (await getRunGlobal(db, run.id))?.leaseExpiresAt === null;
      throw new Error('interrupted');
    });
    try {
      expect(await runNext({ ...deps, evacuate: evacuate.signal }, run.id)).toEqual({
        kind: 'abandoned',
        cause: 'evacuated',
      });
      expect(stopped).toBe(true);
      expect(releasedDuringCall).toBe(true);
      expect(complete).not.toHaveBeenCalled();
      expect(await getRunGlobal(db, run.id)).toMatchObject({
        status: 'running',
        leaseExpiresAt: null,
        finishedAt: null,
      });
      expect(await telemetry.points('pullo.worker.evacuations')).toMatchObject([{ value: 1 }]);
      expect(await claimRun(db, run.id, 'other')).toEqual({ attempt: 2, lostAttempts: 1 });
    } finally {
      await telemetry.shutdown();
    }
  });

  it('abandons a dropped journal write and replays the committed step on takeover', async () => {
    const { run, deps, llm } = await chat();
    const claimed = (await runs.claimNext(db, deps.workerId))!;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await transaction(fn);
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    });

    expect(await executeClaimed(deps, claimed)).toEqual({ kind: 'abandoned', cause: 'infra' });
    expect(deps.log).toHaveBeenCalledWith(
      expect.stringContaining('infra error, abandoning attempt 1: read ECONNRESET'),
    );
    expect(await getRunGlobal(db, run.id)).toMatchObject({
      status: 'running',
      leaseExpiresAt: null,
      finishedAt: null,
      failureKind: null,
    });
    expect(await readJournal(db, run.id)).toHaveLength(1);
    expect(await runNext({ ...deps, workerId: 'other' }, run.id)).toMatchObject({
      status: 'succeeded',
      recorded: true,
    });
    expect(llm.calls).toHaveLength(1);
    expect(await getRunGlobal(db, run.id)).toMatchObject({
      attempt: 2,
      lostAttempts: 1,
      summary: 'hello',
    });
  });

  it('falls back to lease expiry when the database is still down', async () => {
    const { run, deps } = await chat();
    const claimed = (await runs.claimNext(db, deps.workerId))!;
    const error = new Error('Connection terminated unexpectedly');
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(error);
    const release = vi.spyOn(runs, 'abandonRun').mockRejectedValueOnce(error);
    expect(await executeClaimed(deps, claimed)).toEqual({ kind: 'abandoned', cause: 'infra' });
    expect(release).toHaveBeenCalledWith(db, run.id, 1);
    const abandoned = await getRunGlobal(db, run.id);
    expect(abandoned?.status).toBe('running');
    expect(abandoned?.heartbeatAt).toBeInstanceOf(Date);
    expect(abandoned?.leaseExpiresAt).toBeInstanceOf(Date);
    await db.execute(
      sql`update runs set lease_expires_at = clock_timestamp() where id = ${run.id}`,
    );
    expect(await claimRun(db, run.id, 'other')).toEqual({ attempt: 2, lostAttempts: 1 });
  });

  it('finishes a non-transient journal error as internal', async () => {
    const { run, deps } = await chat();
    const claimed = (await runs.claimNext(db, deps.workerId))!;
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('bad journal entry'));
    expect(await executeClaimed(deps, claimed)).toEqual({
      kind: 'completed',
      status: 'error',
      recorded: true,
    });
    expect(await getRunGlobal(db, run.id)).toMatchObject({ failureKind: 'internal' });
  });

  it.each([5, 6])('checks the cap on claim after %i lost attempts', async (lostAttempts) => {
    const { run, deps, llm } = await chat();
    for (let i = 0; i < lostAttempts; i++) {
      await claimRun(db, run.id, 'lost', 0);
    }
    await runNext(deps, run.id);
    const result = await getRunGlobal(db, run.id);
    if (lostAttempts === 5) {
      expect(result).toMatchObject({ status: 'succeeded', lostAttempts: 0 });
    } else {
      expect(llm.calls).toHaveLength(0);
      expect(result).toMatchObject({
        status: 'error',
        failureKind: 'too_many_attempts',
        lostAttempts: 6,
      });
      expect(result?.failureDetail).toContain('6');
    }
  });
});
