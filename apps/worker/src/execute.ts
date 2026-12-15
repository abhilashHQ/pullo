import {
  createToolContext,
  DEFAULT_TOKEN_BUDGET,
  READ_ONLY_TOOL_NAMES,
  runAgent,
  type AgentEvent,
  type AgentResult,
  type JournalEntry,
} from '@pullo/agent';
import { checkDiff } from '@pullo/checks';
import {
  abandonRun,
  appendJournal,
  appendRunEvents,
  claimRun,
  completeRun,
  getRunGlobal,
  getSession,
  MAX_LOST_ATTEMPTS,
  recordProgress,
  readJournal,
  recordTestCommand,
  type CompleteRunInput,
  type PhaseTiming,
  type NewRunEvent,
  type Run,
} from '@pullo/db';
import { emptyUsage, LLMError, withRetry, type RetryInfo } from '@pullo/llm';
import type { LiveMessage, LivePhase } from '@pullo/queue';
import { contextFrom, meters, withSpan } from '@pullo/telemetry';
import { createSandbox, imageId, type ExecResult, type Sandbox } from '@pullo/sandbox';
import { CloneError, cloneRepo, repoToken, type Checkout } from './clone.ts';
import { approver } from './approvals.ts';
import { CodexError, runCodex } from './codex.ts';
import { buildHistory, latestDiff } from './history.ts';
import {
  installKey,
  manifestPrint,
  manifestsAfter,
  type CacheHit,
  type DepsOrigin,
} from './install-cache.ts';
import { diffHash, release, stillUsable, type KillHandler } from './session-sandboxes.ts';
import { testCounts } from './test-summary.ts';
import { textStream } from './text-stream.ts';
import {
  detectSetup,
  detectTestCommand,
  INCREMENTAL,
  runIncrementalSetup,
  runSetup,
  SetupError,
  type SetupPlan,
} from './setup.ts';
import { describeEvent, describeRetry, shortId } from './log.ts';
import { recordQueueWait, tracedLLM, tracedTools } from './telemetry.ts';
import { capArgs, toRunEvent } from './trace.ts';
import { isTransientInfra } from './transient.ts';
import type { RunConfig, RunOutcome, WorkerDeps } from './types.ts';
import { DEFAULT_WATCH_INTERVAL_MS, watchRun } from './watch.ts';

export const REPO_ROOT = '/workspace/repo';

export class ApplyError extends Error {
  override name = 'ApplyError';
}

class Fenced extends Error {
  override name = 'Fenced';
}

const READ_ONLY = new Set<string>(READ_ONLY_TOOL_NAMES);
const DEFAULT_MAX_STEPS = 30;

export const DIFF_COMMAND = [
  'exclude=$(git rev-parse --git-path info/exclude)',
  'mkdir -p "$(dirname "$exclude")"',
  '{ grep -qx node_modules "$exclude" 2>/dev/null || echo node_modules >> "$exclude"; }',
  'git add -A',
  'git diff --cached --binary --no-color',
  'git reset -q',
].join(' && ');

export async function executeRun(deps: WorkerDeps, runId: string): Promise<RunOutcome> {
  const run = await getRunGlobal(deps.db, runId);
  if (!run) return { kind: 'skipped' };
  const claim = await claimRun(deps.db, runId, deps.workerId, deps.leaseMs);
  if (!claim) return { kind: 'skipped' };
  return executeClaimed(deps, { run, ...claim });
}

export type ClaimedRun = { run: Run; attempt: number; lostAttempts: number };

export async function executeClaimed(
  deps: WorkerDeps,
  { run, attempt, lostAttempts }: ClaimedRun,
): Promise<RunOutcome> {
  const runId = run.id;
  const claimedAt = Date.now();

  // every attempt joins the trace of the request that created the turn, so a takeover or a resume
  // after an approval reads as one story
  const attrs = {
    'run.id': runId,
    'run.attempt': attempt,
    'run.turn': run.turn ?? 0,
    'run.mode': run.mode,
    'worker.id': deps.workerId,
  };
  return withSpan(
    'turn.attempt',
    attrs,
    async (span) => {
      recordQueueWait(run, claimedAt);
      let outcome: RunOutcome;
      if (lostAttempts > MAX_LOST_ATTEMPTS) {
        const recorded = await completeRun(deps.db, runId, attempt, {
          status: 'error',
          failureKind: 'too_many_attempts',
          failureDetail: `Lost ${lostAttempts} attempts before the turn could finish.`,
        });
        outcome = { kind: 'completed', status: 'error', recorded };
      } else {
        outcome = await attemptRun(deps, run, attempt);
      }
      const m = meters();
      m.attemptDuration.record((Date.now() - claimedAt) / 1000, { outcome: outcome.kind });
      span.setAttribute('run.outcome', outcome.kind);
      if (outcome.kind === 'suspended') m.suspensions.add(1);
      if (outcome.kind === 'completed' && outcome.recorded) {
        span.setAttribute('run.status', outcome.status);
        m.runsFinished.add(1, { status: outcome.status, mode: run.mode });
        m.turnDuration.record((Date.now() - run.createdAt.getTime()) / 1000, {
          status: outcome.status,
          mode: run.mode,
        });
      }
      return outcome;
    },
    contextFrom(run.traceContext),
  );
}

async function attemptRun(deps: WorkerDeps, run: Run, attempt: number): Promise<RunOutcome> {
  const { db, workerId } = deps;
  const runId = run.id;

  const config = run.config as RunConfig;
  const codex = config.engine === 'codex';
  const log = (line: string) => deps.log?.(`run ${shortId(runId)} ${line}`);
  const usage = { steps: 0, ...emptyUsage() };
  const abort = new AbortController();
  const runtime = deps.sandboxRuntime ? { runtime: deps.sandboxRuntime } : {};
  let fenced = false;
  let progress = Promise.resolve();
  let checkout: Checkout | undefined;
  let sandbox: Sandbox | undefined;
  let env:
    | {
        plan: SetupPlan | null;
        key: string | null;
        baseId: string | null;
        depsPrint: string;
        createdAt: number;
      }
    | undefined;
  let keepDiff: string | undefined;
  const onKilled: KillHandler = { current: () => {} };
  let checker: Sandbox | undefined;
  let build: { key: string; origin: DepsOrigin } | undefined;
  let killed: string | undefined;
  let suspending = false;
  const timings: PhaseTiming[] = [];
  const timed = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
    withSpan(`phase.${name}`, { phase: name }, async () => {
      const started = performance.now();
      try {
        return await fn();
      } finally {
        const ms = Math.round(performance.now() - started);
        timings.push({ phase: name, ms });
        meters().phaseDuration.record(ms / 1000, { phase: name });
      }
    });

  const lose = () => {
    if (fenced || suspending) return;
    fenced = true;
    abort.abort();
    void sandbox?.destroy().catch(() => {});
    void checker?.destroy().catch(() => {});
  };
  const stopWatching = watchRun(
    db,
    runId,
    attempt,
    deps.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS,
    lose,
    deps.leaseMs,
  );

  const live = (message: LiveMessage) => {
    if (!deps.live || fenced) return;
    deps.live(runId, message).catch((err: unknown) => {
      log(`live publish failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  const text = textStream((chunk) => live({ kind: 'text', attempt, ...chunk }));
  const phase = (name: LivePhase, detail?: string) =>
    live({ kind: 'phase', attempt, phase: name, ...(detail ? { detail } : {}) });

  let pending: NewRunEvent[] = [];
  let seq = 0;
  const flushEvents = () => {
    progress = progress.then(async () => {
      if (pending.length === 0) return;
      const batch = pending;
      pending = [];
      try {
        await appendRunEvents(db, runId, attempt, batch);
      } catch (err) {
        log(`trace write failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  };

  let journalWrite: Promise<boolean> | undefined;
  const abandon = async (cause: 'infra' | 'evacuated', reason: string): Promise<RunOutcome> => {
    deps.evacuate?.removeEventListener('abort', evacuate);
    stopWatching();
    text.close();
    keepDiff = undefined;
    log(reason);
    // A journal append renews the lease, so release it after any pending write.
    if (journalWrite) await journalWrite.catch(() => {});
    await abandonRun(db, runId, attempt).catch(() => {});
    return { kind: 'abandoned', cause };
  };
  let evacuation: Promise<RunOutcome> | undefined;
  const evacuate = () => {
    if (fenced || suspending) return;
    lose();
    meters().evacuations.add(1);
    // Release the lease even if an in-flight clone or model call takes time to stop.
    evacuation = abandon('evacuated', `spot interruption, abandoning attempt ${attempt}`);
  };

  const finish = async (outcome: CompleteRunInput): Promise<RunOutcome> => {
    text.close();
    flushEvents();
    await progress;
    if (evacuation) return evacuation;
    if (fenced) return { kind: 'fenced' };
    deps.evacuate?.removeEventListener('abort', evacuate);
    log(`timings: ${describeTimings(timings)}`);
    const recorded = await completeRun(db, runId, attempt, {
      steps: usage.steps,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      timings,
      ...outcome,
    });
    live({ kind: 'end', attempt });
    return { kind: 'completed', status: outcome.status, recorded };
  };

  let journalSeq = 0;
  let workspaceDiff: string | null = null;
  let agentBox: Sandbox | undefined;
  const record = async (entry: JournalEntry) => {
    const started = performance.now();
    let diff: string | null = null;
    if (entry.kind === 'tool' && agentBox && !READ_ONLY.has(entry.name)) {
      const now = await agentBox.exec(DIFF_COMMAND, { cwd: REPO_ROOT });
      if (now.exitCode !== 0) {
        throw new Error(`collecting the diff failed: ${now.stderr.trim() || now.exitCode}`);
      }
      if (now.stdout !== (workspaceDiff ?? '')) diff = workspaceDiff = now.stdout;
    }
    deps.evacuate?.throwIfAborted();
    journalWrite = appendJournal(
      db,
      runId,
      attempt,
      { seq: journalSeq, entry, diff },
      deps.leaseMs,
    );
    const appended = await journalWrite;
    journalWrite = undefined;
    meters().journalAppend.record((performance.now() - started) / 1000, {
      kind: entry.kind,
      diff: diff !== null,
    });
    if (!appended) {
      lose();
      throw new Fenced('the run was cancelled or taken over');
    }
    journalSeq++;
  };
  const beforeSuspend = async () => {
    text.close();
    flushEvents();
    await progress;
    deps.evacuate?.throwIfAborted();
    suspending = true;
  };
  const suspended = (pending: { name: string } | undefined): RunOutcome => {
    log(`waiting for approval of ${pending?.name ?? 'a call'}, slot released`);
    return { kind: 'suspended' };
  };

  const onToolStart = (step: number, call: { name: string; args: unknown }) =>
    live({ kind: 'tool', attempt, step, name: call.name, args: capArgs(call.args) });

  const onEvent = (event: AgentEvent) => {
    if (event.type === 'llm') text.flush(event.step);
    log(describeEvent(event));
    const row = toRunEvent(event, seq++);
    pending.push(row);
    live({ kind: 'event', attempt, event: { ...row, createdAt: new Date().toISOString() } });
    if (event.type !== 'llm') return;
    flushEvents();
    usage.steps = event.step;
    usage.inputTokens += event.usage.inputTokens;
    usage.outputTokens += event.usage.outputTokens;
    usage.cacheReadTokens += event.usage.cacheReadTokens;
    const snapshot = {
      steps: usage.steps,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
    };
    progress = progress.then(async () => {
      if (!(await recordProgress(db, runId, attempt, snapshot))) lose();
    });
  };

  try {
    deps.evacuate?.addEventListener('abort', evacuate, { once: true });
    if (deps.evacuate?.aborted) evacuate();
    if (evacuation) return await evacuation;
    const journal = await readJournal(db, runId);
    const replay = journal.map((row) => row.entry as JournalEntry);
    const journaledDiff = journal.findLast((row) => row.diff !== null)?.diff ?? null;
    journalSeq = journal.length;
    if (replay.length > 0) log(`resuming from its journal: ${replay.length} step(s) recorded`);
    const previous =
      run.sessionId && run.turn && run.turn > 1
        ? ((await getSession(db, run.sessionId, run.tenantId))?.turns ?? []).filter(
            (t) => t.turn! < run.turn!,
          )
        : [];

    const onRetry = ({ attempt: n, maxAttempts, delayMs, error }: RetryInfo) => {
      log(describeRetry(n, delayMs, error));
      live({
        kind: 'retry',
        attempt,
        retry: {
          n,
          of: maxAttempts,
          kind: error.kind,
          delayMs,
          ...(error.status ? { status: error.status } : {}),
        },
      });
    };
    const llm = () => {
      const model = deps.createLLM(config, {
        tenantId: run.tenantId,
        runId,
        attempt,
        onRetry,
        onFailover: ({ from, to, reason }) => log(`llm failover ${from} -> ${to}: ${reason}`),
      });
      // the gateway retries and fails over itself; a second layer would multiply the tries
      return tracedLLM(model.retriesInside ? model : withRetry(model, { ...deps.retry, onRetry }));
    };
    const codexModel = config.model ?? deps.codexModel;
    const codexAuth = () => {
      if (!deps.codexAuth)
        throw new CodexError('the Codex engine is not configured on this worker');
      return deps.codexAuth;
    };

    const repoUrl = run.repoUrl;
    deps.evacuate?.throwIfAborted();
    if (!repoUrl) {
      phase('agent');
      const result = await timed('agent', async () => {
        if (!codex) {
          return runAgent({
            llm: llm(),
            task: run.task,
            history: buildHistory(previous),
            signal: abort.signal,
            onEvent,
            replay,
            record,
            ...(deps.live ? { onText: text.push } : {}),
          });
        }
        const auth = codexAuth();
        sandbox = await createSandbox({
          image: deps.sandboxImage,
          ...runtime,
          owner: workerId,
          labels: { 'pullo.run': runId },
          network: 'bridge',
        });
        abort.signal.throwIfAborted();
        await sandbox.exec(['mkdir', '-p', REPO_ROOT]);
        return runCodex({
          box: sandbox,
          root: REPO_ROOT,
          task: run.task,
          history: previous.map((t) => ({ task: t.task, summary: t.summary })),
          mode: 'plan',
          repo: false,
          testCommand: null,
          auth,
          onEvent,
          ...(codexModel ? { model: codexModel } : {}),
        });
      });
      if (result.status === 'aborted')
        return await finish({ status: 'error', failureKind: 'aborted' });
      return await finish(
        result.status === 'finished'
          ? { status: 'succeeded', ...summaryOf(result.summary) }
          : {
              status: 'failed',
              failureKind: result.status,
              failureDetail: 'the agent stopped without replying',
              ...summaryOf(result.summary),
            },
      );
    }

    const base = latestDiff(previous);
    // the workspace to rebuild: where the last attempt's journal left it, else the turn's start
    const restore = journaledDiff ?? base;
    workspaceDiff = restore;
    const allowFileRepos = deps.allowFileRepos ?? false;
    const token = await repoToken(db, run.tenantId, deps.github, repoUrl, log);
    let resumed = run.sessionId ? deps.sessions?.take(run.sessionId) : undefined;
    if (resumed) {
      phase('sandbox', 'resume');
      const entry = resumed;
      const stale = await timed('resume', () =>
        stillUsable(entry, restore, repoUrl, run.baseRef, allowFileRepos, token),
      );
      if (stale) {
        log(`resume: starting fresh, the kept sandbox can't be used because ${stale}`);
        void release(entry);
        resumed = undefined;
      }
    }
    onKilled.current = (reason) => {
      killed = reason;
      log(`sandbox killed: ${reason}`);
      abort.abort();
    };

    const boxFrom = (image: string, network = false) =>
      createSandbox({
        image,
        ...runtime,
        owner: workerId,
        labels: { 'pullo.run': runId },
        onKilled: (reason) => onKilled.current(reason),
        ...(network ? { network: 'bridge' as const } : {}),
        limits: {
          ...(env?.plan ? { memoryMb: 2048, workspaceMb: 2048, tmpMb: 512 } : {}),
          ...(deps.diskLimitMb ? { workspaceMb: deps.diskLimitMb } : {}),
        },
        ...(deps.diskCheckMs ? { diskCheckMs: deps.diskCheckMs } : {}),
      });

    if (resumed) {
      ({ checkout, sandbox } = resumed);
      const { plan, key, baseId, depsPrint, createdAt } = resumed;
      env = { plan, key, baseId, depsPrint, createdAt };
      log(`resume: continuing in the sandbox kept from the previous turn`);
    } else {
      phase('clone');
      checkout = await timed('clone', () =>
        cloneRepo(repoUrl, run.baseRef, { allowFileRepos, token }),
      );
      deps.evacuate?.throwIfAborted();
      const { dir } = checkout;
      const baseId = deps.installCache ? await imageId(deps.sandboxImage) : null;
      const detect = () =>
        depsAfter(dir, restore, baseId ? { tenantId: run.tenantId, repoUrl, baseId } : null);
      const { plan, key } = await (baseId ? timed('cacheKey', detect) : detect());
      const cache = key ? deps.installCache! : null;
      const hit: CacheHit | null = cache && key ? await cache.lookup(key) : null;
      const near =
        plan && cache && baseId && !hit && INCREMENTAL[plan.manager]
          ? await cache.nearest({
              tenantId: run.tenantId,
              repoUrl,
              base: baseId,
              manager: plan.manager,
            })
          : null;
      env = { plan, key, baseId, depsPrint: '', createdAt: Date.now() };

      phase('sandbox');
      const start = hit?.kind === 'image' ? hit.image : (near?.image ?? deps.sandboxImage);
      sandbox = await timed('sandbox', () => boxFrom(start, codex || Boolean(plan && !hit)));
      abort.signal.throwIfAborted();
      const box = sandbox;
      await timed('copy', () => box.putFiles(dir, REPO_ROOT));

      if (restore) {
        phase('restore');
        const applied = await timed('apply', () =>
          box.exec(['git', 'apply', '--whitespace=nowarn', '-'], {
            cwd: REPO_ROOT,
            stdin: restore,
          }),
        );
        if (applied.exitCode !== 0) {
          throw new ApplyError(applied.stderr.trim() || 'git apply failed');
        }
      }

      if (hit?.kind === 'image') {
        log(`setup: dependencies already in ${hit.image.slice(0, 22)}, no network`);
      } else if (plan && cache && key && baseId && hit?.kind === 'tar') {
        log('setup: restoring dependencies from cache');
        phase('setup', 'cache');
        await timed('cacheRestore', () => cache.restore(box, REPO_ROOT, hit.path));
        log(`setup: restored in ${seconds(timings.at(-1)!.ms)}s, no network`);
        build = {
          key,
          origin: {
            tenantId: run.tenantId,
            repoUrl,
            base: baseId,
            manager: plan.manager,
            depth: 0,
          },
        };
      } else if (plan) {
        let depth = 0;
        if (near) {
          const command = INCREMENTAL[plan.manager]!;
          log(`setup: ${command} on top of ${near.image.slice(0, 22)} (depth ${near.depth})`);
          phase('setup', command);
          const incremental = await timed('incrementalInstall', () =>
            runIncrementalSetup(box, REPO_ROOT, plan, (why) =>
              log(`setup: incremental install failed, installing fresh: ${why}`),
            ),
          );
          depth = incremental ? near.depth + 1 : 0;
        } else {
          log(`setup: ${plan.command}`);
          phase('setup', plan.command);
          await timed('install', () => runSetup(box, REPO_ROOT, plan));
        }
        log(`setup: done in ${seconds(timings.at(-1)!.ms)}s, network disconnected`);
        if (cache && key && baseId) {
          try {
            const bytes = await timed('cacheSave', () => cache.save(box, REPO_ROOT, key));
            if (bytes !== null) {
              log(
                `setup: cached ${(bytes / 1e6).toFixed(0)} MB in ${seconds(timings.at(-1)!.ms)}s`,
              );
              build = {
                key,
                origin: {
                  tenantId: run.tenantId,
                  repoUrl,
                  base: baseId,
                  manager: plan.manager,
                  depth,
                },
              };
            }
          } catch (err) {
            log(`setup: caching failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      env.depsPrint = await manifestPrint(box, REPO_ROOT).catch(() => 'unknown');
    }
    deps.evacuate?.throwIfAborted();
    const box = sandbox;
    const { dir } = checkout;
    const { plan } = env;
    let testCommand = run.testCommand;
    const detect = async (diff: string | null) => {
      if (testCommand || run.mode === 'plan') return;
      const files = await manifestsAfter(dir, diff);
      try {
        testCommand = await detectTestCommand(files.dir);
      } finally {
        await files.cleanup();
      }
      if (testCommand) {
        log(`tests: found "${testCommand}" in package.json`);
        await recordTestCommand(db, run, testCommand);
      }
    };
    await detect(restore);
    const cleanImage = async (diff: string) => {
      const cache = deps.installCache;
      if (!cache || !env?.baseId) return null;
      const after = await depsAfter(dir, diff, {
        tenantId: run.tenantId,
        repoUrl,
        baseId: env.baseId,
      }).catch(() => null);
      const hit = after?.key ? await cache.lookup(after.key) : null;
      return hit?.kind === 'image' ? hit.image : null;
    };

    phase('agent');
    const ctx = createToolContext({ sandbox: box, root: REPO_ROOT, testCommand });
    agentBox = box;
    const agent = () =>
      runAgent({
        llm: llm(),
        ctx,
        task: run.task,
        history: buildHistory(previous),
        mode: run.mode,
        replay,
        record,
        execute: tracedTools(),
        approve: approver({
          db,
          runId,
          attempt,
          beforeSuspend,
          live: (approval) => live({ kind: 'approval', attempt, approval }),
          ...(deps.approvalTimeoutMs ? { timeoutMs: deps.approvalTimeoutMs } : {}),
        }),
        maxSteps: config.maxSteps ?? DEFAULT_MAX_STEPS,
        tokenBudget: config.tokenBudget ?? deps.tokenBudget ?? DEFAULT_TOKEN_BUDGET,
        signal: abort.signal,
        onEvent,
        onToolStart,
        ...(deps.live ? { onText: text.push } : {}),
      });
    const result = await timed('agent', () => {
      if (!codex) return agent();
      const auth = codexAuth();
      return runCodex({
        box,
        root: REPO_ROOT,
        task: run.task,
        history: previous.map((t) => ({ task: t.task, summary: t.summary })),
        mode: run.mode,
        testCommand,
        auth,
        onEvent,
        ...(codexModel ? { model: codexModel } : {}),
      });
    });
    if (killed) return await finish(diskLimit(killed));
    if (result.status === 'aborted')
      return await finish({ status: 'error', failureKind: 'aborted' });
    if (result.status === 'suspended') {
      const reusable = await manifestPrint(box, REPO_ROOT).then(
        (print) => print === env!.depsPrint,
        () => false,
      );
      if (reusable) keepDiff = workspaceDiff ?? '';
      return suspended((result as AgentResult).pending);
    }

    const diff = await timed('diff', () => box.exec(DIFF_COMMAND, { cwd: REPO_ROOT }));
    if (diff.exitCode !== 0) {
      throw new Error(`collecting the diff failed: ${diff.stderr.trim() || diff.exitCode}`);
    }

    if (run.mode === 'plan' && diff.stdout !== (base ?? '')) {
      return await finish({
        status: 'error',
        failureKind: 'plan_changed_files',
        failureDetail: 'files changed during a read-only Plan turn; the changes were not recorded',
      });
    }

    const checks = checkDiff(diff.stdout);
    for (const f of checks)
      log(`check: ${f.severity} ${f.kind} ${f.file}${f.line ? `:${f.line}` : ''}`);

    const changed = diff.stdout !== (base ?? '');
    if (changed) await detect(diff.stdout);
    // a command the user set always verifies; one found in the repo only verifies a change
    const verifyWith = run.mode !== 'plan' && (run.testCommand || changed) ? testCommand : null;
    let verify: ExecResult | null = null;
    if (verifyWith) {
      phase('verify');
      const clean = !plan ? deps.sandboxImage : await cleanImage(diff.stdout);
      let target = box;
      if (clean) {
        target = await timed('verifySandbox', async () => {
          checker = await boxFrom(clean);
          abort.signal.throwIfAborted();
          await checker.putFiles(dir, REPO_ROOT);
          if (diff.stdout) {
            const applied = await checker.exec(['git', 'apply', '--whitespace=nowarn', '-'], {
              cwd: REPO_ROOT,
              stdin: diff.stdout,
            });
            if (applied.exitCode !== 0) {
              throw new Error(`this turn's diff did not apply for verification: ${applied.stderr}`);
            }
          }
          return checker;
        });
      } else {
        log("verify: no clean dependencies yet, running the tests in the agent's sandbox");
      }
      verify = await timed('verify', () =>
        target.exec(verifyWith, { cwd: REPO_ROOT, timeoutMs: ctx.testTimeoutMs }),
      );
    }
    const passed = verify ? verify.exitCode === 0 : true;
    const verified = verify
      ? {
          command: verifyWith!,
          exitCode: verify.exitCode,
          ms: verify.durationMs,
          clean: checker !== undefined,
          ...testCounts(verify.stdout + verify.stderr),
        }
      : undefined;
    const reusable = await manifestPrint(box, REPO_ROOT).then(
      (print) => print === env!.depsPrint,
      () => false,
    );
    const keepIfRecorded = (outcome: RunOutcome) => {
      if (reusable && outcome.kind === 'completed' && outcome.recorded) keepDiff = diff.stdout;
      return outcome;
    };

    if (result.status === 'finished' && passed) {
      return keepIfRecorded(
        await finish({
          status: 'succeeded',
          diff: diff.stdout,
          checks,
          ...(verified ? { verify: verified } : {}),
          ...summaryOf(result.summary),
        }),
      );
    }
    return keepIfRecorded(
      await finish({
        status: 'failed',
        diff: diff.stdout,
        checks,
        ...(verified ? { verify: verified } : {}),
        failureKind: result.status === 'finished' ? 'tests_failed' : result.status,
        failureDetail: !passed
          ? tail(verify!.stdout + verify!.stderr)
          : result.status === 'budget'
            ? `the turn used its token budget (${result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.outputTokens} tokens); its changes so far are kept`
            : 'the agent stopped without replying',
        ...summaryOf(result.summary),
      }),
    );
  } catch (err) {
    if (evacuation) return await evacuation;
    if (err instanceof Fenced) return await finish({ status: 'error' });
    if (killed) return await finish(diskLimit(killed));
    if (isTransientInfra(err)) {
      const message = err instanceof Error ? err.message : String(err);
      return await abandon('infra', `infra error, abandoning attempt ${attempt}: ${message}`);
    }
    return await finish({ status: 'error', ...describeError(err) });
  } finally {
    deps.evacuate?.removeEventListener('abort', evacuate);
    stopWatching();
    const kept =
      keepDiff !== undefined &&
      !fenced &&
      !killed &&
      deps.sessions &&
      run.sessionId &&
      sandbox &&
      checkout &&
      env
        ? await deps.sessions.keep({
            ...env,
            sessionId: run.sessionId,
            sandbox,
            checkout,
            diffHash: diffHash(keepDiff),
            onKilled,
          })
        : false;
    if (kept) log('keeping the sandbox for the next turn');
    await Promise.all([kept ? undefined : sandbox?.destroy(), checker?.destroy()]).catch(() => {});
    if (!kept) await checkout?.cleanup();
    if (build) deps.installCache?.scheduleBuild(build.key, build.origin);
  }
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

export const describeTimings = (timings: PhaseTiming[]) =>
  timings.map(({ phase, ms }) => `${phase} ${seconds(ms)}s`).join(', ') || 'none';

async function depsAfter(
  dir: string,
  diff: string | null,
  cache: { tenantId: string; repoUrl: string; baseId: string } | null,
): Promise<{ plan: SetupPlan | null; key: string | null }> {
  const files = await manifestsAfter(dir, diff).catch((err: unknown) => {
    throw new ApplyError(err instanceof Error ? err.message : String(err));
  });
  try {
    const plan = await detectSetup(files.dir);
    const key =
      plan && cache
        ? await installKey(files.dir, {
            tenantId: cache.tenantId,
            repoUrl: cache.repoUrl,
            imageId: cache.baseId,
            command: plan.command,
          })
        : null;
    return { plan, key };
  } finally {
    await files.cleanup();
  }
}

const diskLimit = (reason: string): CompleteRunInput => ({
  status: 'error',
  failureKind: 'disk_limit',
  failureDetail: `the sandbox was stopped because ${reason}`,
});

const summaryOf = (summary: string | undefined) => (summary ? { summary } : {});

const tail = (text: string, max = 4000) => (text.length > max ? text.slice(-max) : text);

function describeError(err: unknown): { failureKind: string; failureDetail: string } {
  if (err instanceof CloneError) return { failureKind: 'clone_failed', failureDetail: err.message };
  if (err instanceof SetupError) return { failureKind: 'setup_failed', failureDetail: err.message };
  if (err instanceof ApplyError) {
    return {
      failureKind: 'apply_failed',
      failureDetail: `the changes from earlier in this chat no longer apply to the branch, which changed since (for example, this chat's pull request was merged). Start a new chat to keep working from the current branch.\n\n${err.message}`,
    };
  }
  if (err instanceof CodexError) return { failureKind: 'codex_failed', failureDetail: err.message };
  if (err instanceof LLMError && err.kind === 'budget_exhausted') {
    return { failureKind: 'budget_exhausted', failureDetail: err.message.slice(0, 2000) };
  }
  if (err instanceof LLMError)
    return { failureKind: `llm_${err.kind}`, failureDetail: err.message.slice(0, 2000) };
  return {
    failureKind: 'internal',
    failureDetail: err instanceof Error ? err.message : String(err),
  };
}
