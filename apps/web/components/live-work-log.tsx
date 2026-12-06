'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { Approval, LivePhase, LiveRetry, RunEvent, RunningTool } from '@/lib/types';
import { applyText, replyFrom, streamingReply, type StepTexts, type TextChunk } from '@/lib/reply';
import { ApprovalCard } from './approval-card';
import { MarkdownText } from './markdown';
import { WorkLog } from './work-log';

type Live = {
  attempt: number;
  events: RunEvent[];
  phase: LivePhase | null;
  texts: StepTexts;
  running: RunningTool | null;
  retry: LiveRetry | null;
  /** When the thing shown in the header started. */
  since: string | null;
};
type Done = { reply: string | null; finishedAt: string };

export function LiveWorkLog({
  runId,
  attempt,
  events,
  startedAt,
}: {
  runId: string;
  attempt: number;
  events: RunEvent[];
  startedAt: string | null;
}) {
  const router = useRouter();
  const [live, setLive] = useState<Live>({
    attempt,
    events,
    phase: null,
    texts: {},
    running: null,
    retry: null,
    since: events.at(-1)?.createdAt ?? startedAt,
  });
  const [since, setSince] = useState(startedAt);
  const [retry, setRetry] = useState(0);
  const [done, setDone] = useState<Done | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const latest = useRef(events);
  const latestTexts = useRef<StepTexts>({});
  const cursor = useRef({ attempt, after: events.at(-1)?.seq ?? -1 });

  useEffect(() => {
    const { attempt, after } = cursor.current;
    const source = new EventSource(`/api/runs/${runId}/stream?attempt=${attempt}&after=${after}`);
    let timer: ReturnType<typeof setTimeout> | undefined;

    source.addEventListener('attempt', (e) => {
      const { attempt } = JSON.parse(e.data) as { attempt: number };
      cursor.current = { attempt, after: -1 };
      latest.current = [];
      latestTexts.current = {};
      setLive({
        attempt,
        events: [],
        phase: null,
        texts: {},
        running: null,
        retry: null,
        since: new Date().toISOString(),
      });
      setApproval(null);
    });
    source.addEventListener('phase', (e) => {
      const phase = JSON.parse(e.data) as LivePhase;
      setSince((s) => s ?? new Date().toISOString());
      setLive((l) => ({ ...l, phase, since: new Date().toISOString() }));
    });
    source.addEventListener('tool', (e) => {
      const running = JSON.parse(e.data) as RunningTool;
      setLive((l) => ({ ...l, running, retry: null, since: new Date().toISOString() }));
    });
    source.addEventListener('retry', (e) => {
      const retry = JSON.parse(e.data) as LiveRetry;
      setLive((l) => ({ ...l, retry, since: new Date().toISOString() }));
    });
    source.addEventListener('event', (e) => {
      const event = JSON.parse(e.data) as RunEvent;
      cursor.current = { ...cursor.current, after: event.seq };
      setLive((l) => {
        if (l.events.some((x) => x.seq === event.seq)) return l;
        latest.current = [...l.events, event];
        return {
          ...l,
          events: latest.current,
          running: event.type === 'tool' ? null : l.running,
          retry: null,
          since: new Date().toISOString(),
        };
      });
    });
    source.addEventListener('text', (e) => {
      const chunk = JSON.parse(e.data) as TextChunk;
      setLive((l) => {
        latestTexts.current = applyText(l.texts, chunk);
        return { ...l, texts: latestTexts.current, retry: null };
      });
    });
    source.addEventListener('approval', (e) => {
      const next = JSON.parse(e.data) as Approval;
      setApproval((a) => (next.status === 'pending' ? next : a?.id === next.id ? null : a));
      setLive((l) => ({ ...l, since: new Date().toISOString() }));
    });
    source.addEventListener('end', () => {
      setApproval(null);
      source.close();
      setDone({
        reply: replyFrom(latest.current) ?? streamingReply(latest.current, latestTexts.current),
        finishedAt: new Date().toISOString(),
      });
      router.refresh();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED)
        timer = setTimeout(() => setRetry((n) => n + 1), 3000);
    };

    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [runId, retry, router]);

  if (done) {
    return (
      <>
        <WorkLog
          events={live.events}
          active={false}
          startedAt={since}
          finishedAt={done.finishedAt}
          reply={done.reply}
        />
        {done.reply && <MarkdownText>{done.reply}</MarkdownText>}
      </>
    );
  }

  const reply = streamingReply(live.events, live.texts);
  return (
    <>
      <WorkLog
        events={live.events}
        active
        phase={live.phase}
        startedAt={since}
        finishedAt={null}
        reply={reply}
        waiting={approval !== null}
        running={live.running}
        retry={live.retry}
        stepSince={live.since}
      />
      {approval && <ApprovalCard key={approval.id} approval={approval} />}
      {reply && <MarkdownText>{reply}</MarkdownText>}
    </>
  );
}
