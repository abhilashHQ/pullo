import { setTimeout as sleep } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  claimNext,
  createDb,
  createRun,
  createTenant,
  DEFAULT_TENANT_ID,
  heartbeat,
  MIGRATIONS_DIR,
  QuotaExceededError,
  RUNS_CHANNEL,
  type Db,
} from '../src/index.ts';

// Real Postgres, many connections: what PGlite's single connection can't show.
const ADMIN = process.env.PULLO_TEST_PG_URL ?? 'postgresql://pullo:pullo@localhost:5433/pullo';
const NAME = 'pullo_contention';
const url = Object.assign(new URL(ADMIN), { pathname: `/${NAME}` }).href;

let db: Db;
let pool: pg.Pool;
let b: string;
const input = { repoUrl: 'https://github.com/a/b', task: 'fix' };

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
  ({ db, pool } = createDb(url));
  pool.options.max = 20;
  b = (await createTenant(db, { name: 'b' })).id;
});
beforeEach(async () => {
  await pool.query(`truncate runs, attempt_service cascade;
    update tenants set max_running = null, max_queued = null;
    update tenant_sched set vtime = 0, service_seconds = 0, eligible = false;
    update sched_floor set vtime = 0`);
});
afterAll(async () => {
  await pool.end();
});

const claimAll = (n: number, policy: 'fifo' | 'sfq') =>
  Promise.all(Array.from({ length: n }, (_, i) => claimNext(db, `w${i}`, { policy })));

it.each(['fifo', 'sfq'] as const)(
  'never hands one run to two of 16 concurrent claimers (%s)',
  async (policy) => {
    for (let i = 0; i < 10; i++) await createRun(db, input, i % 2 ? b : DEFAULT_TENANT_ID);
    const claims = (await claimAll(16, policy)).filter((c) => c !== undefined);
    const ids = claims.map((c) => c.run.id);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from runs where status = 'running' and attempt = 1`,
    );
    expect(rows[0]!.n).toBe(10);
  },
);

it('holds max_running under concurrent claims', async () => {
  await pool.query(`update tenants set max_running = 2 where id = $1`, [b]);
  for (let i = 0; i < 8; i++) await createRun(db, input, b);
  const claims = (await claimAll(8, 'sfq')).filter((c) => c !== undefined);
  expect(claims).toHaveLength(2);
});

it('admits exactly max_queued of 12 concurrent creates', async () => {
  await pool.query(`update tenants set max_queued = 5 where id = $1`, [b]);
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () => createRun(db, input, b)),
  );
  const ok = results.filter((r) => r.status === 'fulfilled');
  const refused = results.filter(
    (r) => r.status === 'rejected' && r.reason instanceof QuotaExceededError,
  );
  expect(ok).toHaveLength(5);
  expect(refused).toHaveLength(7);
});

it('wakes a listener once the creating transaction commits', async () => {
  const listener = new pg.Client({ connectionString: url });
  await listener.connect();
  await listener.query(`listen ${RUNS_CHANNEL}`);
  const woke = new Promise<void>((resolve) => listener.once('notification', () => resolve()));
  await createRun(db, input, DEFAULT_TENANT_ID);
  await expect(woke).resolves.toBeUndefined();
  await listener.end();
});

it('moves on to the next tenant when the lowest-vtime one has only locked rows', async () => {
  const locked = await createRun(db, input, DEFAULT_TENANT_ID);
  const free = await createRun(db, input, b);
  await pool.query(`update tenant_sched set vtime = 100 where tenant_id = $1`, [b]);
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from runs where id = $1 for update', [locked.id]);
    expect((await claimNext(db, 'w', { policy: 'sfq' }))?.run.id).toBe(free.id);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
});

it.each(['fifo', 'sfq'] as const)(
  'counts a lease renewed while the claim is deciding against max_running (%s)',
  async (policy) => {
    await pool.query(`update tenants set max_running = 1 where id = $1`, [b]);
    await createRun(db, input, b);
    const first = (await claimNext(db, 'w1', { policy, leaseMs: 1000 }))!;
    await createRun(db, input, b);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let renewed!: () => void;
    const holding = new Promise<void>((resolve) => (renewed = resolve));
    // The heartbeat renews while the lease is live but commits only after the old lease ran out.
    const renewal = db.transaction(async (tx) => {
      expect(await heartbeat(tx, first.run.id, first.attempt)).toBe(true);
      renewed();
      await gate;
    });
    await holding;
    await sleep(1200);
    const claim = claimNext(db, 'w2', { policy });
    await sleep(300);
    release();
    await renewal;
    expect(await claim).toBeUndefined();
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from runs where status = 'running' and lease_expires_at > now()`,
    );
    expect(rows[0]!.n).toBe(1);
  },
);
