import type { Usage } from '@vouch/llm';
import { z } from 'zod';

/** USD per million tokens, to a thousandth, so a call is priced in exact integer arithmetic. */
const rate = z
  .number()
  .min(0)
  .refine((r) => Math.abs(r * 1000 - Math.round(r * 1000)) < 1e-6, {
    message: 'rates are USD per million tokens to at most 3 decimals',
  });

const rates = z.object({
  input: rate,
  output: rate,
  cacheRead: rate,
  cacheWrite: rate,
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
  // tokens x USD per Mtok is micro-USD; with rates in thousandths the sum is exact nano-USD
  const milli = (x: number) => Math.round(x * 1000);
  const nanoUsd =
    usage.inputTokens * milli(r.input) +
    usage.outputTokens * milli(r.output) +
    usage.cacheReadTokens * milli(r.cacheRead) +
    usage.cacheWriteTokens * milli(r.cacheWrite);
  return { microUsd: Math.floor((nanoUsd + 500) / 1000), version: prices.version };
}
