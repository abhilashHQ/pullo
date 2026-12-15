import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb, createTenant, MIGRATIONS_DIR, type Db } from '@pullo/db';
import { parseLanes, parsePriceTable } from '@pullo/gateway-core';
import { createGatewayProvider, LLMError } from '@pullo/llm';
import prices from '@pullo/llm/prices.json' with { type: 'json' };
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.ts';
import { handler } from '../src/http.ts';
import { cachedTenants, postgresLedger } from '../src/ledger.ts';
import { providerUpstreams } from '../src/upstreams.ts';

// The whole path: gateway client -> HTTP -> gateway -> Postgres ledger -> a fake OpenAI-compatible
// upstream over HTTP (the real gemini provider from packages/llm talks to it).
const ADMIN = process.env.PULLO_TEST_PG_URL ?? 'postgresql://pullo:pullo@localhost:5433/pullo';
const NAME = 'pullo_gateway_ledger';
const url = Object.assign(new URL(ADMIN), { pathname: `/${NAME}` }).href;
const TOKEN = 'test-token-123';
const MODEL = 'gemini-3.1-flash-lite';
const table = parsePriceTable(prices);

// every upstream response: 60k fresh input, 40k cached, 2k output
// = 60_000 x 0.25 + 40_000 x 0.025 + 2_000 x 1.5 = 19_000 micro-USD
const USAGE = { prompt_tokens: 100_000, completion_tokens: 2_000, cached: 40_000 };
const COST = 19_000;

let db: Db;
let pool: pg.Pool;
let upstreamCalls = 0;
const servers: Server[] = [];
let gateway: Gateway;
let gatewayUrl: string;

const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    servers.push(server);
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    );
  });

function fakeUpstream() {
  return createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      upstreamCalls++;
      const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: MODEL };
      const chunks = [
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        {
          ...base,
          choices: [],
          usage: {
            prompt_tokens: USAGE.prompt_tokens,
            completion_tokens: USAGE.completion_tokens,
            total_tokens: USAGE.prompt_tokens + USAGE.completion_tokens,
            prompt_tokens_details: { cached_tokens: USAGE.cached },
          },
        },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`drop database if exists ${NAME} with (force)`);
  await admin.query(`create database ${NAME}`);
  await admin.end();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
  await client.end();
  ({ db, pool } = createDb(url));

  const upstreamUrl = await listen(fakeUpstream());
  const lanes = parseLanes(
    JSON.stringify([
      { provider: 'gemini', keyEnv: 'FAKE_KEY', baseURL: upstreamUrl, ceiling: 8, models: [MODEL] },
    ]),
    1,
  );
  const { ledger } = postgresLedger(db);
  gateway = new Gateway({
    lanes,
    chains: {},
    prices: table,
    upstreams: providerUpstreams(lanes, { FAKE_KEY: 'k' }),
    ledger,
    tenant: cachedTenants(ledger, 0),
    replica: 'e2e',
  });
  gatewayUrl = await listen(createServer(handler(gateway, TOKEN)));
});

afterAll(async () => {
  await gateway.idle();
  gateway.close();
  for (const s of servers) s.close();
  await pool.end();
});

const client = (tenantId: string, runId?: string) =>
  createGatewayProvider({
    urls: [gatewayUrl],
    token: TOKEN,
    tenantId,
    ...(runId ? { runId, attempt: 1 } : {}),
    provider: 'gemini',
    model: MODEL,
  });

const turn = {
  system: 'you are terse',
  messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
};

async function ledgerFor(tenantId: string) {
  const { rows } = await pool.query<{
    spent: string;
    reserved: string;
    calls: string;
    n: number;
  }>(
    `select coalesce(sum(u.spent_micro_usd), 0)::text as spent,
       coalesce(sum(u.reserved_micro_usd), 0)::text as reserved,
       (select coalesce(sum(cost_micro_usd), 0) from llm_calls where tenant_id = $1)::text as calls,
       (select count(*)::int from llm_calls where tenant_id = $1) as n
     from tenant_usage u where u.tenant_id = $1`,
    [tenantId],
  );
  const r = rows[0]!;
  return { spent: Number(r.spent), reserved: Number(r.reserved), calls: Number(r.calls), n: r.n };
}

it('refuses a tenant over budget with budget_exhausted, and spend matches llm_calls', async () => {
  // room for two calls' estimates (~6k each) but not a third once 2 x 19k has settled
  const t = (await createTenant(db, { name: 'capped', dailyBudgetMicroUsd: 40_000 })).id;
  const before = upstreamCalls;
  const provider = client(t, '00000000-0000-4000-8000-000000000001');

  const first = await provider.complete(turn);
  expect(first.usage).toEqual({
    inputTokens: 60_000,
    outputTokens: 2_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 0,
  });
  await provider.complete(turn);
  const refused = await provider.complete(turn).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(LLMError);
  expect(refused).toMatchObject({ kind: 'budget_exhausted', retryable: false });
  expect(upstreamCalls - before).toBe(2);

  await gateway.idle();
  const l = await ledgerFor(t);
  expect(l).toEqual({ spent: 2 * COST, reserved: 0, calls: 2 * COST, n: 3 });

  const { rows } = await pool.query(
    `select status, served, price_version, cost_micro_usd::int as cost, cache_read_tokens,
       reserved_micro_usd is not null as held, run_id
     from llm_calls where tenant_id = $1 order by id`,
    [t],
  );
  expect(rows).toEqual([
    {
      status: 'ok',
      served: `gemini/${MODEL}`,
      price_version: table.version,
      cost: COST,
      cache_read_tokens: 40_000,
      held: true,
      run_id: '00000000-0000-4000-8000-000000000001',
    },
    expect.objectContaining({ status: 'ok', cost: COST, held: true }),
    expect.objectContaining({ status: 'error', cost: 0, held: false }),
  ]);
});

it('lets an unbudgeted tenant spend, still writing every call to the ledger', async () => {
  const t = (await createTenant(db, { name: 'open' })).id;
  await Promise.all(Array.from({ length: 5 }, () => client(t).complete(turn)));
  await gateway.idle();
  expect(await ledgerFor(t)).toEqual({ spent: 5 * COST, reserved: 0, calls: 5 * COST, n: 5 });
});

it('refuses a model the price table does not know before it reaches the upstream', async () => {
  const t = (await createTenant(db, { name: 'unpriced' })).id;
  const before = upstreamCalls;
  const err = await createGatewayProvider({
    urls: [gatewayUrl],
    token: TOKEN,
    tenantId: t,
    provider: 'gemini',
    model: 'gemini-unpriced',
  })
    .complete(turn)
    .catch((e: unknown) => e);
  expect(err).toMatchObject({ kind: 'bad_request', retryable: false });
  expect((err as Error).message).toMatch(/no price/);
  expect(upstreamCalls).toBe(before);
});

it('refuses a tenant the database does not know', async () => {
  const err = await client('00000000-0000-4000-8000-0000000000ff')
    .complete(turn)
    .catch((e: unknown) => e);
  expect(err).toMatchObject({ kind: 'bad_request', retryable: false });
});
