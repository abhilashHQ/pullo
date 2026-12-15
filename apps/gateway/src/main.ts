import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createDb } from '@pullo/db';
import { parseChains, parseLanes, parsePriceTable } from '@pullo/gateway-core';
import { gauge, startTelemetry } from '@pullo/telemetry';
import { loadEnv } from './env.ts';
import { Gateway } from './gateway.ts';
import { handler } from './http.ts';
import { cachedTenants, memoryLedger, tenantsLedger } from './ledger.ts';
import { providerUpstreams } from './upstreams.ts';

const telemetry = startTelemetry('pullo-gateway');
const env = loadEnv();
const lanes = parseLanes(env.GATEWAY_LANES, env.GATEWAY_REPLICAS);
const chains = parseChains(env.FAILOVER_CHAINS);
const prices = parsePriceTable(
  JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('@pullo/llm/prices.json')), 'utf8')),
);
const db = env.DATABASE_URL ? createDb(env.DATABASE_URL) : undefined;
if (!db) console.warn('DATABASE_URL is not set: every tenant weighs 1 and has no budget');
const ledger = db ? tenantsLedger(db.db) : memoryLedger().ledger;
const log = (line: string) => console.log(line);

const gateway = new Gateway({
  lanes,
  chains,
  prices,
  upstreams: providerUpstreams(lanes, process.env, env.LLM_TIMEOUT_MS),
  ledger,
  tenant: cachedTenants(ledger),
  replica: env.GATEWAY_REPLICA,
  log,
});

gauge('pullo.gateway.lane_limit', 'AIMD concurrency limit per lane', (observe) => {
  for (const l of gateway.lanes) observe(l.aimd.limit, { lane: l.config.name });
});
gauge('pullo.gateway.inflight', 'Upstream calls in flight per lane', (observe) => {
  for (const l of gateway.lanes) observe(l.inflight, { lane: l.config.name });
});
const BREAKER_LEVEL = { closed: 0, half_open: 1, open: 2 } as const;
gauge('pullo.gateway.breaker_state', 'Lane breaker: 0 closed, 1 half-open, 2 open', (observe) => {
  for (const l of gateway.lanes) observe(BREAKER_LEVEL[l.breaker.state], { lane: l.config.name });
});

const server = createServer(handler(gateway, env.GATEWAY_TOKEN));
// a call can wait in its lane and stream for minutes
server.requestTimeout = 0;
server.headersTimeout = 30_000;
server.listen(env.PORT, () => {
  const summary = lanes.map((l) => `${l.name}(${l.provider}, ${l.ceiling})`).join(', ');
  log(`pullo gateway ${env.GATEWAY_REPLICA} on :${env.PORT}, lanes ${summary}`);
});

async function shutdown(signal: string) {
  log(`${signal}: shutting down`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await gateway.idle();
  gateway.close();
  await telemetry.shutdown().catch(() => {});
  await db?.pool.end();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
