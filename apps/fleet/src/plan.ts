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

export function capacity(input: Input) {
  const { arrivalRatePerS, serviceTimeS, queued, running, lastArrivalAt, now, params } = input;
  const recent = lastArrivalAt !== null && now - lastArrivalAt < params.idleToZeroS * 1000;
  const slots = Math.max(
    Math.ceil((arrivalRatePerS * serviceTimeS) / params.targetUtilization),
    queued + running,
  );
  const hosts = Math.ceil(slots / params.slotsPerHost) + (recent ? params.warmSpare : 0);
  const needed = !recent && queued + running === 0 ? 0 : Math.min(hosts, params.maxHosts);
  const active = input.hosts.filter(
    (host) => host.lifecycleState === 'InService' || host.lifecycleState === 'Pending',
  );
  const serving = active.filter((host) => !host.draining);
  const draining = active.filter((host) => host.draining);
  return { slots, needed, serving, draining };
}

export function plan(input: Input) {
  const { serving, draining, needed } = capacity(input);
  const minServing = Math.ceil((input.queued + input.running) / input.params.slotsPerHost);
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
