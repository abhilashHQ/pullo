import { testDb } from '@pullo/db/testing';
import { expect, it } from 'vitest';
import { demandSql, type Demand } from '../src/demand.ts';

it('measures arrivals, the last 50 service times and active work by worker', async ({
  onTestFinished,
}) => {
  const db = await testDb();
  onTestFinished(() => db.$client.close());
  const demand = async () => (await db.$client.query<Demand>(demandSql)).rows[0]!;
  expect(await demand()).toEqual({
    arrivalRatePerS: 0,
    serviceTimeS: 15,
    lastArrivalAt: null,
    queued: 0,
    running: 0,
    busy: {},
  });
  await db.$client.exec(`
    insert into runs (task, status, created_at, started_at, finished_at)
    select 'done', 'succeeded', now() - interval '1 hour',
           now() - n * interval '2 seconds', now() - n * interval '1 second'
    from generate_series(1, 51) as n;
    insert into runs (task, status, worker_id) values
      ('queued', 'queued', null), ('one', 'running', 'a'), ('two', 'running', 'a'),
      ('three', 'running', 'b'), ('paused', 'waiting', 'a');
  `);
  const result = await demand();
  expect(result.lastArrivalAt).toBeGreaterThan(Date.now() - 60_000);
  expect(result).toMatchObject({
    arrivalRatePerS: 5 / 300,
    serviceTimeS: 25.5,
    queued: 1,
    running: 3,
    busy: { a: 2, b: 1 },
  });
});
