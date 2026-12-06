import type { AgentEvent } from '@pullo/agent';
import { describe, expect, it } from 'vitest';
import { codexEvents, codexPrompt, shellCommand } from '../src/codex.ts';

const feed = (lines: object[]) => {
  const events: AgentEvent[] = [];
  const parser = codexEvents((e) => events.push(e));
  for (const l of lines) parser.line(JSON.stringify(l));
  return { events, result: parser.result() };
};

describe('codexEvents', () => {
  it('maps commands, file changes and the final message onto agent events', () => {
    const { events, result } = feed([
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'npm test' } },
      {
        type: 'item.completed',
        item: {
          id: 'c1',
          type: 'command_execution',
          command: 'npm test',
          aggregated_output: '1 failing',
          exit_code: 1,
          status: 'failed',
        },
      },
      {
        type: 'item.completed',
        item: {
          id: 'f1',
          type: 'file_change',
          status: 'completed',
          changes: [
            { path: 'src/a.js', kind: 'update' },
            { path: 'test/a.test.js', kind: 'add' },
          ],
        },
      },
      { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'fixed it' } },
      {
        type: 'turn.completed',
        usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 },
      },
    ]);

    expect(events.map((e) => (e.type === 'tool' ? e.name : 'llm'))).toEqual([
      'run_command',
      'changed_file',
      'changed_file',
      'llm',
      'llm',
    ]);
    expect(events[0]).toMatchObject({
      args: { command: 'npm test' },
      isError: true,
      output: '1 failing',
    });
    expect(events[2]).toMatchObject({ args: { path: 'test/a.test.js', kind: 'add' } });
    expect(result).toMatchObject({
      completed: true,
      summary: 'fixed it',
      usage: { inputTokens: 600, cacheReadTokens: 400, outputTokens: 50 },
    });
  });

  it('records a failed turn and ignores lines that are not JSON', () => {
    const events: AgentEvent[] = [];
    const parser = codexEvents((e) => events.push(e));
    parser.line('warning: something on stdout');
    parser.line(JSON.stringify({ type: 'turn.failed', error: { message: 'unauthorized' } }));
    expect(events).toEqual([]);
    expect(parser.result()).toMatchObject({ completed: false, failure: 'unauthorized' });
  });
});

describe('shellCommand', () => {
  it('unwraps the bash -lc wrapper, including escaped quotes', () => {
    expect(shellCommand("/bin/bash -lc 'npm test'")).toBe('npm test');
    expect(shellCommand(String.raw`/bin/bash -lc 'rg -n '\''a b'\'' src'`)).toBe("rg -n 'a b' src");
    expect(shellCommand("/bin/bash -lc 'line one\nline two'")).toBe('line one\nline two');
  });

  it('leaves anything else alone', () => {
    expect(shellCommand('npm test')).toBe('npm test');
    expect(shellCommand("bash -c 'x' && y")).toBe("bash -c 'x' && y");
  });
});

describe('codexEvents paths', () => {
  it('makes file changes relative to the repo root', () => {
    const events: AgentEvent[] = [];
    const feed = codexEvents((e) => events.push(e), '/workspace/repo');
    feed.line(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'f1',
          type: 'file_change',
          status: 'completed',
          changes: [{ path: '/workspace/repo/src/range.js', kind: 'update' }],
        },
      }),
    );
    expect(events[0]).toMatchObject({ args: { path: 'src/range.js' } });
  });
});

describe('codexPrompt', () => {
  it('carries the mode, test command and earlier turns', () => {
    const prompt = codexPrompt({
      task: 'add a helper',
      mode: 'plan',
      testCommand: 'npm test',
      history: [{ task: 'what is this', summary: 'a utils lib' }],
    });
    expect(prompt).toContain('read-only question');
    expect(prompt).toContain('The tests run with: npm test');
    expect(prompt).toContain('- user: what is this\n  you: a utils lib');
    expect(prompt.endsWith('Request:\nadd a helper')).toBe(true);
  });
});
