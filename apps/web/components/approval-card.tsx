'use client';

import { useState } from 'react';
import { decideApprovalAction } from '@/app/actions';
import type { Approval } from '@/lib/types';
import { Sprite } from './pixel/pixel';
import { EditPreview } from './work-log';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function What({ approval }: { approval: Approval }) {
  const args = approval.args ?? {};
  switch (approval.tool) {
    case 'run_command':
      return (
        <>
          <p>pullo wants to run a command</p>
          <pre className="overflow-x-auto rounded-lg border border-line bg-code p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap">
            {str(args.command)}
          </pre>
        </>
      );
    case 'run_tests':
      return <p>pullo wants to run the tests</p>;
    case 'str_replace_edit':
      return (
        <>
          <p>
            pullo wants to edit <span className="font-mono text-[13px]">{str(args.path)}</span>
          </p>
          <EditPreview args={args} />
        </>
      );
    case 'create_file':
      return (
        <>
          <p>
            pullo wants to create <span className="font-mono text-[13px]">{str(args.path)}</span>
          </p>
          <pre className="max-h-60 overflow-auto rounded-lg border border-line bg-code p-3 font-mono text-[12px] leading-5">
            {str(args.content)}
          </pre>
        </>
      );
    default:
      return (
        <p>
          pullo wants to use <span className="font-mono text-[13px]">{approval.tool}</span>
        </p>
      );
  }
}

const ghost =
  'rounded-full border border-line-strong px-3.5 py-1.5 text-[13px] font-medium transition hover:bg-surface-2 disabled:opacity-40';

export function ApprovalCard({ approval }: { approval: Approval }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();

  const decide = async (decision: 'allow' | 'allow_turn' | 'deny') => {
    setSending(true);
    const res = await decideApprovalAction(approval.id, decision);
    if (res.error) {
      setError(res.error);
      setSending(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-3 rounded-3xl border border-line-strong bg-surface p-4 text-[14px] shadow-card">
      <div className="flex items-center gap-2 text-[13px] text-muted">
        <Sprite name="wait" size={16} />
        <span className="size-1.5 rounded-full bg-warn" />
        needs you
      </div>
      <What approval={approval} />
      <div className="flex flex-wrap items-center gap-2">
        <button
          disabled={sending}
          onClick={() => void decide('allow')}
          className="rounded-full bg-fg px-3.5 py-1.5 text-[13px] font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
        >
          Approve
        </button>
        <button disabled={sending} onClick={() => void decide('allow_turn')} className={ghost}>
          Allow for this turn
        </button>
        <button disabled={sending} onClick={() => void decide('deny')} className={ghost}>
          Deny
        </button>
        {error ? (
          <span className="text-xs text-bad">{error}</span>
        ) : (
          <span className="text-xs text-faint">denied on its own after 10 minutes</span>
        )}
      </div>
    </div>
  );
}
