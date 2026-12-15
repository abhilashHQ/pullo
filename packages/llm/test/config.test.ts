import { describe, expect, it } from 'vitest';
import { createLLM, createProvider, loadGatewayConfig, loadLLMConfig } from '../src/config.ts';

describe('loadLLMConfig', () => {
  it('defaults to the mock provider', () => {
    expect(loadLLMConfig({})).toMatchObject({ provider: 'mock', model: 'mock' });
  });

  it('defaults anthropic to haiku', () => {
    expect(loadLLMConfig({ LLM_PROVIDER: 'anthropic' })).toMatchObject({
      model: 'claude-haiku-5-5',
    });
  });

  it('requires a model for gemini and openrouter', () => {
    expect(() => loadLLMConfig({ LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' })).toThrow(
      /LLM_MODEL/,
    );
  });

  it('requires the matching api key', () => {
    expect(() => loadLLMConfig({ LLM_PROVIDER: 'openrouter', LLM_MODEL: 'x' })).toThrow(
      /OPENROUTER_API_KEY/,
    );
  });

  it('treats blank values as unset', () => {
    expect(loadLLMConfig({ LLM_PROVIDER: '', LLM_MODEL: '' })).toMatchObject({ provider: 'mock' });
  });

  it('rejects unknown providers', () => {
    expect(() => loadLLMConfig({ LLM_PROVIDER: 'llama' })).toThrow();
  });

  it('builds an openai-compatible provider for gemini', () => {
    const provider = createProvider(
      loadLLMConfig({ LLM_PROVIDER: 'gemini', LLM_MODEL: 'gemini-x', GEMINI_API_KEY: 'k' }),
    );
    expect(provider).toMatchObject({ provider: 'gemini', model: 'gemini-x' });
  });
});

describe('loadGatewayConfig', () => {
  it('is off without GATEWAY_URLS', () => {
    expect(loadGatewayConfig({})).toBeUndefined();
  });

  it('splits the replica list and needs the token', () => {
    expect(
      loadGatewayConfig({ GATEWAY_URLS: 'http://a:3002, http://b:3002', GATEWAY_TOKEN: 't' }),
    ).toEqual({ urls: ['http://a:3002', 'http://b:3002'], token: 't' });
    expect(() => loadGatewayConfig({ GATEWAY_URLS: 'http://a' })).toThrow();
  });

  it('lets a gateway caller name a provider without holding its key', () => {
    expect(() => loadLLMConfig({ LLM_PROVIDER: 'openai', LLM_MODEL: 'm' })).toThrow();
    expect(
      loadLLMConfig({ LLM_PROVIDER: 'openai', LLM_MODEL: 'm' }, { requireKey: false }),
    ).toMatchObject({ provider: 'openai', model: 'm', apiKey: undefined });
  });
});

describe('createLLM', () => {
  it('goes straight to the provider without GATEWAY_URLS', () => {
    const llm = createLLM({ LLM_PROVIDER: 'mock' }, { model: 'm2' }, { tenantId: 't' });
    expect(llm).toMatchObject({ provider: 'mock', model: 'm2' });
    expect(llm.retriesInside).toBeUndefined();
  });

  it('goes through the gateway with GATEWAY_URLS, holding no provider key', () => {
    const llm = createLLM(
      { LLM_PROVIDER: 'gemini', GATEWAY_URLS: 'http://gw:3002', GATEWAY_TOKEN: 't' },
      { model: 'g' },
      { tenantId: 't' },
    );
    expect(llm).toMatchObject({ provider: 'gemini', model: 'g', retriesInside: true });
  });
});
