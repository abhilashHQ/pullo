import type { ProviderName } from '@pullo/llm';
import { z } from 'zod';

const PROVIDERS = [
  'mock',
  'anthropic',
  'openai',
  'gemini',
  'openrouter',
] as const satisfies readonly ProviderName[];

const laneSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    provider: z.enum(PROVIDERS),
    keyEnv: z.string().trim().min(1).optional(),
    baseURL: z.url().optional(),
    ceiling: z.number().int().positive(),
    models: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine((l) => l.provider === 'mock' || l.keyEnv, {
    message: 'keyEnv is required',
    path: ['keyEnv'],
  });

export type LaneConfig = {
  /** Defaults to the provider. */
  name: string;
  provider: ProviderName;
  keyEnv?: string;
  baseURL?: string;
  /** This replica's share: floor(totalCeiling / replicas), at least 1. */
  ceiling: number;
  /** The configured fleet-wide ceiling. */
  totalCeiling: number;
  /** Models this lane serves; all of the provider's models when absent. */
  models?: string[];
};

/** Parses GATEWAY_LANES, a JSON array of lanes, splitting each ceiling across the replicas. */
export function parseLanes(json: string, replicas: number): LaneConfig[] {
  if (!Number.isInteger(replicas) || replicas < 1) {
    throw new RangeError(`replicas must be a positive integer, got ${replicas}`);
  }
  const lanes = z.array(laneSchema).min(1).parse(JSON.parse(json));
  const seen = new Set<string>();
  return lanes.map(({ name, provider, keyEnv, baseURL, ceiling, models }) => {
    const laneName = name ?? provider;
    if (seen.has(laneName)) throw new Error(`duplicate lane "${laneName}"`);
    seen.add(laneName);
    return {
      name: laneName,
      provider,
      ...(keyEnv ? { keyEnv } : {}),
      ...(baseURL ? { baseURL } : {}),
      ceiling: Math.max(1, Math.floor(ceiling / replicas)),
      totalCeiling: ceiling,
      ...(models ? { models } : {}),
    };
  });
}

/** The lane a "provider/model" call enters: the first lane of that provider that serves the model. */
export function laneFor(lanes: readonly LaneConfig[], modelKey: string): LaneConfig | undefined {
  const slash = modelKey.indexOf('/');
  if (slash < 0) return undefined;
  const provider = modelKey.slice(0, slash);
  const model = modelKey.slice(slash + 1);
  return lanes.find((l) => l.provider === provider && (!l.models || l.models.includes(model)));
}
