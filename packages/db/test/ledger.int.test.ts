import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createDb,
  createTenant,
  MIGRATIONS_DIR,
  reserveBudget,
  setDailyBudget,
  settleCall,
  sweepReservations,
  type Db,
  type LlmCall,
} from '../src/index.ts';

// Real Postgres, many connections and two pools standing in for two gateway replicas.
const ADMIN = process.env.PULLO_TEST_PG_URL ?? 'postgresql://pullo:pullo@localhost:5433/pullo';
const NAME = 'pullo_ledger';
const url = Object.assign(new URL(ADMIN), { pathname: `/${NAME}` }).href;

let replicas: { db: Db; pool: pg.Pool }[];
let pool: pg.Pool;
let t: string;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`drop database if exists ${NAME} with (force)`);
  await admin.query(`create database ${NAME}`);
  await admin.end();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
  await client.end();
  replicas = [createDb(url), createDb(url)];
  for (const r of replicas) r.pool.options.max = 16;
  pool = replicas[0]!.pool;
  t = (await createTenant(replicas[0]!.db, { name: 'budgeted' })).id;
});
beforeEach(async () => {
  await pool.query(`truncate llm_reservations, llm_calls, tenant_usage`);
});
afterAll(async () => {
  for (const r of replicas) await r.pool.end();
});

const dbFor = (i: number) => replicas[i % replicas.length]!.db;

const call = (costMicroUsd: number): LlmCall => ({
  tenantId: t,
  replica: 'r',
  lane: 'l',
  requested: 'p/m',
  served: 'p/m',
  failedOver: false,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMicroUsd,
  priceVersion: 'v',
  queueMs: 0,
  upstreamMs: 0,
  tries: 1,
  status: 'ok',
});

async function totals() {
  const { rows } = await pool.query<{ spent: string; reserved: string; calls: string }>(
    `select coalesce(sum(spent_micro_usd), 0)::text as spent,
       coalesce(sum(reserved_micro_usd), 0)::text as reserved,
       (select coalesce(sum(cost_micro_usd), 0) from llm_calls)::text as calls
     from tenant_usage where tenant_id = $1`,
    [t],
  );
  const r = rows[0]!;
  return { spent: Number(r.spent), reserved: Number(r.reserved), calls: Number(r.calls) };
}

it('admits exactly budget / amount of 64 concurrent reservations across two replicas', async () => {
  await setDailyBudget(dbFor(0), t, 1000);
  const ids = await Promise.all(
    Array.from({ length: 64 }, (_, i) => reserveBudget(dbFor(i), t, 100)),
  );
  expect(ids.filter(Boolean)).toHaveLength(10);
  expect(await totals()).toMatchObject({ spent: 0, reserved: 1000 });
});

it('never overspends under concurrent reserve and settle of mixed amounts', async () => {
  const budget = 50_000;
  await setDailyBudget(dbFor(0), t, budget);
  let peak = 0;
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      const { spent, reserved } = await totals();
      peak = Math.max(peak, spent + reserved);
    }
  })();
  // each call settles at or under its estimate, so spent + reserved is the bound to hold
  const worker = async (w: number) => {
    let admitted = 0;
    for (let i = 0; i < 40; i++) {
      const est = 50 + ((w * 37 + i * 101) % 900);
      const id = await reserveBudget(dbFor(w), t, est);
      if (!id) continue;
      admitted++;
      await settleCall(dbFor(w + 1), id, call(Math.floor(est * ((w + i) % 4) * 0.25)));
    }
    return admitted;
  };
  const admitted = await Promise.all(Array.from({ length: 24 }, (_, w) => worker(w)));
  watching = false;
  await watcher;
  const end = await totals();
  expect(admitted.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(budget);
  expect(end.reserved).toBe(0);
  expect(end.spent).toBe(end.calls);
  expect(end.spent).toBeLessThanOrEqual(budget);
});

it('releases each reservation exactly once when settles race concurrent sweeps', async () => {
  await setDailyBudget(dbFor(0), t, null);
  const past = new Date(Date.now() - 1000);
  const ids = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      reserveBudget(dbFor(i), t, 10 + i, { at: past, ttlMs: 1 }),
    ),
  );
  const swept = Promise.all(Array.from({ length: 6 }, (_, i) => sweepReservations(dbFor(i))));
  const settled = Promise.all(ids.map((id, i) => settleCall(dbFor(i + 1), id, call(5))));
  const [sweeps, settles] = await Promise.all([swept, settled]);
  const bySettle = settles.filter((s) => s.releasedMicroUsd > 0).length;
  const bySweep = sweeps.reduce((a, b) => a + b, 0) + (await sweepReservations(dbFor(0)));
  expect(bySettle + bySweep).toBe(200);
  const end = await totals();
  expect(end.reserved).toBe(0);
  expect(end.spent).toBe(200 * 5);
});

it('never sweeps a live reservation, however many sweeps run', async () => {
  await setDailyBudget(dbFor(0), t, null);
  const past = new Date(Date.now() - 60_000);
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => reserveBudget(dbFor(i), t, 1, { at: past, ttlMs: 1 })),
  );
  const live = await Promise.all(
    Array.from({ length: 50 }, (_, i) => reserveBudget(dbFor(i), t, 2, { ttlMs: 60_000 })),
  );
  await Promise.all(Array.from({ length: 8 }, (_, i) => sweepReservations(dbFor(i))));
  await sweepReservations(dbFor(0));
  const { rows } = await pool.query<{ id: string }>(`select id from llm_reservations`);
  expect(rows.map((r) => r.id).sort()).toEqual([...live].sort());
  expect((await totals()).reserved).toBe(100);
});
