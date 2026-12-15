import type { Message, ToolSpec } from '@pullo/llm';

/** Exponentially weighted mean of output tokens per call, one per lane. */
export class OutputEwma {
  readonly #alpha: number;
  #value: number;

  constructor(initial: number, alpha = 0.2) {
    if (!(alpha > 0 && alpha <= 1)) throw new RangeError(`alpha must be in (0, 1], got ${alpha}`);
    this.#value = initial;
    this.#alpha = alpha;
  }

  get value(): number {
    return this.#value;
  }

  observe(tokens: number): void {
    this.#value += this.#alpha * (tokens - this.#value);
  }
}

/** Serialized request chars / 4, rounded up. */
export function estimateInputTokens(req: {
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
}): number {
  const { system, messages, tools } = req;
  return Math.ceil(JSON.stringify({ system, messages, tools }).length / 4);
}
