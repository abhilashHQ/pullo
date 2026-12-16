import { describe, expect, it } from 'vitest';
import { loadExperiment } from '../src/config.ts';
import { gatewayEnv } from '../src/harness.ts';

describe('gatewayEnv', () => {
  it('gives each lane its own model and chains failover by provider/model', async () => {
    const config = await loadExperiment(new URL('../experiments/2-outage.json', import.meta.url));
    const arm = config.arms['gateway-failover'];
    if (arm?.mode !== 'gateway') throw new Error('expected a gateway arm');
    const upstreams = [
      { name: 'primary', baseURL: 'http://127.0.0.1:1/v1' },
      { name: 'secondary', baseURL: 'http://127.0.0.1:2/v1' },
    ];
    const env = gatewayEnv(config, arm, upstreams);
    expect(JSON.parse(env.GATEWAY_LANES)).toEqual([
      expect.objectContaining({ name: 'primary', models: ['bench-primary'], ceiling: 8 }),
      expect.objectContaining({ name: 'secondary', models: ['bench-secondary'], ceiling: 8 }),
    ]);
    expect(JSON.parse(env.FAILOVER_CHAINS)).toEqual({
      'openai/bench-primary': ['openai/bench-secondary'],
    });
    const prices = JSON.parse(env.GATEWAY_PRICES) as { models: Record<string, unknown> };
    expect(Object.keys(prices.models)).toEqual(['openai/bench-primary', 'openai/bench-secondary']);
    const noFailover = config.arms['gateway-no-failover'];
    if (noFailover?.mode !== 'gateway') throw new Error('expected a gateway arm');
    expect(JSON.parse(gatewayEnv(config, noFailover, upstreams).FAILOVER_CHAINS)).toEqual({});
  });
});
