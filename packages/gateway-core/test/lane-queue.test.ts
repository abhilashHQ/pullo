import { describe, expect, it } from 'vitest';
import { LaneQueue } from '../src/lane-queue.ts';
import { fakeClock, seeded } from './fake-clock.ts';

type Call = { id: string; tokens: number; actual: number };

let ids = 0;
const call = (tokens = 100, actual = tokens): Call => ({ id: `c${ids++}`, tokens, actual });
const byTokens = (c: Call) => c.tokens;

function setup() {
  const time = fakeClock();
  return { ...time, q: new LaneQueue<Call>({ clock: time.clock }) };
}

describe('LaneQueue fairness', () => {
  it('splits dispatches 50/50 between two equal-weight backlogged tenants', () => {
    const { q } = setup();
    for (let i = 0; i < 100; i++) q.enqueue('a', 1, call());
    for (let i = 0; i < 100; i++) q.enqueue('b', 1, call());
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 100; i++) {
      const got = q.next(byTokens)!;
      counts[got.tenant as 'a' | 'b']++;
      expect(Math.abs(counts.a - counts.b)).toBeLessThanOrEqual(1);
    }
    expect(counts).toEqual({ a: 50, b: 50 });
  });

  it('gives 3:1 weights about 75/25 of charged tokens with mixed call sizes', () => {
    const { q } = setup();
    const random = seeded(7);
    const refill = (tenant: string, weight: number) =>
      q.enqueue(tenant, weight, call(50 + Math.floor(random() * 100)));
    for (let i = 0; i < 4; i++) {
      refill('a', 3);
      refill('b', 1);
    }
    const tokens = { a: 0, b: 0 };
    for (let i = 0; i < 2000; i++) {
      const got = q.next(byTokens)!;
      tokens[got.tenant as 'a' | 'b'] += got.item.tokens;
      refill(got.tenant, got.tenant === 'a' ? 3 : 1);
    }
    const share = tokens.a / (tokens.a + tokens.b);
    expect(share).toBeGreaterThan(0.74);
    expect(share).toBeLessThan(0.76);
  });

  it('charges estimate / weight at dispatch', () => {
    const { q } = setup();
    q.enqueue('a', 4, call(100));
    expect(q.next(byTokens)).toMatchObject({ tenant: 'a', charge: 25 });
    expect(q.vtime('a')).toBe(25);
  });

  it('breaks vtime ties by the earliest head', () => {
    const { q, advance } = setup();
    q.enqueue('b', 1, call());
    advance(1);
    q.enqueue('a', 1, call());
    expect(q.next(byTokens)!.tenant).toBe('b');
  });
});

describe('LaneQueue settlement and the floor', () => {
  // Regression for the 0018 review bug: an unconditional clamp to the floor threw away the
  // credits of a tenant whose calls came in under estimate.
  it('lets a continuously backlogged tenant keep its settlement credit', () => {
    const { q } = setup();
    for (let i = 0; i < 3; i++) {
      q.enqueue('a', 1, call(100, 50));
      q.enqueue('b', 1, call(100, 100));
    }
    const dispatches = { a: 0, b: 0 };
    const actual = { a: 0, b: 0 };
    // Four calls in flight, so each settlement lands after the floor has moved on.
    const inflight: { tenant: 'a' | 'b'; item: Call }[] = [];
    let sawCreditBelowFloor = false;
    for (let i = 0; i < 600; i++) {
      const got = q.next(byTokens)!;
      const tenant = got.tenant as 'a' | 'b';
      dispatches[tenant]++;
      inflight.push({ tenant, item: got.item });
      const before = q.vtime(tenant);
      q.enqueue(tenant, 1, tenant === 'a' ? call(100, 50) : call(100, 100));
      expect(q.vtime(tenant)).toBe(before);
      if (inflight.length > 4) {
        const done = inflight.shift()!;
        actual[done.tenant] += done.item.actual;
        q.settle(done.tenant, 1, done.item.actual - done.item.tokens);
        if (q.vtime('a') < q.floor()) sawCreditBelowFloor = true;
      }
    }
    expect(sawCreditBelowFloor).toBe(true);
    expect(dispatches.a / dispatches.b).toBeGreaterThan(1.95);
    expect(dispatches.a / dispatches.b).toBeLessThan(2.05);
    const share = actual.a / (actual.a + actual.b);
    expect(share).toBeGreaterThan(0.49);
    expect(share).toBeLessThan(0.51);
  });

  it('does not clamp a backlogged tenant below the floor when it enqueues more', () => {
    const { q } = setup();
    for (let i = 0; i < 3; i++) {
      q.enqueue('a', 1, call());
      q.enqueue('b', 1, call());
    }
    for (let i = 0; i < 4; i++) q.next(byTokens);
    q.settle('a', 1, -150);
    expect(q.vtime('a')).toBe(50);
    expect(q.floor()).toBe(100);
    q.enqueue('a', 1, call());
    expect(q.vtime('a')).toBe(50);
    expect(q.next(byTokens)!.tenant).toBe('a');
  });

  it('clamps a newly arriving tenant to the floor so it cannot bank idle time', () => {
    const { q } = setup();
    for (let i = 0; i < 20; i++) q.enqueue('a', 1, call());
    for (let i = 0; i < 10; i++) q.next(byTokens);
    expect(q.floor()).toBe(900);
    expect(q.vtime('b')).toBe(900);
    q.enqueue('b', 1, call());
    q.enqueue('b', 1, call());
    expect(q.vtime('b')).toBe(900);
    const order = [1, 2, 3, 4].map(() => q.next(byTokens)!.tenant);
    expect(order).toEqual(['b', 'a', 'b', 'a']);
  });

  it('clamps a tenant re-entering after idling, but keeps a debt above the floor', () => {
    const { q } = setup();
    q.enqueue('a', 1, call());
    q.next(byTokens);
    for (let i = 0; i < 10; i++) q.enqueue('b', 1, call());
    for (let i = 0; i < 6; i++) q.next(byTokens);
    expect(q.vtime('a')).toBe(100);
    expect(q.floor()).toBe(500);
    q.enqueue('a', 1, call());
    expect(q.vtime('a')).toBe(500);

    q.next(byTokens);
    q.settle('a', 1, 2000);
    expect(q.backlog('a')).toBe(0);
    q.enqueue('a', 1, call());
    expect(q.vtime('a')).toBe(2600);
  });

  it('settles by delta / weight', () => {
    const { q } = setup();
    q.enqueue('a', 2, call(100));
    q.next(byTokens);
    q.settle('a', 2, -40);
    expect(q.vtime('a')).toBe(30);
  });

  it('never moves the floor backwards', () => {
    const { q, advance } = setup();
    const random = seeded(42);
    const tenants = ['a', 'b', 'c', 'd'];
    const queued: Call[] = [];
    let floor = q.floor();
    for (let i = 0; i < 5000; i++) {
      const r = random();
      const tenant = tenants[Math.floor(random() * tenants.length)]!;
      if (r < 0.4) {
        const c = call(1 + Math.floor(random() * 500));
        q.enqueue(tenant, 1 + Math.floor(random() * 4), c);
        queued.push(c);
      } else if (r < 0.75) {
        const got = q.next(byTokens);
        if (got) {
          queued.splice(queued.indexOf(got.item), 1);
          q.settle(got.tenant, 1, (random() - 0.6) * 400);
          if (random() < 0.1) {
            q.requeueHead(got.tenant, got.item);
            queued.push(got.item);
          }
        }
      } else if (r < 0.85 && queued.length > 0) {
        const c = queued.splice(Math.floor(random() * queued.length), 1)[0]!;
        expect(q.remove(c)).toBe(true);
      } else {
        advance(Math.floor(random() * 50));
      }
      expect(q.floor()).toBeGreaterThanOrEqual(floor);
      floor = q.floor();
      expect(q.size()).toBe(queued.length);
    }
  });
});

describe('LaneQueue retries and aborts', () => {
  it('requeueHead puts the call back at the head without a second charge or a clamp', () => {
    const { q } = setup();
    const first = call();
    q.enqueue('a', 1, first);
    q.enqueue('a', 1, call());
    q.enqueue('a', 1, call());
    for (let i = 0; i < 5; i++) q.enqueue('b', 1, call());

    const got = q.next(byTokens)!;
    expect(got).toMatchObject({ tenant: 'a', item: first, charge: 100 });
    for (let i = 0; i < 3; i++) q.next(byTokens);
    expect(q.vtime('a')).toBe(200);
    q.settle('a', 1, -150);
    expect(q.vtime('a')).toBeLessThan(q.floor());

    q.requeueHead('a', first);
    expect(q.vtime('a')).toBe(50);
    const retried = q.next(byTokens)!;
    expect(retried).toEqual({ tenant: 'a', item: first, charge: 0 });
    expect(q.vtime('a')).toBe(50);
    expect(q.next(byTokens)).toMatchObject({ tenant: 'a', charge: 100 });
  });

  it('requeueHead after the tenant drained does not clamp it', () => {
    const { q } = setup();
    const c = call();
    q.enqueue('a', 1, c);
    q.next(byTokens);
    for (let i = 0; i < 4; i++) q.enqueue('b', 1, call());
    for (let i = 0; i < 4; i++) q.next(byTokens);
    expect(q.floor()).toBe(300);
    q.requeueHead('a', c);
    expect(q.vtime('a')).toBe(100);
  });

  it('removes a queued call on abort', () => {
    const { q } = setup();
    const keep = call();
    const drop = call();
    q.enqueue('a', 1, drop);
    q.enqueue('a', 1, keep);
    expect(q.size()).toBe(2);
    expect(q.remove(drop)).toBe(true);
    expect(q.remove(drop)).toBe(false);
    expect(q.backlog('a')).toBe(1);
    expect(q.next(byTokens)!.item).toBe(keep);
    expect(q.next(byTokens)).toBeUndefined();
    expect(q.size()).toBe(0);
  });

  it('rejects bad weights and double enqueues', () => {
    const { q } = setup();
    const c = call();
    expect(() => q.enqueue('a', 0, c)).toThrow(RangeError);
    q.enqueue('a', 1, c);
    expect(() => q.enqueue('a', 1, c)).toThrow(/already queued/);
  });
});
