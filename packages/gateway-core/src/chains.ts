/** "provider/model" to its ordered same-class fallbacks. */
export type Chains = Record<string, string[]>;

/**
 * The first of [primary, ...chains[primary]] not yet tried, or undefined when the chain is spent.
 * Callers add a model to `tried` once it has used its tries or its lane's breaker is open.
 */
export function nextInChain(
  chains: Chains,
  primary: string,
  tried: ReadonlySet<string>,
): string | undefined {
  return [primary, ...(chains[primary] ?? [])].find((key) => !tried.has(key));
}

export function parseChains(json: string): Chains {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('FAILOVER_CHAINS must be an object of "provider/model" to string[]');
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
      throw new Error(`FAILOVER_CHAINS["${key}"] must be a string array`);
    }
  }
  return parsed as Chains;
}
