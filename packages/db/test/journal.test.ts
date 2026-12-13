import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendJournal, readJournal } from '../src/journal.ts';
import { cancelRun, claimRun, createRun } from '../src/runs.ts';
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
  it('appends in order and reads back across attempts', async () => {
    const run = await createRun(db, input);
    const first = (await claimRun(db, run.id, 'a'))!;
    expect(await appendJournal(db, run.id, first, { seq: 0, entry: entry(1) })).toBe(true);
    expect(await appendJournal(db, run.id, first, { seq: 1, entry: entry(1), diff: 'd1' })).toBe(
      true,
    );
    const second = (await claimRun(db, run.id, 'b', 0))!;
    expect(await appendJournal(db, run.id, second, { seq: 2, entry: entry(2) })).toBe(true);

    const rows = await readJournal(db, run.id);
    expect(rows.map((r) => [r.seq, r.attempt, r.diff])).toEqual([
      [0, first, null],
      [1, first, 'd1'],
      [2, second, null],
    ]);
  });

  it('refuses appends from an attempt that lost the run', async () => {
    const run = await createRun(db, input);
    const stale = (await claimRun(db, run.id, 'a'))!;
    await claimRun(db, run.id, 'b', 0);
    expect(await appendJournal(db, run.id, stale, { seq: 0, entry: entry(1) })).toBe(false);
    await cancelRun(db, run.id);
    expect(await readJournal(db, run.id)).toEqual([]);
  });

  it('refuses a second write to the same position', async () => {
    const run = await createRun(db, input);
    const attempt = (await claimRun(db, run.id, 'a'))!;
    await appendJournal(db, run.id, attempt, { seq: 0, entry: entry(1) });
    expect(await appendJournal(db, run.id, attempt, { seq: 0, entry: entry(9) })).toBe(false);
    expect((await readJournal(db, run.id))[0]?.entry).toEqual(entry(1));
  });
});
