import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  budgetsRemaining,
  createTenant,
  renewReservations,
  reserveBudget,
  setDailyBudget,
  settleCall,
  sweepReservations,
  tenantUsageOn,
  type LlmCall,
} from '../src/index.ts';
import { sql, testDb, type TestDb } from '../src/testing.ts';

let db: TestDb;
let t: string;

beforeAll(async () => {
  db = await testDb();
  t = (await createTenant(db, { name: 'ledger', dailyBudgetMicroUsd: 1000 })).id;
});

beforeEach(async () => {
  await db.execute(sql`truncate llm_reservations, llm_calls, tenant_usage`);
  await setDailyBudget(db, t, 1000);
});

const NOON = new Date('2026-12-15T12:00:00Z');
const DAY = '2026-12-15';

const call = (over: Partial<LlmCall> = {}): LlmCall => ({
  tenantId: t,
  runId: 'run-1',
  attempt: 1,
  replica: 'r1',
  lane: 'gemini',
  requested: 'gemini/gemini-3.1-flash-lite',
  served: 'gemini/gemini-3.1-flash-lite',
  failedOver: false,
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 4000,
  cacheWriteTokens: 0,
  costMicroUsd: 650,
  priceVersion: '2026-12-15',
  queueMs: 3,
  upstreamMs: 40,
  tries: 1,
  status: 'ok',
  ...over,
});

const usage = (day = DAY) => tenantUsageOn(db, t, day);

describe('reserveBudget', () => {
  it('holds up to the budget exactly, then refuses', async () => {
    expect(await reserveBudget(db, t, 600, { at: NOON })).toBeDefined();
    expect(await reserveBudget(db, t, 401, { at: NOON })).toBeUndefined();
    expect(await reserveBudget(db, t, 400, { at: NOON })).toBeDefined();
    expect(await reserveBudget(db, t, 1, { at: NOON })).toBeUndefined();
    expect(await usage()).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 1000 });
  });

  it('refuses a first reservation bigger than the whole budget without a usage row', async () => {
    expect(await reserveBudget(db, t, 1001, { at: NOON })).toBeUndefined();
    expect(await usage()).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 0 });
  });

  it('counts settled spend against the budget', async () => {
    const id = await reserveBudget(db, t, 500, { at: NOON });
    await settleCall(db, id, call({ costMicroUsd: 900 }), { at: NOON });
    expect(await reserveBudget(db, t, 101, { at: NOON })).toBeUndefined();
    expect(await reserveBudget(db, t, 100, { at: NOON })).toBeDefined();
  });

  it('treats a null budget as unlimited', async () => {
    await setDailyBudget(db, t, null);
    for (let i = 0; i < 3; i++) {
      expect(await reserveBudget(db, t, 1e12, { at: NOON })).toBeDefined();
    }
    expect((await usage()).reservedMicroUsd).toBe(3e12);
  });

  it('refuses everything under a zero budget', async () => {
    await setDailyBudget(db, t, 0);
    expect(await reserveBudget(db, t, 1, { at: NOON })).toBeUndefined();
    expect(await reserveBudget(db, t, 0, { at: NOON })).toBeDefined();
  });

  it('refuses an unknown tenant', async () => {
    expect(
      await reserveBudget(db, '00000000-0000-0000-0000-00000000dead', 1, { at: NOON }),
    ).toBeUndefined();
  });

  it('rejects a fractional or negative amount', async () => {
    await expect(reserveBudget(db, t, 1.5)).rejects.toThrow(RangeError);
    await expect(reserveBudget(db, t, -1)).rejects.toThrow(RangeError);
  });

  it('rolls over to a fresh day at UTC midnight', async () => {
    const before = new Date('2026-12-15T23:59:59.999Z');
    const after = new Date('2026-12-16T00:00:00.000Z');
    expect(await reserveBudget(db, t, 1000, { at: before })).toBeDefined();
    expect(await reserveBudget(db, t, 1, { at: before })).toBeUndefined();
    expect(await reserveBudget(db, t, 1000, { at: after })).toBeDefined();
    expect(await usage('2026-12-15')).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 1000 });
    expect(await usage('2026-12-16')).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 1000 });
  });

  it('uses UTC, not the session time zone', async () => {
    await db.execute(sql`set time zone 'Asia/Kolkata'`);
    try {
      // 2026-12-16 02:00 in Kolkata is still the 15th in UTC
      await reserveBudget(db, t, 10, { at: new Date('2026-12-15T20:30:00Z') });
      expect((await usage('2026-12-15')).reservedMicroUsd).toBe(10);
    } finally {
      await db.execute(sql`set time zone 'UTC'`);
    }
  });
});

describe('settleCall', () => {
  it('releases exactly its own reservation and adds the actual cost', async () => {
    const a = await reserveBudget(db, t, 300, { at: NOON });
    const b = await reserveBudget(db, t, 200, { at: NOON });
    const settled = await settleCall(db, a, call({ costMicroUsd: 450 }), { at: NOON });
    expect(settled).toEqual({ day: DAY, releasedMicroUsd: 300 });
    expect(await usage()).toEqual({ spentMicroUsd: 450, reservedMicroUsd: 200 });
    const held = await db.execute(sql`select id from llm_reservations`);
    expect(held.rows).toEqual([{ id: b }]);
  });

  it('records the call with its tokens, cost, held amount and price version', async () => {
    const id = await reserveBudget(db, t, 300, { at: NOON });
    await settleCall(db, id, call(), { at: NOON });
    const [row] = (await db.execute(sql`select * from llm_calls`)).rows;
    expect(row).toMatchObject({
      tenant_id: t,
      day: DAY,
      run_id: 'run-1',
      attempt: 1,
      replica: 'r1',
      lane: 'gemini',
      requested: 'gemini/gemini-3.1-flash-lite',
      served: 'gemini/gemini-3.1-flash-lite',
      failed_over: false,
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 4000,
      cache_write_tokens: 0,
      price_version: '2026-12-15',
      status: 'ok',
    });
    expect(Number(row!.cost_micro_usd)).toBe(650);
    expect(Number(row!.reserved_micro_usd)).toBe(300);
  });

  it('settles a call without a reservation on the day it settles', async () => {
    await setDailyBudget(db, t, null);
    const settled = await settleCall(db, undefined, call({ costMicroUsd: 70 }), { at: NOON });
    expect(settled).toEqual({ day: DAY, releasedMicroUsd: 0 });
    expect(await usage()).toEqual({ spentMicroUsd: 70, reservedMicroUsd: 0 });
    const [row] = (await db.execute(sql`select reserved_micro_usd from llm_calls`)).rows;
    expect(row!.reserved_micro_usd).toBeNull();
  });

  it('charges the reservation day when the call settles after midnight', async () => {
    const id = await reserveBudget(db, t, 300, { at: new Date('2026-12-15T23:59:50Z') });
    const settled = await settleCall(db, id, call({ costMicroUsd: 280 }), {
      at: new Date('2026-12-16T00:00:20Z'),
    });
    expect(settled.day).toBe('2026-12-15');
    expect(await usage('2026-12-15')).toEqual({ spentMicroUsd: 280, reservedMicroUsd: 0 });
    expect(await usage('2026-12-16')).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 0 });
  });

  it('releases a reservation once, even when settled twice', async () => {
    const a = await reserveBudget(db, t, 300, { at: NOON });
    await reserveBudget(db, t, 100, { at: NOON });
    await settleCall(db, a, call({ costMicroUsd: 10 }), { at: NOON });
    const again = await settleCall(db, a, call({ costMicroUsd: 10 }), { at: NOON });
    expect(again.releasedMicroUsd).toBe(0);
    expect(await usage()).toEqual({ spentMicroUsd: 20, reservedMicroUsd: 100 });
  });

  it("does not release another tenant's reservation", async () => {
    const other = (await createTenant(db, { name: `other-${Date.now()}` })).id;
    const theirs = await reserveBudget(db, other, 50, { at: NOON });
    await settleCall(db, theirs, call({ costMicroUsd: 5 }), { at: NOON });
    expect(await tenantUsageOn(db, other, DAY)).toEqual({
      spentMicroUsd: 0,
      reservedMicroUsd: 50,
    });
  });

  it('spent on a day equals the sum of its llm_calls', async () => {
    for (const cost of [10, 250, 0, 77]) {
      const id = await reserveBudget(db, t, 100, { at: NOON });
      await settleCall(db, id, call({ costMicroUsd: cost }), { at: NOON });
    }
    const [sum] = (
      await db.execute(
        sql`select sum(cost_micro_usd)::int as s from llm_calls where tenant_id = ${t} and day = ${DAY}`,
      )
    ).rows;
    expect((await usage()).spentMicroUsd).toBe(sum!.s);
    expect((await usage()).reservedMicroUsd).toBe(0);
  });
});

describe('sweepReservations', () => {
  it('releases expired reservations and leaves live ones', async () => {
    const ttlMs = 60_000;
    const old = await reserveBudget(db, t, 300, { at: NOON, ttlMs });
    const live = await reserveBudget(db, t, 200, { at: new Date(NOON.getTime() + 30_000), ttlMs });
    // one millisecond before the first expiry: nothing goes
    expect(await sweepReservations(db, { at: new Date(NOON.getTime() + ttlMs - 1) })).toBe(0);
    expect(await sweepReservations(db, { at: new Date(NOON.getTime() + ttlMs) })).toBe(1);
    expect(await usage()).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 200 });
    const held = await db.execute(sql`select id from llm_reservations`);
    expect(held.rows).toEqual([{ id: live }]);
    // the crashed call's late settle adds its cost but releases nothing twice
    await settleCall(db, old, call({ costMicroUsd: 40 }), { at: NOON });
    expect(await usage()).toEqual({ spentMicroUsd: 40, reservedMicroUsd: 200 });
  });

  it('does not release a reservation its live call renewed', async () => {
    const id = await reserveBudget(db, t, 300, { at: NOON, ttlMs: 60_000 });
    await renewReservations(db, [id!], { at: new Date(NOON.getTime() + 50_000), ttlMs: 60_000 });
    expect(await sweepReservations(db, { at: new Date(NOON.getTime() + 60_000) })).toBe(0);
    expect(await sweepReservations(db, { at: new Date(NOON.getTime() + 110_000) })).toBe(1);
    await renewReservations(db, [], { at: NOON });
  });

  it('frees the budget a crashed call held', async () => {
    await reserveBudget(db, t, 1000, { at: NOON, ttlMs: 1000 });
    expect(await reserveBudget(db, t, 1, { at: NOON })).toBeUndefined();
    await sweepReservations(db, { at: new Date(NOON.getTime() + 1000) });
    expect(await reserveBudget(db, t, 1000, { at: NOON })).toBeDefined();
  });

  it('releases across tenants and days in one pass', async () => {
    const other = (await createTenant(db, { name: `sweep-${Date.now()}` })).id;
    await reserveBudget(db, t, 5, { at: NOON, ttlMs: 1 });
    await reserveBudget(db, t, 6, { at: new Date('2026-12-14T12:00:00Z'), ttlMs: 1 });
    await reserveBudget(db, other, 7, { at: NOON, ttlMs: 1 });
    expect(await sweepReservations(db, { at: new Date(NOON.getTime() + 10) })).toBe(3);
    expect((await usage()).reservedMicroUsd).toBe(0);
    expect((await usage('2026-12-14')).reservedMicroUsd).toBe(0);
    expect((await tenantUsageOn(db, other, DAY)).reservedMicroUsd).toBe(0);
  });
});

describe('budgetsRemaining', () => {
  it("reports today's room for budgeted tenants only, floored at zero", async () => {
    const open = (await createTenant(db, { name: `open-${Date.now()}` })).id;
    const fresh = (
      await createTenant(db, { name: `fresh-${Date.now()}`, dailyBudgetMicroUsd: 500 })
    ).id;
    const id = await reserveBudget(db, t, 300, { at: NOON });
    await settleCall(db, id, call({ costMicroUsd: 100 }), { at: NOON });
    await reserveBudget(db, t, 250, { at: NOON });
    await settleCall(db, undefined, call({ tenantId: open, costMicroUsd: 9 }), { at: NOON });
    const left = await budgetsRemaining(db, { at: NOON });
    const byTenant = Object.fromEntries(left.map((b) => [b.tenantId, b.remainingMicroUsd]));
    expect(byTenant[t]).toBe(1000 - 100 - 250);
    expect(byTenant[fresh]).toBe(500);
    expect(byTenant[open]).toBeUndefined();
    // yesterday's spend does not count today
    expect(
      (await budgetsRemaining(db, { at: new Date('2026-12-16T00:00:00Z') })).find(
        (b) => b.tenantId === t,
      )?.remainingMicroUsd,
    ).toBe(1000);
    await settleCall(db, undefined, call({ costMicroUsd: 5000 }), { at: NOON });
    expect(
      (await budgetsRemaining(db, { at: NOON })).find((b) => b.tenantId === t)?.remainingMicroUsd,
    ).toBe(0);
  });
});
