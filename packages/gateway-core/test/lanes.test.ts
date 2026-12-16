import { describe, expect, it } from 'vitest';
import { laneFor, parseLanes } from '../src/lanes.ts';

const lanes = JSON.stringify([
  { provider: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY', ceiling: 10 },
  { name: 'oai-mini', provider: 'openai', keyEnv: 'OPENAI_API_KEY', ceiling: 3, models: ['m1'] },
  { provider: 'openai', keyEnv: 'OPENAI_KEY_2', ceiling: 8 },
  { provider: 'mock', ceiling: 1 },
]);

describe('parseLanes', () => {
  it('splits each ceiling across replicas, at least 1', () => {
    expect(parseLanes(lanes, 1).map((l) => l.ceiling)).toEqual([10, 3, 8, 1]);
    const three = parseLanes(lanes, 3);
    expect(three.map((l) => l.ceiling)).toEqual([3, 1, 2, 1]);
    expect(three.map((l) => l.totalCeiling)).toEqual([10, 3, 8, 1]);
  });

  it('names a lane after its provider by default', () => {
    expect(parseLanes(lanes, 1).map((l) => l.name)).toEqual([
      'anthropic',
      'oai-mini',
      'openai',
      'mock',
    ]);
  });

  it('rejects duplicate names, missing keys and bad replica counts', () => {
    expect(() =>
      parseLanes(
        JSON.stringify([
          { provider: 'mock', ceiling: 1 },
          { provider: 'mock', ceiling: 2 },
        ]),
        1,
      ),
    ).toThrow(/duplicate lane "mock"/);
    expect(() => parseLanes(JSON.stringify([{ provider: 'openai', ceiling: 1 }]), 1)).toThrow(
      /keyEnv/,
    );
    expect(() => parseLanes(JSON.stringify([{ provider: 'mock', ceiling: 0 }]), 1)).toThrow();
    expect(() => parseLanes(JSON.stringify([{ provider: 'nope', ceiling: 1 }]), 1)).toThrow();
    expect(() => parseLanes('[]', 1)).toThrow();
    expect(() => parseLanes(lanes, 0)).toThrow(RangeError);
  });
});

describe('laneFor', () => {
  const parsed = parseLanes(lanes, 1);

  it('picks the first lane of the provider that serves the model', () => {
    expect(laneFor(parsed, 'openai/m1')!.name).toBe('oai-mini');
    expect(laneFor(parsed, 'openai/m2')!.name).toBe('openai');
    expect(laneFor(parsed, 'anthropic/claude-haiku-5-5')!.name).toBe('anthropic');
  });

  it('keeps slashes in the model part', () => {
    const withRouter = parseLanes(
      JSON.stringify([{ provider: 'openrouter', keyEnv: 'K', ceiling: 2 }]),
      1,
    );
    expect(laneFor(withRouter, 'openrouter/anthropic/claude')!.name).toBe('openrouter');
  });

  it('finds nothing for an unknown provider or a bare model', () => {
    expect(laneFor(parsed, 'gemini/flash')).toBeUndefined();
    expect(laneFor(parsed, 'mock')).toBeUndefined();
  });
});
