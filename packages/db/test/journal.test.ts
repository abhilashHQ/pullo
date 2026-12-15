import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '../src/schema.ts';
import { appendJournal, readJournal } from '../src/journal.ts';
import { abandonRun, cancelRun, claimRun, createRun, getRun } from '../src/runs.ts';
import { reset, testDb, type TestDb } from '../src/testing.ts';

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

const input = { repoUrl: 'https://github.com/x/y', task: 't' };
const entry = (n: number) => ({ kind: 'llm', step: n });

describe('journal', () => {
  it.each(['abandoned', 'expired'])('leaves an %s lease untouched', async (state) => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'a', state === 'expired' ? 0 : 30_000))!;
    if (state === 'abandoned') await abandonRun(db, run.id, attempt);
    const before = await getRun(db, run.id, DEFAULT_TENANT_ID);
    expect(await appendJournal(db, run.id, attempt, { seq: 0, entry: entry(1) })).toBe(false);
    expect(await getRun(db, run.id, DEFAULT_TENANT_ID)).toEqual(before);
    expect(await readJournal(db, run.id)).toEqual([]);
  });

  it('appends in order and reads back across attempts', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt: first } = (await claimRun(db, run.id, 'a'))!;
    expect(await appendJournal(db, run.id, first, { seq: 0, entry: entry(1) }, 5000)).toBe(true);
    const renewed = (await getRun(db, run.id, DEFAULT_TENANT_ID))!;
    const duration = renewed.leaseExpiresAt!.getTime() - renewed.heartbeatAt!.getTime();
    expect(duration).toBeCloseTo(5000, -1);
    expect(await appendJournal(db, run.id, first, { seq: 1, entry: entry(1), diff: 'd1' }, 0)).toBe(
      true,
    );
    const { attempt: second } = (await claimRun(db, run.id, 'b'))!;
    expect(await appendJournal(db, run.id, second, { seq: 2, entry: entry(2) })).toBe(true);

    const rows = await readJournal(db, run.id);
    expect(rows.map((r) => [r.seq, r.attempt, r.diff])).toEqual([
      [0, first, null],
      [1, first, 'd1'],
      [2, second, null],
    ]);
  });

  it('clears the lost-attempt count when a takeover makes progress', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    await claimRun(db, run.id, 'a', 0);
    await claimRun(db, run.id, 'b', 0);
    const third = (await claimRun(db, run.id, 'c'))!;
    expect(third.lostAttempts).toBe(2);
    expect(await appendJournal(db, run.id, third.attempt, { seq: 0, entry: entry(1) }, 0)).toBe(
      true,
    );
    expect((await claimRun(db, run.id, 'd'))!.lostAttempts).toBe(1);
  });

  it('refuses appends from an attempt that lost the run', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt: stale } = (await claimRun(db, run.id, 'a', 0))!;
    await claimRun(db, run.id, 'b');
    expect(await appendJournal(db, run.id, stale, { seq: 0, entry: entry(1) })).toBe(false);
    await cancelRun(db, run.id, DEFAULT_TENANT_ID);
    expect(await readJournal(db, run.id)).toEqual([]);
  });

  it('refuses a second write to the same position', async () => {
    const run = await createRun(db, input, DEFAULT_TENANT_ID);
    const { attempt } = (await claimRun(db, run.id, 'a'))!;
    await appendJournal(db, run.id, attempt, { seq: 0, entry: entry(1) });
    expect(await appendJournal(db, run.id, attempt, { seq: 0, entry: entry(9) })).toBe(false);
    expect((await readJournal(db, run.id))[0]?.entry).toEqual(entry(1));
  });
});
