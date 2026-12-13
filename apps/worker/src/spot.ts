import type { Worker } from 'bullmq';
import { z } from 'zod';

const IMDS = 'http://169.254.169.254/latest';
const notice = z.object({ action: z.enum(['hibernate', 'stop', 'terminate']) });

type SpotOptions = {
  worker: Pick<Worker, 'pause'>;
  evacuate: AbortController;
  fetch?: typeof fetch;
  log: (line: string) => void;
};

export function watchSpot({ worker, evacuate, fetch = globalThis.fetch, log }: SpotOptions) {
  let stopped = false;
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const token = await fetch(`${IMDS}/api/token`, {
        method: 'PUT',
        headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
        signal: AbortSignal.timeout(2000),
      });
      if (!token.ok) throw new Error(`IMDS token HTTP ${token.status}`);
      const response = await fetch(`${IMDS}/meta-data/spot/instance-action`, {
        method: 'GET',
        headers: { 'X-aws-ec2-metadata-token': await token.text() },
        signal: AbortSignal.timeout(2000),
      });
      if (response.status === 404) return;
      if (!response.ok) throw new Error(`IMDS instance-action HTTP ${response.status}`);
      const { action } = notice.parse(await response.json());
      if (stopped) return;
      await worker.pause(true);
      stop();
      log(`spot interruption (${action}), evacuating runs`);
      evacuate.abort();
    } catch (err) {
      log(`spot check failed: ${String(err)}`);
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => void poll(), 5000);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  return stop;
}
