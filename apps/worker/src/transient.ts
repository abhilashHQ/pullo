import { LLMError } from '@pullo/llm';

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  '57P01',
  '57P02',
  '57P03',
]);

export function isTransientInfra(err: unknown): boolean {
  const seen = new Set<object>();
  while (err && typeof err === 'object' && !seen.has(err)) {
    // a lost hop to the gateway is infra; anything the provider (or gateway) answered is not
    if (err instanceof LLMError) return err.infra;
    seen.add(err);
    const { code, message, name, cause } = err as Record<string, unknown>;
    if (typeof code === 'string' && (TRANSIENT_CODES.has(code) || /^08[A-Z0-9]{3}$/.test(code)))
      return true;
    if (typeof message === 'string' && message.startsWith('Connection terminated')) return true;
    if (message === 'Connection is closed.' || name === 'MaxRetriesPerRequestError') return true;
    err = cause;
  }
  return false;
}
