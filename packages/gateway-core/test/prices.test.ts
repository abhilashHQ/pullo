import { describe, expect, it } from 'vitest';
import { loadLLMConfig, type Usage } from '@vouch/llm';
import prices from '@vouch/llm/prices.json' with { type: 'json' };
import { parsePriceTable, priceCall, UnpricedModelError } from '../src/prices.ts';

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
    expect(priceCall(table, 'p/m', usage({ inputTokens: 1000, outputTokens: 1 })).microUsd).toBe(
      3015,
    );
    expect(
      priceCall(table, 'p/m', usage({ inputTokens: 1, cacheReadTokens: 1000, outputTokens: 1 }))
        .microUsd,
    ).toBe(6 + 600 + 30);
  });

  it('rounds to whole micro-USD', () => {
    const cheap = parsePriceTable({
      version: 'v',
      models: { 'p/c': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
    });
    expect(priceCall(cheap, 'p/c', usage({ inputTokens: 3 })).microUsd).toBe(0);
    expect(priceCall(cheap, 'p/c', usage({ inputTokens: 7 })).microUsd).toBe(1);
  });

  it('rounds the exact cost, without float error, half up', () => {
    const t = parsePriceTable({
      version: 'v',
      models: { 'p/m': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 } },
    });
    // 857 x 0.3 + 10 x 2.5 + 1280 x 0.03 = 320.5 exactly; float sums give 320.49999...
    expect(
      priceCall(t, 'p/m', usage({ inputTokens: 857, outputTokens: 10, cacheReadTokens: 1280 }))
        .microUsd,
    ).toBe(321);
  });

  it('rejects rates finer than a thousandth of a dollar per million tokens', () => {
    expect(() =>
      parsePriceTable({
        version: 'v',
        models: { 'p/m': { input: 0.0001, output: 0, cacheRead: 0, cacheWrite: 0 } },
      }),
    ).toThrow();
  });

  it('throws for an unpriced model instead of pricing it at zero', () => {
    expect(() => priceCall(table, 'p/other', usage({ inputTokens: 1 }))).toThrow(
      UnpricedModelError,
    );
    expect(() => priceCall(table, 'constructor', usage({}))).toThrow(UnpricedModelError);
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

  it('prices every model the deploy config and the eval name', () => {
    for (const key of [
      'gemini/gemini-3.1-flash-lite',
      'gemini/gemini-3.5-flash-lite',
      'gemini/gemini-2.5-flash-lite',
      'gemini/gemini-3-flash-preview',
    ]) {
      expect(parsed.models[key]).toBeDefined();
    }
  });

  it('prices cached tokens at the cached-input rate, below fresh input', () => {
    for (const [key, p] of Object.entries(parsed.models)) {
      if (key === 'mock/mock') continue;
      expect(p.cacheRead, key).toBeGreaterThan(0);
      expect(p.cacheRead, key).toBeLessThan(p.input);
    }
    const flashLite = priceCall(
      parsed,
      'gemini/gemini-3.1-flash-lite',
      usage({ inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 }),
    );
    expect(flashLite.microUsd).toBe(250_000 + 25_000 + 1_500_000);
  });

  it('cites a source for every provider it prices', () => {
    const providers = new Set(Object.keys(parsed.models).map((k) => k.split('/')[0]));
    providers.delete('mock');
    for (const p of providers) expect(parsed.sources?.[p!], p).toMatch(/^https:\/\//);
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
