type ClaimLoopOptions<Claim> = {
  slots: number;
  claim: () => Promise<Claim | undefined>;
  run: (claimed: Claim) => Promise<unknown>;
  onLateClaim: (claimed: Claim) => Promise<void>;
  waitForWake?: (signal: AbortSignal) => Promise<void>;
  pollMs?: number;
  signal?: AbortSignal;
  log: (line: string) => void;
};

export function createClaimLoop<Claim>({
  slots,
  claim,
  run,
  onLateClaim,
  waitForWake,
  pollMs = 2000,
  signal,
  log,
}: ClaimLoopOptions<Claim>) {
  if (!Number.isSafeInteger(slots) || slots < 1)
    throw new Error('slots must be a positive integer');
  let paused = false;
  let stopped = signal?.aborted ?? false;
  let busy = 0;
  let pending = false;
  let interrupt: (() => void) | undefined;

  function wake() {
    pending = true;
    interrupt?.();
  }

  function requestStop() {
    stopped = true;
    wake();
  }

  async function idle() {
    const waiting = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      interrupt = resolve;
      if (paused || stopped || busy === slots) return;
      timer = setTimeout(resolve, pollMs);
      waitForWake?.(waiting.signal).then(resolve, (err: unknown) => {
        if (!waiting.signal.aborted) log(`waiting for runs failed: ${String(err)}`);
      });
    });
    interrupt = undefined;
    clearTimeout(timer);
    waiting.abort();
  }

  async function dispatch(claimed: Claim) {
    try {
      if (paused || stopped) await onLateClaim(claimed);
      else await run(claimed);
    } catch (err) {
      log(`handling claimed run failed: ${String(err)}`);
    } finally {
      busy--;
      wake();
    }
  }

  async function loop() {
    while (!stopped || busy > 0) {
      pending = false;
      while (!paused && !stopped && busy < slots) {
        // Drain must see the reservation even while the database is deciding the claim.
        busy++;
        let claimed: Claim | undefined;
        try {
          claimed = await claim();
        } catch (err) {
          log(`claim failed: ${String(err)}`);
        }
        if (claimed === undefined) {
          busy--;
          break;
        }
        void dispatch(claimed);
      }
      if (!pending && (!stopped || busy > 0)) await idle();
    }
  }

  signal?.addEventListener('abort', requestStop, { once: true });
  const finished = loop();
  return {
    pause() {
      paused = true;
      wake();
      return Promise.resolve();
    },
    resume() {
      paused = false;
      wake();
      return Promise.resolve();
    },
    busy: () => busy,
    wake,
    stop() {
      signal?.removeEventListener('abort', requestStop);
      requestStop();
      return finished;
    },
  };
}
