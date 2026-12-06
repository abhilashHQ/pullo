import type { ToolEventData } from './types';

export type StepLabel = { verb: string; target?: string; extra?: string };

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
const oneLine = (s: string, max = 70) => {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const lineCount = (s: unknown) => (str(s) === '' ? 0 : str(s).split('\n').length);

const RUNNING: Record<string, string> = {
  'Searched for': 'Searching for',
  Listed: 'Listing',
  Read: 'Reading',
  Edited: 'Editing',
  Created: 'Creating',
  Ran: 'Running',
};

/** The label for a tool call still in flight. */
export function describeRunning(data: { name: string; args?: Record<string, unknown> }): StepLabel {
  if (data.name === 'run_tests') return { verb: 'Running the tests' };
  const { verb, target } = describeStep({ ...data, isError: false, durationMs: 0, output: '' });
  return { verb: RUNNING[verb] ?? verb, ...(target ? { target } : {}) };
}

const RETRY: Record<string, string> = {
  timeout: "The model didn't answer, retrying",
  rate_limit: 'Rate limited by the model, retrying',
  overloaded: 'The model is overloaded, retrying',
  server: 'The model errored, retrying',
  network: "Couldn't reach the model, retrying",
};

export function describeRetry(kind: string): string {
  return RETRY[kind] ?? 'The model call failed, retrying';
}

export function describeStep({ name, args = {}, isError }: ToolEventData): StepLabel {
  switch (name) {
    case 'grep': {
      const where = args.glob
        ? ` in ${str(args.glob)}`
        : args.path && args.path !== '.'
          ? ` in ${str(args.path)}`
          : '';
      return { verb: 'Searched for', target: oneLine(str(args.pattern), 50), extra: where };
    }
    case 'glob':
      return { verb: 'Listed', target: str(args.pattern) };
    case 'view_file': {
      const offset = Number(args.offset ?? 1);
      return {
        verb: 'Read',
        target: str(args.path),
        extra: offset > 1 ? ` from line ${offset}` : '',
      };
    }
    case 'str_replace_edit':
      return {
        verb: isError ? 'Tried to edit' : 'Edited',
        target: str(args.path),
        extra: isError ? '' : ` +${lineCount(args.new_str)} −${lineCount(args.old_str)}`,
      };
    case 'create_file':
      return { verb: 'Created', target: str(args.path), extra: ` +${lineCount(args.content)}` };
    case 'run_command':
      return { verb: 'Ran', target: oneLine(str(args.command), 60) };
    case 'changed_file':
      return {
        verb: args.kind === 'add' ? 'Created' : args.kind === 'delete' ? 'Deleted' : 'Edited',
        target: str(args.path),
      };
    case 'run_tests':
      return { verb: isError ? 'Tests failed' : 'Tests passed' };
    default:
      return { verb: name };
  }
}
