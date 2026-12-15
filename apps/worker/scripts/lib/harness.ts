import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_TENANT_ID } from '@vouch/db';
import { createRedis } from '@vouch/queue';

const here = fileURLToPath(new URL('.', import.meta.url));
export const WORKER_DIR = join(here, '..', '..');
export const REPO_ROOT = join(WORKER_DIR, '..', '..');
const API_DIR = join(REPO_ROOT, 'apps', 'api');
const FIXTURE = join(REPO_ROOT, 'packages', 'agent', 'fixtures', 'add-bug');

/** One throwaway Postgres for every bench tool, so they never touch the dev database. */
const PG = 'vouch-bench-pg';
const PG_PORT = 5433;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const logger = (tag: string) => (line: string) =>
  console.log(`[${tag} ${new Date().toISOString().slice(11, 23)}] ${line}`);
const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' });

export function parseLoadOptions(argv: string[]) {
  const { values: args } = parseArgs({
    args: argv,
    options: {
      rates: { type: 'string' },
      tenants: { type: 'string' },
      seed: { type: 'string', default: '1' },
      'duration-s': { type: 'string', default: '1000' },
      'step-s': { type: 'string', default: '120' },
      workers: { type: 'string', default: '2' },
      concurrency: { type: 'string', default: '2' },
      'latency-ms': { type: 'string' },
      reads: { type: 'string' },
      'drain-s': { type: 'string', default: '600' },
      port: { type: 'string', default: '3099' },
      out: { type: 'string' },
      'api-url': { type: 'string' },
      'db-url': { type: 'string' },
      'repo-url': { type: 'string' },
      slots: { type: 'string' },
      policy: { type: 'string' },
    },
  });
  const policy = (['fifo', 'sfq'] as const).find((p) => p === args.policy);
  if (args.policy !== undefined && !policy) throw new Error('--policy must be fifo or sfq');
  if (args.tenants !== undefined && args.rates !== undefined)
    throw new Error('--tenants and --rates are mutually exclusive');
  const seed = Number(args.seed);
  if (!args.seed.trim() || !Number.isSafeInteger(seed))
    throw new Error('--seed must be an integer');
  const durationMs = Number(args['duration-s']) * 1000;
  if (!Number.isFinite(durationMs) || durationMs <= 0)
    throw new Error('--duration-s must be positive');
  const names = new Set<string>();
  const tenants = args.tenants?.split(',').map((entry) => {
    const spec = /^([^:@\s]+):([^:@]*)(?:@(.*))?$/.exec(entry.trim());
    if (!spec) throw new Error('--tenants expects name:rate or name:rate@start-end');
    const tenant = spec[1]!;
    if (names.has(tenant)) throw new Error(`Duplicate tenant: ${tenant}`);
    names.add(tenant);
    const rate = Number(spec[2]);
    if (!Number.isFinite(rate) || rate <= 0)
      throw new Error(`Expected a positive rate for tenant ${tenant}`);
    if (spec[3] === undefined) return { tenant, rate, startMs: 0, endMs: durationMs };
    const window = /^(\d*\.?\d+)-(\d*\.?\d+)$/.exec(spec[3]);
    const startMs = Number(window?.[1]) * 1000;
    const endMs = Number(window?.[2]) * 1000;
    if (!(startMs >= 0 && startMs < endMs && endMs <= durationMs))
      throw new Error(
        `Invalid window for tenant ${tenant}: expected 0 <= start < end <= --duration-s`,
      );
    return { tenant, rate, startMs, endMs };
  });
  const common = {
    rates: tenants ? [] : (args.rates ?? '0.05,0.1,0.2,0.3').split(',').map(Number),
    tenants,
    seed,
    durationMs,
    stepMs: Number(args['step-s']) * 1000,
    drainMs: Number(args['drain-s']) * 1000,
    out: args.out,
    policy,
  };
  if (args['api-url'] !== undefined) {
    if (args['latency-ms'] !== undefined || args.reads !== undefined)
      throw new Error(
        '--latency-ms and --reads cannot be used with --api-url. The hosts set the model.',
      );
    const apiUrl = args['api-url'].trim().replace(/\/+$/, '');
    if (!URL.canParse(apiUrl) || !/^https?:\/\//i.test(apiUrl))
      throw new Error('--api-url must be an HTTP or HTTPS URL');
    const dbUrl = args['db-url'];
    if (!dbUrl?.trim()) throw new Error('--db-url is required with --api-url');
    const slots = Number(args.slots);
    if (!Number.isSafeInteger(slots) || slots < 1)
      throw new Error('--slots is required with --api-url and must be a positive integer');
    return {
      ...common,
      mode: 'external' as const,
      apiUrl,
      dbUrl,
      repoUrl: args['repo-url'] ?? 'file:///srv/vouch/fixture.git',
      slots,
    };
  }
  if (args['db-url'] !== undefined || args['repo-url'] !== undefined || args.slots !== undefined)
    throw new Error('--db-url, --repo-url and --slots require --api-url');
  const workers = Number(args.workers);
  const concurrency = Number(args.concurrency);
  return {
    ...common,
    mode: 'local' as const,
    workers,
    concurrency,
    slots: workers * concurrency,
    latencyMs: Number(args['latency-ms'] ?? 1500),
    reads: Number(args.reads ?? 2),
    port: Number(args.port),
  };
}

const call = (id: string, name: string, input: unknown) => ({
  content: [{ type: 'tool_call', id, name, input }],
});

/**
 * The scripted turn every bench runs: fix the add-bug fixture and check it. `reads` extra
 * view_file steps make the agent phase longer without changing the outcome.
 */
export function fixScript(reads = 0) {
  return [
    call('c1', 'view_file', { path: 'src/math.js' }),
    call('c2', 'str_replace_edit', { path: 'src/math.js', old_str: 'a - b', new_str: 'a + b' }),
    call('c3', 'run_tests', {}),
    ...Array.from({ length: reads + 1 }, (_, i) =>
      call(`r${i}`, 'view_file', { path: 'test/math.test.js' }),
    ),
    { content: [{ type: 'text', text: 'add subtracted; fixed and the tests pass' }] },
  ];
}

export type Bench = {
  work: string;
  dbUrl: string;
  redisUrl: string;
  repoUrl: string;
  scriptPath: string;
  steps: { llm: number; tools: number };
};

/**
 * A clean database (`name`, migrated, emptied) in the bench Postgres, a flushed Redis db, the
 * fixture as a local git repo, and the model script on disk.
 */
export async function prepareBench(opts: {
  name: string;
  redisDb: number;
  script: unknown[];
}): Promise<Bench> {
  if (!docker('ps', '-aq', '--filter', `name=^${PG}$`).trim()) {
    docker(
      'run',
      '-d',
      '--name',
      PG,
      '-p',
      `${PG_PORT}:5432`,
      '-e',
      'POSTGRES_USER=vouch',
      '-e',
      'POSTGRES_PASSWORD=vouch',
      '-e',
      'POSTGRES_DB=vouch',
      'postgres:17-alpine',
    );
  }
  docker('start', PG);
  for (let i = 0; i < 30; i++) {
    try {
      docker('exec', PG, 'pg_isready', '-h', '127.0.0.1', '-U', 'vouch');
      break;
    } catch {
      await sleep(1000);
    }
  }
  const psql = (sql: string, db = 'vouch') =>
    docker('exec', PG, 'psql', '-U', 'vouch', '-d', db, '-tAc', sql);
  if (!psql(`select 1 from pg_database where datname = '${opts.name}'`).trim()) {
    psql(`create database ${opts.name}`);
  }
  const dbUrl = `postgresql://vouch:vouch@localhost:${PG_PORT}/${opts.name}`;
  execFileSync(process.execPath, [join(REPO_ROOT, 'packages', 'db', 'src', 'migrate.ts')], {
    env: { ...process.env, DATABASE_URL_UNPOOLED: dbUrl },
    stdio: 'inherit',
  });
  psql(
    `truncate sessions, runs, settings, api_keys, tenant_installations, attempt_service cascade;
     delete from tenant_sched where tenant_id <> '${DEFAULT_TENANT_ID}';
     delete from tenants where id <> '${DEFAULT_TENANT_ID}';
     update tenant_sched set vtime = 0, service_seconds = 0;
     update sched_floor set vtime = 0`,
    opts.name,
  );

  const redisUrl = Object.assign(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'), {
    pathname: `/${opts.redisDb}`,
  }).href;
  const redis = createRedis(redisUrl);
  await redis.flushdb();
  await redis.quit();

  const work = await mkdtemp(join(tmpdir(), `vouch-${opts.name}-`));
  const origin = join(work, 'origin');
  await cp(FIXTURE, origin, { recursive: true });
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: origin });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const scriptPath = join(work, 'script.json');
  await writeFile(scriptPath, JSON.stringify(opts.script));
  await mkdir(join(work, 'logs'));
  return {
    work,
    dbUrl,
    redisUrl,
    repoUrl: pathToFileURL(origin).href,
    scriptPath,
    steps: { llm: opts.script.length, tools: opts.script.length - 1 },
  };
}

export type Proc = { id: string; child: ChildProcess };

function launch(bench: Bench, id: string, entry: string, env: Record<string, string>): Proc {
  const out = createWriteStream(join(bench.work, 'logs', `${id}.log`));
  const child = spawn(process.execPath, [entry], {
    cwd: join(entry, '..', '..'),
    env: { ...process.env, DATABASE_URL: bench.dbUrl, REDIS_URL: bench.redisUrl, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  return { id, child };
}

/** A worker process on the scripted model. OTEL_* in the environment passes through. */
export function spawnWorker(
  bench: Bench,
  id: string,
  opts: { concurrency: number; latencyMs: number; leaseMs?: number; policy?: 'fifo' | 'sfq' },
): Proc {
  return launch(bench, id, join(WORKER_DIR, 'src', 'main.ts'), {
    WORKER_ID: id,
    OTEL_SERVICE_NAME: 'vouch-worker',
    WORKER_CONCURRENCY: String(opts.concurrency),
    LLM_PROVIDER: 'mock',
    LLM_MODEL: 'mock',
    LLM_MOCK_SCRIPT: bench.scriptPath,
    LLM_MOCK_LATENCY_MS: String(opts.latencyMs),
    ...(opts.leaseMs ? { LEASE_MS: String(opts.leaseMs) } : {}),
    LISTEN_DATABASE_URL: bench.dbUrl,
    ...(opts.policy ? { SCHED_POLICY: opts.policy } : {}),
    JANITOR_INTERVAL_MS: '5000',
    ALLOW_FILE_REPOS: 'true',
    SESSION_SANDBOXES_MAX: '0',
    INSTALL_CACHE_DIR: join(bench.work, 'cache'),
  });
}

/** The API on `port`, waiting until it answers. */
export async function spawnApi(bench: Bench, port: number): Promise<Proc & { url: string }> {
  const proc = launch(bench, 'api', join(API_DIR, 'src', 'server.ts'), {
    PORT: String(port),
    OTEL_SERVICE_NAME: 'vouch-api',
    LLM_PROVIDER: 'mock',
  });
  const url = `http://localhost:${port}`;
  for (let i = 0; i < 60; i++) {
    if (
      await fetch(`${url}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return { ...proc, url };
    await sleep(500);
  }
  throw new Error(`the api did not come up; see ${bench.work}/logs/api.log`);
}

/** Sandbox containers by owner label. */
export const sandboxes = (): { id: string; owner: string }[] =>
  docker(
    'ps',
    '-a',
    '--filter',
    'label=pullo.sandbox=1',
    '--format',
    '{{.ID}} {{.Label "pullo.owner"}}',
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, owner] = line.split(' ');
      return { id: id!, owner: owner ?? '' };
    });

/**
 * Removes leftover sandboxes. A stopping worker may still be removing its own, so a container that
 * is already gone or already being removed counts as removed.
 */
export function removeSandboxes(owner: (o: string) => boolean) {
  for (const { id } of sandboxes().filter((b) => owner(b.owner))) {
    try {
      docker('rm', '-f', id);
    } catch (err) {
      const { stderr } = err as { stderr?: string };
      if (!/No such container|already in progress/.test(stderr ?? '')) throw err;
    }
  }
}

/** SIGTERM, then wait for every process to exit, with SIGKILL after `graceMs`. */
export async function stopProcs(procs: Proc[], graceMs = 30_000) {
  await Promise.all(
    procs.map(({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
      return exited.finally(() => clearTimeout(timer));
    }),
  );
}
