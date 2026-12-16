import { hostname } from 'node:os';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  GATEWAY_TOKEN: z.string().min(8),
  /** JSON array of lanes: provider, keyEnv, baseURL, ceiling, models (gateway-core parseLanes). */
  GATEWAY_LANES: z.string().min(1),
  GATEWAY_REPLICAS: z.coerce.number().int().positive().default(1),
  /** Names this replica in ledger rows and logs. */
  GATEWAY_REPLICA: z.string().min(1).default(hostname()),
  /** JSON object of "provider/model" to its ordered same-class fallbacks. */
  FAILOVER_CHAINS: z.string().min(1).default('{}'),
  /** JSON price table replacing the one @vouch/llm ships, for lanes serving models it doesn't price. */
  GATEWAY_PRICES: z.string().min(1).optional(),
  /** Weights, budgets and the usage ledger; without it every tenant weighs 1 and has no budget. */
  DATABASE_URL: z.string().min(1).optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  /** How often this replica releases reservations whose calls crashed. */
  LEDGER_SWEEP_MS: z.coerce.number().int().positive().default(30_000),
});

export type Env = z.infer<typeof envSchema>;

const blankToUndefined = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));

export const loadEnv = (env: NodeJS.ProcessEnv = process.env) =>
  envSchema.parse(blankToUndefined(env));
