import { createTenant, DEFAULT_TENANT_ID } from '@pullo/db';
import { testDb } from '@pullo/db/testing';
import { expect, it } from 'vitest';
import { demandSql, type Demand } from '../src/demand.ts';

it('measures arrivals, settled service per turn and live work by tenant and worker', async ({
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
    tenants: [],
  });
  const capped = (await createTenant(db, { name: 'capped', maxRunning: 2 })).id;
  const d = DEFAULT_TENANT_ID;
  await db.$client.exec(`
    insert into runs (id, tenant_id, task, status, created_at, started_at, finished_at)
    select ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, '${d}', 'done',
           'succeeded', now() - interval '1 hour', now() - interval '2 hours',
           now() - n * interval '1 second'
    from generate_series(1, 51) as n;
    insert into attempt_service (run_id, attempt, tenant_id, seconds)
    select id, 1, '${d}', 10 from runs where status = 'succeeded';
    insert into attempt_service (run_id, attempt, tenant_id, seconds)
    select id, 2, '${d}', 5 from runs where status = 'succeeded'
      and id <= '00000000-0000-0000-0001-000000000010';
    insert into runs (tenant_id, task, status, worker_id, lease_expires_at) values
      ('${d}', 'queued', 'queued', null, null),
      ('${d}', 'one', 'running', 'a', now() + interval '1 minute'),
      ('${d}', 'two', 'running', 'a', now() + interval '1 minute'),
      ('${d}', 'dead host', 'running', 'b', now() - interval '1 minute'),
      ('${d}', 'paused', 'waiting', 'a', null),
      ('${capped}', 'c1', 'running', 'b', now() + interval '1 minute'),
      ('${capped}', 'c2', 'queued', null, null),
      ('${capped}', 'c3', 'queued', null, null);
  `);
  const result = await demand();
  expect(result.lastArrivalAt).toBeGreaterThan(Date.now() - 60_000);
  expect(result).toMatchObject({
    arrivalRatePerS: 8 / 300,
    serviceTimeS: 10,
    queued: 4,
    running: 3,
    busy: { a: 2, b: 1 },
  });
  expect(result.tenants).toHaveLength(2);
  expect(result.tenants).toEqual(
    expect.arrayContaining([
      { arrivalRatePerS: 5 / 300, eligible: 2, occupied: 2, maxRunning: null },
      { arrivalRatePerS: 3 / 300, eligible: 2, occupied: 1, maxRunning: 2 },
    ]),
  );
});
