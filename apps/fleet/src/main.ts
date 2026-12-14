import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { createDb } from '@pullo/db';
import { cancelDrain, createRedis, drainKey, isDrained, requestDrain } from '@pullo/queue';
import { gauge, startTelemetry } from '@pullo/telemetry';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { autoScalingGroup } from './asg.ts';
import { demandSql, type Demand } from './demand.ts';
import { tick, type Dependencies, type Sample } from './tick.ts';

const env = z
  .object({
    ASG_NAME: z.string().min(1),
    AWS_REGION: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    FLEET_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
    FLEET_DRY_RUN: z.enum(['0', '1']).default('0'),
    FLEET_SLOTS_PER_HOST: z.coerce.number().int().positive().default(2),
    FLEET_TARGET_UTILIZATION: z.coerce.number().positive().max(1).default(0.7),
    FLEET_WARM_SPARE: z.coerce.number().int().nonnegative().default(0),
    FLEET_MAX_HOSTS: z.coerce.number().int().nonnegative().default(3),
    FLEET_IDLE_TO_ZERO_S: z.coerce.number().int().nonnegative().default(600),
    FLEET_SCALE_IN_DELAY_S: z.coerce.number().int().nonnegative().default(300),
  })
  .parse(process.env);

const params = {
  slotsPerHost: env.FLEET_SLOTS_PER_HOST,
  targetUtilization: env.FLEET_TARGET_UTILIZATION,
  warmSpare: env.FLEET_WARM_SPARE,
  maxHosts: env.FLEET_MAX_HOSTS,
  idleToZeroS: env.FLEET_IDLE_TO_ZERO_S,
  scaleInDelayS: env.FLEET_SCALE_IN_DELAY_S,
};
const telemetry = startTelemetry('pullo-fleet');
const { pool } = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
// A controller tick can retry on the next interval instead of blocking behind an outage.
redis.options.maxRetriesPerRequest = 1;
const client = new AutoScalingClient({ region: env.AWS_REGION });
const deps: Dependencies = {
  asg: autoScalingGroup(client, env.ASG_NAME),
  async demand() {
    const { rows } = await pool.query<Demand>(demandSql);
    return rows[0]!;
  },
  redis: {
    async requestedAt(id) {
      const value = await redis.get(drainKey(id));
      return value === null ? null : Number(value);
    },
    isDrained: (id) => isDrained(redis, id),
    requestDrain: (id) => requestDrain(redis, id),
    cancelDrain: (id) => cancelDrain(redis, id),
  },
};

let last: Awaited<ReturnType<typeof tick>> | undefined;
const history: Sample[] = [];
gauge('pullo.fleet.hosts.desired', 'Planned group capacity', (observe) => {
  if (last) observe(last.actions.desiredHosts);
});
gauge('pullo.fleet.hosts.serving', 'Serving sandbox hosts', (observe) => {
  if (last) observe(last.serving);
});
gauge('pullo.fleet.hosts.draining', 'Hosts asked to drain', (observe) => {
  if (last) observe(last.draining);
});
gauge('pullo.fleet.slots.needed', 'Turn slots needed before the host cap', (observe) => {
  if (last) observe(last.slots);
});

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
while (!stop.signal.aborted) {
  const started = Date.now();
  try {
    last = await tick(deps, params, env.FLEET_DRY_RUN === '1', history);
    console.log(JSON.stringify(last));
  } catch (err) {
    console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
  const delay = Math.max(0, env.FLEET_INTERVAL_MS - (Date.now() - started));
  await sleep(delay, undefined, { signal: stop.signal }).catch(() => {});
}
redis.disconnect();
client.destroy();
await Promise.all([pool.end(), telemetry.shutdown()]);
