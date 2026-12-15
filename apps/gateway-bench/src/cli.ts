import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadExperiment, scaleExperiment } from './config.ts';
import { evaluate, formatChecks, type Check, type RunResult } from './evaluate.ts';
import { logger, runArm, type RunReport } from './harness.ts';

const USAGE = `usage:
  node src/cli.ts run --experiment <file> [--arm a,b] [--seed 1,2,3] [--scale 0.1] [--out dir]
                      [--gateway-url url,url] [--gateway-command "node path/main.ts"]
                      [--gateway-port 18080] [--token t] [--database-url url]
  node src/cli.ts evaluate <dir> [--out verdict.json]`;

const list = (s: string | undefined) =>
  s
    ? s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

async function run(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      experiment: { type: 'string' },
      arm: { type: 'string' },
      seed: { type: 'string' },
      scale: { type: 'string', default: '1' },
      out: { type: 'string', default: 'reports' },
      'gateway-url': { type: 'string' },
      'gateway-command': { type: 'string' },
      'gateway-port': { type: 'string' },
      token: { type: 'string' },
      'database-url': { type: 'string' },
    },
  });
  if (!values.experiment) throw new Error(USAGE);
  const config = scaleExperiment(await loadExperiment(values.experiment), Number(values.scale));
  const arms = list(values.arm);
  const seeds = list(values.seed).map(Number);
  const databaseUrl = values['database-url'] ?? process.env.DATABASE_URL;
  const dir = join(values.out, config.name);
  await mkdir(dir, { recursive: true });
  const log = logger('bench');

  for (const seed of seeds.length ? seeds : config.seeds) {
    for (const arm of arms.length ? arms : Object.keys(config.arms)) {
      const report = await runArm({
        config,
        arm,
        seed,
        log,
        gateway: {
          urls: list(values['gateway-url']),
          ...(values['gateway-command'] ? { command: values['gateway-command'].split(' ') } : {}),
          ...(values['gateway-port'] ? { basePort: Number(values['gateway-port']) } : {}),
          ...(values.token ? { token: values.token } : {}),
          ...(databaseUrl ? { databaseUrl } : {}),
        },
      });
      const file = join(dir, `${arm}-seed${seed}.json`);
      await writeFile(file, JSON.stringify(report));
      if (report.summary.kind === 'aimd') {
        const csv = ['t_ms,true_limit,gateway_limit,concurrency,rate_limited']
          .concat(
            report.summary.series.map(
              (p) =>
                `${p.t},${p.trueLimit},${p.gatewayLimit?.toFixed(3) ?? ''},${p.concurrency.toFixed(3)},${p.rateLimited}`,
            ),
          )
          .join('\n');
        await writeFile(join(dir, `${arm}-seed${seed}.series.csv`), `${csv}\n`);
      }
      const { series: _series, ...brief } = report.summary as typeof report.summary & {
        series?: unknown;
      };
      log(`wrote ${file}`);
      console.log(JSON.stringify({ arm, seed, ...brief }, null, 2));
    }
  }
}

async function reportsIn(dir: string): Promise<RunReport[]> {
  const out: RunReport[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'verdict.json') continue;
    const report = JSON.parse(
      await readFile(join(entry.parentPath, entry.name), 'utf8'),
    ) as RunReport;
    if (report.summary && report.experiment) out.push(report);
  }
  return out;
}

async function evaluateDir(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { out: { type: 'string' } },
  });
  const dir = positionals[0];
  if (!dir) throw new Error(USAGE);
  const reports = await reportsIn(dir);
  const byExperiment = new Map<string, RunReport[]>();
  for (const r of reports) {
    const list = byExperiment.get(r.experiment) ?? [];
    list.push(r);
    byExperiment.set(r.experiment, list);
  }
  const checks: Check[] = [];
  for (const [experiment, runs] of [...byExperiment].sort(([a], [b]) => a.localeCompare(b))) {
    const results: RunResult[] = runs.map((r) => ({
      experiment,
      arm: r.arm,
      seed: r.seed,
      summary: r.summary,
    }));
    checks.push(...evaluate(runs[0]!.kind, experiment, results));
  }
  console.log(formatChecks(checks));
  const failed = checks.filter((c) => c.verdict !== 'PASS').length;
  console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
  await writeFile(values.out ?? join(dir, 'verdict.json'), JSON.stringify(checks, null, 2));
  return failed === 0;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'run') await run(rest);
else if (command === 'evaluate') process.exitCode = (await evaluateDir(rest)) ? 0 : 1;
else {
  console.error(USAGE);
  process.exitCode = 2;
}
