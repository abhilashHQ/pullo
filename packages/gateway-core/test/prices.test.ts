import { describe, expect, it } from 'vitest';
import { loadLLMConfig, type Usage } from '@pullo/llm';
import prices from '@pullo/llm/prices.json' with { type: 'json' };
import { parsePriceTable, priceCall } from '../src/prices.ts';

const usage = (u: Partial<Usage>): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...u,
});

const table = parsePriceTable({
  version: 'v1',
  models: {
    'p/m': {
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
      over: { promptTokens: 1000, input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 },
    },
  },
});

describe('priceCall', () => {
  it('prices each token class in micro-USD with the table version', () => {
    expect(
      priceCall(
        table,
        'p/m',
        usage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 500, cacheWriteTokens: 200 }),
      ),
    ).toEqual({ microUsd: 300 + 150 + 150 + 750, version: 'v1' });
  });

  it('switches to the long-prompt rates once input plus cache exceeds the threshold', () => {
    expect(priceCall(table, 'p/m', usage({ inputTokens: 1000, outputTokens: 1 }))!.microUsd).toBe(
      3015,
    );
    expect(
      priceCall(table, 'p/m', usage({ inputTokens: 1, cacheReadTokens: 1000, outputTokens: 1 }))!
        .microUsd,
    ).toBe(6 + 600 + 30);
  });

  it('rounds to whole micro-USD', () => {
    const cheap = parsePriceTable({
      version: 'v',
      models: { 'p/c': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
    });
    expect(priceCall(cheap, 'p/c', usage({ inputTokens: 3 }))!.microUsd).toBe(0);
    expect(priceCall(cheap, 'p/c', usage({ inputTokens: 7 }))!.microUsd).toBe(1);
  });

  it('returns undefined for an unpriced model', () => {
    expect(priceCall(table, 'p/other', usage({ inputTokens: 1 }))).toBeUndefined();
  });
});

describe('packages/llm/prices.json', () => {
  const parsed = parsePriceTable(prices);

  it('prices every default model', () => {
    for (const provider of ['mock', 'anthropic'] as const) {
      const { model } = loadLLMConfig({ LLM_PROVIDER: provider });
      expect(parsed.models[`${provider}/${model}`]).toBeDefined();
    }
  });

  it('makes mock free', () => {
    expect(priceCall(parsed, 'mock/mock', usage({ inputTokens: 1e6, outputTokens: 1e6 }))).toEqual({
      microUsd: 0,
      version: parsed.version,
    });
  });
});

describe('parsePriceTable', () => {
  it('rejects negative or missing rates', () => {
    expect(() =>
      parsePriceTable({ version: 'v', models: { 'p/m': { input: -1, output: 0, cacheRead: 0 } } }),
    ).toThrow();
  });
});
