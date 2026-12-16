/** Milliseconds. Injected so every time-dependent decision is testable with a fake clock. */
export type Clock = () => number;

export const systemClock: Clock = () => Date.now();
