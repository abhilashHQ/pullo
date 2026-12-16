import { systemClock, type Clock } from './clock.ts';

type Entry<T> = { item: T; weight: number; charged: boolean; at: number; seq: number };
type Tenant<T> = { queue: Entry<T>[]; vtime: number };

/**
 * Start-time fair queue for one lane. Each tenant has a FIFO and a virtual time; dispatch takes
 * the backlogged tenant with the lowest vtime and charges estimate / weight. A tenant is clamped
 * up to the floor only when its queue goes from empty to non-empty, so a continuously backlogged
 * tenant keeps its settlement credits (ADR 0019, the bug 0018's review found).
 *
 * Items are keyed by identity: enqueue each call as its own object.
 */
export class LaneQueue<T> {
  readonly #clock: Clock;
  readonly #tenants = new Map<string, Tenant<T>>();
  readonly #owner = new Map<T, string>();
  #floor = 0;
  #seq = 0;

  constructor(opts: { clock?: Clock } = {}) {
    this.#clock = opts.clock ?? systemClock;
  }

  enqueue(tenant: string, weight: number, item: T): void {
    if (!(weight > 0)) throw new RangeError(`weight must be > 0, got ${weight}`);
    const t = this.#tenant(tenant);
    if (t.queue.length === 0) t.vtime = Math.max(t.vtime, this.#floor);
    t.queue.push(this.#entry(item, weight, false));
    this.#owner.set(item, tenant);
  }

  /** A retried or failed-over call: back at the head, already charged, no clamp. */
  requeueHead(tenant: string, item: T): void {
    const t = this.#tenant(tenant);
    t.queue.unshift(this.#entry(item, 1, true));
    this.#owner.set(item, tenant);
  }

  next(estimate: (item: T) => number): { tenant: string; item: T; charge: number } | undefined {
    let best: [string, Tenant<T>] | undefined;
    for (const pair of this.#tenants) {
      const head = pair[1].queue[0];
      if (!head) continue;
      if (!best || this.#before(pair[1], head, best[1])) best = pair;
    }
    if (!best) return undefined;
    const [tenant, t] = best;
    const entry = t.queue.shift()!;
    this.#owner.delete(entry.item);
    this.#floor = Math.max(this.#floor, t.vtime);
    const charge = entry.charged ? 0 : estimate(entry.item) / entry.weight;
    t.vtime += charge;
    return { tenant, item: entry.item, charge };
  }

  /** Correct the dispatch charge once the call's actual usage is known. */
  settle(tenant: string, weight: number, actualMinusEstimate: number): void {
    if (!(weight > 0)) throw new RangeError(`weight must be > 0, got ${weight}`);
    this.#tenant(tenant).vtime += actualMinusEstimate / weight;
  }

  /** Drop a queued call (client abort). Its charge, if any, is the caller's to settle. */
  remove(item: T): boolean {
    const tenant = this.#owner.get(item);
    if (tenant === undefined) return false;
    const queue = this.#tenants.get(tenant)!.queue;
    queue.splice(
      queue.findIndex((e) => e.item === item),
      1,
    );
    this.#owner.delete(item);
    return true;
  }

  size(): number {
    return this.#owner.size;
  }

  backlog(tenant: string): number {
    return this.#tenants.get(tenant)?.queue.length ?? 0;
  }

  /** A tenant never seen reads as the floor, which is where it would enter. */
  vtime(tenant: string): number {
    return this.#tenants.get(tenant)?.vtime ?? this.#floor;
  }

  /** The vtime of the last dispatched tenant at dispatch, never decreasing. */
  floor(): number {
    return this.#floor;
  }

  #tenant(id: string): Tenant<T> {
    let t = this.#tenants.get(id);
    if (!t) {
      t = { queue: [], vtime: this.#floor };
      this.#tenants.set(id, t);
    }
    return t;
  }

  #entry(item: T, weight: number, charged: boolean): Entry<T> {
    if (this.#owner.has(item)) throw new Error('item is already queued');
    return { item, weight, charged, at: this.#clock(), seq: this.#seq++ };
  }

  #before(a: Tenant<T>, aHead: Entry<T>, b: Tenant<T>): boolean {
    if (a.vtime !== b.vtime) return a.vtime < b.vtime;
    const bHead = b.queue[0]!;
    return aHead.at !== bHead.at ? aHead.at < bHead.at : aHead.seq < bHead.seq;
  }
}
