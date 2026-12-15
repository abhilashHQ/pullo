import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDb, getRunGlobal } from '@pullo/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLoad } from '../scripts/load.ts';
import {
  fixScript,
  parseLoadOptions,
  prepareBench,
  removeSandboxes,
  sleep,
  spawnApi,
  spawnWorker,
} from '../scripts/lib/harness.ts';
import {
  formatProgress,
  mean,
  percentile,
  poissonArrivals,
  summarize,
} from '../scripts/lib/stats.ts';

const progressQuery = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ writeFile: vi.fn() }));
vi.mock('@pullo/db', () => ({
  createDb: vi.fn(() => ({ db: {}, pool: { query: progressQuery, end: vi.fn() } })),
  getRunGlobal: vi.fn(() => ({ id: 'turn', status: 'succeeded', createdAt: new Date() })),
  createApiKey: vi.fn(() => Promise.resolve('pk_test')),
  DEFAULT_TENANT_ID: 'default',
}));
vi.mock(import('../scripts/lib/harness.ts'), async (original) => ({
  ...(await original()),
  fixScript: vi.fn(() => []),
  prepareBench: vi.fn().mockResolvedValue({
    work: 'bench',
    dbUrl: 'local-db',
    repoUrl: 'file:///local',
    steps: { llm: 7, tools: 6 },
  }),
  spawnApi: vi.fn().mockResolvedValue({ url: 'http://localhost:3099', child: { kill: vi.fn() } }),
  spawnWorker: vi.fn().mockReturnValue({ child: { kill: vi.fn() } }),
  removeSandboxes: vi.fn(),
  sleep: vi.fn(),
}));

const external = ['--api-url', 'https://fleet.test/', '--db-url', 'postgres://external'];

describe('parseLoadOptions', () => {
  it('preserves local defaults and derives slots from the workers', () => {
    expect(parseLoadOptions([])).toMatchObject({
      mode: 'local',
      rates: [0.05, 0.1, 0.2, 0.3],
      stepMs: 120_000,
      drainMs: 600_000,
      workers: 2,
      concurrency: 2,
      slots: 4,
      latencyMs: 1500,
      reads: 2,
      port: 3099,
    });
    expect(parseLoadOptions(['--workers', '3', '--concurrency', '4']).slots).toBe(12);
  });

  it('allows a custom external repository', () => {
    const repoUrl = 'https://example.org/fixture.git';
    expect(parseLoadOptions([...external, '--slots', '6', '--repo-url', repoUrl])).toMatchObject({
      mode: 'external',
      repoUrl,
      slots: 6,
    });
  });

  it.each(['--latency-ms', '--reads'])('rejects explicit %s in external mode', (flag) => {
    expect(() => parseLoadOptions([...external, '--slots', '2', flag, '0'])).toThrow(flag);
  });

  it('rejects missing external inputs before starting a bench', () => {
    expect(() => parseLoadOptions(external)).toThrow('--slots');
    expect(() => parseLoadOptions(['--api-url', 'https://fleet.test', '--slots', '2'])).toThrow(
      '--db-url',
    );
    expect(() => parseLoadOptions(['--api-url=', '--slots', '2'])).toThrow('--api-url');
    expect(() => parseLoadOptions(['--db-url', 'postgres://external'])).toThrow('--api-url');
  });

  it.each(['0', '1.5', 'NaN'])('rejects invalid slot count %s', (slots) => {
    expect(() => parseLoadOptions([...external, '--slots', slots])).toThrow('--slots');
  });
});

describe('formatProgress', () => {
  it('counts terminal runs and distinguishes failures from cancellations', () => {
    expect(
      formatProgress(12, [
        { status: 'queued', count: 2 },
        { status: 'running', count: 3 },
        { status: 'waiting', count: 1 },
        { status: 'succeeded', count: 2 },
        { status: 'cancelled', count: 1 },
        { status: 'failed', count: 2 },
        { status: 'error', count: 1 },
      ]),
    ).toBe('progress: offered=12 queued=2 running=3 finished=6 failed=3');
    expect(formatProgress(0, [])).toBe(
      'progress: offered=0 queued=0 running=0 finished=0 failed=0',
    );
  });
});

describe('runLoad', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(sleep).mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each(['local', 'external'])(
    'polls once per 30s in %s mode and stops before draining',
    async (mode) => {
      vi.useFakeTimers();
      vi.mocked(sleep).mockImplementation((ms) => vi.advanceTimersByTimeAsync(ms));
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      let posted = 0;
      vi.stubGlobal('fetch', () =>
        Promise.resolve(Response.json({ run: { id: String(++posted) } })),
      );
      progressQuery.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({
        rows: [{ status: 'running', count: 2 }],
      });
      vi.mocked(getRunGlobal).mockImplementationOnce(() => {
        expect(vi.getTimerCount()).toBe(0);
        return Promise.resolve(undefined);
      });

      const flags = mode === 'external' ? [...external, '--slots', '2'] : [];
      await runLoad([...flags, '--rates', '0,0.05', '--step-s', '31']);
      expect(progressQuery).toHaveBeenCalledTimes(2);
      expect(progressQuery).toHaveBeenNthCalledWith(1, expect.objectContaining({ values: [[]] }));
      expect(progressQuery).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ values: [['1', '2']] }),
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('progress query failed: connection lost'),
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('progress: offered=2 queued=0 running=2 finished=0 failed=0'),
      );
      expect(writeFile).toHaveBeenCalledOnce();
    },
  );

  it('clears the poll if a step throws', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(sleep).mockRejectedValueOnce(new Error('step interrupted'));
    await expect(runLoad([...external, '--slots', '2', '--rates', '0'])).rejects.toThrow(
      'step interrupted',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  async function drive(argv: string[]) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const post = vi.fn().mockResolvedValue(Response.json({ run: { id: 'turn' } }));
    vi.stubGlobal('fetch', post);
    await runLoad(['--rates', '1', '--step-s', '1', ...argv]);
    const [path, data] = vi.mocked(writeFile).mock.calls[0]!;
    if (typeof data !== 'string') throw new Error('Expected a JSON report');
    return { post, path, report: JSON.parse(data) as Record<string, unknown> };
  }

  it('drives only the external API and database without local setup or cleanup', async () => {
    const { post, path, report } = await drive([
      ...external,
      '--slots',
      '6',
      '--out',
      'cloud.json',
    ]);
    expect(prepareBench).not.toHaveBeenCalled();
    expect(fixScript).not.toHaveBeenCalled();
    expect(spawnApi).not.toHaveBeenCalled();
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(removeSandboxes).not.toHaveBeenCalled();
    expect(createDb).toHaveBeenCalledWith('postgres://external');
    expect(getRunGlobal).toHaveBeenCalledWith({}, 'turn');
    expect(post).toHaveBeenCalledWith(
      'https://fleet.test/sessions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          repoUrl: 'file:///srv/pullo/fixture.git',
          message: 'Make the tests pass.',
          testCommand: 'node --test',
          mode: 'auto',
        }),
      }),
    );
    expect(path).toBe('cloud.json');
    expect(report.machine).toEqual({ target: 'external', apiUrl: 'https://fleet.test' });
    expect(report.setup).toEqual({ slots: 6, stepSeconds: 1 });
    expect(JSON.stringify(report)).not.toContain('postgres://external');
  });

  it('starts and cleans up the local bench and keeps the local report shape', async () => {
    const { path, report } = await drive(['--reads', '3', '--latency-ms', '400']);
    expect(fixScript).toHaveBeenCalledWith(3);
    expect(prepareBench).toHaveBeenCalledOnce();
    expect(spawnApi).toHaveBeenCalledOnce();
    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(removeSandboxes).toHaveBeenCalledOnce();
    expect(createDb).toHaveBeenCalledWith('local-db');
    expect(path).toBe(join('bench', 'load.json'));
    expect(report.machine).toHaveProperty('cpus');
    expect(report.setup).toEqual({
      workers: 2,
      concurrency: 2,
      slots: 4,
      modelLatencyMs: 400,
      modelCallsPerTurn: 7,
      toolCallsPerTurn: 6,
      stepSeconds: 1,
    });
  });
});

const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 2 ** 32;
  return seed / 2 ** 32;
};

describe('percentile', () => {
  it('uses nearest rank', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(xs, 50), percentile(xs, 95), percentile(xs, 99)]).toEqual([50, 95, 99]);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
  });
});

describe('poissonArrivals', () => {
  it('averages the asked rate, stays in the window and is sorted', () => {
    const at = poissonArrivals(2, 1_000_000, seeded(42));
    expect(at.length / 1000).toBeCloseTo(2, 0);
    expect(at.every((t, i) => t >= 0 && t < 1_000_000 && (i === 0 || t > at[i - 1]!))).toBe(true);
  });

  it('has exponential gaps: their spread matches their mean', () => {
    const at = poissonArrivals(1, 2_000_000, seeded(7));
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    const m = mean(gaps);
    const sd = Math.sqrt(mean(gaps.map((g) => (g - m) ** 2)));
    expect(sd / m).toBeCloseTo(1, 1);
  });

  it('sends nothing at rate 0', () => {
    expect(poissonArrivals(0, 10_000)).toEqual([]);
  });
});

describe('summarize', () => {
  it('splits queue wait from service and computes utilization from what arrived', () => {
    const turn = (created: number, wait: number, service: number) => ({
      createdAt: created,
      startedAt: created + wait,
      finishedAt: created + wait + service,
      status: 'succeeded',
      phases: { agent: service - 1000, verify: 1000 },
    });
    const s = summarize(0.5, 10, 2, [
      turn(0, 0, 10_000),
      turn(2000, 1000, 10_000),
      turn(4000, 3000, 12_000),
    ]);
    expect(s.queueWait.p50).toBe(1);
    expect(s.latency.p95).toBe(15);
    expect(s.serviceS).toBeCloseTo(10.667, 2);
    expect(s.arrivalRate).toBeCloseTo(0.3, 3);
    expect(s.utilization).toBeCloseTo((0.3 * 10.667) / 2, 2);
    expect(s.phases).toEqual({ agent: 9, verify: 1 });
    expect(s.throughput).toBeCloseTo(3 / 19, 3);
  });

  it('counts turns that never started as arrivals, not finished', () => {
    const s = summarize(1, 1, 1, [
      { createdAt: 0, startedAt: null, finishedAt: null, status: 'queued', phases: {} },
    ]);
    expect([s.arrivals, s.finished, s.throughput]).toEqual([1, 0, 0]);
  });
});
