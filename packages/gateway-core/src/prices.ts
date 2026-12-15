import type { Usage } from '@pullo/llm';
import { z } from 'zod';

const rates = z.object({
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0),
  cacheWrite: z.number().min(0),
});

const priceTableSchema = z.object({
  version: z.string().min(1),
  models: z.record(
    z.string(),
    rates.extend({
      /** Higher rates for a call whose prompt (input + cache read + cache write) exceeds promptTokens. */
      over: rates.extend({ promptTokens: z.number().int().positive() }).optional(),
    }),
  ),
});

export type ModelPrice = z.infer<typeof priceTableSchema>['models'][string];

/** USD per million tokens, keyed by "provider/model". */
export type PriceTable = z.infer<typeof priceTableSchema>;

export function parsePriceTable(data: unknown): PriceTable {
  return priceTableSchema.parse(data);
}

/** Cost of one call in micro-USD, rounded to the nearest unit; undefined for an unpriced model. */
export function priceCall(
  prices: PriceTable,
  modelKey: string,
  usage: Usage,
): { microUsd: number; version: string } | undefined {
  const price = prices.models[modelKey];
  if (!price) return undefined;
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const r = price.over && prompt > price.over.promptTokens ? price.over : price;
  // tokens x USD per Mtok is micro-USD.
  const microUsd =
    usage.inputTokens * r.input +
    usage.outputTokens * r.output +
    usage.cacheReadTokens * r.cacheRead +
    usage.cacheWriteTokens * r.cacheWrite;
  return { microUsd: Math.round(microUsd), version: prices.version };
}
