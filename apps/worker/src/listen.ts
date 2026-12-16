import { RUNS_CHANNEL } from '@vouch/db';
import pg from 'pg';

type ListenOptions = {
  url: string;
  onWake: () => void;
  log: (line: string) => void;
};

/** LISTEN needs a direct session for the lifetime of the subscription. */
export function listenForRuns({ url, onWake, log }: ListenOptions) {
  let current: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  let backoffMs = 250;

  function connect() {
    const client = new pg.Client({
      connectionString: url,
      keepAlive: true,
      connectionTimeoutMillis: 10_000,
    });
    current = client;

    function reconnect(err: unknown = 'connection ended') {
      // A broken connection can emit both error and end, and reject an outstanding query.
      if (current !== client) return;
      current = undefined;
      log(`run listener disconnected: ${String(err)}, retrying in ${backoffMs}ms`);
      void client.end().catch((error: unknown) => log(`listener close failed: ${String(error)}`));
      retry = setTimeout(connect, backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }

    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on('notification', ({ channel }: pg.Notification) => {
      if (current === client && channel === RUNS_CHANNEL) onWake();
    });
    async function subscribe() {
      await client.connect();
      if (current !== client) return;
      await client.query(`LISTEN ${RUNS_CHANNEL}`);
      if (current !== client) return;
      backoffMs = 250;
      onWake();
    }
    void subscribe().catch(reconnect);
  }

  connect();
  return async () => {
    clearTimeout(retry);
    const client = current;
    current = undefined;
    await client?.end();
  };
}
