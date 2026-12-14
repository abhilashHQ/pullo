import type { Instance } from './asg.ts';
import type { Demand } from './demand.ts';

export type Params = {
  slotsPerHost: number;
  targetUtilization: number;
  warmSpare: number;
  maxHosts: number;
  idleToZeroS: number;
  scaleInDelayS: number;
};

export type Host = Instance & {
  busy: number;
  draining: boolean;
  drained: boolean;
  requestedAt?: number;
};

export type Input = Omit<Demand, 'busy'> & {
  now: number;
  hosts: Host[];
  desired?: number;
  /** The most hosts needed at any tick within the scale-in delay. Draining stops above it. */
  peak?: number;
  params: Params;
};

/**
 * Demand a tenant can actually use: its arrival rate and backlog, each clipped to its
 * max_running. A capped tenant's flood can't buy hosts it isn't allowed to fill, but a cap lowered
 * below what's already running keeps room for those turns.
 */
function clippedDemand({ tenants, serviceTimeS, params }: Input) {
  let rate = 0;
  let backlog = 0;
  for (const t of tenants) {
    const cap = t.maxRunning ?? Infinity;
    rate += Math.min((t.arrivalRatePerS * serviceTimeS) / params.targetUtilization, cap);
    backlog += Math.max(t.occupied, Math.min(t.occupied + t.eligible, cap));
  }
  return { rateSlots: Math.ceil(rate), backlog };
}

export function capacity(input: Input) {
  const { lastArrivalAt, now, params } = input;
  const recent = lastArrivalAt !== null && now - lastArrivalAt < params.idleToZeroS * 1000;
  const { rateSlots, backlog } = clippedDemand(input);
  const slots = Math.max(rateSlots, backlog);
  const hosts = Math.ceil(slots / params.slotsPerHost) + (recent ? params.warmSpare : 0);
  const needed = !recent && backlog === 0 ? 0 : Math.min(hosts, params.maxHosts);
  const active = input.hosts.filter(
    (host) => host.lifecycleState === 'InService' || host.lifecycleState === 'Pending',
  );
  const serving = active.filter((host) => !host.draining);
  const draining = active.filter((host) => host.draining);
  return { slots, needed, serving, draining, backlog };
}

export function plan(input: Input) {
  const { serving, draining, needed, backlog } = capacity(input);
  const minServing = Math.ceil(backlog / input.params.slotsPerHost);
  // Scale out at once, scale in only below the recent peak, so a lull between Poisson bursts does
  // not drain a host the next burst needs.
  const keep = Math.max(needed, input.peak ?? 0, minServing);
  const drain = serving
    .sort((a, b) => a.busy - b.busy)
    .slice(0, Math.max(0, serving.length - keep))
    .map((host) => host.instanceId);
  const undrain = draining
    .filter((host) => !host.drained)
    .sort((a, b) => (a.requestedAt ?? 0) - (b.requestedAt ?? 0))
    .slice(0, Math.max(0, needed - serving.length))
    .map((host) => host.instanceId);
  const terminate = draining.filter((host) => host.drained).map((host) => host.instanceId);
  const desired = input.desired ?? serving.length + draining.length;
  const desiredHosts = Math.max(desired - terminate.length, needed);
  return { desiredHosts, drain, undrain, terminate };
}
