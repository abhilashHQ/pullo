/**
 * Chaos run for durable turns: real worker processes, real Postgres, Redis and Docker sandboxes,
 * a scripted model with real latency, and a SIGKILL to a random busy worker every few seconds.
 * Every turn has to finish with the right diff, verified, with a gapless journal and no step
 * journaled twice.
 *
 *   node --env-file=../../.env scripts/chaos.ts [--runs 12] [--workers 3] [--kill-every 4000]
 *
 * Uses its own Postgres container (pullo-chaos-pg on 5433, started if missing) and Redis db 5, so
 * a dev worker never sees its jobs. Needs the pullo-sandbox image and Redis on REDIS_URL.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDb, createSession, getRun, readJournal, type Run } from '@pullo/db';
import { createRedis, createRunsQueue, enqueueRun } from '@pullo/queue';

const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '12' },
    workers: { type: 'string', default: '3' },
    concurrency: { type: 'string', default: '2' },
    'kill-every': { type: 'string', default: '4000' },
    'latency-ms': { type: 'string', default: '1200' },
    'lease-ms': { type: 'string', default: '5000' },
    'timeout-s': { type: 'string', default: '600' },
  },
});
const RUNS = Number(args.runs);
const WORKERS = Number(args.workers);
const KILL_EVERY = Number(args['kill-every']);
const LEASE_MS = Number(args['lease-ms']);

const here = fileURLToPath(new URL('.', import.meta.url));
const workerDir = join(here, '..');
const repoRoot = join(workerDir, '..', '..');
const fixture = join(repoRoot, 'packages', 'agent', 'fixtures', 'add-bug');

const PG = 'pullo-chaos-pg';
const dbUrl = 'postgresql://pullo:pullo@localhost:5433/pullo_chaos';
const redisUrl = Object.assign(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'), {
  pathname: '/5',
}).href;

const call = (id: string, name: string, input: unknown) => ({
  content: [{ type: 'tool_call', id, name, input }],
});
const SCRIPT = [
  call('c1', 'view_file', { path: 'src/math.js' }),
  call('c2', 'str_replace_edit', { path: 'src/math.js', old_str: 'a - b', new_str: 'a + b' }),
  call('c3', 'run_tests', {}),
  call('c4', 'view_file', { path: 'test/math.test.js' }),
  { content: [{ type: 'text', text: 'add subtracted; fixed and the tests pass' }] },
];
const LLM_STEPS = SCRIPT.length;
const TOOL_STEPS = SCRIPT.length - 1;

const log = (line: string) =>
  console.log(`[chaos ${new Date().toISOString().slice(11, 23)}] ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

async function prepare() {
  const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' });
  if (!docker('ps', '-aq', '--filter', `name=^${PG}$`).trim()) {
    docker(
      'run',
      '-d',
      '--name',
      PG,
      '-p',
      '5433:5432',
      '-e',
      'POSTGRES_USER=pullo',
      '-e',
      'POSTGRES_PASSWORD=pullo',
      '-e',
      'POSTGRES_DB=pullo_chaos',
      'postgres:17-alpine',
    );
  }
  docker('start', PG);
  for (let i = 0; i < 30; i++) {
    try {
      docker('exec', PG, 'pg_isready', '-U', 'pullo', '-d', 'pullo_chaos');
      break;
    } catch {
      await sleep(1000);
    }
  }
  const psql = (sql: string) =>
    docker('exec', PG, 'psql', '-U', 'pullo', '-d', 'pullo_chaos', '-tAc', sql);
  execFileSync(process.execPath, [join(repoRoot, 'packages', 'db', 'src', 'migrate.ts')], {
    env: { ...process.env, DATABASE_URL_UNPOOLED: dbUrl },
    stdio: 'inherit',
  });
  psql('truncate sessions, runs, settings cascade');
  const redis = createRedis(redisUrl);
  await redis.flushdb();
  await redis.quit();

  const work = await mkdtemp(join(tmpdir(), 'pullo-chaos-'));
  const origin = join(work, 'origin');
  await cp(fixture, origin, { recursive: true });
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: origin });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const script = join(work, 'script.json');
  await writeFile(script, JSON.stringify(SCRIPT));
  await mkdir(join(work, 'logs'));
  return { work, repoUrl: pathToFileURL(origin).href, script };
}

type Worker = { id: string; child: ChildProcess };

async function main() {
  const { work, repoUrl, script } = await prepare();
  log(`work dir ${work}`);
  const { db, pool } = createDb(dbUrl);
  const redis = createRedis(redisUrl);
  const queue = createRunsQueue(redis);

  let generation = 0;
  const spawnWorker = (): Worker => {
    const id = `chaos-w${++generation}`;
    const out = createWriteStream(join(work, 'logs', `${id}.log`));
    const child = spawn(process.execPath, ['src/main.ts'], {
      cwd: workerDir,
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        REDIS_URL: redisUrl,
        WORKER_ID: id,
        WORKER_CONCURRENCY: args.concurrency,
        LLM_PROVIDER: 'mock',
        LLM_MODEL: 'mock',
        LLM_MOCK_SCRIPT: script,
        LLM_MOCK_LATENCY_MS: args['latency-ms'],
        LEASE_MS: String(LEASE_MS),
        RECONCILE_INTERVAL_MS: '1000',
        JANITOR_INTERVAL_MS: '5000',
        ALLOW_FILE_REPOS: 'true',
        SESSION_SANDBOXES_MAX: '0',
        INSTALL_CACHE_DIR: join(work, 'cache'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    return { id, child };
  };

  const started = Date.now();
  const runIds: string[] = [];
  for (let i = 0; i < RUNS; i++) {
    const { run } = await createSession(db, {
      mode: 'auto',
      repoUrl,
      message: `Make the tests pass (${i + 1}).`,
      testCommand: 'node --test',
    });
    await enqueueRun(queue, run.id, 0);
    runIds.push(run.id);
  }
  log(`queued ${RUNS} turns; starting ${WORKERS} workers x ${args.concurrency}`);
  let workers = Array.from({ length: WORKERS }, spawnWorker);

  type Kill = { at: number; worker: string; held: { id: string; attempt: number }[] };
  const kills: Kill[] = [];
  const terminal = (r: Run | undefined) =>
    !!r && ['succeeded', 'failed', 'error', 'cancelled'].includes(r.status);
  const deadline = started + Number(args['timeout-s']) * 1000;

  let lastKill = Date.now();
  while (Date.now() < deadline) {
    const runs = await Promise.all(runIds.map((id) => getRun(db, id)));
    const open = runs.filter((r) => !terminal(r));
    if (open.length === 0) break;

    if (Date.now() - lastKill >= KILL_EVERY) {
      const busy = workers.filter((w) =>
        runs.some((r) => r?.status === 'running' && r.workerId === w.id),
      );
      const victim = busy[Math.floor(Math.random() * busy.length)];
      if (victim) {
        const held = runs
          .filter((r) => r?.status === 'running' && r.workerId === victim.id)
          .map((r) => ({ id: r!.id, attempt: r!.attempt }));
        victim.child.kill('SIGKILL');
        kills.push({ at: Date.now(), worker: victim.id, held });
        log(`SIGKILL ${victim.id}, holding ${held.length} turn(s)`);
        workers = [...workers.filter((w) => w !== victim), spawnWorker()];
      }
      lastKill = Date.now();
    }
    await sleep(250);
  }
  const wall = Date.now() - started;

  // correctness: every turn finished, verified, with the fix, and the journal tells one story
  const failures: string[] = [];
  const takeovers: number[] = [];
  let attemptsOver1 = 0;
  for (const id of runIds) {
    const run = await getRun(db, id);
    const journal = await readJournal(db, id);
    const short = id.slice(0, 8);
    if (run?.status !== 'succeeded')
      failures.push(`${short}: ${run?.status} ${run?.failureKind ?? ''}`);
    if (!run?.diff?.includes('+  return a + b;')) failures.push(`${short}: diff lacks the fix`);
    if (run?.verify?.exitCode !== 0) failures.push(`${short}: verify did not pass`);
    if (journal.some((row, i) => row.seq !== i)) failures.push(`${short}: journal has gaps`);
    const llm = journal.filter((r) => r.entry.kind === 'llm').length;
    const tools = journal.filter((r) => r.entry.kind === 'tool').length;
    if (llm !== LLM_STEPS || tools !== TOOL_STEPS) {
      failures.push(`${short}: journal has ${llm} model and ${tools} tool steps`);
    }
    if ((run?.attempt ?? 0) > 1) attemptsOver1++;
  }

  // recovery: from a kill to the first step a new attempt journaled for each turn it held
  for (const kill of kills) {
    for (const held of kill.held) {
      const next = (await readJournal(db, held.id)).find(
        (row) => row.attempt > held.attempt && row.createdAt.getTime() > kill.at,
      );
      if (next) takeovers.push(next.createdAt.getTime() - kill.at);
    }
  }

  // killed workers leave their sandboxes behind; live workers' janitors should reap them once the
  // dead worker's liveness key expires
  const boxesOf = () =>
    execFileSync(
      'docker',
      [
        'ps',
        '-a',
        '--filter',
        'label=pullo.sandbox=1',
        '--format',
        '{{.ID}} {{.Label "pullo.owner"}}',
      ],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]);
  const killed = new Set(kills.map((k) => k.worker));
  const reapStarted = Date.now();
  let leftByKilled = boxesOf().filter(([, owner]) => killed.has(owner)).length;
  while (leftByKilled > 0 && Date.now() - reapStarted < 90_000) {
    await sleep(2000);
    leftByKilled = boxesOf().filter(([, owner]) => killed.has(owner)).length;
  }
  const reapWaitS = Math.round((Date.now() - reapStarted) / 1000);

  for (const w of workers) w.child.kill('SIGTERM');
  await sleep(3000);
  const chaosBoxes = boxesOf()
    .filter(([, owner]) => owner?.startsWith('chaos-'))
    .map(([id]) => id);
  if (chaosBoxes.length) execFileSync('docker', ['rm', '-f', ...chaosBoxes]);

  const interrupted = new Set(kills.flatMap((k) => k.held.map((h) => h.id))).size;
  const summary = {
    turns: RUNS,
    workers: WORKERS,
    concurrencyPerWorker: Number(args.concurrency),
    modelLatencyMs: Number(args['latency-ms']),
    leaseMs: LEASE_MS,
    kills: kills.length,
    turnsInterrupted: interrupted,
    turnsWithMoreThanOneAttempt: attemptsOver1,
    succeeded: RUNS - new Set(failures.map((f) => f.slice(0, 8))).size,
    failures,
    killToNextStepMs: {
      n: takeovers.length,
      p50: pct(takeovers, 50),
      p95: pct(takeovers, 95),
      max: Math.max(...takeovers),
    },
    sandboxesLeftByKilledWorkers: leftByKilled,
    secondsUntilKilledWorkersBoxesReaped: reapWaitS,
    wallSeconds: Math.round(wall / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));

  await queue.close();
  await redis.quit();
  await pool.end();
  process.exit(failures.length ? 1 : 0);
}

await main();
