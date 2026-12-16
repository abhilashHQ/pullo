import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createAnthropicProvider } from './providers/anthropic.ts';
import { createGatewayProvider } from './providers/gateway.ts';
import { byStep, createMockProvider, withLatency } from './providers/mock.ts';
import { createOpenAICompatibleProvider } from './providers/openai-compatible.ts';
import type { LLMConfig, LLMProvider, LLMScope, MockTurn, ProviderName } from './types.ts';

const PROVIDER_NAMES = {
  mock: 'mock',
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'gemini',
  openrouter: 'openrouter',
} as const satisfies { [K in ProviderName]: K };

export const PROVIDERS: readonly ProviderName[] = Object.values(PROVIDER_NAMES);

const OPENAI_COMPATIBLE: Record<
  Exclude<ProviderName, 'mock' | 'anthropic'>,
  { baseURL: string; keyEnv: string; headers?: Record<string, string> }
> = {
  openai: { baseURL: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  gemini: {
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    keyEnv: 'GEMINI_API_KEY',
  },
  openrouter: {
    baseURL: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    headers: { 'X-Title': 'pullo' },
  },
};

const DEFAULT_MODEL: Partial<Record<ProviderName, string>> = {
  mock: 'mock',
  anthropic: 'claude-haiku-5-5',
};

const envSchema = z.object({
  LLM_PROVIDER: z.enum(PROVIDER_NAMES).default('mock'),
  LLM_MODEL: z.string().trim().optional(),
  LLM_BASE_URL: z.url().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  LLM_MOCK_SCRIPT: z.string().optional(),
  LLM_MOCK_LATENCY_MS: z.coerce.number().int().min(0).optional(),
});

const blankToUndefined = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));

/**
 * The provider and model from LLM_* settings. `requireKey: false` is for callers that go through
 * the gateway: they name a model but hold no provider key.
 */
export function loadLLMConfig(
  env: NodeJS.ProcessEnv = process.env,
  { requireKey = true }: { requireKey?: boolean } = {},
): LLMConfig {
  const parsed = envSchema.parse(blankToUndefined(env));
  const provider = parsed.LLM_PROVIDER;
  const model = parsed.LLM_MODEL || DEFAULT_MODEL[provider];
  if (!model) {
    throw new Error(`LLM_MODEL is required when LLM_PROVIDER=${provider}`);
  }

  let apiKey: string | undefined;
  if (provider === 'anthropic') apiKey = env.ANTHROPIC_API_KEY || undefined;
  if (provider !== 'mock' && provider !== 'anthropic') {
    const keyEnv = OPENAI_COMPATIBLE[provider].keyEnv;
    apiKey = env[keyEnv] || undefined;
    if (!apiKey && requireKey) {
      throw new Error(`${keyEnv} is required when LLM_PROVIDER=${provider}`);
    }
  }

  const mock =
    provider === 'mock'
      ? {
          ...(parsed.LLM_MOCK_SCRIPT
            ? {
                mockScript: JSON.parse(readFileSync(parsed.LLM_MOCK_SCRIPT, 'utf8')) as MockTurn[],
              }
            : {}),
          ...(parsed.LLM_MOCK_LATENCY_MS ? { mockLatencyMs: parsed.LLM_MOCK_LATENCY_MS } : {}),
        }
      : {};

  return {
    provider,
    model,
    apiKey,
    baseURL: parsed.LLM_BASE_URL,
    timeoutMs: parsed.LLM_TIMEOUT_MS,
    ...mock,
  };
}

const gatewaySchema = z.object({
  GATEWAY_URLS: z
    .string()
    .transform((v) =>
      v
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url()).min(1)),
  GATEWAY_TOKEN: z.string().min(1),
});

/** Where the gateway is, when GATEWAY_URLS is set; without it callers use providers directly. */
export function loadGatewayConfig(
  env: NodeJS.ProcessEnv = process.env,
): { urls: string[]; token: string } | undefined {
  if (!env.GATEWAY_URLS) return undefined;
  const parsed = gatewaySchema.parse(env);
  return { urls: parsed.GATEWAY_URLS, token: parsed.GATEWAY_TOKEN };
}

export function createProvider(config: LLMConfig): LLMProvider {
  const common = {
    model: config.model,
    ...(config.baseURL ? { baseURL: config.baseURL } : {}),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  };

  switch (config.provider) {
    case 'mock': {
      const mock = createMockProvider(
        config.mockScript?.length
          ? byStep(config.mockScript)
          : () => ({ content: [{ type: 'text', text: 'ok' }] }),
        config.model,
      );
      return config.mockLatencyMs ? withLatency(mock, config.mockLatencyMs) : mock;
    }
    case 'anthropic':
      return createAnthropicProvider({
        ...common,
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      });
    default: {
      const preset = OPENAI_COMPATIBLE[config.provider];
      return createOpenAICompatibleProvider({
        baseURL: preset.baseURL,
        ...common,
        provider: config.provider,
        apiKey: config.apiKey ?? '',
        ...(preset.headers ? { headers: preset.headers } : {}),
      });
    }
  }
}

/**
 * The model for one caller, from LLM_* settings with per-run overrides: through the gateway when
 * GATEWAY_URLS is set (retries and failover live there, so don't wrap it in withRetry), otherwise
 * straight to the provider with its key from the env.
 */
export function createLLM(
  env: NodeJS.ProcessEnv,
  overrides: { provider?: unknown; model?: unknown },
  scope: LLMScope,
): LLMProvider {
  const merged = {
    ...env,
    ...(typeof overrides.provider === 'string' ? { LLM_PROVIDER: overrides.provider } : {}),
    ...(typeof overrides.model === 'string' ? { LLM_MODEL: overrides.model } : {}),
  };
  const gateway = loadGatewayConfig(env);
  if (!gateway) return createProvider(loadLLMConfig(merged));
  const { provider, model } = loadLLMConfig(merged, { requireKey: false });
  return createGatewayProvider({ ...gateway, ...scope, provider, model });
}
