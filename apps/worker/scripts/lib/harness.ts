import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRedis } from '@pullo/queue';

const here = fileURLToPath(new URL('.', import.meta.url));
export const WORKER_DIR = join(here, '..', '..');
export const REPO_ROOT = join(WORKER_DIR, '..', '..');
const API_DIR = join(REPO_ROOT, 'apps', 'api');
const FIXTURE = join(REPO_ROOT, 'packages', 'agent', 'fixtures', 'add-bug');

/** One throwaway Postgres for every bench tool, so they never touch the dev database. */
const PG = 'pullo-bench-pg';
const PG_PORT = 5433;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const logger = (tag: string) => (line: string) =>
  console.log(`[${tag} ${new Date().toISOString().slice(11, 23)}] ${line}`);
const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' });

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
      'POSTGRES_USER=pullo',
      '-e',
      'POSTGRES_PASSWORD=pullo',
      '-e',
      'POSTGRES_DB=pullo',
      'postgres:17-alpine',
    );
  }
  docker('start', PG);
  for (let i = 0; i < 30; i++) {
    try {
      docker('exec', PG, 'pg_isready', '-U', 'pullo');
      break;
    } catch {
      await sleep(1000);
    }
  }
  const psql = (sql: string, db = 'pullo') =>
    docker('exec', PG, 'psql', '-U', 'pullo', '-d', db, '-tAc', sql);
  if (!psql(`select 1 from pg_database where datname = '${opts.name}'`).trim()) {
    psql(`create database ${opts.name}`);
  }
  const dbUrl = `postgresql://pullo:pullo@localhost:${PG_PORT}/${opts.name}`;
  execFileSync(process.execPath, [join(REPO_ROOT, 'packages', 'db', 'src', 'migrate.ts')], {
    env: { ...process.env, DATABASE_URL_UNPOOLED: dbUrl },
    stdio: 'inherit',
  });
  psql('truncate sessions, runs, settings cascade', opts.name);

  const redisUrl = Object.assign(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'), {
    pathname: `/${opts.redisDb}`,
  }).href;
  const redis = createRedis(redisUrl);
  await redis.flushdb();
  await redis.quit();

  const work = await mkdtemp(join(tmpdir(), `pullo-${opts.name}-`));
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
  opts: { concurrency: number; latencyMs: number; leaseMs?: number },
): Proc {
  return launch(bench, id, join(WORKER_DIR, 'src', 'main.ts'), {
    WORKER_ID: id,
    OTEL_SERVICE_NAME: 'pullo-worker',
    WORKER_CONCURRENCY: String(opts.concurrency),
    LLM_PROVIDER: 'mock',
    LLM_MODEL: 'mock',
    LLM_MOCK_SCRIPT: bench.scriptPath,
    LLM_MOCK_LATENCY_MS: String(opts.latencyMs),
    ...(opts.leaseMs ? { LEASE_MS: String(opts.leaseMs) } : {}),
    RECONCILE_INTERVAL_MS: '1000',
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
    OTEL_SERVICE_NAME: 'pullo-api',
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

export function removeSandboxes(owner: (o: string) => boolean) {
  const ids = sandboxes()
    .filter((b) => owner(b.owner))
    .map((b) => b.id);
  if (ids.length) docker('rm', '-f', ...ids);
}
