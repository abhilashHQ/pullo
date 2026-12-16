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
  abandonRun,
  completeRun,
  heartbeat,
  MIGRATIONS_DIR,
  suspendRun,
  QuotaExceededError,
  RUNS_CHANNEL,
  type Db,
} from '../src/index.ts';

// Real Postgres, many connections: what PGlite's single connection can't show.
const ADMIN = process.env.VOUCH_TEST_PG_URL ?? 'postgresql://vouch:vouch@localhost:5433/vouch';
const NAME = 'vouch_contention';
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

async function lockWaiters(n: number) {
  for (;;) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rows[0]!.n >= n) return;
    await sleep(20);
  }
}

const liveLeases = async () =>
  (
    await pool.query<{ n: number }>(
      `select count(*)::int as n from runs where status = 'running' and lease_expires_at > now()`,
    )
  ).rows[0]!.n;

// Postgres evaluates an UPDATE's WHERE before it waits for the row, and a lock-only conflict
// doesn't make it look again. Another transaction's share lock holds the heartbeat past expiry.
it('refuses a heartbeat that checked its lease before expiry but got the row after', async () => {
  await pool.query(`update tenants set max_running = 1 where id = $1`, [b]);
  await createRun(db, input, b);
  const first = (await claimNext(db, 'w1', { policy: 'sfq', leaseMs: 1000 }))!;
  await createRun(db, input, b);
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from runs where id = $1 for share', [first.run.id]);
    const beat = heartbeat(db, first.run.id, first.attempt, 30_000);
    await lockWaiters(1);
    await sleep(1200);
    await holder.query('rollback');
    expect(await beat).toBe(false);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  // The expired attempt stays dead: the next claim takes it over instead of running beside it.
  expect(await claimNext(db, 'w2', { policy: 'sfq' })).toMatchObject({
    run: { id: first.run.id },
    attempt: 2,
  });
  expect(await liveLeases()).toBe(1);
});

it.each(['fifo', 'sfq'] as const)(
  'claims for a capped tenant whose live row a journal write holds, without waiting (%s)',
  async (policy) => {
    await pool.query(`update tenants set max_running = 2 where id = $1`, [DEFAULT_TENANT_ID]);
    await createRun(db, input, DEFAULT_TENANT_ID);
    const running = (await claimNext(db, 'w1', { policy }))!;
    const queued = await createRun(db, input, DEFAULT_TENANT_ID);
    await createRun(db, input, b);
    await pool.query(`update tenant_sched set vtime = 100 where tenant_id = $1`, [b]);
    const holder = await pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from runs where id = $1 for update', [running.run.id]);
      const claim = claimNext(db, 'w2', { policy });
      const result = await Promise.race([claim, sleep(3000).then(() => 'stalled' as const)]);
      await holder.query('rollback');
      expect(result).toMatchObject({ run: { id: queued.id } });
      await claim;
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  },
);

it('does not count a capped tenant as eligible while its renewal is in flight', async () => {
  await pool.query(`update tenants set max_running = 1 where id = $1`, [b]);
  await createRun(db, input, b);
  const first = (await claimNext(db, 'w1', { policy: 'sfq', leaseMs: 1000 }))!;
  await createRun(db, input, b);
  await createRun(db, input, DEFAULT_TENANT_ID);
  expect((await claimNext(db, 'w2', { policy: 'sfq' }))?.run.tenantId).toBe(DEFAULT_TENANT_ID);
  const flag = async () =>
    (
      await pool.query<{ eligible: boolean }>(
        `select eligible from tenant_sched where tenant_id = $1`,
        [b],
      )
    ).rows[0]!.eligible;
  expect(await flag()).toBe(false);
  await pool.query(`update tenant_sched set vtime = 100 where tenant_id = $1`, [b]);
  const next = await createRun(db, input, DEFAULT_TENANT_ID);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let renewed!: () => void;
  const holding = new Promise<void>((resolve) => (renewed = resolve));
  const renewal = db.transaction(async (tx) => {
    expect(await heartbeat(tx, first.run.id, first.attempt, 30_000)).toBe(true);
    renewed();
    await gate;
  });
  await holding;
  await sleep(1200);
  try {
    expect((await claimNext(db, 'w3', { policy: 'sfq' }))?.run.id).toBe(next.id);
  } finally {
    release();
    await renewal;
  }
  expect(await flag()).toBe(false);
});

it.each([
  [
    'completes',
    (id: string, attempt: number) => completeRun(db, id, attempt, { status: 'succeeded' }),
  ],
  [
    'suspends',
    (id: string, attempt: number) =>
      suspendRun(db, id, attempt, { step: 1, callId: 'c', tool: 'edit', args: {} }).then(Boolean),
  ],
  [
    'abandons',
    async (id: string, attempt: number) => {
      await abandonRun(db, id, attempt);
      const { rows } = await pool.query<{ lease: Date | null }>(
        `select lease_expires_at as lease from runs where id = $1`,
        [id],
      );
      return rows[0]!.lease === null;
    },
  ],
] as const)(
  'refuses an attempt that %s after its lease ran out while it waited for the row',
  async (_, transition) => {
    await createRun(db, input, b);
    const first = (await claimNext(db, 'w1', { policy: 'sfq', leaseMs: 1000 }))!;
    const holder = await pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from runs where id = $1 for share', [first.run.id]);
      const done = transition(first.run.id, first.attempt);
      await lockWaiters(1);
      await sleep(1200);
      await holder.query('rollback');
      expect(await done).toBe(false);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    const { rows } = await pool.query<{ status: string; charge_open: boolean }>(
      `select status, charge_open from runs where id = $1`,
      [first.run.id],
    );
    expect(rows[0]).toEqual({ status: 'running', charge_open: true });
  },
);

const crash = (id: string) =>
  pool.query(
    `update runs set attempt_started_at = now() - interval '1 hour',
       heartbeat_at = now() - interval '1 hour' + interval '1 second',
       lease_expires_at = now() - interval '50 minutes' where id = $1`,
    [id],
  );

it('settles and clamps an uncapped tenant even while another of its rows is locked', async () => {
  const crashed = await createRun(db, input, DEFAULT_TENANT_ID);
  await claimNext(db, 'w1', { policy: 'sfq' });
  await crash(crashed.id);
  const locked = await createRun(db, input, DEFAULT_TENANT_ID);
  const other = await createRun(db, input, b);
  await pool.query(`update tenant_sched set eligible = false where tenant_id = $1`, [
    DEFAULT_TENANT_ID,
  ]);
  await pool.query(`update tenant_sched set eligible = true, vtime = 95 where tenant_id = $1`, [b]);
  await pool.query(`update sched_floor set vtime = 100`);
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from runs where id = $1 for update', [locked.id]);
    expect((await claimNext(db, 'w2', { policy: 'sfq' }))?.run.id).toBe(other.id);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  const { rows } = await pool.query<{ vtime: number; eligible: boolean }>(
    `select vtime, eligible from tenant_sched where tenant_id = $1`,
    [DEFAULT_TENANT_ID],
  );
  expect(rows[0]).toEqual({ vtime: 100, eligible: true });
});

// A claim that reads a tenant must not hold its live rows: a heartbeat would wait out the rest of
// the claim. The trigger stretches the claim after it has read every tenant.
it('never makes a healthy heartbeat wait for a claim, and gives up a slow claim in time', async () => {
  await pool.query(`update tenants set max_running = 1 where id = $1`, [DEFAULT_TENANT_ID]);
  await createRun(db, input, DEFAULT_TENANT_ID);
  const running = (await claimNext(db, 'w1', { policy: 'sfq' }))!;
  await createRun(db, input, DEFAULT_TENANT_ID);
  await createRun(db, input, b);
  await pool.query(`create function slow_claim() returns trigger language plpgsql as
    $$ begin perform pg_sleep(1.5); return null; end $$`);
  await pool.query(`create trigger slow_claim after update on sched_floor
    for each statement execute function slow_claim()`);
  try {
    const started = Date.now();
    const claim = claimNext(db, 'w2', { policy: 'sfq', leaseMs: 1000 }).then(
      () => 'finished' as const,
      () => 'gave up' as const,
    );
    for (;;) {
      const { rows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity where wait_event = 'PgSleep'`,
      );
      if (rows[0]!.n > 0) break;
      await sleep(5);
    }
    const beat = heartbeat(db, running.run.id, running.attempt);
    const result = await Promise.race([beat, sleep(700).then(() => 'blocked' as const)]);
    expect(result).toBe(true);
    expect(await claim).toBe('gave up');
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    await pool.query(`drop trigger slow_claim on sched_floor`);
    await pool.query(`drop function slow_claim`);
  }
});

it('claims a capped tenant around a queued row that a cancellation holds', async () => {
  await pool.query(`update tenants set max_running = 2 where id = $1`, [b]);
  const locked = await createRun(db, input, b);
  const free = await createRun(db, input, b);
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

const holdCompletion = async (id: string, attempt: number) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let done!: () => void;
  const holding = new Promise<void>((resolve) => (done = resolve));
  const finished = db.transaction(async (tx) => {
    expect(await completeRun(tx, id, attempt, { status: 'succeeded' })).toBe(true);
    done();
    await gate;
  });
  await holding;
  return async () => {
    release();
    await finished;
  };
};

const schedOf = async (tenant: string) =>
  (
    await pool.query<{ vtime: number; eligible: boolean }>(
      `select vtime, eligible from tenant_sched where tenant_id = $1`,
      [tenant],
    )
  ).rows[0]!;

it("keeps claiming a tenant's other work while one of its completions is in flight", async () => {
  await createRun(db, input, DEFAULT_TENANT_ID);
  const running = (await claimNext(db, 'w1', { policy: 'sfq' }))!;
  const queued = await createRun(db, input, DEFAULT_TENANT_ID);
  const release = await holdCompletion(running.run.id, running.attempt);
  try {
    const claim = claimNext(db, 'w2', { policy: 'sfq' });
    const result = await Promise.race([claim, sleep(2000).then(() => 'stalled' as const)]);
    expect(result).toMatchObject({ run: { id: queued.id } });
    await claim;
  } finally {
    await release();
  }
});

it('sees a tenant go idle even while its completion is in flight', async () => {
  await createRun(db, input, DEFAULT_TENANT_ID);
  const running = (await claimNext(db, 'w1', { policy: 'sfq' }))!;
  expect((await schedOf(DEFAULT_TENANT_ID)).eligible).toBe(true);
  const other = await createRun(db, input, b);
  const release = await holdCompletion(running.run.id, running.attempt);
  try {
    const claim = claimNext(db, 'w2', { policy: 'sfq' });
    const result = await Promise.race([claim, sleep(2000).then(() => 'stalled' as const)]);
    expect(result).toMatchObject({ run: { id: other.id } });
    await claim;
  } finally {
    await release();
  }
  expect((await schedOf(DEFAULT_TENANT_ID)).eligible).toBe(false);
});

it('forfeits pre-clamp credit from an attempt that was busy when its tenant re-entered', async () => {
  const crashed = await createRun(db, input, DEFAULT_TENANT_ID);
  await claimNext(db, 'w1', { policy: 'sfq' });
  await crash(crashed.id);
  await createRun(db, input, DEFAULT_TENANT_ID);
  await createRun(db, input, b);
  await pool.query(`update tenant_sched set eligible = false where tenant_id = $1`, [
    DEFAULT_TENANT_ID,
  ]);
  await pool.query(`update tenant_sched set eligible = true, vtime = 95 where tenant_id = $1`, [b]);
  await pool.query(`update sched_floor set vtime = 100`);
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from runs where id = $1 for update', [crashed.id]);
    expect((await claimNext(db, 'w2', { policy: 'sfq' }))?.run.tenantId).toBe(b);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  expect((await schedOf(DEFAULT_TENANT_ID)).vtime).toBe(100);
  expect((await claimNext(db, 'w3', { policy: 'sfq' }))?.run.tenantId).toBe(DEFAULT_TENANT_ID);
  expect((await schedOf(DEFAULT_TENANT_ID)).vtime).toBe(115);
});
