import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, createTenant, tenantByName } from '@vouch/db';
import shipped from '@vouch/llm/prices.json' with { type: 'json' };
import { createDirectClient, createGatewayClient, type ModelClient } from './clients.ts';
import type { ArmConfig, ExperimentConfig } from './config.ts';
import {
  joinCalls,
  summarizeRun,
  type CallRecord,
  type LaneSample,
  type TurnRecord,
} from './metrics.ts';
import { startFakeUpstream, type FakeUpstream } from './upstream.ts';
import { Conversation, filler, planTurns, type PlannedTurn } from './workload.ts';

export const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

export const logger = (tag: string) => (line: string) =>
  console.log(`[${tag} ${new Date().toISOString().slice(11, 23)}] ${line}`);

const FAKE_PROVIDER = 'openai';
const KEY_ENV = 'BENCH_UPSTREAM_KEY';
/** The gateway refuses unpriced models; fake upstreams cost what this real model does. */
const PRICED_LIKE = 'openai/gpt-5.4-mini';

/** `GATEWAY_LANES` and `FAILOVER_CHAINS` for an arm, pointing at the fake upstreams. */
export function gatewayEnv(
  config: ExperimentConfig,
  arm: Extract<ArmConfig, { mode: 'gateway' }>,
  upstreams: { name: string; baseURL: string }[],
) {
  const lanes = config.upstreams.map((u) => ({
    name: u.name,
    provider: FAKE_PROVIDER,
    models: [u.model],
    keyEnv: KEY_ENV,
    baseURL: upstreams.find((x) => x.name === u.name)!.baseURL,
    ceiling: arm.ceilings[u.name] ?? u.concurrency[0]!.limit,
  }));
  const id = (name: string) => {
    const u = config.upstreams.find((x) => x.name === name);
    if (!u) throw new Error(`chain names unknown upstream ${name}`);
    return `${FAKE_PROVIDER}/${u.model}`;
  };
  const [primary, ...rest] = config.chain;
  const chains = arm.failover && rest.length ? { [id(primary!)]: rest.map(id) } : {};
  return {
    GATEWAY_LANES: JSON.stringify(lanes),
    GATEWAY_REPLICAS: String(arm.replicas),
    FAILOVER_CHAINS: JSON.stringify(chains),
    GATEWAY_PRICES: JSON.stringify({
      version: `bench:${shipped.version}`,
      models: Object.fromEntries(
        config.upstreams.map((u) => [
          `${FAKE_PROVIDER}/${u.model}`,
          shipped.models[PRICED_LIKE as keyof typeof shipped.models],
        ]),
      ),
    }),
    [KEY_ENV]: 'bench',
  };
}

function waitForPort(port: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const attempt = () => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`nothing listening on ${port}`));
        else setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

export type GatewayOptions = {
  /** Gateways already running (the arm's env must match). Otherwise the harness spawns them. */
  urls?: string[];
  command?: string[];
  basePort?: number;
  token?: string;
  databaseUrl?: string;
};

async function spawnGateways(
  config: ExperimentConfig,
  arm: Extract<ArmConfig, { mode: 'gateway' }>,
  upstreams: FakeUpstream[],
  opts: GatewayOptions,
  log: (line: string) => void,
) {
  const env = gatewayEnv(config, arm, upstreams);
  const command = opts.command ?? ['node', join(REPO_ROOT, 'apps', 'gateway', 'src', 'main.ts')];
  const basePort = opts.basePort ?? 18_080;
  const procs: ChildProcess[] = [];
  const urls: string[] = [];
  for (let i = 0; i < arm.replicas; i++) {
    const port = basePort + i;
    const child = spawn(command[0]!, command.slice(1), {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...env,
        GATEWAY_TOKEN: opts.token ?? 'bench-token',
        PORT: String(port),
        GATEWAY_REPLICA: `r${i + 1}`,
        ...(opts.databaseUrl ? { DATABASE_URL: opts.databaseUrl } : {}),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.once('exit', (code) => log(`gateway r${i + 1} exited ${code}`));
    procs.push(child);
    urls.push(`http://127.0.0.1:${port}`);
  }
  await Promise.all(urls.map((_, i) => waitForPort(basePort + i, 60_000)));
  log(`gateways up: ${urls.join(', ')}`);
  return {
    urls,
    stop: async () => {
      for (const p of procs) p.kill('SIGTERM');
      await sleep(1000);
    },
  };
}

/** Tenant ids the gateway knows: real rows (with weights) when there is a database. */
async function tenantIds(config: ExperimentConfig, databaseUrl: string | undefined) {
  if (!databaseUrl) return new Map(config.tenants.map((t) => [t.name, t.name]));
  const { db, pool } = createDb(databaseUrl);
  try {
    const ids = new Map<string, string>();
    for (const t of config.tenants) {
      const name = `bench-${config.name}-${t.name}`;
      const found = await tenantByName(db, name);
      ids.set(t.name, (found ?? (await createTenant(db, { name, weight: t.weight }))).id);
    }
    return ids;
  } finally {
    await pool.end();
  }
}

export type RunOptions = {
  config: ExperimentConfig;
  arm: string;
  seed: number;
  gateway?: GatewayOptions;
  log?: (line: string) => void;
};

/** Runs one arm of one experiment for one seed and returns the raw records and the summary. */
export async function runArm({
  config,
  arm: armName,
  seed,
  gateway = {},
  log = logger('bench'),
}: RunOptions) {
  const arm = config.arms[armName];
  if (!arm) throw new Error(`${config.name} has no arm ${armName}`);
  let t0 = performance.now();
  const now = () => performance.now() - t0;

  const upstreams: FakeUpstream[] = [];
  for (const u of config.upstreams) upstreams.push(await startFakeUpstream(u, { seed, now }));
  const primary = upstreams.find((u) => u.name === config.chain[0]);
  const primaryConfig = config.upstreams.find((u) => u.name === config.chain[0]);
  if (!primary || !primaryConfig) throw new Error(`unknown primary ${config.chain[0]}`);

  let client: ModelClient;
  let stopGateways = async () => {};
  let gatewayUrls: string[] = [];
  if (arm.mode === 'direct') {
    client = createDirectClient({
      baseURL: primary.baseURL,
      model: primaryConfig.model,
      retry: arm.retry,
      seed,
      now,
    });
  } else {
    const started = gateway.urls?.length
      ? { urls: gateway.urls, stop: async () => {} }
      : await spawnGateways(config, arm, upstreams, gateway, log);
    stopGateways = started.stop;
    gatewayUrls = started.urls;
    client = createGatewayClient({
      urls: started.urls,
      token: gateway.token ?? 'bench-token',
      provider: FAKE_PROVIDER,
      model: primaryConfig.model,
      now,
    });
  }
  const ids = await tenantIds(config, arm.mode === 'gateway' ? gateway.databaseUrl : undefined);

  const plan = planTurns(config, seed);
  const system = filler(config.turn.systemChars, `system:${config.name}`);
  const calls: Omit<
    CallRecord,
    'admittedAt' | 'serviceMs' | 'waitMs' | 'censored' | 'upstreamTries'
  >[] = [];
  const turns: TurnRecord[] = [];
  const abort = new AbortController();

  const runTurn = async (turn: PlannedTurn) => {
    const convo = new Conversation(config.turn, turn, system);
    const arrivedAt = now();
    let done = 0;
    let ok = true;
    for (const [k, step] of turn.calls.entries()) {
      await sleep(step.thinkMs, abort.signal);
      if (abort.signal.aborted) {
        ok = false;
        break;
      }
      const req = convo.request(k);
      const enqueuedAt = now();
      const result = await client.call(
        { tenantId: ids.get(turn.tenant)!, runId: turn.id, ...req },
        abort.signal,
      );
      const endAt = now();
      const usage = result.response?.usage;
      calls.push({
        call: convo.callId(k),
        turn: turn.id,
        tenant: turn.tenant,
        k,
        enqueuedAt,
        endAt,
        ok: result.ok,
        latencyMs: endAt - enqueuedAt,
        tries: result.tries,
        failover: result.failover,
        ...(result.firstByteAt !== undefined
          ? { firstByteMs: result.firstByteAt - enqueuedAt }
          : {}),
        ...(result.servedBy ? { servedBy: result.servedBy } : {}),
        ...(result.queueMs !== undefined ? { queueMs: result.queueMs } : {}),
        ...(result.error ? { errorKind: result.error.kind } : {}),
        ...(result.error?.status ? { errorStatus: result.error.status } : {}),
        ...(usage
          ? {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
            }
          : {}),
      });
      if (!result.ok || !result.response) {
        ok = false;
        break;
      }
      convo.respond(result.response);
      done++;
    }
    turns.push({
      turn: turn.id,
      tenant: turn.tenant,
      arrivedAt,
      endAt: now(),
      calls: done,
      planned: turn.calls.length,
      ok: ok && done === turn.calls.length,
    });
  };

  log(
    `${config.name} arm ${armName} seed ${seed}: ${plan.length} turns over ${config.durationMs / 1000}s` +
      ` (${config.tenants.map((t) => `${t.name}@${t.rate}/s`).join(', ')})`,
  );
  const progress = setInterval(
    () => {
      const ok = calls.filter((c) => c.ok).length;
      log(
        `t=${(now() / 1000).toFixed(0)}s turns ${turns.length}/${plan.length} calls ok ${ok} failed ${calls.length - ok}` +
          ` upstream inflight ${upstreams.map((u) => `${u.name}=${u.inflight()}`).join(' ')}`,
      );
    },
    Math.max(5_000, config.durationMs / 20),
  );

  t0 = performance.now();
  // Experiment 3 plots the gateway's own lane limit, read from each replica once a second.
  const lanes: LaneSample[] = [];
  const token = gateway.token ?? 'bench-token';
  const sampler =
    config.kind === 'aimd' && gatewayUrls.length
      ? setInterval(() => {
          for (const [i, url] of gatewayUrls.entries()) {
            const t = now();
            fetch(`${url}/v1/lanes`, { headers: { authorization: `Bearer ${token}` } })
              .then((res) =>
                res.ok ? (res.json() as Promise<{ lanes: LaneSample['lanes'] }>) : null,
              )
              .then((body) => {
                if (body) lanes.push({ t, replica: i, lanes: body.lanes });
              })
              .catch(() => {});
          }
        }, 1000)
      : undefined;
  const running: Promise<void>[] = [];
  for (const turn of plan) {
    await sleep(turn.atMs - now());
    running.push(runTurn(turn));
  }
  await sleep(config.durationMs - now());
  const drained = Promise.all(running);
  const deadline = sleep(config.drainMs);
  await Promise.race([drained, deadline]);
  abort.abort();
  await drained;
  const endedAt = now();
  clearInterval(progress);
  clearInterval(sampler);

  await stopGateways();
  await Promise.all(upstreams.map((u) => u.close()));

  const upstreamRecords = upstreams.flatMap((u) => u.records).sort((a, b) => a.at - b.at);
  const joined = joinCalls(calls, upstreamRecords).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  turns.sort((a, b) => a.arrivedAt - b.arrivedAt);
  lanes.sort((a, b) => a.t - b.t);
  const data = { config, calls: joined, turns, upstream: upstreamRecords, lanes };
  return {
    experiment: config.name,
    kind: config.kind,
    arm: armName,
    seed,
    at: new Date().toISOString(),
    endedAtMs: endedAt,
    summary: summarizeRun(data),
    ...data,
  };
}

export type RunReport = Awaited<ReturnType<typeof runArm>>;
