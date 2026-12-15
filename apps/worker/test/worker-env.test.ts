import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { spawnWorker } from '../scripts/lib/harness.ts';
import { listenUrl, loadEnv } from '../src/env.ts';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ stdout: { pipe: vi.fn() }, stderr: { pipe: vi.fn() } })),
}));
vi.mock('node:fs', () => ({ createWriteStream: vi.fn() }));

it('defaults to SFQ and rejects unknown scheduling policies', () => {
  const env = { DATABASE_URL: 'postgres://db' };
  expect(loadEnv(env).SCHED_POLICY).toBe('sfq');
  expect(loadEnv({ ...env, SCHED_POLICY: 'fifo' }).SCHED_POLICY).toBe('fifo');
  expect(() => loadEnv({ ...env, SCHED_POLICY: 'unknown' })).toThrow('SCHED_POLICY');
});

it('refuses a pooled Neon URL with no unpooled one for LISTEN', () => {
  const pooled = 'postgresql://u:p@ep-cool-1-pooler.eu-central-1.aws.neon.tech/pullo';
  const direct = 'postgresql://u:p@ep-cool-1.eu-central-1.aws.neon.tech/pullo';
  expect(() => loadEnv({ DATABASE_URL: pooled })).toThrow('DATABASE_URL_UNPOOLED');
  // compose forwards an unset variable as an empty string
  expect(() =>
    loadEnv({ DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: '', LISTEN_DATABASE_URL: '' }),
  ).toThrow('DATABASE_URL_UNPOOLED');
  expect(listenUrl(loadEnv({ DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: direct }))).toBe(direct);
  expect(listenUrl(loadEnv({ DATABASE_URL: pooled, LISTEN_DATABASE_URL: direct }))).toBe(direct);
  expect(listenUrl(loadEnv({ DATABASE_URL: direct, DATABASE_URL_UNPOOLED: '' }))).toBe(direct);
});

it.each([
  'postgresql://u:p@ep-123-POOLER.eu.aws.neon.tech/db',
  'postgresql://u:p@ep-123%2Dpooler.eu.aws.neon.tech/db',
  'postgresql:///db?host=ep-123-pooler.eu.aws.neon.tech',
  'postgresql://u:p@ignored/db?host=EP-123-Pooler.eu.aws.neon.tech.',
])('reads the host the way pg does, so %s counts as pooled', (url) => {
  expect(() => loadEnv({ DATABASE_URL: url })).toThrow('DATABASE_URL_UNPOOLED');
});

it.each([
  'postgresql://u:p@pg-pooler.internal/db',
  'postgresql://u:p@ep-123.eu.aws.neon.tech/db?options=-pooler',
  'postgresql://u:p@ep-123-pooler.example.com/db',
])('leaves %s alone, since only Neon pooler endpoints are pooled', (url) => {
  expect(listenUrl(loadEnv({ DATABASE_URL: url }))).toBe(url);
});

it('pins the listener to the bench database and passes the requested policy', ({
  onTestFinished,
}) => {
  vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgres://developer');
  vi.stubEnv('LISTEN_DATABASE_URL', 'postgres://developer');
  vi.stubEnv('SCHED_POLICY', 'sfq');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const bench = {
    work: 'bench',
    dbUrl: 'postgres://bench',
    redisUrl: 'redis://bench',
    repoUrl: 'file:///fixture',
    scriptPath: 'script.json',
    steps: { llm: 1, tools: 0 },
  };
  spawnWorker(bench, 'worker', { concurrency: 2, latencyMs: 10, policy: 'fifo' });
  expect(vi.mocked(spawn).mock.calls[0]![2]?.env).toMatchObject({
    DATABASE_URL: bench.dbUrl,
    LISTEN_DATABASE_URL: bench.dbUrl,
    SCHED_POLICY: 'fifo',
  });
});
