import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  abandonRun,
  addTurn,
  cancelRun,
  claimNext,
  completeRun,
  createRun,
  createSession,
  createTenant,
  decideAndResumeForTenant,
  DEFAULT_TENANT_ID,
  getRunGlobal,
  heartbeat,
  recordProgress,
  QuotaExceededError,
  RUNS_CHANNEL,
  suspendRun,
  tenantServiceGlobal,
} from '../src/index.ts';
import { applySettlements, expireLease, reset, sql, testDb, type TestDb } from '../src/testing.ts';

let db: TestDb;
const a = DEFAULT_TENANT_ID;
let b: string;
let c: string;
const input = { repoUrl: 'https://github.com/a/b', task: 'fix' };
const call = { step: 1, callId: 'edit', tool: 'edit', args: {} };
const next = (policy: 'fifo' | 'sfq' = 'sfq') => claimNext(db, 'worker', { policy });
const create = (tenant: string) => createRun(db, input, tenant);
async function backlog(tenant: string, count: number) {
  for (let i = 0; i < count; i++) await create(tenant);
}
async function serve() {
  const { run, attempt } = (await next())!;
  await db.execute(
    sql`update runs set attempt_started_at=clock_timestamp()-interval '10 seconds' where id=${run.id}`,
  );
  expect(await completeRun(db, run.id, attempt, { status: 'succeeded' })).toBe(true);
  await applySettlements(db);
  return run.tenantId;
}
async function sched(tenant: string) {
  return (await db.query.tenantSched.findMany()).find((t) => t.tenantId === tenant)!;
}
async function floor() {
  return (await db.query.schedFloor.findFirst())!.vtime;
}

beforeAll(async () => {
  db = await testDb();
  b = (await createTenant(db, { name: 'b' })).id;
  c = (await createTenant(db, { name: 'c' })).id;
});
beforeEach(async () => {
  await reset(db);
  await db.execute(sql`update tenants set weight=1,max_running=null,max_queued=null`);
  await db.execute(sql`update tenant_sched set vtime=0,service_seconds=0,eligible=false`);
  await db.execute(sql`update sched_floor set vtime=0`);
});
afterAll(async () => {
  await db.$client.close();
});

it('gives a trickle the second free slot even with just one slot', async () => {
  await backlog(a, 10);
  await create(b);
  expect([await serve(), await serve()]).toEqual([a, b]);
});

it('gives equal-length work a 3:1 share over 40 successive single-slot turns', async () => {
  await db.execute(sql`update tenants set weight=3 where id=${a}`);
  await backlog(a, 40);
  await backlog(b, 40);
  let wins = 0;
  for (let i = 0; i < 40; i++) if ((await serve()) === a) wins++;
  expect(Math.abs(wins - 30)).toBeLessThanOrEqual(2);
  expect((await sched(a)).serviceSeconds).toBeGreaterThanOrEqual(wins * 10);
});

it.each(['sfq', 'fifo'] as const)(
  'enforces the running cap under %s and frees it on release',
  async (policy) => {
    await db.execute(sql`update tenants set max_running=1 where id=${a}`);
    await backlog(a, 2);
    await create(b);
    const first = (await next(policy))!;
    expect(first.run.tenantId).toBe(a);
    expect((await next(policy))?.run.tenantId).toBe(b);
    expect(await next(policy)).toBeUndefined();
    await abandonRun(db, first.run.id, first.attempt);
    expect(await next(policy)).toMatchObject({
      run: { id: first.run.id },
      attempt: 2,
      lostAttempts: 1,
    });
  },
);

it.each(['idle', 'capped', 'waiting'])(
  'advances the floor past an %s tenant and clamps its return',
  async (state) => {
    let approvalId: string | undefined;
    if (state !== 'idle') {
      await create(b);
      const first = (await next())!;
      if (state === 'waiting')
        approvalId = (await suspendRun(db, first.run.id, first.attempt, call))!.id;
      else {
        await db.execute(sql`update tenants set max_running=1 where id=${b}`);
        await backlog(b, 10);
      }
    }
    await backlog(a, 15);
    for (let i = 0; i < 7; i++) expect(await serve()).toBe(a);
    const before = await floor();
    expect(before).toBeGreaterThan(55);
    if (approvalId) await decideAndResumeForTenant(db, approvalId, 'allowed', false, b);
    if (state === 'capped') await db.execute(sql`update tenants set max_running=2 where id=${b}`);
    else await backlog(b, 10);
    const serviceBefore = (await sched(b)).serviceSeconds;
    expect(await serve()).toBe(b);
    const after = await sched(b);
    expect(after.vtime).toBeCloseTo(before + (after.serviceSeconds - serviceBefore), 8);
    expect(await floor()).toBeGreaterThanOrEqual(before);
    expect([await serve(), await serve()]).toContain(a);
  },
);

it('keeps settlement credit below the floor while a tenant stays backlogged', async () => {
  await backlog(a, 6);
  await backlog(b, 6);
  const claims = [];
  for (let i = 0; i < 4; i++) claims.push((await next())!);
  expect(claims.map((c) => c.run.tenantId)).toEqual([a, b, a, b]);
  expect(await floor()).toBe(15);
  for (const { run, attempt } of claims.filter((c) => c.run.tenantId === b)) {
    await db.execute(
      sql`update runs set attempt_started_at=clock_timestamp()-interval '1 second' where id=${run.id}`,
    );
    await completeRun(db, run.id, attempt, { status: 'succeeded' });
  }
  await applySettlements(db);
  expect((await sched(b)).vtime).toBeCloseTo(2, 1);
  expect((await next())?.run.tenantId).toBe(b);
  expect((await sched(b)).vtime).toBeCloseTo(17, 1);
  expect((await next())?.run.tenantId).toBe(b);
});

it('sees a tenant go idle on an empty claim, so it is clamped when it comes back', async () => {
  await backlog(a, 2);
  await backlog(b, 2);
  const claims = [];
  for (let i = 0; i < 4; i++) claims.push((await next())!);
  expect(claims.map((x) => x.run.tenantId)).toEqual([a, b, a, b]);
  expect(await floor()).toBe(15);
  for (const { run, attempt } of claims.filter((x) => x.run.tenantId === b)) {
    await db.execute(
      sql`update runs set attempt_started_at=clock_timestamp()-interval '1 second' where id=${run.id}`,
    );
    await completeRun(db, run.id, attempt, { status: 'succeeded' });
  }
  await applySettlements(db);
  expect((await sched(b)).vtime).toBeCloseTo(2, 1);
  expect(await next()).toBeUndefined();
  expect((await sched(b)).eligible).toBe(false);
  await create(c);
  await create(b);
  expect((await next())?.run.tenantId).toBe(c);
  expect((await sched(b)).vtime).toBe(15);
});

it('settles a crashed attempt before clamping its tenant back to the floor', async () => {
  const run = await create(a);
  await next();
  await db.execute(sql`update runs set attempt_started_at=now()-interval '1 hour',
    heartbeat_at=now()-interval '1 hour'+interval '1 second',lease_expires_at=now()-interval '50 minutes'`);
  await db.execute(sql`update tenant_sched set eligible=false where tenant_id=${a}`);
  await db.execute(sql`update tenant_sched set eligible=true,vtime=110 where tenant_id=${b}`);
  await db.execute(sql`update sched_floor set vtime=100`);
  await create(b);
  expect(await next()).toMatchObject({ run: { id: run.id }, attempt: 2 });
  expect((await sched(a)).vtime).toBe(115);
});

// The database clock can step back, so an attempt a claim has settled must be fenced by something
// other than the clock: its lease is released, which no renewal can pass.
it('fences an expired attempt the claim settles but does not take over', async () => {
  await db.execute(sql`update tenants set max_running=1 where id=${a}`);
  const run = await create(a);
  const { attempt } = (await next())!;
  await expireLease(db, run.id);
  await db.execute(sql`update tenant_sched set vtime=1000 where tenant_id=${a}`);
  await create(b);
  expect((await next())?.run.tenantId).toBe(b);
  expect(await getRunGlobal(db, run.id)).toMatchObject({
    status: 'running',
    attempt,
    chargeOpen: false,
    leaseExpiresAt: null,
  });
});

it('refuses progress from an attempt the claim fenced', async () => {
  await db.execute(sql`update tenants set max_running=1 where id=${a}`);
  const run = await create(a);
  const { attempt } = (await next())!;
  await expireLease(db, run.id);
  await db.execute(sql`update tenant_sched set vtime=1000 where tenant_id=${a}`);
  await create(b);
  expect((await next())?.run.tenantId).toBe(b);
  expect(
    await recordProgress(db, run.id, attempt, {
      steps: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
    }),
  ).toBe(false);
});

// A refund for an attempt charged before the tenant last re-entered would hand it credit from
// before the clamp. It's applied, but not below the floor.
it('forfeits credit from before a re-entry when the refund lands after it', async () => {
  const old = await create(a);
  const { attempt } = (await next())!;
  expect(await next()).toBeUndefined();
  expect((await sched(a)).eligible).toBe(false);
  await db.execute(sql`update sched_floor set vtime=100`);
  await db.execute(sql`update tenant_sched set eligible=true,vtime=95 where tenant_id=${b}`);
  await create(b);
  await create(a);
  expect((await next())?.run.tenantId).toBe(b);
  expect((await sched(a)).vtime).toBe(100);
  await db.execute(
    sql`update runs set attempt_started_at=clock_timestamp()-interval '1 second' where id=${old.id}`,
  );
  expect(await completeRun(db, old.id, attempt, { status: 'succeeded' })).toBe(true);
  expect((await next())?.run.tenantId).toBe(a);
  expect((await sched(a)).vtime).toBe(115);
});

it('keeps every tenant list in one parameter, so a large fleet stays under the protocol limit', async () => {
  await db.execute(
    sql`insert into tenants(name) select 'bulk-' || i from generate_series(1, 33000) i`,
  );
  await db.execute(
    sql`insert into tenant_sched(tenant_id) select id from tenants where name like 'bulk-%'`,
  );
  await db.execute(sql`insert into runs(tenant_id, task, queued_at)
    select id, 'bulk', clock_timestamp() from tenants where name like 'bulk-%'`);
  try {
    expect(await next()).toBeDefined();
  } finally {
    await db.execute(sql`truncate runs cascade`);
    await db.execute(sql`delete from tenant_sched where tenant_id in
      (select id from tenants where name like 'bulk-%')`);
    await db.execute(sql`delete from tenants where name like 'bulk-%'`);
  }
}, 120_000);

it('rolls the claim back, settlement included, if the ownership update takes no row', async () => {
  const run = await create(a);
  await next();
  await expireLease(db, run.id);
  await db.execute(sql`create function refuse() returns trigger language plpgsql as
    $$ begin if new.worker_id = 'refused' then return null; end if; return new; end $$`);
  await db.execute(
    sql`create trigger refuse before update on runs for each row execute function refuse()`,
  );
  try {
    await expect(claimNext(db, 'refused', { policy: 'sfq' })).rejects.toThrow();
    expect(await getRunGlobal(db, run.id)).toMatchObject({ chargeOpen: true, attempt: 1 });
    expect(await db.query.attemptService.findMany()).toEqual([]);
  } finally {
    await db.execute(sql`drop trigger refuse on runs`);
    await db.execute(sql`drop function refuse`);
  }
});

it('starts the lease only after the bookkeeping that can wait on other tenants', async () => {
  await create(a);
  await db.execute(sql`create function slow() returns trigger language plpgsql as
    $$ begin perform pg_sleep(0.6); return null; end $$`);
  await db.execute(
    sql`create trigger slow after update on tenant_sched for each statement execute function slow()`,
  );
  try {
    const { run, attempt } = (await claimNext(db, 'worker', { policy: 'sfq', leaseMs: 1000 }))!;
    const claimed = (await getRunGlobal(db, run.id))!;
    expect(claimed.heartbeatAt).toEqual(claimed.attemptStartedAt);
    expect(claimed.leaseExpiresAt!.getTime() - claimed.attemptStartedAt!.getTime()).toBe(1000);
    expect(await heartbeat(db, run.id, attempt, 1000)).toBe(true);
  } finally {
    await db.execute(sql`drop trigger slow on tenant_sched`);
    await db.execute(sql`drop function slow`);
  }
});

it('corrects the reservation using the weight at claim and records actual service separately', async () => {
  await db.execute(sql`update tenants set weight=2 where id=${a}`);
  const run = await create(a);
  await next();
  expect(await getRunGlobal(db, run.id)).toMatchObject({
    chargeOpen: true,
    estimatedSeconds: 15,
    weightAtClaim: 2,
  });
  expect((await sched(a)).vtime).toBe(7.5);
  await db.execute(sql`update tenants set weight=4 where id=${a}`);
  await db.execute(sql`update runs set attempt_started_at=clock_timestamp()-interval '50 seconds'`);
  expect(await completeRun(db, run.id, 1, { status: 'succeeded' })).toBe(true);
  expect(await completeRun(db, run.id, 1, { status: 'error' })).toBe(false);
  await applySettlements(db);
  expect((await sched(a)).vtime).toBeCloseTo(25, 0);
  const totals = await tenantServiceGlobal(db);
  expect(totals.find((t) => t.tenant === a)?.seconds).toBeCloseTo(50, 0);
  expect(await db.query.attemptService.findMany()).toHaveLength(1);
});

it('closes once per suspend, evacuation, and running cancellation', async () => {
  const run = await create(a);
  await next();
  const approval = (await suspendRun(db, run.id, 1, call))!;
  await decideAndResumeForTenant(db, approval.id, 'allowed', false, a);
  expect(await next()).toMatchObject({ attempt: 2, lostAttempts: 0 });
  await abandonRun(db, run.id, 2);
  await abandonRun(db, run.id, 2);
  expect(await completeRun(db, run.id, 2, { status: 'error' })).toBe(false);
  expect(await next()).toMatchObject({ attempt: 3, lostAttempts: 1 });
  expect(await cancelRun(db, run.id, a)).toBe(true);
  expect(await cancelRun(db, run.id, a)).toBe(false);
  expect(await completeRun(db, run.id, 3, { status: 'error' })).toBe(false);
  await applySettlements(db);
  const records = await db.query.attemptService.findMany();
  expect(records.map((r) => r.attempt).sort()).toEqual([1, 2, 3]);
  expect((await sched(a)).serviceSeconds).toBeCloseTo(records.reduce((s, r) => s + r.seconds, 0));
  expect((await getRunGlobal(db, run.id))?.chargeOpen).toBe(false);
});

it('settles a crash only up to the last heartbeat and fences the old worker', async () => {
  const run = await create(a);
  await next();
  await db.execute(sql`update runs set attempt_started_at=now()-interval '1 hour',
    heartbeat_at=now()-interval '1 hour'+interval '8 seconds',lease_expires_at=now()-interval '50 minutes'`);
  expect(await completeRun(db, run.id, 1, { status: 'error' })).toBe(false);
  expect(await next()).toMatchObject({ attempt: 2, lostAttempts: 1 });
  expect(await completeRun(db, run.id, 1, { status: 'succeeded' })).toBe(false);
  expect(await db.query.attemptService.findMany()).toMatchObject([{ attempt: 1, seconds: 8 }]);
  expect(await sched(a)).toMatchObject({ serviceSeconds: 8, vtime: 23 });
  expect(await getRunGlobal(db, run.id)).toMatchObject({ chargeOpen: true, attempt: 2 });
});

it('caps a crashed attempt at lease expiry even when cancellation wins the takeover race', async () => {
  const run = await create(a);
  await next();
  await db.execute(sql`update runs set attempt_started_at=now()-interval '1 hour',
    heartbeat_at=now()-interval '1 minute', lease_expires_at=now()-interval '1 hour'+interval '12 seconds'`);
  expect(await cancelRun(db, run.id, a)).toBe(true);
  expect(await next()).toBeUndefined();
  expect(await sched(a)).toMatchObject({ serviceSeconds: 12, vtime: 12 });
});

it('records FIFO service even when another tenant has a lower vtime', async () => {
  await db.execute(sql`update tenant_sched set vtime=100 where tenant_id=${a}`);
  const run = await create(a);
  await create(b);
  expect((await next('fifo'))?.run.id).toBe(run.id);
  await db.execute(
    sql`update runs set attempt_started_at=clock_timestamp()-interval '5 seconds' where id=${run.id}`,
  );
  await completeRun(db, run.id, 1, { status: 'succeeded' });
  await applySettlements(db);
  expect((await sched(a)).serviceSeconds).toBeCloseTo(5, 0);
  expect(await db.query.attemptService.findMany()).toHaveLength(1);
});

it('settles a FIFO attempt against the estimate it was charged, leaving vtime at actual/weight', async () => {
  await db.execute(sql`update tenants set weight=2 where id=${a}`);
  const run = await create(a);
  await next('fifo');
  await db.execute(
    sql`update runs set attempt_started_at=clock_timestamp()-interval '5 seconds' where id=${run.id}`,
  );
  await completeRun(db, run.id, 1, { status: 'succeeded' });
  await applySettlements(db);
  expect((await sched(a)).vtime).toBeCloseTo(2.5, 1);
});

it('uses only the latest 50 settled attempts and falls back below five samples', async () => {
  const seed = await create(a);
  await cancelRun(db, seed.id, a);
  await db.execute(sql`insert into attempt_service(run_id,attempt,tenant_id,seconds,settled_at)
    select ${seed.id}, i, ${a}, i, now()+i*interval '1 second' from generate_series(1,4) i`);
  const first = await create(a);
  await next('fifo');
  expect((await getRunGlobal(db, first.id))?.estimatedSeconds).toBe(15);
  await db.execute(sql`insert into attempt_service(run_id,attempt,tenant_id,seconds,settled_at)
    select ${seed.id}, i, ${a}, i, now()+i*interval '1 second' from generate_series(5,60) i`);
  const second = await create(a);
  await next();
  expect((await getRunGlobal(db, second.id))?.estimatedSeconds).toBe(35.5);
});

it('limits admission without orphan sessions and bypasses the limit on approval resume', async () => {
  await db.execute(sql`update tenants set max_queued=1 where id=${a}`);
  const { session, run } = await createSession(db, { message: 'first' }, a);
  await next();
  const approval = (await suspendRun(db, run.id, 1, call))!;
  await create(a);
  await expect(create(a)).rejects.toBeInstanceOf(QuotaExceededError);
  await expect(createSession(db, { message: 'extra' }, a)).rejects.toMatchObject({
    retryAfterS: 15,
  });
  await expect(addTurn(db, session.id, 'extra', 'auto', undefined, a)).rejects.toBeInstanceOf(
    QuotaExceededError,
  );
  expect(await db.query.sessions.findMany()).toHaveLength(1);
  await create(b);
  expect(await decideAndResumeForTenant(db, approval.id, 'denied', false, a)).toMatchObject({
    run: { status: 'queued' },
  });
});

it.each(['expired', 'released'])(
  'counts a run whose lease is %s as backlog against max_queued, like the scheduler does',
  async (lease) => {
    await db.execute(sql`update tenants set max_queued=1 where id=${a}`);
    await create(a);
    const { run, attempt } = (await next())!;
    if (lease === 'expired') await expireLease(db, run.id);
    else await abandonRun(db, run.id, attempt);
    await expect(create(a)).rejects.toBeInstanceOf(QuotaExceededError);
  },
);

it('rounds retry time up using only occupied slots and admits one competing create', async () => {
  await db.execute(sql`update tenants set max_queued=1 where id=${a}`);
  for (let i = 0; i < 2; i++) {
    await create(a);
    await next();
  }
  const results = await Promise.allSettled([create(a), create(a)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { retryAfterS: 8 },
  });
});

it('rolls back completion, settlement and its wake-up together', async () => {
  const run = await create(a);
  await next();
  let wakes = 0;
  const stop = await db.$client.listen(RUNS_CHANNEL, () => {
    wakes++;
  });
  try {
    await expect(
      db.transaction(async (tx) => {
        expect(await completeRun(tx, run.id, 1, { status: 'succeeded' })).toBe(true);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(wakes).toBe(0);
    expect(await getRunGlobal(db, run.id)).toMatchObject({ chargeOpen: true, status: 'running' });
    expect(await sched(a)).toMatchObject({ serviceSeconds: 0, vtime: 15 });
    expect(await db.query.attemptService.findMany()).toEqual([]);
  } finally {
    await stop();
  }
});

it('notifies on each committed admission, resume and release, including new turns', async () => {
  let wakes = 0;
  const stop = await db.$client.listen(RUNS_CHANNEL, () => {
    wakes++;
  });
  try {
    const standalone = await create(a);
    expect(wakes).toBe(1);
    await cancelRun(db, standalone.id, a);
    expect(wakes).toBe(2);
    const { session, run } = await createSession(db, { message: 'hi' }, a);
    expect(wakes).toBe(3);
    await next();
    const approval = (await suspendRun(db, run.id, 1, call))!;
    expect(wakes).toBe(4);
    await decideAndResumeForTenant(db, approval.id, 'allowed', false, a);
    expect(wakes).toBe(5);
    await next();
    await abandonRun(db, run.id, 2);
    expect(wakes).toBe(6);
    await next();
    await completeRun(db, run.id, 3, { status: 'succeeded' });
    expect(wakes).toBe(7);
    await addTurn(db, session.id, 'more', 'auto', undefined, a);
    expect(wakes).toBe(8);
  } finally {
    await stop();
  }
});
