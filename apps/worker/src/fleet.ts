export type Pausable = { pause(): Promise<void>; resume(): Promise<void> };

type DrainOptions = {
  worker: Pausable;
  drainRequested: () => Promise<boolean>;
  markDrained: () => Promise<void>;
  busy: () => number;
  evacuate: AbortSignal;
  log: (line: string) => void;
};

export function watchDrain(options: DrainOptions) {
  let draining = false;
  let drained = false;
  let polling = false;
  let stopped = false;

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const requested = await options.drainRequested();
      if (stopped) return;
      if (!requested) {
        if (draining && !options.evacuate.aborted) {
          await options.worker.resume();
          draining = false;
          drained = false;
          options.log('drain cancelled, resumed claiming runs');
        }
        return;
      }
      if (!draining) {
        await options.worker.pause();
        draining = true;
        options.log('draining, paused claiming runs');
      }
      if (!drained && options.busy() === 0) {
        await options.markDrained();
        drained = true;
      }
    } catch (err) {
      options.log(`drain check failed: ${String(err)}`);
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => void poll(), 5000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
