import { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import type { AgentEvent, AgentMode, AgentStatus } from '@pullo/agent';
import { emptyUsage, type Usage } from '@pullo/llm';
import type { Sandbox } from '@pullo/sandbox';

export const CODEX_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_CHARS = 2000;
const CODEX_HOME = '/home/node/.codex';

export class CodexError extends Error {
  override name = 'CodexError';
}

/** Where the host's Codex login lives. Codex rotates refresh tokens, so a refreshed copy is written back. */
export type CodexAuth = {
  read(): Promise<string>;
  write(next: string): Promise<void>;
};

export function fileAuth(path: string): CodexAuth {
  return {
    read: () => readFile(path, 'utf8'),
    async write(next) {
      const tmp = `${path}.${randomUUID()}.tmp`;
      await writeFile(tmp, next, { mode: 0o600 });
      await rename(tmp, path);
    },
  };
}

export type PriorTurn = { task: string; summary: string | null };

export type CodexOptions = {
  box: Sandbox;
  root: string;
  task: string;
  history: PriorTurn[];
  mode: AgentMode;
  /** False when the chat has no repository: root is an empty directory. */
  repo?: boolean;
  testCommand: string | null;
  model?: string;
  auth: CodexAuth;
  timeoutMs?: number;
  onEvent?: (event: AgentEvent) => void;
};

export type CodexResult = { status: AgentStatus; summary: string | undefined; usage: Usage };

export function codexPrompt(
  o: Pick<CodexOptions, 'task' | 'history' | 'mode' | 'testCommand' | 'repo'>,
) {
  const parts =
    o.repo === false
      ? [
          "This chat has no repository attached. Talk it through with the user: answer, explain, sketch code in Markdown. Don't create files or run commands.",
        ]
      : [
          'You are working in a git repository inside an isolated sandbox. Change the files directly.',
          "Don't commit, push or create branches; the diff you leave behind is collected after you finish.",
          'When you are done, reply with a short summary of what you changed and why.',
        ];
  if (o.mode === 'plan' && o.repo !== false) {
    parts.push(
      'This message is a read-only question. Do not modify any files; answer from the code.',
    );
  }
  if (o.testCommand) parts.push(`The tests run with: ${o.testCommand}`);
  if (o.history.length > 0) {
    parts.push(
      'Earlier in this chat:',
      ...o.history.map((t) => `- user: ${t.task}\n  you: ${t.summary ?? '(no reply)'}`),
    );
  }
  parts.push('', 'Request:', o.task);
  return parts.join('\n');
}

type Item = {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  changes?: { path?: string; kind?: string }[];
};

type CodexLine = {
  type?: string;
  item?: Item;
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  message?: string;
};

/** Codex runs every command as `/bin/bash -lc '<cmd>'`; the trace keeps only `<cmd>`. */
export function shellCommand(command: string): string {
  const m = /^\S*\/(?:ba)?sh -l?c '((?:[^']|'\\'')*)'$/s.exec(command);
  return m ? m[1]!.replaceAll(`'\\''`, `'`) : command;
}

/** Turns `codex exec --json` lines into pullo's agent events. */
export function codexEvents(onEvent: (event: AgentEvent) => void, root = '') {
  const relative = (path: string | undefined) =>
    root && path?.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const started = new Map<string, number>();
  const usage = emptyUsage();
  let step = 0;
  let summary: string | undefined;
  let completed = false;
  let failure: string | undefined;

  const tool = (name: string, args: unknown, isError: boolean, output: string, id: string) => {
    const begin = started.get(id);
    onEvent({
      type: 'tool',
      step,
      id,
      name,
      args,
      isError,
      durationMs: begin === undefined ? 0 : Math.round(performance.now() - begin),
      output: output.slice(-OUTPUT_CHARS),
    });
  };

  const line = (raw: string) => {
    let msg: CodexLine;
    try {
      msg = JSON.parse(raw) as CodexLine;
    } catch {
      return;
    }
    const item = msg.item;
    const id = item?.id ?? `codex-${step}`;
    switch (msg.type) {
      case 'item.started':
        started.set(id, performance.now());
        return;
      case 'item.completed':
        if (!item) return;
        if (item.type === 'command_execution') {
          step++;
          const failed = item.status === 'failed' || (item.exit_code ?? 0) !== 0;
          tool(
            'run_command',
            { command: item.command && shellCommand(item.command) },
            failed,
            item.aggregated_output ?? '',
            id,
          );
        } else if (item.type === 'file_change') {
          step++;
          for (const [i, change] of (item.changes ?? []).entries()) {
            const args = { path: relative(change.path), kind: change.kind };
            tool('changed_file', args, item.status === 'failed', '', `${id}-${i}`);
          }
        } else if (item.type === 'agent_message' && item.text) {
          step++;
          summary = item.text;
          onEvent({
            type: 'llm',
            step,
            stopReason: 'end',
            usage: emptyUsage(),
            latencyMs: 0,
            text: item.text,
          });
        }
        return;
      case 'turn.completed': {
        completed = true;
        const cached = msg.usage?.cached_input_tokens ?? 0;
        const turn = {
          ...emptyUsage(),
          inputTokens: Math.max(0, (msg.usage?.input_tokens ?? 0) - cached),
          cacheReadTokens: cached,
          outputTokens: msg.usage?.output_tokens ?? 0,
        };
        usage.inputTokens += turn.inputTokens;
        usage.cacheReadTokens += turn.cacheReadTokens;
        usage.outputTokens += turn.outputTokens;
        onEvent({ type: 'llm', step, stopReason: 'end', usage: turn, latencyMs: 0, text: '' });
        return;
      }
      case 'turn.failed':
        failure = msg.error?.message ?? 'the Codex turn failed';
        return;
      case 'error':
        failure = msg.message ?? 'Codex reported an error';
        return;
    }
  };

  return {
    line,
    result: () => ({ usage, summary, completed, failure }),
  };
}

function lineSplitter(onLine: (line: string) => void): Writable {
  let buffer = '';
  return new Writable({
    write(chunk: Buffer, _enc, done) {
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const raw = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (raw) onLine(raw);
      }
      done();
    },
    final(done) {
      if (buffer.trim()) onLine(buffer.trim());
      done();
    },
  });
}

/**
 * Runs Codex CLI headless inside the agent's sandbox. The host's Codex login goes in for this phase
 * only, the box gets the network only for this phase, and both are taken away before verify runs.
 */
export async function runCodex(opts: CodexOptions): Promise<CodexResult> {
  const { box } = opts;
  const auth = await opts.auth.read();
  const events = codexEvents((e) => opts.onEvent?.(e), opts.root);

  const wrote = await box.exec(
    ['sh', '-c', `umask 077 && mkdir -p ${CODEX_HOME} && cat > ${CODEX_HOME}/auth.json`],
    { stdin: auth },
  );
  if (wrote.exitCode !== 0) throw new CodexError(`writing the Codex login failed: ${wrote.stderr}`);

  let res;
  let crashed: { error: unknown } | undefined;
  try {
    await box.connectNetwork();
    res = await box.exec(
      [
        'codex',
        'exec',
        '--json',
        '--ephemeral',
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox',
        '-C',
        opts.root,
        ...(opts.model ? ['-m', opts.model] : []),
        '-',
      ],
      {
        cwd: opts.root,
        env: { CODEX_HOME },
        stdin: codexPrompt(opts),
        stdout: lineSplitter(events.line),
        timeoutMs: opts.timeoutMs ?? CODEX_TIMEOUT_MS,
      },
    );
  } catch (error) {
    crashed = { error };
  }
  await box.killStrays().catch(() => {});
  await box.disconnectNetwork();
  const after = await box.exec(['cat', `${CODEX_HOME}/auth.json`]).catch(() => null);
  if (after?.exitCode === 0 && after.stdout !== auth && isLogin(after.stdout)) {
    await opts.auth.write(after.stdout);
  }
  const wiped = await box.exec(['rm', '-rf', CODEX_HOME]);
  if (wiped.exitCode !== 0)
    throw new CodexError(`removing the Codex login failed: ${wiped.stderr}`);
  if (crashed || !res) throw crashed?.error;

  const { usage, summary, completed, failure } = events.result();
  if (res.timedOut)
    throw new CodexError(`Codex ran past ${(opts.timeoutMs ?? CODEX_TIMEOUT_MS) / 60_000} minutes`);
  if (failure) throw new CodexError(failure);
  if (!completed) {
    throw new CodexError(
      `Codex exited with code ${res.exitCode} before finishing: ${res.stderr.trim().slice(-2000)}`,
    );
  }
  return { status: summary ? 'finished' : 'no_tool_call', summary, usage };
}

function isLogin(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { tokens?: unknown; OPENAI_API_KEY?: unknown };
    return Boolean(parsed.tokens || parsed.OPENAI_API_KEY);
  } catch {
    return false;
  }
}
