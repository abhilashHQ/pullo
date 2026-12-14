import type { Asg } from './asg.ts';
import type { Demand } from './demand.ts';
import { capacity, plan, type Params } from './plan.ts';

export type Dependencies = {
  demand(): Promise<Demand>;
  redis: {
    requestedAt(id: string): Promise<number | null>;
    isDrained(id: string): Promise<boolean>;
    requestDrain(id: string): Promise<void>;
    cancelDrain(id: string): Promise<void>;
  };
  asg: Asg;
};

export async function tick(deps: Dependencies, params: Params, dryRun: boolean) {
  const { asg, redis } = deps;
  const demand = await deps.demand();
  const group = dryRun ? { desired: 0, instances: [] } : await asg.describe();
  const hosts = await Promise.all(
    group.instances.map(async (instance) => {
      const id = instance.instanceId;
      const requestedAt = await redis.requestedAt(id);
      return {
        ...instance,
        busy: demand.busy[id] ?? 0,
        draining: requestedAt !== null,
        drained: requestedAt !== null && (await redis.isDrained(id)),
        ...(requestedAt !== null ? { requestedAt } : {}),
      };
    }),
  );
  const input = { ...demand, now: Date.now(), hosts, desired: group.desired, params };
  const { slots, needed, serving, draining } = capacity(input);
  const actions = plan(input);
  const report = {
    λ: demand.arrivalRatePerS,
    S: demand.serviceTimeS,
    queued: demand.queued,
    running: demand.running,
    slots,
    needed,
    serving: serving.length,
    draining: draining.length,
    actions,
    ...(dryRun ? { dryRun: true, assumedEmptyFleet: true } : {}),
  };
  if (dryRun) return report;
  for (const id of actions.undrain) await redis.cancelDrain(id);
  for (const id of actions.drain) await redis.requestDrain(id);
  for (const id of actions.terminate) await asg.terminate(id);
  if (actions.desiredHosts > group.desired - actions.terminate.length) {
    await asg.setDesired(actions.desiredHosts);
  }
  return report;
}
