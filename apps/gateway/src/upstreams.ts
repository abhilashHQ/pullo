import type { LaneConfig } from '@pullo/gateway-core';
import { createProvider, loadLLMConfig, type LLMProvider } from '@pullo/llm';
import type { Upstreams } from './gateway.ts';

/**
 * Real providers from packages/llm, one per lane and model, keyed from the env var the lane names.
 * Mock lanes take LLM_MOCK_SCRIPT and LLM_MOCK_LATENCY_MS, and get a fresh provider per call so
 * the mock's call log doesn't grow for the life of the process.
 */
export function providerUpstreams(
  lanes: readonly LaneConfig[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Upstreams {
  for (const lane of lanes) {
    if (lane.keyEnv && !env[lane.keyEnv]) {
      throw new Error(`lane ${lane.name} needs ${lane.keyEnv} in the environment`);
    }
  }
  const mock = lanes.some((l) => l.provider === 'mock')
    ? loadLLMConfig({ ...env, LLM_PROVIDER: 'mock', LLM_MODEL: 'mock' })
    : undefined;
  const cache = new Map<string, LLMProvider>();

  return (lane, model) => {
    if (lane.provider === 'mock') return createProvider({ ...mock!, model });
    const key = `${lane.name}\0${model}`;
    let provider = cache.get(key);
    if (!provider) {
      provider = createProvider({
        provider: lane.provider,
        model,
        apiKey: lane.keyEnv ? env[lane.keyEnv] : undefined,
        baseURL: lane.baseURL,
        timeoutMs,
      });
      cache.set(key, provider);
    }
    return provider;
  };
}
