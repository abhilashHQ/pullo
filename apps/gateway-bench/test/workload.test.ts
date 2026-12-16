import { describe, expect, it } from 'vitest';
import { experimentSchema } from '../src/config.ts';
import { Conversation, planTurns } from '../src/workload.ts';

const config = (rates: Record<string, number>) =>
  experimentSchema.parse({
    name: 't',
    kind: 'noisy-neighbour',
    durationMs: 60_000,
    drainMs: 0,
    tenants: Object.entries(rates).map(([name, rate]) => ({
      name,
      rate,
      startMs: 0,
      endMs: 60_000,
    })),
    turn: {
      calls: [2, 6],
      systemChars: 100,
      taskChars: 100,
      toolResultChars: [50, 200],
      thinkMs: [100, 500],
      maxTokens: 1000,
    },
    upstreams: [
      {
        name: 'p',
        port: 0,
        model: 'm',
        concurrency: [{ atMs: 0, limit: 1 }],
        retryAfterMs: 1000,
        latency: { ttftMs: 1, msPerToken: 1, outputTokens: [1, 2], jitter: 0 },
      },
    ],
    chain: ['p'],
    arms: { direct: { mode: 'direct' } },
    seeds: [1],
  });

describe('planTurns', () => {
  it('is the same plan for the same seed and a different one for another seed', () => {
    const c = config({ A: 1, B: 0.2 });
    const one = planTurns(c, 1);
    expect(planTurns(c, 1)).toEqual(one);
    expect(planTurns(c, 2)).not.toEqual(one);
    expect(one.length).toBeGreaterThan(40);
    expect(one.every((t, i) => i === 0 || t.atMs >= one[i - 1]!.atMs)).toBe(true);
    for (const t of one) {
      expect(t.calls.length).toBeGreaterThanOrEqual(2);
      expect(t.calls.length).toBeLessThanOrEqual(6);
      expect(t.calls[0]!.thinkMs).toBe(0);
    }
  });

  it("keeps each tenant's stream independent of the others' rates", () => {
    const only = (plan: ReturnType<typeof planTurns>, tenant: string) =>
      plan.filter((t) => t.tenant === tenant);
    expect(only(planTurns(config({ A: 1, B: 0.2 }), 3), 'B')).toEqual(
      only(planTurns(config({ A: 3, B: 0.2 }), 3), 'B'),
    );
  });
});

describe('Conversation', () => {
  it('grows the context call by call and answers tool calls with tool results', () => {
    const c = config({ A: 1 });
    const turn = planTurns(c, 1)[0]!;
    const convo = new Conversation(c.turn, turn, 'sys');
    const first = convo.request(0);
    expect(first.tools).toBeDefined();
    expect(JSON.stringify(first.messages)).toContain(`[bench call=${turn.id}.0 tenant=A]`);
    convo.respond({
      content: [{ type: 'tool_call', id: 'call_1', name: 'read_file', input: {} }],
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'm',
      latencyMs: 1,
    });
    const second = convo.request(1);
    expect(second.messages).toHaveLength(3);
    expect(second.messages[2]!.content[0]).toMatchObject({ type: 'tool_result', callId: 'call_1' });
  });
});
