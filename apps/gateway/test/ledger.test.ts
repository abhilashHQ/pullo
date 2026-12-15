import { describe, expect, it, vi } from 'vitest';
import { cachedTenants, memoryLedger } from '../src/ledger.ts';

describe('memoryLedger', () => {
  it('refuses exactly at the budget, counting held reservations', async () => {
    const { ledger, spent } = memoryLedger({ t: { budgetMicroUsd: 100 } });
    const a = await ledger.reserve('t', 60);
    expect(a.ok).toBe(true);
    expect((await ledger.reserve('t', 41)).ok).toBe(false);
    expect((await ledger.reserve('t', 40)).ok).toBe(true);
    await ledger.settle(a.ok ? a.reservationId : undefined, {
      tenantId: 't',
      replica: 'r',
      lane: 'l',
      requested: 'p/m',
      served: 'p/m',
      failedOver: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicroUsd: 30,
      priceVersion: 'v',
      queueMs: 0,
      upstreamMs: 0,
      tries: 1,
      status: 'ok',
    });
    expect(spent('t')).toBe(30);
    expect((await ledger.reserve('t', 30)).ok).toBe(true);
    expect((await ledger.reserve('t', 1)).ok).toBe(false);
  });
});

describe('cachedTenants', () => {
  it('reads a tenant at most once per ttl', async () => {
    let now = 0;
    const tenant = vi.fn(() => Promise.resolve({ weight: 2, budgetMicroUsd: null }));
    const lookup = cachedTenants({ tenant }, 10_000, () => now);
    await lookup('t');
    now = 9_999;
    await lookup('t');
    expect(tenant).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect(await lookup('t')).toEqual({ weight: 2, budgetMicroUsd: null });
    expect(tenant).toHaveBeenCalledTimes(2);
  });
});
