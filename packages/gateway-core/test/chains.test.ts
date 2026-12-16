import { describe, expect, it } from 'vitest';
import { nextInChain, parseChains } from '../src/chains.ts';

const chains = {
  'anthropic/claude-haiku-5-5': ['openai/gpt-mini', 'gemini/flash'],
};

describe('nextInChain', () => {
  it('starts at the primary', () => {
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', new Set())).toBe(
      'anthropic/claude-haiku-5-5',
    );
  });

  it('skips tried entries in order', () => {
    const tried = new Set(['anthropic/claude-haiku-5-5']);
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', tried)).toBe('openai/gpt-mini');
    tried.add('openai/gpt-mini');
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', tried)).toBe('gemini/flash');
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', new Set(['openai/gpt-mini']))).toBe(
      'anthropic/claude-haiku-5-5',
    );
    tried.add('gemini/flash');
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', tried)).toBeUndefined();
  });

  it('skips a fallback already tried out of order', () => {
    const tried = new Set(['anthropic/claude-haiku-5-5', 'gemini/flash']);
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', tried)).toBe('openai/gpt-mini');
    tried.add('openai/gpt-mini');
    expect(nextInChain(chains, 'anthropic/claude-haiku-5-5', tried)).toBeUndefined();
  });

  it('has nothing after a primary with no chain', () => {
    expect(nextInChain(chains, 'mock/mock', new Set())).toBe('mock/mock');
    expect(nextInChain(chains, 'mock/mock', new Set(['mock/mock']))).toBeUndefined();
  });
});

describe('parseChains', () => {
  it('parses an object of string arrays', () => {
    expect(parseChains(JSON.stringify(chains))).toEqual(chains);
  });

  it('rejects other shapes', () => {
    expect(() => parseChains('[]')).toThrow();
    expect(() => parseChains('{"a/b": "c/d"}')).toThrow(/string array/);
  });
});
