import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { z } from 'zod';

// compose passes an unset variable through as an empty string
const optionalUrl = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());

// Neon's pooler is PgBouncer in transaction mode, so a LISTEN through it can silently stop. The
// host is read by pg's own parser, the one the listener connects with, so a host query parameter,
// percent-encoding or case can't hide the pooler.
const pooled = (url: string) => {
  let host: string;
  try {
    host = new pg.Client({ connectionString: url }).host;
  } catch {
    return false;
  }
  const labels = (host ?? '').toLowerCase().replace(/\.$/, '').split('.');
  return (
    labels.length > 2 &&
    labels.slice(-2).join('.') === 'neon.tech' &&
    labels[0]!.endsWith('-pooler')
  );
};

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_UNPOOLED: optionalUrl,
  LISTEN_DATABASE_URL: optionalUrl,
  SCHED_POLICY: z.enum(['fifo', 'sfq']).default('sfq'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  SANDBOX_IMAGE: z.string().min(1).default('vouch-sandbox:dev'),
  SANDBOX_RUNTIME: z.enum(['runc', 'runsc']).optional(),
  SPOT_INTERRUPTION_POLL: z.enum(['0', '1']).default('0'),
  WORKER_ID: z
    .string()
    .min(1)
    .default(`${hostname()}-${randomUUID().slice(0, 8)}`),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(1),
  ALLOW_FILE_REPOS: z.stringbool().default(false),
  TOKEN_BUDGET: z.coerce.number().int().min(10_000).default(500_000),
  JANITOR_INTERVAL_MS: z.coerce.number().int().min(5000).default(60_000),
  INSTALL_CACHE_DIR: z.string().default(join(homedir(), '.cache', 'vouch', 'installs')),
  INSTALL_CACHE_MAX_MB: z.coerce.number().int().min(0).default(10_240),
  SESSION_SANDBOXES_MAX: z.coerce.number().int().min(0).default(2),
  SESSION_SANDBOX_IDLE_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .default(10 * 60_000),
  LEASE_MS: z.coerce.number().int().min(1000).default(30_000),
  APPROVAL_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .default(10 * 60_000),
  CODEX_AUTH_PATH: z.string().default(join(homedir(), '.codex', 'auth.json')),
  CODEX_MODEL: z.string().min(1).optional(),
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().optional(),
});

type Env = z.infer<typeof envSchema>;

export const listenUrl = (env: Env) =>
  env.LISTEN_DATABASE_URL ?? env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL;

export const loadEnv = (env: NodeJS.ProcessEnv = process.env) =>
  envSchema
    .refine((e) => !pooled(listenUrl(e)), {
      message:
        'DATABASE_URL goes through the Neon pooler, which cannot hold a LISTEN; set DATABASE_URL_UNPOOLED to the direct connection string',
      path: ['DATABASE_URL_UNPOOLED'],
    })
    .parse(env);
