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
  /** Where each provider's rates were read, and when. */
  sources: z.record(z.string(), z.string()).optional(),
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

/** A model with no row in the price table: a call to it would be recorded as free. */
export class UnpricedModelError extends Error {
  readonly modelKey: string;
  constructor(modelKey: string, version: string) {
    super(`${modelKey} has no price in price table ${version}`);
    this.name = 'UnpricedModelError';
    this.modelKey = modelKey;
  }
}

export function isPriced(prices: PriceTable, modelKey: string): boolean {
  return Object.hasOwn(prices.models, modelKey);
}

/** Cost of one call in micro-USD, rounded to the nearest unit. Throws for an unpriced model. */
export function priceCall(
  prices: PriceTable,
  modelKey: string,
  usage: Usage,
): { microUsd: number; version: string } {
  if (!isPriced(prices, modelKey)) throw new UnpricedModelError(modelKey, prices.version);
  const price = prices.models[modelKey]!;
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
