import { sql } from 'drizzle-orm';
import type { Db } from './types.ts';

/** How long a reservation outlives a crashed call before the sweep releases it (ADR 0019). */
export const RESERVATION_TTL_MS = 10 * 60_000;

/** `at` pins the clock for tests; production uses the database's. */
type Clock = { at?: Date };

const ts = (at: Date | undefined) =>
  sql`coalesce(${at?.toISOString() ?? null}::timestamptz, now())`;
const utcDay = (at: Date | undefined) => sql`(${ts(at)} at time zone 'UTC')::date`;

type Rows<T> = { rows: T[] };
const rows = <T>(result: unknown) => (result as Rows<T>).rows;

/**
 * Holds `amountMicroUsd` against the tenant's budget for the current UTC day, or refuses when
 * spent + reserved + amount would exceed it. One statement: the upsert takes the day row's lock
 * and checks the condition against its latest committed version, so concurrent reservations
 * serialize on that row and their sum never passes the budget. A null budget never refuses.
 * Returns the reservation id, or undefined when refused (or the tenant does not exist).
 */
export async function reserveBudget(
  db: Db,
  tenantId: string,
  amountMicroUsd: number,
  { at, ttlMs = RESERVATION_TTL_MS }: Clock & { ttlMs?: number } = {},
): Promise<string | undefined> {
  if (!Number.isSafeInteger(amountMicroUsd) || amountMicroUsd < 0) {
    throw new RangeError(`reservation must be a non-negative integer, got ${amountMicroUsd}`);
  }
  const result = await db.execute(sql`
    with budget as (
      select id, daily_budget_micro_usd as cap from tenants where id = ${tenantId}
    ), held as (
      insert into tenant_usage as u (tenant_id, day, reserved_micro_usd)
      select b.id, ${utcDay(at)}, ${amountMicroUsd}::int8 from budget b
      where b.cap is null or ${amountMicroUsd}::int8 <= b.cap
      on conflict (tenant_id, day) do update
        set reserved_micro_usd = u.reserved_micro_usd + excluded.reserved_micro_usd
        where (select cap from budget) is null
           or u.spent_micro_usd + u.reserved_micro_usd + excluded.reserved_micro_usd
              <= (select cap from budget)
      returning u.tenant_id, u.day
    )
    insert into llm_reservations (tenant_id, day, amount_micro_usd, expires_at)
    select tenant_id, day, ${amountMicroUsd}::int8,
      ${ts(at)} + make_interval(secs => ${ttlMs / 1000}::float8)
    from held
    returning id`);
  return rows<{ id: string }>(result)[0]?.id;
}

/** One settled model call, as `llm_calls` records it. */
export type LlmCall = {
  tenantId: string;
  runId?: string | undefined;
  attempt?: number | undefined;
  replica: string;
  lane: string;
  requested: string;
  served: string;
  failedOver: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicroUsd: number;
  priceVersion: string;
  queueMs: number;
  upstreamMs: number;
  tries: number;
  status: 'ok' | 'error' | 'aborted';
};

/**
 * Releases the reservation (if it is still held), adds the actual cost to the day it was charged
 * against, and writes the call's row, in one transaction. The cost lands on the reservation's day
 * even when the call settles after midnight; without a reservation, on the day it settles.
 * A reservation the sweep already released is not released again.
 */
export async function settleCall(
  db: Db,
  reservationId: string | undefined,
  call: LlmCall,
  { at }: Clock = {},
): Promise<{ day: string; releasedMicroUsd: number }> {
  if (!Number.isSafeInteger(call.costMicroUsd) || call.costMicroUsd < 0) {
    throw new RangeError(`cost must be a non-negative integer, got ${call.costMicroUsd}`);
  }
  return db.transaction(async (tx) => {
    // the reservation row first, then the day row: the same lock order as the sweep
    const released = reservationId
      ? rows<{ day: string; amount: string }>(
          await tx.execute(sql`
            delete from llm_reservations where id = ${reservationId} and tenant_id = ${call.tenantId}
            returning day::text as day, amount_micro_usd::text as amount`),
        )[0]
      : undefined;
    const amount = released ? Number(released.amount) : 0;
    const day = released ? sql`${released.day}::date` : utcDay(at);
    const result = await tx.execute(sql`
      with usage as (
        insert into tenant_usage as u (tenant_id, day, spent_micro_usd)
        values (${call.tenantId}, ${day}, ${call.costMicroUsd}::int8)
        on conflict (tenant_id, day) do update
          set spent_micro_usd = u.spent_micro_usd + excluded.spent_micro_usd,
              reserved_micro_usd = u.reserved_micro_usd - ${amount}::int8
        returning u.day
      )
      insert into llm_calls (
        tenant_id, day, run_id, attempt, replica, lane, requested, served, failed_over,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cost_micro_usd, reserved_micro_usd, price_version, queue_ms, upstream_ms, tries, status
      )
      select ${call.tenantId}, usage.day, ${call.runId ?? null}, ${call.attempt ?? null},
        ${call.replica}, ${call.lane}, ${call.requested}, ${call.served}, ${call.failedOver},
        ${call.inputTokens}, ${call.outputTokens}, ${call.cacheReadTokens}, ${call.cacheWriteTokens},
        ${call.costMicroUsd}::int8, ${released ? amount : null}::int8, ${call.priceVersion},
        ${call.queueMs}, ${call.upstreamMs}, ${call.tries}, ${call.status}
      from usage
      returning day::text as day`);
    return { day: rows<{ day: string }>(result)[0]!.day, releasedMicroUsd: amount };
  });
}

/**
 * Pushes the expiry of live calls' reservations out by `ttlMs`, so the sweep only ever takes the
 * reservations of calls whose replica stopped renewing them. Touches only reservation rows, so it
 * can't deadlock with settle or the sweep (which skips rows another transaction holds).
 */
export async function renewReservations(
  db: Db,
  ids: readonly string[],
  { at, ttlMs = RESERVATION_TTL_MS }: Clock & { ttlMs?: number } = {},
): Promise<void> {
  if (ids.length === 0) return;
  await db.execute(sql`
    update llm_reservations
    set expires_at = ${ts(at)} + make_interval(secs => ${ttlMs / 1000}::float8)
    where id = any(${`{${ids.join(',')}}`}::uuid[])`);
}

const SWEEP_LOCK = sql`8840173520413::bigint`;

/**
 * Releases every reservation past its expiry: the calls that held them crashed or lost their
 * replica. A live reservation (expires_at in the future) is never touched, and one a settle has
 * locked is skipped. Sweeps from several replicas take turns on an advisory lock, so they never
 * deadlock on the day rows. Returns how many reservations were released.
 */
export async function sweepReservations(db: Db, { at }: Clock = {}): Promise<number> {
  return db.transaction(async (tx) => {
    const [lock] = rows<{ got: boolean }>(
      await tx.execute(sql`select pg_try_advisory_xact_lock(${SWEEP_LOCK}) as got`),
    );
    if (!lock?.got) return 0;
    const result = await tx.execute(sql`
      with expired as (
        delete from llm_reservations where id in (
          select id from llm_reservations where expires_at <= ${ts(at)}
          for update skip locked
        )
        returning tenant_id, day, amount_micro_usd
      ), sums as (
        select tenant_id, day, sum(amount_micro_usd)::int8 as amount from expired group by 1, 2
      ), released as (
        update tenant_usage u set reserved_micro_usd = u.reserved_micro_usd - s.amount
        from sums s where u.tenant_id = s.tenant_id and u.day = s.day
      )
      select count(*)::int as n from expired`);
    return rows<{ n: number }>(result)[0]!.n;
  });
}

export type DayUsage = { spentMicroUsd: number; reservedMicroUsd: number };

/** The tenant's usage on a UTC day ("YYYY-MM-DD"), zeros when it has none. */
export async function tenantUsageOn(db: Db, tenantId: string, day: string): Promise<DayUsage> {
  const [row] = rows<{ spent: string; reserved: string }>(
    await db.execute(sql`
      select spent_micro_usd::text as spent, reserved_micro_usd::text as reserved
      from tenant_usage where tenant_id = ${tenantId} and day = ${day}::date`),
  );
  return { spentMicroUsd: Number(row?.spent ?? 0), reservedMicroUsd: Number(row?.reserved ?? 0) };
}

/** Sets or clears (null: unlimited) a tenant's daily model budget. */
export async function setDailyBudget(db: Db, tenantId: string, microUsd: number | null) {
  await db.execute(
    sql`update tenants set daily_budget_micro_usd = ${microUsd}::int8 where id = ${tenantId}`,
  );
}

/** What each budgeted tenant has left today (UTC): budget - spent - reserved, floored at 0. */
export async function budgetsRemaining(
  db: Db,
  { at }: Clock = {},
): Promise<{ tenantId: string; remainingMicroUsd: number }[]> {
  const result = await db.execute(sql`
    select t.id as tenant_id, greatest(0, t.daily_budget_micro_usd
      - coalesce(u.spent_micro_usd, 0) - coalesce(u.reserved_micro_usd, 0))::text as remaining
    from tenants t
    left join tenant_usage u on u.tenant_id = t.id and u.day = ${utcDay(at)}
    where t.daily_budget_micro_usd is not null`);
  return rows<{ tenant_id: string; remaining: string }>(result).map((r) => ({
    tenantId: r.tenant_id,
    remainingMicroUsd: Number(r.remaining),
  }));
}
