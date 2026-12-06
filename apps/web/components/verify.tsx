import { millis } from '@/lib/format';
import type { Run } from '@/lib/types';
import { EggCarton, eggList } from './pixel/pixel';

const MAX_EGGS = 42;

export function Verify({ run }: { run: Run }) {
  if (run.mode === 'plan' || !run.testCommand) return null;
  const v = run.verify;
  if (!v) return null;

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
    <div className="flex items-center gap-3.5 rounded-2xl border border-line bg-surface px-3.5 py-3">
      {counted && total > 0 && total <= MAX_EGGS && (
        <EggCarton
          eggs={eggList(v.passed ?? 0, v.failed ?? 0)}
          className={total > 14 ? 'w-[132px] shrink-0' : 'w-[104px] shrink-0'}
        />
      )}
      <Line ok={ok} text={text} command={v.command} detail={`${where} · ${millis(v.ms)}`} />
    </div>
  );
}

function Line({
  ok,
  text,
  command,
  detail,
}: {
  ok: boolean;
  text: string;
  command: string;
  detail?: string;
}) {
  return (
    <div className="grid min-w-0 gap-0.5 text-sm">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <i className={`size-2 shrink-0 rounded-full ${ok ? 'bg-ok' : 'bg-bad'}`} />
        <span className="font-medium whitespace-nowrap">{text}</span>
        <code className="max-w-full truncate font-mono text-xs text-muted">{command}</code>
      </p>
      {detail && <p className="pl-4 text-xs text-faint">{detail}</p>}
    </div>
  );
}
