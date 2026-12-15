import { describe, expect, it } from 'vitest';
import { plan, type Host, type Input } from '../src/plan.ts';

const now = 1_000_000;
const params = {
  slotsPerHost: 2,
  targetUtilization: 0.7,
  warmSpare: 0,
  maxHosts: 3,
  idleToZeroS: 600,
  scaleInDelayS: 300,
};
const idle: Input = {
  now,
  lastArrivalAt: null,
  arrivalRatePerS: 0,
  serviceTimeS: 15,
  queued: 0,
  running: 0,
  tenants: [],
  hosts: [],
  params,
};
/** Single-tenant cases describe demand by its totals; the tenant list mirrors them uncapped. */
const withTenants = (input: Input): Input =>
  input.tenants.length > 0
    ? input
    : {
        ...input,
        tenants: [
          {
            arrivalRatePerS: input.arrivalRatePerS,
            eligible: input.queued,
            occupied: input.running,
            maxRunning: null,
          },
        ],
      };
const host = (instanceId: string, overrides: Partial<Host> = {}): Host => ({
  instanceId,
  lifecycleState: 'InService',
  busy: 0,
  draining: false,
  drained: false,
  ...overrides,
});
const a = host('a');
const b = host('b', { busy: 1 });
const draining = host('c', { draining: true, requestedAt: 100 });
const drained = host('d', { draining: true, drained: true });

describe('plan', () => {
  const cases: [string, Partial<Input>, Partial<ReturnType<typeof plan>>][] = [
    ['scales from zero for queued work', { queued: 1 }, { desiredHosts: 1 }],
    [
      'sizes from arrival rate even when the queue is empty',
      { lastArrivalAt: now, arrivalRatePerS: 0.1 },
      { desiredHosts: 2 },
    ],
    [
      'counts pending capacity in steady state',
      { hosts: [a, host('b', { lifecycleState: 'Pending' })], queued: 4 },
      { desiredHosts: 2 },
    ],
    [
      'undrains the oldest request first',
      { hosts: [draining, host('b', { draining: true, requestedAt: 50 })], queued: 1 },
      { desiredHosts: 2, undrain: ['b'] },
    ],
    [
      'undrains before raising desired for the remainder',
      { hosts: [a, draining], queued: 5 },
      { desiredHosts: 3, undrain: ['c'] },
    ],
    [
      'drains the least busy host without decrementing desired',
      { hosts: [b, a], running: 1 },
      { desiredHosts: 2, drain: ['a'] },
    ],
    [
      'keeps enough slots for queued plus running even above a lowered cap',
      { hosts: [b, a], queued: 2, running: 1, params: { ...params, maxHosts: 1 } },
      { desiredHosts: 2 },
    ],
    [
      'only decrements for an acknowledged drain',
      { hosts: [a, draining, drained], queued: 1 },
      { desiredHosts: 2, terminate: ['d'] },
    ],
    [
      'ignores terminating hosts and stale acknowledgements',
      {
        hosts: [
          host('x', { lifecycleState: 'Terminating', draining: true, drained: true }),
          host('y', { drained: true }),
        ],
        running: 1,
      },
      { desiredHosts: 1 },
    ],
    [
      'drains to zero after the idle window',
      { hosts: [a], lastArrivalAt: now - 600_000, params: { ...params, warmSpare: 1 } },
      { desiredHosts: 1, drain: ['a'] },
    ],
    ['reaches zero on the final acknowledgement', { hosts: [drained] }, { terminate: ['d'] }],
    [
      'adds a warm spare for recent arrivals',
      { queued: 1, lastArrivalAt: now - 1, params: { ...params, warmSpare: 1 } },
      { desiredHosts: 2 },
    ],
    [
      'holds hosts up to the recent peak instead of draining in a lull',
      { hosts: [b, a], running: 1, peak: 2 },
      { desiredHosts: 2 },
    ],
    [
      'drains below the recent peak once it falls',
      { hosts: [b, a, host('e')], running: 1, peak: 2 },
      { desiredHosts: 3, drain: ['a'] },
    ],
    ['clamps scale-out at maxHosts', { queued: 100 }, { desiredHosts: 3 }],
    ['avoids duplicate launches during ASG lag', { desired: 3, queued: 3 }, { desiredHosts: 3 }],
    [
      "doesn't scale past a capped tenant's flood",
      {
        tenants: [
          { arrivalRatePerS: 1, eligible: 100, occupied: 0, maxRunning: 2 },
          { arrivalRatePerS: 0, eligible: 1, occupied: 0, maxRunning: null },
        ],
      },
      { desiredHosts: 2 },
    ],
    [
      'lets a capped flood go without pinning hosts it cannot fill',
      {
        hosts: [b, a, host('e')],
        tenants: [{ arrivalRatePerS: 0, eligible: 50, occupied: 1, maxRunning: 2 }],
      },
      { desiredHosts: 3, drain: ['a', 'e'] },
    ],
    [
      'keeps room for turns already running above a lowered cap',
      { tenants: [{ arrivalRatePerS: 0, eligible: 3, occupied: 4, maxRunning: 1 }] },
      { desiredHosts: 2 },
    ],
    [
      'sums fractional tenant rates before rounding',
      {
        lastArrivalAt: now,
        tenants: Array.from({ length: 4 }, () => ({
          arrivalRatePerS: 0.01,
          eligible: 0,
          occupied: 0,
          maxRunning: null,
        })),
      },
      { desiredHosts: 1 },
    ],
  ];
  it.each(cases)('%s', (_, input, expected) => {
    expect(plan(withTenants({ ...idle, ...input }))).toEqual({
      desiredHosts: 0,
      drain: [],
      undrain: [],
      terminate: [],
      ...expected,
    });
  });
});
