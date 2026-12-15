import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const range = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);
const window = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);

const fault = z.discriminatedUnion('kind', [
  /** A 503 storm: each request in the window gets a 503 with probability `p`. */
  z.object({
    kind: z.literal('503'),
    startMs: z.number(),
    endMs: z.number(),
    p: z.number().min(0).max(1),
  }),
  /** A full outage: connections are reset with no HTTP response, a network error to clients. */
  z.object({ kind: z.literal('refuse'), startMs: z.number(), endMs: z.number() }),
]);

export const upstreamSchema = z.object({
  name: z.string(),
  port: z.number().int().nonnegative(),
  model: z.string(),
  /** The true concurrency limit over time: each step holds from `atMs` until the next one. */
  concurrency: z.array(z.object({ atMs: z.number(), limit: z.number().int().positive() })).min(1),
  /** Tokens per minute, prompt plus completion, as a token bucket that holds one minute. */
  tpm: z.number().positive().optional(),
  /** Bucket size in time: it holds `tpm * tpmWindowMs / 60s` tokens. Scaled with time. */
  tpmWindowMs: z.number().positive().default(60_000),
  /**
   * Retry-After on a concurrency 429 or a 503: a small fixed value, as OpenAI and Gemini send. A
   * TPM 429 instead says how long until the bucket has refilled enough for the rejected request.
   */
  retryAfterMs: z.number().nonnegative().default(1000),
  /** Time to answer a 429 or 503. */
  errorLatencyMs: z.number().nonnegative().default(20),
  latency: z.object({
    ttftMs: z.number().nonnegative(),
    msPerToken: z.number().nonnegative(),
    outputTokens: range,
    /** Lognormal sigma applied to the whole service time. */
    jitter: z.number().nonnegative(),
  }),
  faults: z.array(fault).default([]),
});

const tenantSchema = z.object({
  name: z.string(),
  /** Turns per second, Poisson. */
  rate: z.number().positive(),
  startMs: z.number().nonnegative(),
  endMs: z.number().positive(),
  weight: z.number().positive().default(1),
});

const armSchema = z.discriminatedUnion('mode', [
  /** No gateway: the openai-compatible provider in `withRetry`, straight at the primary. */
  z.object({
    mode: z.literal('direct'),
    retry: z
      .object({
        maxAttempts: z.number().int().positive().optional(),
        baseDelayMs: z.number().nonnegative().optional(),
        maxDelayMs: z.number().nonnegative().optional(),
      })
      .default({}),
  }),
  z.object({
    mode: z.literal('gateway'),
    replicas: z.number().int().positive(),
    failover: z.boolean(),
    /** Gateway lane ceiling (max concurrent) per upstream, before the split across replicas. */
    ceilings: z.record(z.string(), z.number().int().positive()),
  }),
]);

export const experimentSchema = z.object({
  name: z.string(),
  kind: z.enum(['noisy-neighbour', 'outage', 'aimd', 'replicas']),
  description: z.string().optional(),
  durationMs: z.number().positive(),
  /** After the last arrival, how long in-flight turns get before they are aborted. */
  drainMs: z.number().nonnegative(),
  tenants: z.array(tenantSchema).min(1),
  turn: z.object({
    calls: range,
    systemChars: z.number().int().nonnegative(),
    taskChars: z.number().int().nonnegative(),
    toolResultChars: range,
    thinkMs: range,
    maxTokens: z.number().int().positive(),
  }),
  upstreams: z.array(upstreamSchema).min(1),
  /** Upstream names in failover order; the first is the primary every call asks for. */
  chain: z.array(z.string()).min(1),
  arms: z.record(z.string(), armSchema),
  seeds: z.array(z.number().int()).min(1),
  windows: z
    .object({
      /** Experiment 2: the 503 storm, where retry amplification is measured. */
      storm: window.optional(),
      /** Experiment 1 and 4: where per-tenant waits and shares are measured. */
      measure: window.optional(),
      /** Experiment 3: steady-state windows, each under one true limit. */
      steady: z.array(window).optional(),
    })
    .default({}),
});

export type UpstreamConfig = z.infer<typeof upstreamSchema>;
export type ExperimentConfig = z.infer<typeof experimentSchema>;
export type ArmConfig = ExperimentConfig['arms'][string];
export type TurnShape = ExperimentConfig['turn'];
export type Fault = UpstreamConfig['faults'][number];

export async function loadExperiment(path: string | URL): Promise<ExperimentConfig> {
  return experimentSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

/**
 * Compresses time by `factor` (0.1 = ten times faster) for local smoke runs: every duration,
 * window and latency shrinks, every rate grows, so the load shape stays the same.
 */
export function scaleExperiment(config: ExperimentConfig, factor: number): ExperimentConfig {
  if (factor === 1) return config;
  if (!(factor > 0)) throw new Error('scale must be positive');
  const t = (ms: number) => ms * factor;
  const w = ([a, b]: [number, number]): [number, number] => [t(a), t(b)];
  return {
    ...config,
    durationMs: t(config.durationMs),
    drainMs: t(config.drainMs),
    tenants: config.tenants.map((x) => ({
      ...x,
      rate: x.rate / factor,
      startMs: t(x.startMs),
      endMs: t(x.endMs),
    })),
    turn: { ...config.turn, thinkMs: w(config.turn.thinkMs) },
    upstreams: config.upstreams.map((u) => ({
      ...u,
      concurrency: u.concurrency.map((s) => ({ ...s, atMs: t(s.atMs) })),
      ...(u.tpm !== undefined ? { tpm: u.tpm / factor } : {}),
      tpmWindowMs: t(u.tpmWindowMs),
      retryAfterMs: t(u.retryAfterMs),
      errorLatencyMs: t(u.errorLatencyMs),
      latency: { ...u.latency, ttftMs: t(u.latency.ttftMs), msPerToken: t(u.latency.msPerToken) },
      faults: u.faults.map((f) => ({ ...f, startMs: t(f.startMs), endMs: t(f.endMs) })),
    })),
    arms: Object.fromEntries(
      Object.entries(config.arms).map(([name, arm]) => [
        name,
        arm.mode === 'direct'
          ? {
              ...arm,
              retry: {
                ...arm.retry,
                baseDelayMs: t(arm.retry.baseDelayMs ?? 1000),
                maxDelayMs: t(arm.retry.maxDelayMs ?? 30_000),
              },
            }
          : arm,
      ]),
    ),
    windows: {
      ...(config.windows.storm ? { storm: w(config.windows.storm) } : {}),
      ...(config.windows.measure ? { measure: w(config.windows.measure) } : {}),
      ...(config.windows.steady ? { steady: config.windows.steady.map(w) } : {}),
    },
  };
}
