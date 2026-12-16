import { randomUUID } from 'node:crypto';
import {
  budgetsRemaining,
  renewReservations,
  RESERVATION_TTL_MS,
  reserveBudget,
  settleCall,
  sweepReservations,
  tenantById,
  type Db,
} from '@vouch/db';
import { LLMError } from '@vouch/llm';

/** One model call as the ledger records it (`llm_calls`, ADR 0019). */
export type LedgerRow = {
  tenantId: string;
  runId?: string;
  attempt?: number;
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

export type TenantInfo = { weight: number; budgetMicroUsd: number | null };

export type Reservation = { ok: true; reservationId: string } | { ok: false };

/** Budgets and the usage ledger (ADR 0019). */
export interface Ledger {
  /** Holds the estimated cost against today's budget, or refuses when it would not fit. */
  reserve(tenantId: string, estMicroUsd: number): Promise<Reservation>;
  /** Releases the reservation (if any), adds the actual cost and writes the call's row. */
  settle(reservationId: string | undefined, call: LedgerRow): Promise<void>;
  tenant(tenantId: string): Promise<TenantInfo>;
  /** Extends live calls' reservations; the gateway calls it every `renewEveryMs`. */
  renew?(reservationIds: string[]): Promise<void>;
  renewEveryMs?: number;
}

const UNKNOWN_TENANT: TenantInfo = { weight: 1, budgetMicroUsd: null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Postgres ledger: weights and budgets from `tenants`, atomic reservations against
 * `tenant_usage`, one `llm_calls` row per settled call. A tenant the table doesn't know is refused,
 * since its spend would have nowhere to go.
 */
export function postgresLedger(db: Db, { ttlMs = RESERVATION_TTL_MS } = {}) {
  const ledger: Ledger = {
    async reserve(tenantId, estMicroUsd) {
      const id = await reserveBudget(db, tenantId, estMicroUsd, { ttlMs });
      return id ? { ok: true, reservationId: id } : { ok: false };
    },
    async settle(reservationId, call) {
      await settleCall(db, reservationId, call);
    },
    async renew(ids) {
      await renewReservations(db, ids, { ttlMs });
    },
    // three chances to renew before a live call's reservation could expire
    renewEveryMs: Math.floor(ttlMs / 3),
    async tenant(tenantId) {
      const row = UUID.test(tenantId) ? await tenantById(db, tenantId) : undefined;
      if (!row) {
        throw new LLMError({
          kind: 'bad_request',
          provider: 'gateway',
          message: `unknown tenant ${tenantId}`,
        });
      }
      return { weight: row.weight, budgetMicroUsd: row.dailyBudgetMicroUsd };
    },
  };
  return {
    ledger,
    sweep: () => sweepReservations(db),
    budgetsRemaining: () => budgetsRemaining(db),
  };
}

/** An in-process ledger with exact budgets, for tests and single-replica local runs. */
export function memoryLedger(
  tenants: Record<string, Partial<TenantInfo>> = {},
  { renewEveryMs }: { renewEveryMs?: number } = {},
) {
  const renewed: string[][] = [];
  const spent = new Map<string, number>();
  const reserved = new Map<string, { tenantId: string; amount: number }>();
  const rows: LedgerRow[] = [];
  const held = (tenantId: string) =>
    [...reserved.values()].filter((r) => r.tenantId === tenantId).reduce((a, r) => a + r.amount, 0);
  const info = (tenantId: string): TenantInfo => ({ ...UNKNOWN_TENANT, ...tenants[tenantId] });

  const ledger: Ledger = {
    reserve(tenantId, estMicroUsd) {
      const budget = info(tenantId).budgetMicroUsd;
      if (budget !== null && (spent.get(tenantId) ?? 0) + held(tenantId) + estMicroUsd > budget) {
        return Promise.resolve({ ok: false });
      }
      const reservationId = randomUUID();
      reserved.set(reservationId, { tenantId, amount: estMicroUsd });
      return Promise.resolve({ ok: true, reservationId });
    },
    settle(reservationId, call) {
      if (reservationId) reserved.delete(reservationId);
      spent.set(call.tenantId, (spent.get(call.tenantId) ?? 0) + call.costMicroUsd);
      rows.push(call);
      return Promise.resolve();
    },
    tenant: (tenantId) => Promise.resolve(info(tenantId)),
    ...(renewEveryMs
      ? {
          renewEveryMs,
          renew: (ids: string[]) => {
            renewed.push(ids);
            return Promise.resolve();
          },
        }
      : {}),
  };
  return {
    ledger,
    rows,
    renewed,
    spent: (tenantId: string) => spent.get(tenantId) ?? 0,
    reserved: (tenantId: string) => held(tenantId),
  };
}

/** Tenant lookups cached for `ttlMs`, so a weight change lands within that window. */
export function cachedTenants(
  ledger: Pick<Ledger, 'tenant'>,
  ttlMs = 10_000,
  now: () => number = Date.now,
) {
  const cache = new Map<string, { at: number; info: Promise<TenantInfo> }>();
  return (tenantId: string): Promise<TenantInfo> => {
    const hit = cache.get(tenantId);
    if (hit && now() - hit.at < ttlMs) return hit.info;
    const info = ledger.tenant(tenantId);
    cache.set(tenantId, { at: now(), info });
    info.catch(() => cache.delete(tenantId));
    return info;
  };
}
