'use client';

import { useState } from 'react';
import { decideApprovalAction } from '@/app/actions';
import type { Approval } from '@/lib/types';
import { button } from '@/lib/ui';
import { MascotHead } from './mascot';
import { EditPreview } from './work-log';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function What({ approval }: { approval: Approval }) {
  const args = approval.args ?? {};
  switch (approval.tool) {
    case 'run_command':
      return (
        <>
          <p className="font-medium">pullo wants to run a command</p>
          <pre className="overflow-x-auto rounded-lg border border-line bg-bg p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap">
            {str(args.command)}
          </pre>
        </>
      );
    case 'run_tests':
      return <p className="font-medium">pullo wants to run the tests</p>;
    case 'str_replace_edit':
      return (
        <>
          <p className="font-medium">
            pullo wants to edit <span className="font-mono text-[13px]">{str(args.path)}</span>
          </p>
          <EditPreview args={args} />
        </>
      );
    case 'create_file':
      return (
        <>
          <p className="font-medium">
            pullo wants to create <span className="font-mono text-[13px]">{str(args.path)}</span>
          </p>
          <pre className="max-h-60 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[12px] leading-5">
            {str(args.content)}
          </pre>
        </>
      );
    default:
      return (
        <p className="font-medium">
          pullo wants to use <span className="font-mono text-[13px]">{approval.tool}</span>
        </p>
      );
  }
}

const ghost = button('outline', 'sm');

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
    <div className="message-in rounded-2xl border border-warn/25 bg-warn-soft p-3 shadow-sm">
      <div className="flex items-start gap-3">
        <MascotHead pose="waiting" size={32} title="waiting for you" />
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-2.5 text-[13.5px] leading-snug">
          <p className="text-[11px] font-medium tracking-wide text-warn uppercase">needs you</p>
          <What approval={approval} />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              disabled={sending}
              onClick={() => void decide('allow')}
              className={button('primary', 'sm')}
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
              <span className="text-xs text-muted">denied on its own after 10 minutes</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
