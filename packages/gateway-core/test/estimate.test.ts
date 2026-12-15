import { describe, expect, it } from 'vitest';
import type { Message } from '@pullo/llm';
import { estimateInputTokens, OutputEwma } from '../src/estimate.ts';

describe('estimateInputTokens', () => {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'hello world' }] }];

  it('is serialized chars / 4, rounded up', () => {
    const chars = JSON.stringify({ system: 'sys', messages }).length;
    expect(estimateInputTokens({ system: 'sys', messages })).toBe(Math.ceil(chars / 4));
  });

  it('counts tools', () => {
    const tools = [{ name: 'read', description: 'read a file', inputSchema: { type: 'object' } }];
    expect(estimateInputTokens({ system: 'sys', messages, tools })).toBeGreaterThan(
      estimateInputTokens({ system: 'sys', messages }),
    );
  });

  it('grows with the conversation', () => {
    const long = 'x'.repeat(4000);
    expect(
      estimateInputTokens({
        system: '',
        messages: [{ role: 'user', content: [{ type: 'text', text: long }] }],
      }),
    ).toBeGreaterThanOrEqual(1000);
  });
});

describe('OutputEwma', () => {
  it('starts at the initial value and moves alpha of the way to each sample', () => {
    const ewma = new OutputEwma(1000, 0.5);
    expect(ewma.value).toBe(1000);
    ewma.observe(200);
    expect(ewma.value).toBe(600);
  });

  it('converges on a steady output size', () => {
    const ewma = new OutputEwma(4096);
    for (let i = 0; i < 100; i++) ewma.observe(300);
    expect(ewma.value).toBeCloseTo(300, 3);
  });

  it('rejects an alpha outside (0, 1]', () => {
    expect(() => new OutputEwma(1, 0)).toThrow(RangeError);
    expect(() => new OutputEwma(1, 1.5)).toThrow(RangeError);
  });
});
