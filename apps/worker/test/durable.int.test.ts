import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_TENANT_ID,
  createSession,
  decideAndResumeGlobal,
  getRunGlobal,
  listRunEvents,
  pendingApproval,
  readJournal,
} from '@pullo/db';
import { reset, sql, testDb, type TestDb } from '@pullo/db/testing';
import {
  createMockProvider,
  type CompletionRequest,
  type ContentBlock,
  type LLMProvider,
} from '@pullo/llm';
import { listSandboxes } from '@pullo/sandbox';
import Docker from 'dockerode';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeRun } from '../src/execute.ts';
import { sessionSandboxes } from '../src/session-sandboxes.ts';
import type { RunOutcome, WorkerDeps } from '../src/types.ts';

const fixture = fileURLToPath(new URL('../../../packages/agent/fixtures/add-bug', import.meta.url));
const image = process.env.SANDBOX_IMAGE ?? 'pullo-sandbox:dev';
let db: TestDb;
let origin: string;
let repoUrl: string;

beforeAll(async () => {
  db = await testDb();
  origin = await mkdtemp(join(tmpdir(), 'pullo-durable-origin-'));
  await cp(fixture, origin, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: origin });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  repoUrl = pathToFileURL(origin).href;
});

afterAll(async () => {
  await rm(origin, { recursive: true, force: true });
});

beforeEach(async () => {
  await reset(db);
});

const call = (name: string, input: unknown): { content: ContentBlock[] } => ({
  content: [{ type: 'tool_call', id: name, name, input }],
});
const say = (text: string): { content: ContentBlock[] } => ({
  content: [{ type: 'text', text }],
});

const fixScript = [
  call('view_file', { path: 'src/math.js' }),
  call('str_replace_edit', { path: 'src/math.js', old_str: 'a - b', new_str: 'a + b' }),
  call('run_tests', {}),
  say('add subtracted'),
];

const stepOf = (req: CompletionRequest) =>
  req.messages.filter((m) => m.role === 'assistant').length;
// answers by how far the conversation got, the way a model would, so a resumed turn sees the
// same responses an uninterrupted one gets
const model = () => createMockProvider((req) => fixScript[stepOf(req)]!);

function deps(llm: LLMProvider, extra: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    db,
    workerId: 'test-worker',
    sandboxImage: image,
    createLLM: () => llm,
    allowFileRepos: true,
    watchIntervalMs: 200,
    retry: { maxAttempts: 1 },
    ...extra,
  };
}

const newSession = (mode: 'auto' | 'confirm') =>
  createSession(
    db,
    { mode, repoUrl, message: 'Make the tests pass.', testCommand: 'node --test' },
    DEFAULT_TENANT_ID,
  );

const leftovers = async (runId: string) =>
  (await listSandboxes(new Docker(), { 'pullo.run': runId })).length;

describe('durable turns', () => {
  it('finishes a turn whose worker died mid-way, without redoing the steps it journaled', async () => {
    const { run } = await newSession('auto');

    // the first worker stalls on its third model call, after the edit is journaled with its diff,
    // and stops heartbeating, the way a killed process would
    let die: (err: Error) => void = () => {};
    const stalled = new Promise<never>((_, reject) => (die = reject));
    const inner = model();
    const dying: LLMProvider = {
      provider: 'mock',
      model: 'mock',
      complete: (req) => (stepOf(req) === 2 ? stalled : inner.complete(req)),
    };
    const first = executeRun(deps(dying, { watchIntervalMs: 600_000 }), run.id);
    try {
      await expect
        .poll(async () => (await readJournal(db, run.id)).length, { timeout: 60_000 })
        .toBe(4);
      await db.execute(
        sql`update runs set lease_expires_at = clock_timestamp() where id = ${run.id}`,
      );

      const rescuer = model();
      const outcome = await executeRun(deps(rescuer, { workerId: 'rescuer' }), run.id);
      expect(outcome).toEqual({ kind: 'completed', status: 'succeeded', recorded: true });

      const done = (await getRunGlobal(db, run.id))!;
      expect(done).toMatchObject({ status: 'succeeded', attempt: 2, workerId: 'rescuer' });
      expect(done.diff).toContain('-  return a - b;\n+  return a + b;');
      expect(done.verify).toMatchObject({ exitCode: 0, clean: true });
      expect(rescuer.calls).toHaveLength(2);

      const journal = await readJournal(db, run.id);
      expect(journal.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(journal.map((r) => r.attempt)).toEqual([1, 1, 1, 1, 2, 2, 2]);
      expect(journal[3]?.diff).toContain('+  return a + b;');

      const trace = await listRunEvents(db, run.id, { attempt: 2 }, DEFAULT_TENANT_ID);
      expect(trace.map((e) => Boolean(e.data.replayed))).toEqual([
        true,
        true,
        true,
        true,
        false,
        false,
        false,
      ]);
    } finally {
      // if the old worker comes back to life, its writes are refused and the result stands
      die(new Error('the process was killed'));
    }
    expect(await first).not.toMatchObject({ recorded: true });
    expect(await getRunGlobal(db, run.id)).toMatchObject({ status: 'succeeded', attempt: 2 });
    expect(await leftovers(run.id)).toBe(0);
  });

  it('parks on every approval, frees the worker, and resumes from the decision', async () => {
    const { run } = await newSession('confirm');
    const outcomes: RunOutcome[] = [];
    const approved: string[] = [];
    for (let i = 0; i < 5; i++) {
      const outcome = await executeRun(deps(model()), run.id);
      outcomes.push(outcome);
      if (outcome.kind !== 'suspended') break;
      expect((await getRunGlobal(db, run.id))?.status).toBe('waiting');
      expect(await leftovers(run.id)).toBe(0);
      const pending = (await pendingApproval(db, run.id, DEFAULT_TENANT_ID))!;
      approved.push(pending.tool);
      expect((await decideAndResumeGlobal(db, pending.id, 'allowed'))?.run).toBeTruthy();
    }

    expect(outcomes.map((o) => o.kind)).toEqual(['suspended', 'suspended', 'completed']);
    expect(approved).toEqual(['str_replace_edit', 'run_tests']);
    const done = (await getRunGlobal(db, run.id))!;
    expect(done).toMatchObject({ status: 'succeeded', attempt: 3 });
    expect(done.diff).toContain('+  return a + b;');
  });

  it('resumes in the sandbox it parked when the same worker picks the turn back up', async () => {
    const { run } = await newSession('confirm');
    const lines: string[] = [];
    const sessions = sessionSandboxes({ max: 2, idleMs: 60_000 });
    try {
      const withPool = deps(model(), { sessions, log: (l) => lines.push(l) });
      expect(await executeRun(withPool, run.id)).toEqual({ kind: 'suspended' });
      expect(await leftovers(run.id)).toBe(1);

      const pending = (await pendingApproval(db, run.id, DEFAULT_TENANT_ID))!;
      await decideAndResumeGlobal(db, pending.id, 'allowed', true);
      lines.length = 0;
      const again = await executeRun({ ...withPool, createLLM: () => model() }, run.id);
      expect(again).toEqual({ kind: 'suspended' });
      expect(lines.some((l) => l.includes('continuing in the sandbox kept'))).toBe(true);
      expect(lines.some((l) => l.includes('resuming from its journal: 3 step(s)'))).toBe(true);
    } finally {
      await sessions.clear();
    }
  });
});
