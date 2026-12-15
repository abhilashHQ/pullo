import { LLMError } from '@pullo/llm';
import { describe, expect, it } from 'vitest';
import { isTransientInfra } from '../src/transient.ts';

describe('isTransientInfra', () => {
  it.each([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EPIPE',
    'EAI_AGAIN',
    'ENOTFOUND',
    'ECONNABORTED',
    '08006',
    '08P01',
    '57P01',
    '57P02',
    '57P03',
  ])('recognizes %s', (code) => {
    expect(isTransientInfra({ code })).toBe(true);
  });

  it('recognizes a pg connection reset wrapped by Drizzle', () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(isTransientInfra(new Error('Failed query', { cause }))).toBe(true);
  });

  it.each([
    new Error('Connection terminated unexpectedly'),
    new Error('Connection is closed.'),
    Object.assign(new Error('retry limit'), { name: 'MaxRetriesPerRequestError' }),
  ])('recognizes $name: $message', (err) => {
    expect(isTransientInfra(err)).toBe(true);
  });

  it.each([
    new Error('read ECONNRESET'),
    { code: '23505' },
    { code: '08' },
    { code: '57P04' },
    null,
    new LLMError({
      provider: 'mock',
      kind: 'network',
      message: 'Connection terminated',
      cause: { code: 'ECONNRESET' },
    }),
  ])('rejects unrelated errors and model failures (%#)', (err) => {
    expect(isTransientInfra(err)).toBe(false);
  });

  it('treats a lost hop to the gateway as infra', () => {
    const lost = new LLMError({
      provider: 'gateway',
      kind: 'network',
      message: 'the gateway stream ended without a response',
      infra: true,
    });
    expect(isTransientInfra(lost)).toBe(true);
    expect(isTransientInfra(new Error('wrapped', { cause: lost }))).toBe(true);
  });

  it('stops on a circular cause', () => {
    const err = new Error('cycle');
    err.cause = err;
    expect(isTransientInfra(err)).toBe(false);
  });
});
