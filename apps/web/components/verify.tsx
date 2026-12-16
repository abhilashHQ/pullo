import { millis } from '@/lib/format';
import type { Run } from '@/lib/types';
import { Mascot } from './mascot';

export const verified = (run: Run) => run.mode !== 'plan' && !!run.testCommand && !!run.verify;

export function Verify({ run, mascot = false }: { run: Run; mascot?: boolean }) {
  if (!verified(run)) return null;
  const v = run.verify!;

  const ok = v.exitCode === 0;
  const counted = v.passed !== undefined;
  const total = (v.passed ?? 0) + (v.failed ?? 0);
  const text = counted
    ? `${v.passed} of ${total} test${total === 1 ? '' : 's'} pass${v.skipped ? `, ${v.skipped} skipped` : ''}`
    : ok
      ? 'tests pass'
      : `tests fail (exit ${v.exitCode})`;
  const where = v.clean ? 'rerun in a clean box with only this diff' : "run in the agent's box";

  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-bg px-3 py-2.5">
      {mascot && <Mascot pose={ok ? 'done' : 'failed'} size={52} className="-my-1 shrink-0" />}
      <div className="grid min-w-0 gap-0.5 text-sm">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <i className={`size-1.5 shrink-0 rounded-full ${ok ? 'bg-ok' : 'bg-bad'}`} />
          <span className="font-medium whitespace-nowrap">{text}</span>
          <code className="max-w-full truncate font-mono text-xs text-muted">{v.command}</code>
        </p>
        <p className="pl-3.5 text-xs text-faint">
          {where} · {millis(v.ms)}
        </p>
      </div>
    </div>
  );
}
