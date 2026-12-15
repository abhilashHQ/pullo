import type { CompletionResponse, Message, ToolSpec } from '@pullo/llm';
import { seededRandom, seedOf, tenantArrivals } from '@pullo/stats';
import type { ExperimentConfig, TurnShape } from './config.ts';
import { marker } from './upstream.ts';

/** One agent turn: N model calls in sequence, a think (tool) pause between them. */
export type PlannedTurn = {
  id: string;
  tenant: string;
  atMs: number;
  calls: { thinkMs: number; toolResultChars: number }[];
};

const between = (random: () => number, [lo, hi]: [number, number]) => lo + random() * (hi - lo);

/** Seeded open-loop arrivals per tenant and the shape of each turn. Same seed, same plan. */
export function planTurns(config: ExperimentConfig, seed: number): PlannedTurn[] {
  const specs = config.tenants.map((t) => ({
    tenant: t.name,
    rate: t.rate,
    startMs: t.startMs,
    endMs: Math.min(t.endMs, config.durationMs),
  }));
  const counts = new Map<string, number>();
  return tenantArrivals(specs, seed).map(({ atMs, tenant }) => {
    const i = counts.get(tenant) ?? 0;
    counts.set(tenant, i + 1);
    const random = seededRandom(seedOf(`${seed}:${tenant}:turn:${i}`));
    const n = Math.round(between(random, config.turn.calls));
    return {
      id: `${tenant}-${i}`,
      tenant,
      atMs,
      calls: Array.from({ length: Math.max(1, n) }, (_, k) => ({
        thinkMs: k === 0 ? 0 : between(random, config.turn.thinkMs),
        toolResultChars: Math.round(between(random, config.turn.toolResultChars)),
      })),
    };
  });
}

const WORDS = ['const', 'return', 'await', 'export', 'test', 'fails', 'expected', 'line', 'src'];

/** Deterministic filler text of about `chars` characters. */
export function filler(chars: number, salt: string): string {
  const random = seededRandom(seedOf(salt));
  const out: string[] = [];
  let n = 0;
  while (n < chars) {
    const w = WORDS[Math.floor(random() * WORDS.length)]!;
    out.push(w);
    n += w.length + 1;
  }
  return out.join(' ').slice(0, chars);
}

export const TOOLS: ToolSpec[] = [
  {
    name: 'read_file',
    description: 'Read a file from the repository.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'run_tests',
    description: 'Run the test command.',
    inputSchema: { type: 'object', properties: {} },
  },
];

/** The conversation of one turn as it grows: the request for call k, then its response. */
export class Conversation {
  readonly system: string;
  readonly messages: Message[] = [];
  private readonly shape: TurnShape;
  private readonly turn: PlannedTurn;

  constructor(shape: TurnShape, turn: PlannedTurn, system: string) {
    this.shape = shape;
    this.turn = turn;
    this.system = system;
  }

  callId(k: number) {
    return `${this.turn.id}.${k}`;
  }

  /** Adds call k's newest message (task or tool result) and returns the request. */
  request(k: number) {
    const tag = marker(this.callId(k), this.turn.tenant);
    if (k === 0) {
      const task = filler(this.shape.taskChars, `task:${this.turn.id}`);
      this.messages.push({ role: 'user', content: [{ type: 'text', text: `${tag} ${task}` }] });
    } else {
      const last = this.messages.at(-1);
      const call = last?.content.find((b) => b.type === 'tool_call');
      const result = `${tag} ${filler(this.turn.calls[k]!.toolResultChars, `tool:${this.callId(k)}`)}`;
      this.messages.push({
        role: 'user',
        content: call
          ? [{ type: 'tool_result', callId: call.id, content: result }]
          : [{ type: 'text', text: result }],
      });
    }
    const final = k === this.turn.calls.length - 1;
    return {
      system: this.system,
      messages: this.messages,
      ...(final ? {} : { tools: TOOLS }),
      maxTokens: this.shape.maxTokens,
    };
  }

  respond(res: CompletionResponse) {
    this.messages.push({ role: 'assistant', content: res.content });
  }
}
